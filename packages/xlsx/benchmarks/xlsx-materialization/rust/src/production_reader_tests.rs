use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use xrb1::encoder::{encode_frame, FrameInput};
use xrb1::relation::{
    build_relation_input, RelationColumnType, RelationOptions, RelationWindow, SourceCell,
    SourceValue,
};

use crate::direct_reader::{
    encode_direct_frame, load_window_direct_frame_profiled, load_window_frame,
};
use crate::{
    chunks, CellRecord, CellValue, ChunkData, RichRun, SidecarError,
};

static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(label: &str) -> Self {
        let id = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "xlsx-direct-reader-{label}-{}-{id}",
            std::process::id()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn cell(
    row: usize,
    column: usize,
    value: Option<CellValue>,
    formula: Option<&str>,
    array_ref: Option<&str>,
    style_index: Option<usize>,
    rich: Option<Vec<RichRun>>,
) -> CellRecord {
    CellRecord {
        row,
        column,
        value,
        formula: formula.map(str::to_string),
        array_ref: array_ref.map(str::to_string),
        style_index,
        rich,
    }
}

fn rich_runs(marker: &str) -> Vec<RichRun> {
    vec![
        RichRun {
            text: marker.to_string(),
            bold: true,
            italic: false,
            underline: false,
            underline_style: None,
            strikethrough: false,
            color: Some("FF0000".to_string()),
            size: Some(11.0),
            family: Some("Calibri".to_string()),
            vert_align: None,
        },
        RichRun {
            text: "第二段".to_string(),
            bold: false,
            italic: true,
            underline: true,
            underline_style: Some("double".to_string()),
            strikethrough: false,
            color: None,
            size: Some(10.0),
            family: None,
            vert_align: Some("superscript".to_string()),
        },
    ]
}

fn write_chunk(path: &Path, cells: Vec<CellRecord>) {
    let chunk = ChunkData {
        cells,
        rows: Vec::new(),
    };
    chunks::write_chunk(path, &chunk, |_| Ok(())).expect("write chunk");
}

fn to_source_cell(cell: CellRecord) -> SourceCell {
    let value = match cell.value {
        Some(CellValue::String(text)) => Some(SourceValue::String(text)),
        Some(CellValue::Number(number)) => Some(SourceValue::Number(number)),
        Some(CellValue::Boolean(flag)) => Some(SourceValue::Bool(flag)),
        None => None,
    };
    SourceCell {
        row: cell.row,
        column: cell.column,
        value,
        formula: cell.formula,
        style_index: cell.style_index,
    }
}

fn c0_frame(
    chunk_paths: &[PathBuf],
    window: &RelationWindow,
) -> Result<FrameInput, SidecarError> {
    let min_column = *window.columns.first().expect("columns");
    let max_column = *window.columns.last().expect("columns");
    let row_end = window.row_start + window.row_count;
    let mut cells = Vec::new();
    for path in chunk_paths {
        let chunk = chunks::read_chunk(path, min_column as usize..=max_column as usize, false)?;
        for cell in chunk.cells {
            if cell.row < window.row_start || cell.row >= row_end {
                continue;
            }
            cells.push(to_source_cell(cell));
        }
    }
    build_relation_input(window, &cells).map_err(|error| SidecarError::Io(error.to_string()))
}

fn direct_frame(
    chunk_paths: &[PathBuf],
    window: &RelationWindow,
) -> Result<FrameInput, SidecarError> {
    load_window_frame(chunk_paths, window)
}

fn assert_parity(chunk_paths: &[PathBuf], window: &RelationWindow, label: &str) {
    let c0 = c0_frame(chunk_paths, window).unwrap_or_else(|e| panic!("{label}: C0 error {e}"));
    let direct =
        direct_frame(chunk_paths, window).unwrap_or_else(|e| panic!("{label}: direct error {e}"));
    let c0_bytes = encode_frame(&c0).expect("encode c0");
    let direct_bytes = encode_frame(&direct).expect("encode direct");
    assert_eq!(c0_bytes, direct_bytes, "{label}: encoded XRB1 bytes differ");
}

fn build_fixture(dir: &Path) -> Vec<PathBuf> {
    let chunk0 = dir.join("sheet-0-chunk-0.bin");
    let chunk1 = dir.join("sheet-0-chunk-1.bin");
    let mut cells0 = vec![
        // rows outside the cross-chunk window (still must be decoded/validated)
        cell(0, 0, Some(CellValue::Number(100.0)), None, None, None, None),
        cell(
            0,
            1,
            Some(CellValue::String("unselected-a".to_string())),
            Some("=A0+1"),
            Some("A0:B1"),
            Some(3),
            Some(rich_runs("rich-marker-early")),
        ),
        cell(5, 2, Some(CellValue::Number(5.0)), None, None, None, None),
        // cross-chunk window rows 254..255 in chunk0
        cell(
            254,
            0,
            Some(CellValue::Number(1.5)),
            None,
            None,
            Some(4),
            None,
        ),
        cell(
            254,
            1,
            Some(CellValue::String("unselected-b".to_string())),
            None,
            None,
            None,
            Some(rich_runs("rich-marker-254")),
        ),
        cell(254, 2, Some(CellValue::Number(42.0)), None, None, None, None),
        cell(
            254,
            4,
            Some(CellValue::String(String::new())),
            None,
            None,
            None,
            None,
        ),
        cell(254, 5, Some(CellValue::Number(12.25)), None, None, None, None),
        cell(254, 6, Some(CellValue::Boolean(true)), None, None, None, None),
        cell(254, 7, Some(CellValue::Number(1.0)), None, None, None, None),
        // row 255: nulls / sparse / styled / mixed
        cell(
            255,
            0,
            Some(CellValue::String("#N/A".to_string())),
            None,
            None,
            None,
            None,
        ),
        cell(
            255,
            3,
            Some(CellValue::String("unselected-c".to_string())),
            Some("=B255"),
            None,
            Some(9),
            Some(rich_runs("rich-marker-255")),
        ),
        cell(
            255,
            4,
            Some(CellValue::String("中文😀".to_string())),
            None,
            None,
            None,
            None,
        ),
        cell(
            255,
            5,
            Some(CellValue::String("#DIV/0!".to_string())),
            None,
            None,
            None,
            None,
        ),
        cell(255, 6, Some(CellValue::Boolean(false)), None, None, None, None),
        // extra rows in chunk0 after window? none needed; keep per-column sorted below
    ];
    cells0.sort_by_key(|item| (item.row, item.column));
    write_chunk(&chunk0, cells0);

    let mut cells1 = vec![
        // window rows 256..257
        cell(
            256,
            0,
            Some(CellValue::Number(3.25)),
            None,
            None,
            None,
            None,
        ),
        cell(
            256,
            2,
            Some(CellValue::Number(3.0)),
            Some("=SUM(A1:A3)"),
            Some("C256:C257"),
            Some(7),
            None,
        ),
        cell(
            256,
            4,
            Some(CellValue::String("#DIV/0!".to_string())),
            None,
            None,
            None,
            None,
        ),
        cell(
            256,
            5,
            Some(CellValue::Boolean(true)),
            None,
            None,
            None,
            None,
        ),
        cell(256, 6, Some(CellValue::Boolean(true)), None, None, None, None),
        cell(
            256,
            7,
            Some(CellValue::String("null-typed".to_string())),
            None,
            None,
            None,
            None,
        ),
        cell(
            257,
            0,
            Some(CellValue::Number(4.5)),
            Some("=A1*2"),
            None,
            Some(0),
            None,
        ),
        cell(
            257,
            2,
            Some(CellValue::Boolean(true)),
            None,
            None,
            None,
            None,
        ),
        cell(
            257,
            4,
            Some(CellValue::String("x".repeat(512))),
            Some(""),
            None,
            Some(1),
            None,
        ),
        cell(
            257,
            5,
            Some(CellValue::String("mixed-文字😀".to_string())),
            None,
            None,
            None,
            None,
        ),
        // rows outside window
        cell(
            258,
            2,
            Some(CellValue::Number(9007199254740991.0)),
            None,
            None,
            None,
            None,
        ),
        cell(
            258,
            4,
            Some(CellValue::String("line\n\ttab😀".to_string())),
            None,
            None,
            None,
            None,
        ),
        cell(
            259,
            2,
            Some(CellValue::Number(1.5)),
            None,
            None,
            None,
            None,
        ),
        cell(
            259,
            5,
            Some(CellValue::Number(0.0)),
            Some("=1+1"),
            None,
            None,
            None,
        ),
    ];
    cells1.sort_by_key(|item| (item.row, item.column));
    write_chunk(&chunk1, cells1);
    vec![chunk0, chunk1]
}

fn fixture_window(options: RelationOptions, row_start: usize, row_count: usize) -> RelationWindow {
    RelationWindow {
        row_start,
        row_count,
        columns: vec![0, 2, 4, 5, 6, 7],
        column_types: vec![
            RelationColumnType::Float64,
            RelationColumnType::Int64,
            RelationColumnType::Utf8,
            RelationColumnType::Mixed,
            RelationColumnType::Bool,
            RelationColumnType::Null,
        ],
        options,
    }
}

#[test]
fn production_direct_reader_matches_c0_on_boundary_fixtures() {
    let dir = TempDir::new("parity");
    let paths = build_fixture(dir.path());

    let option_matrix = [
        RelationOptions::default(),
        RelationOptions {
            include_formula: true,
            include_cached_value: true,
            preserve_errors: true,
            include_style_index: true,
        },
        RelationOptions {
            include_formula: true,
            include_cached_value: false,
            preserve_errors: false,
            include_style_index: true,
        },
        RelationOptions {
            include_formula: false,
            include_cached_value: false,
            preserve_errors: true,
            include_style_index: false,
        },
    ];
    for (index, options) in option_matrix.into_iter().enumerate() {
        // 跨 chunk 的非对齐窗口
        let window = fixture_window(options.clone(), 254, 4);
        assert_parity(&paths, &window, &format!("option-{index}-cross-chunk"));
        // 窗口外有大量数据，覆盖稀疏列 / 空串 / Unicode / 错误 / 公式 / style
        let early = fixture_window(options.clone(), 0, 8);
        assert_parity(&paths, &early, &format!("option-{index}-early"));
        // 单列选区：只选 Mixed，验证未选中中间列仍被校验/跳过
        let mixed_only = RelationWindow {
            row_start: 254,
            row_count: 4,
            columns: vec![5],
            column_types: vec![RelationColumnType::Mixed],
            options: options.clone(),
        };
        assert_parity(&paths, &mixed_only, &format!("option-{index}-mixed-only"));
        // 空窗口（row_count=0）
        let empty = fixture_window(options, 0, 0);
        assert_parity(&paths, &empty, &format!("option-{index}-empty"));
    }
}


#[test]
fn production_direct_reader_c2b_encoder_matches_xrb1_bytes() {
    let dir = TempDir::new("c2b");
    let paths = build_fixture(dir.path());
    let option_matrix = [
        RelationOptions::default(),
        RelationOptions {
            include_formula: true,
            include_cached_value: true,
            preserve_errors: true,
            include_style_index: true,
        },
        RelationOptions {
            include_formula: true,
            include_cached_value: false,
            preserve_errors: false,
            include_style_index: true,
        },
    ];
    for (index, options) in option_matrix.into_iter().enumerate() {
        let windows = [
            fixture_window(options.clone(), 254, 4),
            fixture_window(options.clone(), 0, 8),
            RelationWindow {
                row_start: 254,
                row_count: 4,
                columns: vec![5],
                column_types: vec![RelationColumnType::Mixed],
                options: options.clone(),
            },
            fixture_window(options, 0, 0),
        ];
        for (window_index, window) in windows.iter().enumerate() {
            let (loaded, _) = load_window_direct_frame_profiled(&paths, window)
                .expect("load direct frame");
            let crate::direct_reader::DirectWindowFrame::Direct(frame) = loaded else {
                panic!("order fixture should take fast direct path");
            };
            let total_rows = 300usize;
            let row_offset = 77usize;
            let sequence = 3u32;
            let direct_bytes = encode_direct_frame(
                &frame,
                sequence,
                row_offset,
                total_rows,
                Some(1024 * 1024),
            )
            .expect("encode direct frame");
            let mut input = frame.into_frame_input().expect("into_frame_input");
            input.sequence = sequence;
            input.row_offset = row_offset as u32;
            input.last = row_offset.saturating_add(input.row_count()) >= total_rows;
            input.max_bytes = Some(1024 * 1024);
            let expected = encode_frame(&input).expect("encode reference frame");
            assert_eq!(
                direct_bytes, expected,
                "C2b bytes differ: option-{index}-window-{window_index}"
            );
        }
    }
}

#[test]
fn production_direct_reader_rejects_corruption_c0_rejects() {
    let dir = TempDir::new("corrupt");
    let valid = dir.path().join("valid.bin");
    let mut cells = vec![
        cell(
            0,
            0,
            Some(CellValue::String("selected".to_string())),
            None,
            None,
            None,
            None,
        ),
        cell(0, 1, Some(CellValue::Number(1.0)), None, None, None, None),
        cell(
            0,
            2,
            Some(CellValue::String("selected-2".to_string())),
            None,
            None,
            None,
            None,
        ),
        // row 5 is outside the requested window (rows 0..2)
        cell(
            5,
            0,
            Some(CellValue::String("outside-value".to_string())),
            Some("=OUTSIDE_FORMULA"),
            Some("A5:B6"),
            Some(8),
            Some(rich_runs("OUTSIDE_RICH_MARKER")),
        ),
        cell(
            5,
            1,
            Some(CellValue::String("unselected-middle".to_string())),
            Some("=UNSELECTED_FORMULA"),
            Some("MID_ARRAY_REF"),
            Some(6),
            Some(rich_runs("UNSELECTED_RICH_MARKER")),
        ),
    ];
    cells.sort_by_key(|item| (item.row, item.column));
    write_chunk(&valid, cells);
    let window = RelationWindow {
        row_start: 0,
        row_count: 2,
        columns: vec![0, 2],
        column_types: vec![RelationColumnType::Utf8, RelationColumnType::Utf8],
        options: RelationOptions::default(),
    };
    let base = fs::read(&valid).expect("read valid chunk");
    let paths_for = |bytes: &[u8], name: &str| -> PathBuf {
        let path = dir.path().join(name);
        fs::write(&path, bytes).expect("write corrupt chunk");
        path
    };
    let assert_rejected = |bytes: &[u8], name: &str, label: &str| {
        let path = paths_for(bytes, name);
        let paths = vec![path];
        let c0 = c0_frame(&paths, &window);
        assert!(
            matches!(c0, Err(SidecarError::Io(_))),
            "{label}: C0 should reject as Io, got {:?}",
            c0.err().map(|e| e.to_string())
        );
        let direct = direct_frame(&paths, &window);
        assert!(
            matches!(direct, Err(SidecarError::Io(_))),
            "{label}: direct should reject as Io, got {:?}",
            direct.err().map(|e| e.to_string())
        );
    };

    // 1) 窗口外 value UTF-8 非法
    let mut bytes = base.clone();
    let pos = find_bytes(&bytes, b"outside-value").expect("value marker");
    bytes[pos] = 0xff;
    assert_rejected(&bytes, "bad-value-utf8.bin", "outside value UTF-8");

    // 2) 窗口外 formula UTF-8 非法
    let mut bytes = base.clone();
    let pos = find_bytes(&bytes, b"=OUTSIDE_FORMULA").expect("formula marker");
    bytes[pos] = 0xff;
    assert_rejected(&bytes, "bad-formula-utf8.bin", "outside formula UTF-8");

    // 3) 窗口外 array_ref UTF-8 非法
    let mut bytes = base.clone();
    let pos = find_bytes(&bytes, b"A5:B6").expect("array marker");
    bytes[pos] = 0xff;
    assert_rejected(&bytes, "bad-array-utf8.bin", "outside array_ref UTF-8");

    // 4) 窗口外 rich JSON 非法
    let mut bytes = base.clone();
    let pos = find_bytes(&bytes, b"OUTSIDE_RICH_MARKER").expect("rich marker");
    bytes[pos] = b'\"';
    assert_rejected(&bytes, "bad-rich-json.bin", "outside rich JSON");

    // 5) 未选中中间列 value/formula/rich 损坏也必须被检测
    let mut bytes = base.clone();
    let pos = find_bytes(&bytes, b"unselected-middle").expect("middle marker");
    bytes[pos] = 0xff;
    assert_rejected(&bytes, "bad-middle-utf8.bin", "unselected middle UTF-8");
    let mut bytes = base.clone();
    let pos = find_bytes(&bytes, b"=UNSELECTED_FORMULA").expect("middle formula marker");
    bytes[pos] = 0xff;
    assert_rejected(&bytes, "bad-middle-formula.bin", "unselected middle formula");
    let mut bytes = base.clone();
    let pos = find_bytes(&bytes, b"UNSELECTED_RICH_MARKER").expect("middle rich marker");
    bytes[pos] = b'\"';
    assert_rejected(&bytes, "bad-middle-rich.bin", "unselected middle rich");

    // 6) trailing bytes
    let mut bytes = base.clone();
    bytes.push(0x7f);
    assert_rejected(&bytes, "trailing.bin", "trailing bytes");

    // 7) truncated payload
    let mut bytes = base.clone();
    bytes.truncate(bytes.len() - 3);
    let path = paths_for(&bytes, "truncated.bin");
    let paths = vec![path];
    assert!(matches!(c0_frame(&paths, &window), Err(SidecarError::Io(_))));
    assert!(matches!(direct_frame(&paths, &window), Err(SidecarError::Io(_))));

    // 8) invalid directory offset (start < rows_len)
    let mut bytes = base.clone();
    let rows_len = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    let bad_offset = 0u32.max(rows_len.saturating_sub(1));
    bytes[20..24].copy_from_slice(&bad_offset.to_le_bytes());
    assert_rejected(&bytes, "bad-offset.bin", "directory offset below rows");

    // 9) directory column order invalid (stricter direct; still Io)
    let mut bytes = base.clone();
    let first_col = u32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    bytes[24..28].copy_from_slice(&first_col.to_le_bytes());
    let path = dir.path().join("bad-dir-order.bin");
    fs::write(&path, &bytes).expect("write bad dir order");
    let result = direct_frame(&[path], &window);
    assert!(matches!(result, Err(SidecarError::Io(_))));
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn raw_chunk(columns: &[(u32, u32)], rows: &[u8], payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"XCH2");
    out.extend_from_slice(&(columns.len() as u32).to_le_bytes());
    out.extend_from_slice(&(rows.len() as u32).to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    for (column, offset) in columns {
        out.extend_from_slice(&column.to_le_bytes());
        out.extend_from_slice(&offset.to_le_bytes());
    }
    out.extend_from_slice(rows);
    out.extend_from_slice(payload);
    out
}

#[test]
fn production_direct_reader_rejects_unsafe_low_level_layouts() {
    let dir = TempDir::new("low-level");
    let window = RelationWindow {
        row_start: 0,
        row_count: 2,
        columns: vec![0],
        column_types: vec![RelationColumnType::Utf8],
        options: RelationOptions::default(),
    };

    // decreasing directory offsets: checked, no underflow panic
    let window_two = RelationWindow {
        row_start: 0,
        row_count: 1,
        columns: vec![0, 1],
        column_types: vec![RelationColumnType::Null, RelationColumnType::Null],
        options: RelationOptions::default(),
    };
    let rows = b"[]";
    let mut payload = Vec::new();
    payload.extend_from_slice(rows);
    payload.extend_from_slice(&1u32.to_le_bytes());
    payload.extend_from_slice(&0u32.to_le_bytes());
    payload.push(0);
    payload.extend_from_slice(&0u32.to_le_bytes());
    payload.extend_from_slice(&0u32.to_le_bytes());
    payload.push(0);
    let bytes = raw_chunk(
        &[(0, rows.len() as u32 + 10), (1, rows.len() as u32)],
        rows,
        &payload,
    );
    let path = dir.path().join("decreasing-offsets.bin");
    fs::write(&path, &bytes).expect("write decreasing offsets");
    let result = direct_frame(&[path.clone()], &window_two);
    assert!(
        matches!(result, Err(SidecarError::Io(_))),
        "decreasing offsets should be Io: {:?}",
        result.err().map(|e| e.to_string())
    );
    // Phase 2 rollback hardening：C0 read_chunk 对同样的畸形 offset 必须结构化拒绝、不 panic。
    let c0 = chunks::read_chunk(&path, 0..=1, false);
    assert!(
        matches!(c0, Err(SidecarError::Io(_))),
        "C0 read_chunk should reject malformed offsets: {:?}",
        c0.err().map(|e| e.to_string())
    );

    // truncated header / directory
    for (name, bytes) in [
        ("short-header.bin", b"XCH".to_vec()),
        ("short-dir.bin", b"XCH2\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00".to_vec()),
    ] {
        let path = dir.path().join(name);
        fs::write(&path, &bytes).expect("write truncated");
        let result = direct_frame(&[path], &window);
        assert!(matches!(result, Err(SidecarError::Io(_))));
    }

    // column range entirely below/above selected column: C0 skips directory entries;
    // direct must also skip (not validate payload outside min..=max).
    let outside_window = RelationWindow {
        row_start: 0,
        row_count: 1,
        columns: vec![4],
        column_types: vec![RelationColumnType::Utf8],
        options: RelationOptions::default(),
    };
    let rows = b"[]";
    let bytes = raw_chunk(&[(5, rows.len() as u32)], rows, b"\xff");
    let path = dir.path().join("outside-selected-range.bin");
    fs::write(&path, &bytes).expect("write outside-range chunk");
    assert_parity(&[path], &outside_window, "outside-selected-range");

    // wrong magic / invalid request
    let path = dir.path().join("bad-magic.bin");
    let mut bytes = raw_chunk(&[], b"", b"");
    bytes[0] = b'Y';
    fs::write(&path, &bytes).expect("write bad magic");
    assert!(matches!(direct_frame(&[path], &window), Err(SidecarError::Io(_))));
    let invalid = RelationWindow {
        row_start: 0,
        row_count: 1,
        columns: vec![],
        column_types: vec![],
        options: RelationOptions::default(),
    };
    assert!(matches!(load_window_frame(&[], &invalid), Err(SidecarError::InvalidRequest(_))));
}


struct Lcg(u64);

impl Lcg {
    fn next(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        self.0
    }

    fn bool(&mut self) -> bool {
        (self.next() & 1) == 1
    }

    fn below(&mut self, bound: usize) -> usize {
        (self.next() as usize) % bound
    }
}

fn random_value(rng: &mut Lcg, column: usize, row: usize) -> Option<CellValue> {
    match rng.below(10) {
        0 => None,
        1 | 2 => Some(CellValue::Number(rng.below(1000) as f64 / 4.0)),
        3 => Some(CellValue::Number((row + column) as f64)),
        4 => Some(CellValue::Boolean(rng.bool())),
        5 => Some(CellValue::String(String::new())),
        6 => Some(CellValue::String(format!("文本😀-{row}-{column}"))),
        7 => Some(CellValue::String(
            ["#N/A", "#DIV/0!", "#VALUE!", "#REF!"][rng.below(4)].to_string(),
        )),
        8 => Some(CellValue::String("x".repeat(17 + rng.below(40)))),
        _ => Some(CellValue::String(format!("s-{}", rng.below(100)))),
    }
}

fn random_cells(rng: &mut Lcg, start_row: usize, end_row: usize) -> Vec<CellRecord> {
    let mut cells = Vec::new();
    for row in start_row..end_row {
        for column in 0..8 {
            if !rng.bool() {
                continue;
            }
            let value = random_value(rng, column, row);
            let formula = match rng.below(7) {
                0 => Some("".to_string()),
                1 | 2 => Some(format!("=SUM(A{}:B{})", row + 1, row + 2)),
                _ => None,
            };
            let array_ref = if rng.below(9) == 0 {
                Some(format!("A{}:B{}", row + 1, row + 2))
            } else {
                None
            };
            let style_index = if rng.below(5) == 0 {
                Some(rng.below(20))
            } else {
                None
            };
            let rich = if rng.below(11) == 0 {
                Some(rich_runs(&format!("随机富文本-{row}-{column}")))
            } else {
                None
            };
            cells.push(CellRecord {
                row,
                column,
                value,
                formula,
                array_ref,
                style_index,
                rich,
            });
        }
    }
    cells
}

#[test]
fn production_direct_reader_matches_c0_on_randomized_fixtures() {
    let dir = TempDir::new("random-parity");
    let chunk0 = dir.path().join("random-0.bin");
    let chunk1 = dir.path().join("random-1.bin");
    let mut rng = Lcg(0x9e3779b97f4a7c15);
    let selector_sets: [Vec<u32>; 3] = [
        vec![0, 2, 4, 5, 6, 7],
        vec![1, 3, 5],
        vec![0, 1, 2, 3, 4, 5, 6, 7],
    ];
    let type_for = |column: u32| match column {
        0 | 6 => RelationColumnType::Float64,
        1 => RelationColumnType::Int64,
        2 | 4 => RelationColumnType::Utf8,
        3 => RelationColumnType::Mixed,
        5 => RelationColumnType::Bool,
        _ => RelationColumnType::Null,
    };
    for iteration in 0..10 {
        let cells0 = random_cells(&mut rng, 0, 256);
        let cells1 = random_cells(&mut rng, 256, 320);
        write_chunk(&chunk0, cells0);
        write_chunk(&chunk1, cells1);
        for (selector_index, columns) in selector_sets.iter().enumerate() {
            let options = RelationOptions {
                include_formula: rng.bool(),
                include_cached_value: rng.bool(),
                preserve_errors: rng.bool(),
                include_style_index: rng.bool(),
            };
            let window = RelationWindow {
                row_start: 230,
                row_count: 60,
                columns: columns.clone(),
                column_types: columns.iter().map(|column| type_for(*column)).collect(),
                options,
            };
            assert_parity(
                &[chunk0.clone(), chunk1.clone()],
                &window,
                &format!("random-{iteration}-selector-{selector_index}"),
            );
        }
    }
}


#[test]
fn production_direct_reader_never_misses_c0_corruption_mutations() {
    let dir = TempDir::new("mutation");
    let base_path = dir.path().join("base.bin");
    let mut cells = Vec::new();
    for row in 0..8 {
        let value = match row % 4 {
            0 => Some(CellValue::Number(row as f64 + 0.5)),
            1 => Some(CellValue::String(format!("文本😀-{row}"))),
            2 => Some(CellValue::Boolean(row % 2 == 0)),
            _ => Some(CellValue::String("#N/A".to_string())),
        };
        cells.push(CellRecord {
            row,
            column: 0,
            value,
            formula: Some(format!("=A{row}+1")),
            array_ref: Some(format!("A{row}:B{row}")),
            style_index: Some(row),
            rich: if row % 3 == 0 {
                Some(rich_runs(&format!("R{row}")))
            } else {
                None
            },
        });
        cells.push(CellRecord {
            row,
            column: 1,
            value: Some(CellValue::String(format!("middle-{row}"))),
            formula: None,
            array_ref: None,
            style_index: None,
            rich: None,
        });
        cells.push(CellRecord {
            row,
            column: 2,
            value: Some(CellValue::Number((row * 10) as f64)),
            formula: None,
            array_ref: None,
            style_index: None,
            rich: None,
        });
    }
    write_chunk(&base_path, cells);
    let base = fs::read(&base_path).expect("read base");
    let window = RelationWindow {
        row_start: 0,
        row_count: 4,
        columns: vec![0, 2],
        column_types: vec![RelationColumnType::Mixed, RelationColumnType::Float64],
        options: RelationOptions {
            include_formula: true,
            include_cached_value: true,
            preserve_errors: true,
            include_style_index: true,
        },
    };
    let mut rng = Lcg(0x1234_5678_9abc_def0);
    let mut c0_errors = 0usize;
    let mut stricter = 0usize;
    for iteration in 0..1500usize {
        let mut bytes = base.clone();
        let mode = rng.below(5);
        match mode {
            0 => {
                let index = rng.below(bytes.len());
                bytes[index] ^= 1 << rng.below(8);
            }
            1 => {
                let index = rng.below(bytes.len());
                bytes[index] = rng.below(256) as u8;
            }
            2 => {
                let new_len = rng.below(bytes.len());
                bytes.truncate(new_len);
            }
            3 => {
                let index = rng.below(bytes.len());
                bytes.insert(index, rng.below(256) as u8);
            }
            _ => {
                let index = rng.below(bytes.len());
                bytes.remove(index);
            }
        }
        let path = dir.path().join(format!("mut-{iteration}.bin"));
        fs::write(&path, &bytes).expect("write mutation");
        let paths = vec![path];
        let c0 = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c0_frame(&paths, &window)
        }));
        let direct = direct_frame(&paths, &window);
        match c0 {
            Ok(Err(SidecarError::Io(_))) => {
                c0_errors += 1;
                assert!(
                    matches!(direct, Err(SidecarError::Io(_))),
                    "iteration {iteration}: C0 rejected but direct accepted: {:?}",
                    direct.as_ref().err().map(|e| e.to_string())
                );
            }
            Ok(Ok(_)) => {
                if matches!(direct, Err(SidecarError::Io(_))) {
                    stricter += 1;
                }
            }
            Ok(Err(other)) => {
                panic!("unexpected C0 error category: {}", other);
            }
            Err(_) => {
                // C0 自身在 malformed directory offset 上可能 panic；Direct 必须结构化拒绝。
                assert!(
                    matches!(direct, Err(SidecarError::Io(_))),
                    "iteration {iteration}: C0 panicked but direct did not reject as Io"
                );
            }
        }
    }
    assert!(c0_errors > 0, "mutation test should hit C0 errors");
    assert!(
        stricter < 1500,
        "mutation test should not reject every valid mutation"
    );
}


#[test]
fn production_direct_reader_compat_matches_c0_for_unsorted_and_duplicate_rows() {
    let dir = TempDir::new("order-compat");
    let chunk = dir.path().join("order-0.bin");
    let mut cells = vec![
        // out-of-order rows, out-of-order columns within a row, formulas, errors, duplicates
        cell(
            5,
            1,
            Some(CellValue::Number(20.0)),
            None,
            None,
            Some(5),
            None,
        ),
        cell(
            5,
            0,
            Some(CellValue::String("A5".to_string())),
            Some("=1+4"),
            None,
            Some(1),
            None,
        ),
        cell(2, 0, Some(CellValue::Number(4.0)), None, None, None, None),
        cell(
            2,
            1,
            Some(CellValue::String("B2".to_string())),
            Some("=1+1"),
            None,
            None,
            None,
        ),
        cell(10, 0, Some(CellValue::String("#N/A".to_string())), None, None, None, None),
        cell(10, 1, Some(CellValue::Boolean(true)), None, None, None, None),
        // duplicate same (row,column): value then mismatch/null/error
        cell(1, 0, Some(CellValue::Number(10.0)), None, None, Some(2), None),
        cell(1, 0, Some(CellValue::String("#DIV/0!".to_string())), None, None, Some(3), None),
        cell(1, 1, Some(CellValue::String("first".to_string())), None, None, None, None),
        cell(1, 1, Some(CellValue::String("second".to_string())), None, None, None, None),
    ];
    cells.sort_by_key(|item| (item.row, item.column));
    // write in deliberately unsorted XML-like order per column (not sorted per column!)
    let uncell = |row: usize, col: usize| {
        cells
            .iter()
            .filter(|item| item.column == col && item.row == row)
            .cloned()
            .collect::<Vec<_>>()
    };
    let ordered_for_write = vec![
        uncell(5, 1).remove(0),
        uncell(5, 0).remove(0),
        uncell(2, 0).remove(0),
        uncell(2, 1).remove(0),
        uncell(10, 0).remove(0),
        uncell(10, 1).remove(0),
        uncell(1, 0).remove(0),
        uncell(1, 0).remove(0),
        uncell(1, 1).remove(0),
        uncell(1, 1).remove(0),
    ];
    // write_chunk groups by column preserving the order above: column 0 rows [4,1,9,0,0],
    // column 1 rows [4,1,9,0,0] => non-monotonic and duplicate.
    write_chunk(&chunk, ordered_for_write);
    let paths = vec![chunk.clone()];
    for options in [
        RelationOptions::default(),
        RelationOptions {
            include_formula: true,
            include_cached_value: true,
            preserve_errors: true,
            include_style_index: true,
        },
        RelationOptions {
            include_formula: true,
            include_cached_value: false,
            preserve_errors: false,
            include_style_index: true,
        },
    ] {
        let multi = RelationWindow {
            row_start: 0,
            row_count: 12,
            columns: vec![0, 1],
            column_types: vec![RelationColumnType::Mixed, RelationColumnType::Utf8],
            options: options.clone(),
        };
        assert_parity(&paths, &multi, "unsorted-duplicate-multi-column");
    }

    // single directory column (range_columns == 1): C0 does not sort; side order must match input order
    let single = dir.path().join("single-0.bin");
    let single_cells = vec![
        cell(
            5,
            0,
            Some(CellValue::String("late".to_string())),
            Some("=LATE"),
            None,
            Some(2),
            None,
        ),
        cell(2, 0, Some(CellValue::Number(2.0)), None, None, None, None),
        cell(
            10,
            0,
            Some(CellValue::String("#VALUE!".to_string())),
            Some("=ERR"),
            None,
            Some(7),
            None,
        ),
        cell(2, 0, Some(CellValue::String("second-2".to_string())), Some("=DUP"), None, None, None),
    ];
    write_chunk(&single, single_cells);
    let single_window = RelationWindow {
        row_start: 0,
        row_count: 12,
        columns: vec![0],
        column_types: vec![RelationColumnType::Mixed],
        options: RelationOptions {
            include_formula: true,
            include_cached_value: true,
            preserve_errors: true,
            include_style_index: true,
        },
    };
    assert_parity(&[single], &single_window, "unsorted-duplicate-single-column");

    // cross-chunk overlap/unsorted: chunk order is preserved by C0; compat must match.
    let cross0 = dir.path().join("cross-0.bin");
    let cross1 = dir.path().join("cross-1.bin");
    write_chunk(
        &cross0,
        vec![
            cell(4, 0, Some(CellValue::Number(4.0)), None, None, None, None),
            cell(1, 0, Some(CellValue::Number(1.0)), None, None, None, None),
        ],
    );
    write_chunk(
        &cross1,
        vec![
            cell(1, 0, Some(CellValue::Number(100.0)), None, None, None, None),
            cell(3, 0, Some(CellValue::String("x".to_string())), Some("=X"), None, Some(9), None),
        ],
    );
    let cross_window = RelationWindow {
        row_start: 0,
        row_count: 8,
        columns: vec![0],
        column_types: vec![RelationColumnType::Float64],
        options: RelationOptions {
            include_formula: true,
            include_cached_value: true,
            preserve_errors: true,
            include_style_index: true,
        },
    };
    assert_parity(&[cross0, cross1], &cross_window, "cross-chunk-unsorted-overlap");
}
