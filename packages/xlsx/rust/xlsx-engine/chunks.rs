// ─── 二进制列式 worksheet 缓存（XCH2；export_relation Phase 0.5 优化）────
//
// 上游 chunks.rs 把每个 256 行块按列写成 JSON，read_range/export 每块都要
// 走 serde_json 逐 cell 解析；Phase 0.5 实测 500k×20 热导出 13.7s 里约 96%
// 花在 chunk JSON 解码。这里用同接口的二进制列式格式替换：
//   magic "XCH2" | column_count u32 | rows_len u32 | reserved u32
//   directory: [column u32, offset u32] * column_count（offset 相对 payload 起点）
//   payload: rows_json[rows_len] + 每列 cell 二进制块
// 仍由 build-wasm.mjs 以副本覆盖方式注入，不改 vendor submodule。
use super::*;

pub(crate) const CHUNK_MAGIC: &[u8; 4] = b"XCH2";
pub(crate) const HEADER_BYTES: usize = 16;
pub(crate) const DIR_ENTRY_BYTES: usize = 8;

pub(crate) const FLAG_VALUE_NONE: u8 = 0;
pub(crate) const FLAG_VALUE_STRING: u8 = 1;
pub(crate) const FLAG_VALUE_NUMBER: u8 = 2;
pub(crate) const FLAG_VALUE_BOOL: u8 = 3;
pub(crate) const FLAG_VALUE_MASK: u8 = 0b0000_0011;
pub(crate) const FLAG_FORMULA: u8 = 1 << 2;
pub(crate) const FLAG_ARRAY_REF: u8 = 1 << 3;
pub(crate) const FLAG_STYLE_INDEX: u8 = 1 << 4;
pub(crate) const FLAG_RICH: u8 = 1 << 5;

/// 已解析的 XCH2 header；`directory_len` / `payload_start` 均为 checked 计算。
#[derive(Clone, Copy, Debug)]
pub(crate) struct Xch2Header {
    pub(crate) column_count: usize,
    pub(crate) rows_len: usize,
    pub(crate) directory_len: usize,
    pub(crate) payload_start: usize,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Xch2DirectoryEntry {
    pub(crate) column: u32,
    pub(crate) offset: u32,
}

/// 共享 XCH2 header 解析与边界校验（错误信息与 read_chunk/write_chunk 保持一致）。
pub(crate) fn parse_xch2_header(
    header: &[u8],
    file_len: usize,
) -> Result<Xch2Header, SidecarError> {
    if file_len < HEADER_BYTES || header.len() < HEADER_BYTES {
        return Err(SidecarError::Io(
            "Worksheet cache chunk is truncated.".into(),
        ));
    }
    if &header[0..4] != CHUNK_MAGIC {
        return Err(SidecarError::Io(
            "Worksheet cache chunk has an unknown format.".into(),
        ));
    }
    let column_count = usize::try_from(u32::from_le_bytes([
        header[4], header[5], header[6], header[7],
    ]))
    .map_err(|_| SidecarError::Io("Worksheet cache directory overflow.".into()))?;
    let rows_len = usize::try_from(u32::from_le_bytes([
        header[8], header[9], header[10], header[11],
    ]))
    .map_err(|_| SidecarError::Io("Worksheet cache chunk is truncated.".into()))?;
    let directory_len = column_count
        .checked_mul(DIR_ENTRY_BYTES)
        .ok_or_else(|| SidecarError::Io("Worksheet cache directory overflow.".into()))?;
    let payload_start = HEADER_BYTES
        .checked_add(directory_len)
        .ok_or_else(|| SidecarError::Io("Worksheet cache offset overflow.".into()))?;
    if payload_start > file_len || rows_len > file_len - payload_start {
        return Err(SidecarError::Io(
            "Worksheet cache chunk is truncated.".into(),
        ));
    }
    Ok(Xch2Header {
        column_count,
        rows_len,
        directory_len,
        payload_start,
    })
}

/// 共享 XCH2 directory entry 解析；带 checked index/offset 边界校验，不 panic。
pub(crate) fn read_xch2_directory_entry(
    directory: &[u8],
    index: usize,
) -> Result<Xch2DirectoryEntry, SidecarError> {
    let base = index
        .checked_mul(DIR_ENTRY_BYTES)
        .ok_or_else(|| SidecarError::Io("Worksheet cache directory overflow.".into()))?;
    let end = base
        .checked_add(DIR_ENTRY_BYTES)
        .ok_or_else(|| SidecarError::Io("Worksheet cache directory overflow.".into()))?;
    let bytes = directory
        .get(base..end)
        .ok_or_else(|| SidecarError::Io("Worksheet cache directory is truncated.".into()))?;
    Ok(Xch2DirectoryEntry {
        column: u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]),
        offset: u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]),
    })
}

fn push_u32(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn read_u32_at(data: &[u8], offset: usize) -> Result<u32, SidecarError> {
    let end = offset
        .checked_add(4)
        .ok_or_else(|| SidecarError::Io("Worksheet cache offset overflow.".into()))?;
    let bytes = data
        .get(offset..end)
        .ok_or_else(|| SidecarError::Io("Worksheet cache chunk is truncated.".into()))?;
    Ok(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

fn checked_cursor_add(cursor: &mut usize, amount: usize) -> Result<(), SidecarError> {
    *cursor = cursor
        .checked_add(amount)
        .ok_or_else(|| SidecarError::Io("Worksheet cache offset overflow.".into()))?;
    Ok(())
}

fn push_string(out: &mut Vec<u8>, text: &str) -> Result<(), SidecarError> {
    let len = u32::try_from(text.len())
        .map_err(|_| SidecarError::Io("Worksheet cache string is too large.".into()))?;
    push_u32(out, len);
    out.extend_from_slice(text.as_bytes());
    Ok(())
}

fn read_string(data: &[u8], cursor: &mut usize) -> Result<String, SidecarError> {
    let len_raw = read_u32_at(data, *cursor)?;
    let len = usize::try_from(len_raw)
        .map_err(|_| SidecarError::Io("Worksheet cache string is too large.".into()))?;
    checked_cursor_add(cursor, 4)?;
    let end = cursor
        .checked_add(len)
        .ok_or_else(|| SidecarError::Io("Worksheet cache offset overflow.".into()))?;
    let bytes = data
        .get(*cursor..end)
        .ok_or_else(|| SidecarError::Io("Worksheet cache chunk string is truncated.".into()))?;
    *cursor = end;
    String::from_utf8(bytes.to_vec())
        .map_err(|_| SidecarError::Io("Worksheet cache chunk string is not UTF-8.".into()))
}

fn encode_cell(out: &mut Vec<u8>, cell: &CellRecord) -> Result<(), SidecarError> {
    let row = u32::try_from(cell.row)
        .map_err(|_| SidecarError::Io("Worksheet cache row is too large.".into()))?;
    push_u32(out, row);
    let mut flags = match &cell.value {
        None => FLAG_VALUE_NONE,
        Some(CellValue::String(_)) => FLAG_VALUE_STRING,
        Some(CellValue::Number(_)) => FLAG_VALUE_NUMBER,
        Some(CellValue::Boolean(_)) => FLAG_VALUE_BOOL,
    };
    if cell.formula.is_some() {
        flags |= FLAG_FORMULA;
    }
    if cell.array_ref.is_some() {
        flags |= FLAG_ARRAY_REF;
    }
    if cell.style_index.is_some() {
        flags |= FLAG_STYLE_INDEX;
    }
    if cell.rich.is_some() {
        flags |= FLAG_RICH;
    }
    out.push(flags);
    match &cell.value {
        None => {}
        Some(CellValue::String(text)) => push_string(out, text)?,
        Some(CellValue::Number(number)) => out.extend_from_slice(&number.to_le_bytes()),
        Some(CellValue::Boolean(flag)) => out.push(u8::from(*flag)),
    }
    if let Some(formula) = &cell.formula {
        push_string(out, formula)?;
    }
    if let Some(array_ref) = &cell.array_ref {
        push_string(out, array_ref)?;
    }
    if let Some(style_index) = cell.style_index {
        let value = u32::try_from(style_index)
            .map_err(|_| SidecarError::Io("Worksheet cache style index is too large.".into()))?;
        push_u32(out, value);
    }
    if let Some(rich) = &cell.rich {
        let json = serde_json::to_vec(rich)?;
        let len = u32::try_from(json.len())
            .map_err(|_| SidecarError::Io("Worksheet cache rich text is too large.".into()))?;
        push_u32(out, len);
        out.extend_from_slice(&json);
    }
    Ok(())
}

fn decode_cell(
    data: &[u8],
    cursor: &mut usize,
    column: usize,
) -> Result<CellRecord, SidecarError> {
    let row_raw = read_u32_at(data, *cursor)?;
    let row = usize::try_from(row_raw)
        .map_err(|_| SidecarError::Io("Worksheet cache row is too large.".into()))?;
    checked_cursor_add(cursor, 4)?;
    let flags = *data
        .get(*cursor)
        .ok_or_else(|| SidecarError::Io("Worksheet cache chunk cell is truncated.".into()))?;
    checked_cursor_add(cursor, 1)?;
    let value = match flags & FLAG_VALUE_MASK {
        FLAG_VALUE_NONE => None,
        FLAG_VALUE_STRING => Some(CellValue::String(read_string(data, cursor)?)),
        FLAG_VALUE_NUMBER => {
            let end = cursor
                .checked_add(8)
                .ok_or_else(|| SidecarError::Io("Worksheet cache offset overflow.".into()))?;
            let bytes = data
                .get(*cursor..end)
                .ok_or_else(|| SidecarError::Io("Worksheet cache chunk number is truncated.".into()))?;
            *cursor = end;
            Some(CellValue::Number(f64::from_le_bytes([
                bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
            ])))
        }
        FLAG_VALUE_BOOL => {
            let byte = *data
                .get(*cursor)
                .ok_or_else(|| SidecarError::Io("Worksheet cache chunk bool is truncated.".into()))?;
            checked_cursor_add(cursor, 1)?;
            Some(CellValue::Boolean(byte != 0))
        }
        other => {
            return Err(SidecarError::Io(format!(
                "Worksheet cache chunk has invalid value kind {other}."
            )))
        }
    };
    let formula = if flags & FLAG_FORMULA != 0 {
        Some(read_string(data, cursor)?)
    } else {
        None
    };
    let array_ref = if flags & FLAG_ARRAY_REF != 0 {
        Some(read_string(data, cursor)?)
    } else {
        None
    };
    let style_index = if flags & FLAG_STYLE_INDEX != 0 {
        let value_raw = read_u32_at(data, *cursor)?;
        let value = usize::try_from(value_raw)
            .map_err(|_| SidecarError::Io("Worksheet cache style index is too large.".into()))?;
        checked_cursor_add(cursor, 4)?;
        Some(value)
    } else {
        None
    };
    let rich = if flags & FLAG_RICH != 0 {
        let len_raw = read_u32_at(data, *cursor)?;
        let len = usize::try_from(len_raw)
            .map_err(|_| SidecarError::Io("Worksheet cache rich text is too large.".into()))?;
        checked_cursor_add(cursor, 4)?;
        let end = cursor
            .checked_add(len)
            .ok_or_else(|| SidecarError::Io("Worksheet cache offset overflow.".into()))?;
        let bytes = data
            .get(*cursor..end)
            .ok_or_else(|| SidecarError::Io("Worksheet cache chunk rich text is truncated.".into()))?;
        *cursor = end;
        Some(serde_json::from_slice::<Vec<RichRun>>(bytes)?)
    } else {
        None
    };
    Ok(CellRecord {
        row,
        column,
        value,
        formula,
        array_ref,
        style_index,
        rich,
    })
}

fn encode_column(cells: &[&CellRecord]) -> Result<Vec<u8>, SidecarError> {
    let count = u32::try_from(cells.len())
        .map_err(|_| SidecarError::Io("Worksheet cache column has too many cells.".into()))?;
    let mut out = Vec::with_capacity(4 + cells.len() * 20);
    push_u32(&mut out, count);
    for cell in cells {
        encode_cell(&mut out, cell)?;
    }
    Ok(out)
}

fn decode_column(
    data: &[u8],
    column: usize,
) -> Result<Vec<CellRecord>, SidecarError> {
    let count_raw = read_u32_at(data, 0)?;
    let count = usize::try_from(count_raw)
        .map_err(|_| SidecarError::Io("Worksheet cache column has too many cells.".into()))?;
    let mut cursor = 4usize;
    let mut cells = Vec::with_capacity(count.min(1_048_576));
    for _ in 0..count {
        cells.push(decode_cell(data, &mut cursor, column)?);
    }
    if cursor != data.len() {
        return Err(SidecarError::Io(
            "Worksheet cache chunk has trailing bytes.".into(),
        ));
    }
    Ok(cells)
}

pub(crate) fn write_chunk(
    path: &Path,
    chunk: &ChunkData,
    reserve_bytes: impl FnOnce(usize) -> Result<(), SidecarError>,
) -> Result<(), SidecarError> {
    let mut columns = std::collections::BTreeMap::<usize, Vec<&CellRecord>>::new();
    for cell in &chunk.cells {
        columns.entry(cell.column).or_default().push(cell);
    }
    let rows_json = serde_json::to_vec(&chunk.rows)?;
    let rows_len = u32::try_from(rows_json.len())
        .map_err(|_| SidecarError::Io("Worksheet cache rows are too large.".into()))?;

    let mut payload = Vec::with_capacity(rows_json.len() + chunk.cells.len() * 24);
    payload.extend_from_slice(&rows_json);
    let mut directory = Vec::with_capacity(columns.len() * DIR_ENTRY_BYTES);
    for (column, cells) in columns {
        let offset = u32::try_from(payload.len())
            .map_err(|_| SidecarError::Io("Worksheet cache chunk is too large.".into()))?;
        let column_u32 = u32::try_from(column)
            .map_err(|_| SidecarError::Io("Worksheet cache column is too large.".into()))?;
        push_u32(&mut directory, column_u32);
        push_u32(&mut directory, offset);
        let encoded = encode_column(&cells)?;
        payload.extend_from_slice(&encoded);
    }
    let total = HEADER_BYTES + directory.len() + payload.len();
    reserve_bytes(total)?;
    let mut file = BufWriter::new(File::create(path)?);
    file.write_all(CHUNK_MAGIC)?;
    let column_count = u32::try_from(directory.len() / DIR_ENTRY_BYTES)
        .map_err(|_| SidecarError::Io("Worksheet cache has too many columns.".into()))?;
    file.write_all(&column_count.to_le_bytes())?;
    file.write_all(&rows_len.to_le_bytes())?;
    file.write_all(&0u32.to_le_bytes())?;
    file.write_all(&directory)?;
    file.write_all(&payload)?;
    file.flush()?;
    Ok(())
}

pub(crate) fn read_chunk(
    path: &Path,
    columns: std::ops::RangeInclusive<usize>,
    with_rows: bool,
) -> Result<ChunkData, SidecarError> {
    let mut file = File::open(path)?;
    let file_len_u64 = file.metadata()?.len();
    let file_len = usize::try_from(file_len_u64)
        .map_err(|_| SidecarError::Io("Worksheet cache chunk is too large.".into()))?;
    if file_len < HEADER_BYTES {
        return Err(SidecarError::Io("Worksheet cache chunk is truncated.".into()));
    }
    let mut header = [0u8; HEADER_BYTES];
    file.read_exact(&mut header)?;
    let parsed = parse_xch2_header(&header, file_len)?;
    let count = parsed.column_count;
    let rows_len = parsed.rows_len;
    let directory_len = parsed.directory_len;
    let payload_start = parsed.payload_start;
    let mut directory = vec![0u8; directory_len];
    file.read_exact(&mut directory)?;

    let entry_at = |index: usize| -> Result<(usize, usize), SidecarError> {
        let entry = read_xch2_directory_entry(&directory, index)?;
        let column = usize::try_from(entry.column)
            .map_err(|_| SidecarError::Io("Worksheet cache column is too large.".into()))?;
        let offset = usize::try_from(entry.offset)
            .map_err(|_| SidecarError::Io("Worksheet cache chunk is too large.".into()))?;
        Ok((column, offset))
    };
    let mut first = 0usize;
    while first < count && entry_at(first)?.0 < *columns.start() {
        first += 1;
    }
    let mut last = first;
    while last < count && entry_at(last)?.0 <= *columns.end() {
        last += 1;
    }
    let mut chunk = ChunkData::default();
    if with_rows && rows_len > 0 {
        file.seek(std::io::SeekFrom::Start(
            u64::try_from(payload_start)
                .map_err(|_| SidecarError::Io("Worksheet cache offset overflow.".into()))?,
        ))?;
        let mut data = vec![0u8; rows_len];
        file.read_exact(&mut data)?;
        chunk.rows = serde_json::from_slice(&data)?;
    }
    if first < last {
        let start = entry_at(first)?.1;
        let payload_end = file_len
            .checked_sub(payload_start)
            .ok_or_else(|| SidecarError::Io("Worksheet cache offset overflow.".into()))?;
        let end = if last < count {
            entry_at(last)?.1
        } else {
            payload_end
        };
        if start < rows_len || end < start || end > payload_end {
            return Err(SidecarError::Io("Worksheet cache column offsets are invalid.".into()));
        }
        let seek_to = payload_start
            .checked_add(start)
            .ok_or_else(|| SidecarError::Io("Worksheet cache offset overflow.".into()))?;
        file.seek(std::io::SeekFrom::Start(
            u64::try_from(seek_to)
                .map_err(|_| SidecarError::Io("Worksheet cache offset overflow.".into()))?,
        ))?;
        let mut data = vec![0u8; end - start];
        file.read_exact(&mut data)?;
        let end_relative = end
            .checked_sub(start)
            .ok_or_else(|| SidecarError::Io("Worksheet cache column slice is invalid.".into()))?;
        for index in first..last {
            let column = entry_at(index)?.0;
            let column_start = entry_at(index)?
                .1
                .checked_sub(start)
                .ok_or_else(|| SidecarError::Io("Worksheet cache column slice is invalid.".into()))?;
            let column_end = if index + 1 < count {
                entry_at(index + 1)?
                    .1
                    .checked_sub(start)
                    .ok_or_else(|| SidecarError::Io("Worksheet cache column slice is invalid.".into()))?
            } else {
                end_relative
            };
            if column_start > column_end || column_end > data.len() {
                return Err(SidecarError::Io("Worksheet cache column slice is invalid.".into()));
            }
            chunk
                .cells
                .extend(decode_column(&data[column_start..column_end], column)?);
        }
        if last - first > 1 {
            chunk.cells.sort_by_key(|cell| (cell.row, cell.column));
        }
    }
    Ok(chunk)
}
