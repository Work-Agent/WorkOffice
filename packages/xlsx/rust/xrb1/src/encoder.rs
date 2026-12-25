//! 纯 XRB1 v1 帧编码器（不依赖 XLSX Engine / Session / Chunk / WASM）。
//!
//! 输入是已经解码好的列式数据；输出是可被 TS Decoder 独立解码的完整帧。
//! 所有 padding / 未用字节 / reserved 字段统一为 0，保证跨语言逐字节确定性。

use std::fmt;

use super::column::{encode_column, schema_hash, ColumnInput, EncodedColumn};
use super::frame::{
    align8, write_u16_le, write_u32_le, COLUMN_ENTRY_BYTES, FRAME_FLAG_LAST, HEADER_BYTES,
    MAGIC, SIDE_HEADER_BYTES, SIDE_RECORD_BYTES, STATUS_CANCELLED, STATUS_ERROR, STATUS_OK,
    VERSION,
};
use super::side_table::{encode_side_table, SideRecord};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FrameStatus {
    Ok,
    Error,
    Cancelled,
}

impl FrameStatus {
    fn code(self) -> u32 {
        match self {
            FrameStatus::Ok => STATUS_OK,
            FrameStatus::Error => STATUS_ERROR,
            FrameStatus::Cancelled => STATUS_CANCELLED,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ErrorInfo {
    pub code: String,
    pub message: String,
}

#[derive(Clone, Debug)]
pub struct FrameInput {
    pub status: FrameStatus,
    pub sequence: u32,
    pub row_offset: u32,
    pub last: bool,
    pub columns: Vec<ColumnInput>,
    pub side_records: Vec<SideRecord>,
    pub error: Option<ErrorInfo>,
    pub max_bytes: Option<usize>,
}

impl FrameInput {
    pub fn ok(columns: Vec<ColumnInput>) -> Self {
        Self {
            status: FrameStatus::Ok,
            sequence: 0,
            row_offset: 0,
            last: true,
            columns,
            side_records: Vec::new(),
            error: None,
            max_bytes: None,
        }
    }

    pub fn error(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            status: FrameStatus::Error,
            sequence: 0,
            row_offset: 0,
            last: true,
            columns: Vec::new(),
            side_records: Vec::new(),
            error: Some(ErrorInfo {
                code: code.into(),
                message: message.into(),
            }),
            max_bytes: None,
        }
    }

    pub fn cancelled(code: impl Into<String>, message: impl Into<String>) -> Self {
        let mut input = Self::error(code, message);
        input.status = FrameStatus::Cancelled;
        input
    }

    pub fn row_count(&self) -> usize {
        self.columns.first().map_or(0, |column| column.row_count())
    }

    pub fn with_max_bytes(mut self, max_bytes: Option<usize>) -> Self {
        self.max_bytes = max_bytes;
        self
    }

    /// 从已经解码好的列缓冲区按行切片（用于 maxBytes 回退：不重新读取 chunk）。
    /// 不修改 sequence / last；调用方负责设置下一批的 sequence/last。
    pub fn slice_rows(&self, start: usize, len: usize) -> Result<FrameInput, ExportError> {
        if self.status != FrameStatus::Ok {
            return Err(ExportError::InvalidInput(
                "只有 ok 帧可以 slice_rows".into(),
            ));
        }
        let total = self.row_count();
        let end = start
            .checked_add(len)
            .ok_or_else(|| ExportError::InvalidInput("slice 范围溢出".into()))?;
        if end > total {
            return Err(ExportError::InvalidInput(format!(
                "slice 越界：start={start} len={len} total={total}"
            )));
        }
        let columns: Vec<ColumnInput> = self
            .columns
            .iter()
            .map(|column| ColumnInput {
                source_column: column.source_column,
                name: column.name.clone(),
                system: column.system,
                data: column.data.slice(start, len),
            })
            .collect();
        let side_records: Vec<SideRecord> = self
            .side_records
            .iter()
            .filter_map(|record| {
                let row = record.row_offset as usize;
                if row < start || row >= end {
                    return None;
                }
                let mut next = record.clone();
                next.row_offset = (row - start) as u32;
                Some(next)
            })
            .collect();
        Ok(FrameInput {
            status: FrameStatus::Ok,
            sequence: self.sequence,
            row_offset: self.row_offset.saturating_add(start as u32),
            last: self.last,
            columns,
            side_records,
            error: None,
            max_bytes: self.max_bytes,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ExportError {
    RowCountMismatch {
        column: String,
        expected: usize,
        actual: usize,
    },
    MaxBytesExceeded {
        frame_bytes: usize,
        max_bytes: usize,
    },
    MissingErrorInfo,
    InvalidInput(String),
}

impl fmt::Display for ExportError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ExportError::RowCountMismatch {
                column,
                expected,
                actual,
            } => write!(
                formatter,
                "列 {column} 行数不一致：期望 {expected}，实际 {actual}"
            ),
            ExportError::MaxBytesExceeded {
                frame_bytes,
                max_bytes,
            } => write!(
                formatter,
                "XRB1 帧 {frame_bytes} 字节超过 maxBytes={max_bytes}"
            ),
            ExportError::MissingErrorInfo => write!(formatter, "错误/取消帧缺少 code/message"),
            ExportError::InvalidInput(message) => write!(formatter, "{message}"),
        }
    }
}

impl std::error::Error for ExportError {}

fn json_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    for ch in text.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out
}

/// 与 JS JSON.stringify({code,message}) 键顺序/转义一致。
fn error_payload(info: &ErrorInfo) -> String {
    format!(
        "{{\"code\":\"{}\",\"message\":\"{}\"}}",
        json_escape(&info.code),
        json_escape(&info.message)
    )
}

#[derive(Clone, Copy, Default)]
struct BufferLayout {
    offset: u32,
    bytes: u32,
}

struct ColumnLayout {
    encoded: EncodedColumn,
    validity: BufferLayout,
    buffers: [BufferLayout; 8],
}

fn write_header(
    frame: &mut [u8],
    status: u32,
    last: bool,
    sequence: u32,
    row_offset: u32,
    row_count: u32,
    column_count: u32,
    column_dir_offset: u32,
    data_offset: u32,
    data_bytes: u32,
    side_offset: u32,
    side_bytes: u32,
    schema_hash: u32,
) {
    frame[0..4].copy_from_slice(&MAGIC);
    write_u16_le(frame, 4, VERSION);
    write_u16_le(frame, 6, if last { FRAME_FLAG_LAST } else { 0 });
    write_u32_le(frame, 8, status);
    write_u32_le(frame, 12, frame.len() as u32);
    write_u32_le(frame, 16, HEADER_BYTES as u32);
    write_u32_le(frame, 20, sequence);
    write_u32_le(frame, 24, row_offset);
    write_u32_le(frame, 28, row_count);
    write_u32_le(frame, 32, column_count);
    write_u32_le(frame, 36, column_dir_offset);
    write_u32_le(frame, 40, data_offset);
    write_u32_le(frame, 44, data_bytes);
    write_u32_le(frame, 48, side_offset);
    write_u32_le(frame, 52, side_bytes);
    write_u32_le(frame, 56, schema_hash);
    write_u32_le(frame, 60, 0);
}

pub fn encode_frame(input: &FrameInput) -> Result<Vec<u8>, ExportError> {
    let status = input.status;
    let last = input.last || status != FrameStatus::Ok;
    if status != FrameStatus::Ok {
        let info = input
            .error
            .as_ref()
            .ok_or(ExportError::MissingErrorInfo)?;
        let payload = error_payload(info).into_bytes();
        let total = HEADER_BYTES + payload.len();
        if let Some(max_bytes) = input.max_bytes {
            if total > max_bytes {
                return Err(ExportError::MaxBytesExceeded {
                    frame_bytes: total,
                    max_bytes,
                });
            }
        }
        let mut frame = vec![0u8; total];
        write_header(
            &mut frame,
            status.code(),
            last,
            input.sequence,
            input.row_offset,
            0,
            0,
            0,
            HEADER_BYTES as u32,
            payload.len() as u32,
            0,
            0,
            0,
        );
        frame[HEADER_BYTES..].copy_from_slice(&payload);
        return Ok(frame);
    }

    let row_count = input.row_count();
    let column_count = input.columns.len();
    if column_count > u32::MAX as usize || row_count > u32::MAX as usize {
        return Err(ExportError::InvalidInput("行/列数超过 u32".into()));
    }
    for column in &input.columns {
        if column.row_count() != row_count {
            return Err(ExportError::RowCountMismatch {
                column: column.name.clone(),
                expected: row_count,
                actual: column.row_count(),
            });
        }
    }
    let schema_hash = schema_hash(&input.columns)?;
    let side_table = encode_side_table(&input.side_records, column_count, row_count)?;

    let mut encoded_columns = Vec::with_capacity(column_count);
    for column in &input.columns {
        encoded_columns.push(encode_column(column, row_count)?);
    }

    let dir_start = HEADER_BYTES;
    let dir_end = dir_start + column_count * COLUMN_ENTRY_BYTES;
    let data_start = align8(dir_end);
    let mut cursor = data_start;
    let mut layouts: Vec<ColumnLayout> = Vec::with_capacity(column_count);
    for encoded in encoded_columns {
        let validity = if let Some(bytes) = &encoded.validity {
            if bytes.is_empty() {
                BufferLayout::default()
            } else {
                let layout = BufferLayout {
                    offset: cursor as u32,
                    bytes: bytes.len() as u32,
                };
                cursor = align8(cursor + bytes.len());
                layout
            }
        } else {
            BufferLayout::default()
        };
        let mut buffers = [BufferLayout::default(); 8];
        for (index, chunk) in encoded.buffers.iter().enumerate() {
            if chunk.is_empty() {
                continue;
            }
            buffers[index] = BufferLayout {
                offset: cursor as u32,
                bytes: chunk.len() as u32,
            };
            cursor = align8(cursor + chunk.len());
        }
        layouts.push(ColumnLayout {
            encoded,
            validity,
            buffers,
        });
    }
    let data_end = cursor;

    let (side_offset, side_bytes) = match &side_table {
        Some(table) => (align8(data_end), table.bytes.len()),
        None => (0, 0),
    };
    let frame_bytes = if side_offset > 0 {
        side_offset + side_bytes
    } else {
        data_end
    };
    if let Some(max_bytes) = input.max_bytes {
        if frame_bytes > max_bytes {
            return Err(ExportError::MaxBytesExceeded {
                frame_bytes,
                max_bytes,
            });
        }
    }

    let mut frame = vec![0u8; frame_bytes];
    write_header(
        &mut frame,
        STATUS_OK,
        last,
        input.sequence,
        input.row_offset,
        row_count as u32,
        column_count as u32,
        dir_start as u32,
        data_start as u32,
        (data_end - data_start) as u32,
        side_offset as u32,
        side_bytes as u32,
        schema_hash,
    );

    for (index, layout) in layouts.iter().enumerate() {
        let base = dir_start + index * COLUMN_ENTRY_BYTES;
        write_u32_le(&mut frame, base, index as u32);
        frame[base + 4] = layout.encoded.type_code;
        frame[base + 5] = layout.encoded.flags;
        // base+6..8 reserved = 0
        write_u32_le(&mut frame, base + 8, row_count as u32);
        // base+12..16 reserved2 = 0
        write_u32_le(&mut frame, base + 16, layout.validity.offset);
        write_u32_le(&mut frame, base + 20, layout.validity.bytes);
        for k in 0..8 {
            write_u32_le(&mut frame, base + 24 + k * 4, layout.buffers[k].offset);
            write_u32_le(&mut frame, base + 56 + k * 4, layout.buffers[k].bytes);
        }
        // base+88..96 reserved3 = 0
        if let Some(bytes) = &layout.encoded.validity {
            if !bytes.is_empty() {
                let offset = layout.validity.offset as usize;
                frame[offset..offset + bytes.len()].copy_from_slice(bytes);
            }
        }
        for (k, chunk) in layout.encoded.buffers.iter().enumerate() {
            if chunk.is_empty() {
                continue;
            }
            let offset = layout.buffers[k].offset as usize;
            frame[offset..offset + chunk.len()].copy_from_slice(chunk);
        }
    }
    if let Some(table) = side_table {
        let offset = side_offset;
        frame[offset..offset + table.bytes.len()].copy_from_slice(&table.bytes);
    }
    // 保持常量被引用（SIDE_HEADER_BYTES/SIDE_RECORD_BYTES 在 side_table 内使用）。
    let _ = (SIDE_HEADER_BYTES, SIDE_RECORD_BYTES, STATUS_OK, STATUS_ERROR, STATUS_CANCELLED);
    Ok(frame)
}
