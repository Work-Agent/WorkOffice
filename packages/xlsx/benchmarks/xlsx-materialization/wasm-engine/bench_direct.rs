//! Benchmark-only WASM engine module: C0/C1/C2/C2a on real XLSX Engine chunks.
//!
//! Injected only by `build-wasm.mjs --bench-overlay`; never part of the
//! production wasm build or plugin distribution.

mod direct;
mod frame_builder;

use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use self::direct::load_window_direct;
use self::frame_builder::FrameBuilder;
use crate::xrb1::encoder::{encode_frame, FrameInput};
use crate::xrb1::relation::{
    build_relation_input, RelationColumnType, RelationOptions, RelationWindow, SourceCell,
    SourceValue,
};
use crate::{chunks, CellRecord, CellValue, WorkbookSessions, CHUNK_ROW_COUNT};

type BenchResult<T> = Result<T, (&'static str, String)>;

fn failure<T>(code: &'static str, message: impl Into<String>) -> BenchResult<T> {
    Err((code, message.into()))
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

fn round3(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

fn ns_ms(ns: u128) -> f64 {
    ns as f64 / 1_000_000.0
}

fn fnv1a64(mut hash: u64, bytes: &[u8]) -> u64 {
    for byte in bytes {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn parse_range(request: &Value) -> BenchResult<(usize, usize, usize, usize)> {
    let range = request
        .get("range")
        .and_then(Value::as_object)
        .ok_or(("bench.invalid-request", "缺少 range 对象".to_string()))?;
    let number = |key: &str| -> BenchResult<usize> {
        range
            .get(key)
            .and_then(Value::as_u64)
            .map(|value| value as usize)
            .ok_or(("bench.invalid-request", format!("range.{key} 非法")))
    };
    let start_row = number("startRow")?;
    let end_row = number("endRow")?;
    let start_column = number("startColumn")?;
    let end_column = number("endColumn")?;
    if start_row > end_row || start_column > end_column {
        return failure("bench.invalid-request", "range 起点不能大于终点");
    }
    Ok((start_row, end_row, start_column, end_column))
}

fn parse_options(request: &Value) -> RelationOptions {
    let options = request.get("options").and_then(Value::as_object);
    let get_bool = |key: &str, default: bool| -> bool {
        options
            .and_then(|map| map.get(key))
            .and_then(Value::as_bool)
            .unwrap_or(default)
    };
    RelationOptions {
        include_formula: get_bool("includeFormula", false),
        include_cached_value: get_bool("includeCachedValue", true),
        preserve_errors: get_bool("preserveErrors", true),
        include_style_index: get_bool("includeStyleIndex", false),
    }
}

fn parse_selection(
    request: &Value,
    start_column: usize,
    end_column: usize,
) -> BenchResult<(Vec<u32>, Vec<RelationColumnType>)> {
    let mut columns: Vec<u32> = match request.get("columns") {
        None | Some(Value::Null) => (start_column..=end_column)
            .map(|column| column as u32)
            .collect(),
        Some(Value::Array(items)) => {
            let mut selected = Vec::with_capacity(items.len());
            for item in items {
                let column = item
                    .as_u64()
                    .and_then(|value| u32::try_from(value).ok())
                    .ok_or(("bench.invalid-request", "columns 必须是列号数组".to_string()))?;
                selected.push(column);
            }
            selected
        }
        Some(_) => return failure("bench.invalid-request", "columns 必须是数组"),
    };
    if columns.is_empty() {
        return failure("bench.invalid-request", "columns 不能为空");
    }
    for pair in columns.windows(2) {
        if pair[0] >= pair[1] {
            return failure("bench.invalid-request", "columns 必须严格递增且不重复");
        }
    }
    let mut types = vec![RelationColumnType::Mixed; columns.len()];
    if let Some(items) = request.get("columnTypes") {
        let items = items
            .as_array()
            .ok_or(("bench.invalid-request", "columnTypes 必须是数组".to_string()))?;
        for item in items {
            let column = item
                .get("column")
                .and_then(Value::as_u64)
                .and_then(|value| u32::try_from(value).ok())
                .ok_or(("bench.invalid-request", "columnTypes.column 非法".to_string()))?;
            let type_name = item
                .get("type")
                .and_then(Value::as_str)
                .ok_or(("bench.invalid-request", "columnTypes.type 非法".to_string()))?;
            let kind = RelationColumnType::parse(type_name).ok_or((
                "bench.invalid-request",
                format!("未知列类型：{type_name}"),
            ))?;
            let position = columns.binary_search(&column).map_err(|_| {
                (
                    "bench.invalid-request",
                    format!("列类型提示列 {column} 未选中"),
                )
            })?;
            types[position] = kind;
        }
    }
    Ok((std::mem::take(&mut columns), types))
}

struct SheetChunks {
    sheet_index: usize,
    chunk_files: HashMap<usize, PathBuf>,
    index_wait_ms: f64,
}

fn prepare_sheet(
    sessions: &mut WorkbookSessions,
    session_id: &str,
    sheet_id: &str,
    _start_row: usize,
    end_row: usize,
    _start_column: usize,
    end_column: usize,
) -> BenchResult<SheetChunks> {
    let session = sessions
        .sessions
        .get_mut(session_id)
        .ok_or(("bench.session-lost", "Unknown workbook session.".to_string()))?;
    let sheet_index = session
        .sheets
        .iter()
        .position(|sheet| sheet.id == sheet_id)
        .ok_or(("bench.invalid-request", "Unknown worksheet.".to_string()))?;
    let sheet = &session.sheets[sheet_index];
    if end_row >= sheet.row_count || end_column >= sheet.column_count {
        return failure(
            "bench.invalid-request",
            format!(
                "range 超出工作表边界（sheet {}x{}）",
                sheet.row_count, sheet.column_count
            ),
        );
    }
    let t_index = Instant::now();
    session
        .ensure_parser(sheet_index)
        .map_err(|error| ("bench.index-failed", format!("索引失败：{error}")))?;
    let runtime = session.runtimes[sheet_index].clone();
    let (lock, condition) = &*runtime;
    let mut index = lock
        .lock()
        .map_err(|_| ("bench.session-lost", "Worksheet index lock was poisoned.".to_string()))?;
    if !index.complete && index.error.is_none() {
        let deadline = Instant::now() + Duration::from_secs(120);
        while !index.complete && index.error.is_none() && Instant::now() < deadline {
            let (guard, _) = condition
                .wait_timeout(index, Duration::from_millis(250))
                .map_err(|_| {
                    (
                        "bench.session-lost",
                        "Worksheet index wait failed.".to_string(),
                    )
                })?;
            index = guard;
        }
    }
    if let Some(error) = &index.error {
        return failure("bench.session-lost", format!("工作表索引失败：{error}"));
    }
    if !index.complete {
        return failure("bench.indexing-incomplete", "工作表索引尚未完成");
    }
    let chunk_files = index.chunk_files.clone();
    drop(index);
    Ok(SheetChunks {
        sheet_index,
        chunk_files,
        index_wait_ms: ns_ms(t_index.elapsed().as_nanos()),
    })
}

struct BenchPlan {
    start_row: usize,
    total_rows: usize,
    batch_rows: usize,
    columns: Vec<u32>,
    column_types: Vec<RelationColumnType>,
    options: RelationOptions,
    chunk_files: HashMap<usize, PathBuf>,
}

impl BenchPlan {
    fn frames(&self) -> usize {
        self.total_rows.div_ceil(self.batch_rows)
    }

    fn window(&self, frame_index: usize) -> (usize, usize, RelationWindow) {
        let offset = frame_index * self.batch_rows;
        let count = self.batch_rows.min(self.total_rows - offset);
        let start = self.start_row + offset;
        let window = RelationWindow {
            row_start: start,
            row_count: count,
            columns: self.columns.clone(),
            column_types: self.column_types.clone(),
            options: self.options.clone(),
        };
        (start, count, window)
    }

    fn paths_for_window(&self, start: usize, count: usize) -> Vec<PathBuf> {
        let first_chunk = start / CHUNK_ROW_COUNT;
        let last_chunk = (start + count - 1) / CHUNK_ROW_COUNT;
        (first_chunk..=last_chunk)
            .filter_map(|chunk| self.chunk_files.get(&chunk).cloned())
            .collect()
    }
}

struct Metrics {
    frames: usize,
    rows: usize,
    chunk_read_ns: u128,
    aos_convert_ns: u128,
    column_build_ns: u128,
    frame_convert_ns: u128,
    encode_ns: u128,
    file_io_ns: u128,
    scan_ns: u128,
    side_sort_ns: u128,
    encoded_bytes: u64,
    side_records: u64,
    hash: Option<u64>,
    complete_export: bool,
    frame_total_ns: u128,
    hash_ns: u128,
}

impl Metrics {
    fn new(complete_export: bool) -> Self {
        Self {
            frames: 0,
            rows: 0,
            chunk_read_ns: 0,
            aos_convert_ns: 0,
            column_build_ns: 0,
            frame_convert_ns: 0,
            encode_ns: 0,
            file_io_ns: 0,
            scan_ns: 0,
            side_sort_ns: 0,
            encoded_bytes: 0,
            side_records: 0,
            hash: if complete_export {
                Some(0xcbf29ce484222325)
            } else {
                None
            },
            complete_export,
            frame_total_ns: 0,
            hash_ns: 0,
        }
    }

    fn update_hash(&mut self, bytes: &[u8]) {
        if let Some(hash) = self.hash {
            self.hash = Some(fnv1a64(hash, bytes));
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum C0Mode {
    Full,
    RelationOnly,
    LoadOnly,
}

fn run_c0_with_mode(plan: &BenchPlan, mode: C0Mode, debug: bool) -> BenchResult<Metrics> {
    let mut metrics = Metrics::new(true);
    let frames = plan.frames();
    let min_column = *plan
        .columns
        .first()
        .ok_or(("bench.invalid-request", "导出列不能为空".to_string()))?;
    let max_column = *plan
        .columns
        .last()
        .ok_or(("bench.invalid-request", "导出列不能为空".to_string()))?;
    for frame_index in 0..frames {
        let t_frame = Instant::now();
        let (start, count, window) = plan.window(frame_index);
        let row_end = start + count;
        let paths = plan.paths_for_window(start, count);
        if debug {
            eprintln!(
                "[cp] c0 frame={frame_index} start={start} count={count} chunks={}",
                paths.len()
            );
        }
        let mut cells: Vec<SourceCell> = Vec::new();
        for (chunk_no, path) in paths.iter().enumerate() {
            if debug {
                eprintln!(
                    "[cp] c0 frame={frame_index} chunk={chunk_no}/{} begin {}",
                    paths.len(),
                    path.display()
                );
            }
            let t = Instant::now();
            let chunk = chunks::read_chunk(path, min_column as usize..=max_column as usize, false)
                .map_err(|error| ("bench.chunk-failed", format!("读取 chunk 失败：{error}")))?;
            metrics.chunk_read_ns += t.elapsed().as_nanos();
            if debug {
                eprintln!(
                    "[cp] c0 frame={frame_index} chunk={chunk_no} read cells={}",
                    chunk.cells.len()
                );
            }
            let t = Instant::now();
            for cell in chunk.cells {
                if cell.row < start || cell.row >= row_end {
                    continue;
                }
                if plan.columns.binary_search(&(cell.column as u32)).is_err() {
                    continue;
                }
                cells.push(to_source_cell(cell));
            }
            metrics.aos_convert_ns += t.elapsed().as_nanos();
            if debug {
                eprintln!(
                    "[cp] c0 frame={frame_index} chunk={chunk_no} converted total_cells={}",
                    cells.len()
                );
            }
        }
        if debug {
            eprintln!(
                "[cp] c0 frame={frame_index} loaded cells={} aos_ns={}",
                cells.len(),
                metrics.aos_convert_ns
            );
        }
        if mode == C0Mode::LoadOnly {
            metrics.frame_total_ns += t_frame.elapsed().as_nanos();
            metrics.rows += count;
            metrics.frames += 1;
            continue;
        }
        let t = Instant::now();
        let input = build_relation_input(&window, &cells)
            .map_err(|error| ("bench.relation-failed", error.to_string()))?;
        metrics.column_build_ns += t.elapsed().as_nanos();
        if debug {
            eprintln!(
                "[cp] c0 frame={frame_index} relation ok rows={} side={}",
                input.row_count(),
                input.side_records.len()
            );
        }
        if mode == C0Mode::RelationOnly {
            metrics.frame_total_ns += t_frame.elapsed().as_nanos();
            metrics.rows += input.row_count();
            metrics.frames += 1;
            continue;
        }
        let t = Instant::now();
        let encoded = encode_frame(&input)
            .map_err(|error| ("bench.encode-failed", error.to_string()))?;
        metrics.encode_ns += t.elapsed().as_nanos();
        if debug {
            eprintln!(
                "[cp] c0 frame={frame_index} encoded bytes={}",
                encoded.len()
            );
        }
        metrics.encoded_bytes += encoded.len() as u64;
        metrics.frame_total_ns += t_frame.elapsed().as_nanos();
        let t_hash = Instant::now();
        metrics.update_hash(&encoded);
        metrics.hash_ns += t_hash.elapsed().as_nanos();
        metrics.side_records += input.side_records.len() as u64;
        metrics.rows += input.row_count();
        metrics.frames += 1;
    }
    Ok(metrics)
}

fn run_c0(plan: &BenchPlan, debug: bool) -> BenchResult<Metrics> {
    run_c0_with_mode(plan, C0Mode::Full, debug)
}

fn run_c1(plan: &BenchPlan) -> BenchResult<Metrics> {
    let mut metrics = Metrics::new(true);
    let frames = plan.frames();
    let min_column = *plan
        .columns
        .first()
        .ok_or(("bench.invalid-request", "导出列不能为空".to_string()))?;
    let max_column = *plan
        .columns
        .last()
        .ok_or(("bench.invalid-request", "导出列不能为空".to_string()))?;
    for frame_index in 0..frames {
        let t_frame = Instant::now();
        let (start, count, window) = plan.window(frame_index);
        let paths = plan.paths_for_window(start, count);
        let t = Instant::now();
        let mut builder = FrameBuilder::new(&window)
            .map_err(|error| ("bench.relation-failed", error.to_string()))?;
        metrics.column_build_ns += t.elapsed().as_nanos();
        for path in &paths {
            let t = Instant::now();
            let chunk = chunks::read_chunk(path, min_column as usize..=max_column as usize, false)
                .map_err(|error| ("bench.chunk-failed", format!("读取 chunk 失败：{error}")))?;
            metrics.chunk_read_ns += t.elapsed().as_nanos();
            let t = Instant::now();
            for cell in chunk.cells {
                builder.push_cell(cell);
            }
            metrics.column_build_ns += t.elapsed().as_nanos();
        }
        let t = Instant::now();
        let input = builder.finish();
        metrics.column_build_ns += t.elapsed().as_nanos();
        let t = Instant::now();
        let encoded = encode_frame(&input)
            .map_err(|error| ("bench.encode-failed", error.to_string()))?;
        metrics.encode_ns += t.elapsed().as_nanos();
        metrics.encoded_bytes += encoded.len() as u64;
        metrics.frame_total_ns += t_frame.elapsed().as_nanos();
        let t_hash = Instant::now();
        metrics.update_hash(&encoded);
        metrics.hash_ns += t_hash.elapsed().as_nanos();
        metrics.side_records += input.side_records.len() as u64;
        metrics.rows += input.row_count();
        metrics.frames += 1;
    }
    Ok(metrics)
}

fn run_c2(plan: &BenchPlan) -> BenchResult<Metrics> {
    let mut metrics = Metrics::new(false);
    let frames = plan.frames();
    for frame_index in 0..frames {
        let t_frame = Instant::now();
        let (start, count, window) = plan.window(frame_index);
        let paths = plan.paths_for_window(start, count);
        let t = Instant::now();
        let (frame, breakdown) = load_window_direct(&paths, &window)
            .map_err(|error| ("bench.direct-failed", error.to_string()))?;
        metrics.column_build_ns += t.elapsed().as_nanos();
        metrics.file_io_ns += breakdown.file_io_ns;
        metrics.scan_ns += breakdown.scan_ns;
        metrics.side_sort_ns += breakdown.side_sort_ns;
        metrics.side_records += frame.side_records.len() as u64;
        metrics.rows += frame.row_count;
        metrics.frames += 1;
        metrics.frame_total_ns += t_frame.elapsed().as_nanos();
    }
    Ok(metrics)
}

fn run_c2a(plan: &BenchPlan) -> BenchResult<Metrics> {
    let mut metrics = Metrics::new(true);
    let frames = plan.frames();
    for frame_index in 0..frames {
        let t_frame = Instant::now();
        let (start, count, window) = plan.window(frame_index);
        let paths = plan.paths_for_window(start, count);
        let t = Instant::now();
        let (direct_frame, breakdown) = load_window_direct(&paths, &window)
            .map_err(|error| ("bench.direct-failed", error.to_string()))?;
        metrics.column_build_ns += t.elapsed().as_nanos();
        metrics.file_io_ns += breakdown.file_io_ns;
        metrics.scan_ns += breakdown.scan_ns;
        metrics.side_sort_ns += breakdown.side_sort_ns;
        let t = Instant::now();
        let input: FrameInput = direct_frame.to_frame_input();
        metrics.frame_convert_ns += t.elapsed().as_nanos();
        let t = Instant::now();
        let encoded = encode_frame(&input)
            .map_err(|error| ("bench.encode-failed", error.to_string()))?;
        metrics.encode_ns += t.elapsed().as_nanos();
        metrics.encoded_bytes += encoded.len() as u64;
        metrics.frame_total_ns += t_frame.elapsed().as_nanos();
        let t_hash = Instant::now();
        metrics.update_hash(&encoded);
        metrics.hash_ns += t_hash.elapsed().as_nanos();
        metrics.side_records += input.side_records.len() as u64;
        metrics.rows += input.row_count();
        metrics.frames += 1;
    }
    Ok(metrics)
}

struct ParityResult {
    frames: usize,
    all_equal: bool,
    first_mismatch_frame: Option<usize>,
    mismatch_bytes_c0: Option<usize>,
    mismatch_bytes_c2a: Option<usize>,
    encoded_bytes: u64,
    elapsed_ms: f64,
}

fn run_parity_c0_c2a(plan: &BenchPlan) -> BenchResult<ParityResult> {
    let started = Instant::now();
    let frames = plan.frames();
    let min_column = *plan
        .columns
        .first()
        .ok_or(("bench.invalid-request", "导出列不能为空".to_string()))?;
    let max_column = *plan
        .columns
        .last()
        .ok_or(("bench.invalid-request", "导出列不能为空".to_string()))?;
    let mut encoded_bytes = 0u64;
    let mut first_mismatch_frame = None;
    let mut mismatch_bytes_c0 = None;
    let mut mismatch_bytes_c2a = None;
    for frame_index in 0..frames {
        let (start, count, window) = plan.window(frame_index);
        let row_end = start + count;
        let paths = plan.paths_for_window(start, count);
        let mut cells: Vec<SourceCell> = Vec::new();
        for path in &paths {
            let chunk = chunks::read_chunk(path, min_column as usize..=max_column as usize, false)
                .map_err(|error| ("bench.chunk-failed", format!("读取 chunk 失败：{error}")))?;
            for cell in chunk.cells {
                if cell.row < start || cell.row >= row_end {
                    continue;
                }
                if plan.columns.binary_search(&(cell.column as u32)).is_err() {
                    continue;
                }
                cells.push(to_source_cell(cell));
            }
        }
        let input_c0 = build_relation_input(&window, &cells)
            .map_err(|error| ("bench.relation-failed", error.to_string()))?;
        let (direct_frame, _) = load_window_direct(&paths, &window)
            .map_err(|error| ("bench.direct-failed", error.to_string()))?;
        let input_c2a: FrameInput = direct_frame.to_frame_input();
        let bytes_c0 = encode_frame(&input_c0)
            .map_err(|error| ("bench.encode-failed", error.to_string()))?;
        let bytes_c2a = encode_frame(&input_c2a)
            .map_err(|error| ("bench.encode-failed", error.to_string()))?;
        if bytes_c0 != bytes_c2a {
            first_mismatch_frame = Some(frame_index);
            mismatch_bytes_c0 = Some(bytes_c0.len());
            mismatch_bytes_c2a = Some(bytes_c2a.len());
            return Ok(ParityResult {
                frames: frame_index + 1,
                all_equal: false,
                first_mismatch_frame,
                mismatch_bytes_c0,
                mismatch_bytes_c2a,
                encoded_bytes,
                elapsed_ms: ns_ms(started.elapsed().as_nanos()),
            });
        }
        encoded_bytes += bytes_c0.len() as u64;
        cells.clear();
    }
    Ok(ParityResult {
        frames,
        all_equal: true,
        first_mismatch_frame,
        mismatch_bytes_c0,
        mismatch_bytes_c2a,
        encoded_bytes,
        elapsed_ms: ns_ms(started.elapsed().as_nanos()),
    })
}

fn metrics_json(
    variant: &str,
    metrics: &Metrics,
    index_wait_ms: f64,
    sheet_index: usize,
    chunk_count: usize,
    handler_wall_ms: f64,
) -> Value {
    let direct_ms = ns_ms(metrics.column_build_ns);
    let frame_convert_ms = ns_ms(metrics.frame_convert_ns);
    let encode_ms = ns_ms(metrics.encode_ns);
    let chunk_read_ms = ns_ms(metrics.chunk_read_ns);
    let aos_ms = ns_ms(metrics.aos_convert_ns);
    let column_build_ms = direct_ms;
    // 非重叠顶层阶段（直接构建内部 fileIo/scan/sideSort 是嵌套细分，不计入 phase sum）。
    let pre_encode_ms = chunk_read_ms + aos_ms + column_build_ms + frame_convert_ms;
    let wasm_phase_sum_ms = pre_encode_ms + encode_ms;
    let wasm_total_ms = ns_ms(metrics.frame_total_ns);
    let hash_ms = ns_ms(metrics.hash_ns);
    json!({
        "variant": variant,
        "completeExport": metrics.complete_export,
        "frames": metrics.frames,
        "rows": metrics.rows,
        "chunkReadMs": round3(chunk_read_ms),
        "aosConvertMs": round3(aos_ms),
        "columnBuildMs": round3(column_build_ms),
        "frameInputConvertMs": round3(frame_convert_ms),
        "preEncodeMs": round3(pre_encode_ms),
        "encodeMs": round3(encode_ms),
        "wasmPhaseSumMs": round3(wasm_phase_sum_ms),
        "wasmTotalMs": round3(wasm_total_ms),
        "phaseOverheadMs": round3(wasm_total_ms - wasm_phase_sum_ms),
        "handlerWallMs": round3(handler_wall_ms),
        "xrb1HashMs": round3(hash_ms),
        // nested breakdown inside columnBuildMs (do NOT add to wasmPhaseSumMs)
        "directFileIoMs": round3(ns_ms(metrics.file_io_ns)),
        "directScanMs": round3(ns_ms(metrics.scan_ns)),
        "directSideSortMs": round3(ns_ms(metrics.side_sort_ns)),
        "encodedBytes": metrics.encoded_bytes,
        "sideRecords": metrics.side_records,
        "xrb1Fnv1a64": metrics.hash.map(|hash| format!("{hash:016x}")),
        "indexWaitMs": round3(index_wait_ms),
        "sheetIndex": sheet_index,
        "availableChunks": chunk_count,
    })
}

pub fn handle_control(
    sessions: &mut WorkbookSessions,
    request: &Value,
) -> BenchResult<Value> {
    let session_id = request
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or(("bench.invalid-request", "缺少 sessionId".to_string()))?;
    let sheet_id = request
        .get("sheetId")
        .and_then(Value::as_str)
        .ok_or(("bench.invalid-request", "缺少 sheetId".to_string()))?;
    let variant = request
        .get("variant")
        .and_then(Value::as_str)
        .ok_or(("bench.invalid-request", "缺少 variant".to_string()))?;
    if !matches!(
        variant,
        "c0" | "c0_load" | "c0_relation" | "c1" | "c2" | "c2a" | "c0_c2a_parity"
    ) {
        return failure("bench.invalid-request", format!("未知 variant：{variant}"));
    }
    let debug = request
        .get("debug")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let (start_row, end_row, start_column, end_column) = parse_range(request)?;
    let options = parse_options(request);
    let (columns, column_types) = parse_selection(request, start_column, end_column)?;
    let batch_rows = request
        .get("batchRows")
        .and_then(Value::as_u64)
        .map(|value| value.max(1) as usize)
        .unwrap_or(2048);
    let t_total = Instant::now();
    let prepared = prepare_sheet(
        sessions,
        session_id,
        sheet_id,
        start_row,
        end_row,
        start_column,
        end_column,
    )?;
    let plan = BenchPlan {
        start_row,
        total_rows: end_row - start_row + 1,
        batch_rows,
        columns,
        column_types,
        options,
        chunk_files: prepared.chunk_files,
    };
    let chunk_count = plan.chunk_files.len();
    if variant == "c0_c2a_parity" {
        let parity = run_parity_c0_c2a(&plan)?;
        let handler_wall_ms = ns_ms(t_total.elapsed().as_nanos());
        return Ok(json!({
            "variant": variant,
            "frames": parity.frames,
            "allEqual": parity.all_equal,
            "firstMismatchFrame": parity.first_mismatch_frame,
            "mismatchBytesC0": parity.mismatch_bytes_c0,
            "mismatchBytesC2a": parity.mismatch_bytes_c2a,
            "encodedBytes": parity.encoded_bytes,
            "parityElapsedMs": round3(parity.elapsed_ms),
            "handlerWallMs": round3(handler_wall_ms),
            "indexWaitMs": round3(prepared.index_wait_ms),
            "sheetIndex": prepared.sheet_index,
            "availableChunks": chunk_count,
        }));
    }
    let metrics = match variant {
        "c0" => run_c0(&plan, debug)?,
        "c0_load" => run_c0_with_mode(&plan, C0Mode::LoadOnly, debug)?,
        "c0_relation" => run_c0_with_mode(&plan, C0Mode::RelationOnly, debug)?,
        "c1" => run_c1(&plan)?,
        "c2" => run_c2(&plan)?,
        "c2a" => run_c2a(&plan)?,
        _ => unreachable!(),
    };
    let handler_wall_ms = ns_ms(t_total.elapsed().as_nanos());
    Ok(metrics_json(
        variant,
        &metrics,
        prepared.index_wait_ms,
        prepared.sheet_index,
        chunk_count,
        handler_wall_ms,
    ))
}
