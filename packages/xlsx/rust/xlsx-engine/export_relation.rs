// ─── Phase 0.5-C：真实 XLSX Chunk → CellRecord → ColumnBuffer → XRB1 ────
//
// 由 scripts/build-wasm.mjs 注入到引擎副本的 crate 根（lib.rs 末尾）。
// 不修改 vendor submodule；作为根模块的子模块可访问 WorkbookSession /
// chunks / CHUNK_ROW_COUNT 等引擎内部读取路径。

use std::cell::RefCell;
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use crate::xrb1::column::{ColumnData, ColumnInput};
use crate::xrb1::encoder::{encode_frame, ExportError as Xrb1Error, FrameInput, FrameStatus};
#[cfg(not(feature = "direct-reader"))]
use crate::xrb1::relation::{build_relation_input, SourceCell, SourceValue};
use crate::xrb1::relation::{
    RelationColumnType, RelationOptions, RelationWindow, SYSTEM_STYLE_INDEX_NAME,
};
#[cfg(not(feature = "direct-reader"))]
use crate::{CellRecord, CellValue};
use crate::{WorkbookSessions, CHUNK_ROW_COUNT};

pub const EXPORT_ABI_VERSION: u32 = 1;

const IDLE_TTL: Duration = Duration::from_secs(60);
const MAX_LIFETIME: Duration = Duration::from_secs(600);
const MAX_ACTIVE_EXPORTS: usize = 4;
const DEFAULT_BATCH_ROWS: usize = 2048;
const MAX_BATCH_ROWS: usize = 8192;
const DEFAULT_MAX_BYTES: usize = 4 * 1024 * 1024;
const MIN_MAX_BYTES: usize = 1024;
const MAX_MAX_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct ExportFailure {
    pub code: &'static str,
    pub message: String,
}

impl ExportFailure {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum StateStatus {
    Running,
    Completed,
    Cancelled,
    Failed,
}

struct ExportState {
    export_id: String,
    session_id: String,
    sheet_id: String,
    sheet_name: String,
    sheet_index: usize,
    start_row: usize,
    end_row: usize,
    start_column: usize,
    end_column: usize,
    columns: Vec<u32>,
    column_types: Vec<RelationColumnType>,
    options: RelationOptions,
    date_1904: bool,
    batch_rows: usize,
    max_bytes: usize,
    next_sequence: u32,
    next_row: usize, // relative to range start
    total_rows: usize,
    status: StateStatus,
    terminal_emitted: bool,
    created_at: Instant,
    last_used_at: Instant,
    index_ready: bool,
    /// maxBytes 缩行后剩余的解码行（避免重新读取/解码 chunk）
    pending: Option<FrameInput>,
    profile_load_ns: u128,
    profile_relation_ns: u128,
    profile_encode_ns: u128,
    profile_frames: u64,
    profile_bytes: u64,
    #[cfg(feature = "direct-reader")]
    profile_direct: crate::direct_reader::DirectProfile,
}

#[derive(Default)]
struct ExportManager {
    states: HashMap<String, ExportState>,
    next_id: u64,
}

thread_local! {
    static MANAGER: RefCell<ExportManager> = RefCell::new(ExportManager::default());
}

fn is_expired(state: &ExportState, now: Instant) -> bool {
    now.duration_since(state.last_used_at) > IDLE_TTL
        || now.duration_since(state.created_at) > MAX_LIFETIME
}

fn cleanup_expired(manager: &mut ExportManager, now: Instant) {
    manager.states.retain(|_, state| !is_expired(state, now));
}

fn failure(code: &'static str, message: impl Into<String>) -> ExportFailure {
    ExportFailure::new(code, message)
}

fn sidecar_failure(context: &str, error: crate::SidecarError) -> ExportFailure {
    failure("export.session-lost", format!("{context}：{error}"))
}

fn json_u64(value: &Value, key: &str) -> Option<u64> {
    value.get(key).and_then(Value::as_u64)
}

fn json_bool(value: &Value, key: &str) -> Option<bool> {
    value.get(key).and_then(Value::as_bool)
}

fn parse_range(request: &Value) -> Result<(usize, usize, usize, usize), ExportFailure> {
    let range = request
        .get("range")
        .and_then(Value::as_object)
        .ok_or_else(|| failure("export.invalid-request", "缺少 range 对象"))?;
    let number = |key: &str| -> Result<usize, ExportFailure> {
        range
            .get(key)
            .and_then(Value::as_u64)
            .map(|value| value as usize)
            .ok_or_else(|| failure("export.invalid-request", format!("range.{key} 非法")))
    };
    let start_row = number("startRow")?;
    let end_row = number("endRow")?;
    let start_column = number("startColumn")?;
    let end_column = number("endColumn")?;
    if start_row > end_row || start_column > end_column {
        return Err(failure(
            "export.invalid-request",
            "range 起止顺序颠倒",
        ));
    }
    Ok((start_row, end_row, start_column, end_column))
}

fn parse_options(request: &Value) -> Result<(RelationOptions, Option<bool>), ExportFailure> {
    let options = request.get("options").and_then(Value::as_object);
    let get_bool = |key: &str, default: bool| -> bool {
        options
            .and_then(|map| map.get(key))
            .and_then(Value::as_bool)
            .unwrap_or(default)
    };
    let include_formula = get_bool("includeFormula", false);
    let include_cached_value = get_bool("includeCachedValue", true);
    let preserve_errors = get_bool("preserveErrors", true);
    let include_style_index = get_bool("includeStyleIndex", false);
    let date_system = options
        .and_then(|map| map.get("dateSystem"))
        .and_then(Value::as_str)
        .unwrap_or("auto");
    let date_override = match date_system {
        "auto" => None,
        "1900" => Some(false),
        "1904" => Some(true),
        other => {
            return Err(failure(
                "export.invalid-request",
                format!("dateSystem 非法：{other}"),
            ))
        }
    };
    Ok((
        RelationOptions {
            include_formula,
            include_cached_value,
            preserve_errors,
            include_style_index,
        },
        date_override,
    ))
}

fn parse_selection(
    request: &Value,
    start_column: usize,
    end_column: usize,
) -> Result<(Vec<u32>, Vec<RelationColumnType>), ExportFailure> {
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
                    .ok_or_else(|| failure("export.invalid-request", "columns 必须是列号数组"))?;
                selected.push(column);
            }
            selected
        }
        Some(_) => {
            return Err(failure(
                "export.invalid-request",
                "columns 必须是数组",
            ))
        }
    };
    if columns.is_empty() {
        return Err(failure("export.invalid-request", "columns 不能为空"));
    }
    for pair in columns.windows(2) {
        if pair[0] >= pair[1] {
            return Err(failure(
                "export.invalid-request",
                "columns 必须严格递增且不重复",
            ));
        }
    }
    for column in &columns {
        let column = *column as usize;
        if column < start_column || column > end_column {
            return Err(failure(
                "export.range-out-of-bounds",
                format!("列 {column} 超出 range"),
            ));
        }
    }
    let mut types: Vec<RelationColumnType> = vec![RelationColumnType::Mixed; columns.len()];
    if let Some(items) = request.get("columnTypes") {
        let items = items
            .as_array()
            .ok_or_else(|| failure("export.invalid-request", "columnTypes 必须是数组"))?;
        for item in items {
            let column = json_u64(item, "column")
                .and_then(|value| u32::try_from(value).ok())
                .ok_or_else(|| failure("export.invalid-request", "columnTypes.column 非法"))?;
            let type_name = item
                .get("type")
                .and_then(Value::as_str)
                .ok_or_else(|| failure("export.invalid-request", "columnTypes.type 非法"))?;
            let kind = RelationColumnType::parse(type_name).ok_or_else(|| {
                failure(
                    "export.invalid-request",
                    format!("未知列类型：{type_name}"),
                )
            })?;
            let position = columns
                .binary_search(&column)
                .map_err(|_| failure("export.invalid-request", format!("列类型提示列 {column} 未选中")))?;
            types[position] = kind;
        }
    }
    // columns 只读借用后返回
    Ok((std::mem::take(&mut columns), types))
}

fn clamp_batch_rows(value: Option<u64>) -> usize {
    match value {
        Some(raw) => (raw.max(1) as usize).min(MAX_BATCH_ROWS),
        None => DEFAULT_BATCH_ROWS,
    }
}

fn clamp_max_bytes(value: Option<u64>) -> usize {
    match value {
        Some(raw) => (raw as usize).clamp(MIN_MAX_BYTES, MAX_MAX_BYTES),
        None => DEFAULT_MAX_BYTES,
    }
}

fn descriptor_columns(state_columns: &[u32], types: &[RelationColumnType], include_style: bool) -> Value {
    let mut columns = Vec::new();
    for (ordinal, source_column) in state_columns.iter().enumerate() {
        columns.push(json!({
            "ordinal": ordinal,
            "sourceColumn": source_column,
            "name": format!("c{source_column}"),
            "type": types[ordinal].as_str(),
        }));
    }
    if include_style {
        for (offset, source_column) in state_columns.iter().enumerate() {
            columns.push(json!({
                "ordinal": state_columns.len() + offset,
                "sourceColumn": source_column,
                "name": format!("{SYSTEM_STYLE_INDEX_NAME}_c{source_column}"),
                "type": "int64",
                "system": "styleIndex",
            }));
        }
    }
    Value::Array(columns)
}

fn begin_export(
    sessions: &mut WorkbookSessions,
    request: &Value,
) -> Result<Value, ExportFailure> {
    let session_id = request
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(|| failure("export.invalid-request", "缺少 sessionId"))?
        .to_string();
    let sheet_id = request
        .get("sheetId")
        .and_then(Value::as_str)
        .ok_or_else(|| failure("export.invalid-request", "缺少 sheetId"))?
        .to_string();
    let (start_row, end_row, start_column, end_column) = parse_range(request)?;
    let (options, date_override) = parse_options(request)?;
    let (columns, column_types) = parse_selection(request, start_column, end_column)?;
    let batch_rows = clamp_batch_rows(json_u64(request, "batchRows"));
    let max_bytes = clamp_max_bytes(json_u64(request, "maxBytes"));

    let session = sessions
        .sessions
        .get_mut(&session_id)
        .ok_or_else(|| failure("export.session-lost", "Unknown workbook session."))?;
    let sheet_index = session
        .sheets
        .iter()
        .position(|sheet| sheet.id == sheet_id)
        .ok_or_else(|| failure("export.invalid-request", "Unknown worksheet."))?;
    let sheet = &session.sheets[sheet_index];
    if end_row >= sheet.row_count || end_column >= sheet.column_count {
        return Err(failure(
            "export.range-out-of-bounds",
            format!(
                "range 超出工作表边界（sheet {}x{}）",
                sheet.row_count, sheet.column_count
            ),
        ));
    }
    let total_rows = end_row - start_row + 1;
    if total_rows > u32::MAX as usize {
        return Err(failure("export.invalid-request", "导出总行数超过 u32"));
    }
    let sheet_name = sheet.name.clone();
    let date_1904 = date_override.unwrap_or(session.date_1904);

    // begin 不强制建索引（首次 next 承担冷索引成本），只读当前索引状态
    let runtime = session.runtimes[sheet_index].clone();
    let (lock, _) = &*runtime;
    let index = lock
        .lock()
        .map_err(|_| failure("export.session-lost", "Worksheet index lock was poisoned."))?;
    if let Some(error) = &index.error {
        return Err(failure(
            "export.session-lost",
            format!("工作表索引失败：{error}"),
        ));
    }
    let indexing_complete = index.complete;
    let indexed_through_row = index.indexed_through_row;
    drop(index);

    let descriptor = MANAGER.with(|cell| {
        let mut manager = cell.borrow_mut();
        let now = Instant::now();
        cleanup_expired(&mut manager, now);
        if manager.states.len() >= MAX_ACTIVE_EXPORTS {
            return Err(failure(
                "export.invalid-request",
                format!("活跃导出超过上限 {MAX_ACTIVE_EXPORTS}"),
            ));
        }
        manager.next_id += 1;
        let export_id = format!("exp-{:08x}", manager.next_id);
        let column_count = columns.len()
            + if options.include_style_index { columns.len() } else { 0 };
        let descriptor = json!({
            "exportId": export_id,
            "sheetId": sheet_id,
            "sheetName": sheet_name,
            "range": {
                "startRow": start_row,
                "endRow": end_row,
                "startColumn": start_column,
                "endColumn": end_column,
            },
            "encoding": "xrb1",
            "exportAbiVersion": EXPORT_ABI_VERSION,
            "date1904": date_1904,
            "columnCount": column_count,
            "totalRows": total_rows,
            "columns": descriptor_columns(&columns, &column_types, options.include_style_index),
            "batchRows": batch_rows,
            "maxBytes": max_bytes,
            "indexing": {
                "complete": indexing_complete,
                "indexedThroughRow": indexed_through_row.map(|value| json!(value)).unwrap_or(Value::Null),
            },
            "warnings": [],
        });
        manager.states.insert(
            export_id.clone(),
            ExportState {
                export_id: export_id.clone(),
                session_id,
                sheet_id,
                sheet_name,
                sheet_index,
                start_row,
                end_row,
                start_column,
                end_column,
                columns,
                column_types,
                options,
                date_1904,
                batch_rows,
                max_bytes,
                next_sequence: 0,
                next_row: 0,
                total_rows,
                status: StateStatus::Running,
                terminal_emitted: false,
                created_at: now,
                last_used_at: now,
                index_ready: false,
                pending: None,
                profile_load_ns: 0,
                profile_relation_ns: 0,
                profile_encode_ns: 0,
                profile_frames: 0,
                profile_bytes: 0,
                #[cfg(feature = "direct-reader")]
                profile_direct: crate::direct_reader::DirectProfile::default(),
            },
        );
        Ok(descriptor)
    })?;
    Ok(descriptor)
}

fn cancel_export(request: &Value) -> Result<Value, ExportFailure> {
    let export_id = request
        .get("exportId")
        .and_then(Value::as_str)
        .ok_or_else(|| failure("export.invalid-request", "缺少 exportId"))?;
    MANAGER.with(|cell| {
        let mut manager = cell.borrow_mut();
        let now = Instant::now();
        cleanup_expired(&mut manager, now);
        let Some(state) = manager.states.get_mut(export_id) else {
            return Err(failure("export.unknown-id", format!("未知导出：{export_id}")));
        };
        if state.status == StateStatus::Running {
            state.status = StateStatus::Cancelled;
            state.pending = None;
            state.last_used_at = now;
            Ok(json!({ "exportId": export_id, "cancelled": true }))
        } else {
            state.last_used_at = now;
            Ok(json!({ "exportId": export_id, "cancelled": false }))
        }
    })
}

fn release_export(request: &Value) -> Result<Value, ExportFailure> {
    let export_id = request
        .get("exportId")
        .and_then(Value::as_str)
        .ok_or_else(|| failure("export.invalid-request", "缺少 exportId"))?;
    MANAGER.with(|cell| {
        let mut manager = cell.borrow_mut();
        let now = Instant::now();
        cleanup_expired(&mut manager, now);
        let removed = manager.states.remove(export_id);
        let existed = removed.is_some();
        let profile = removed.map(|state| {
            let mut profile = Map::new();
            profile.insert(
                "loadMs".to_string(),
                json!(state.profile_load_ns as f64 / 1_000_000.0),
            );
            profile.insert(
                "relationMs".to_string(),
                json!(state.profile_relation_ns as f64 / 1_000_000.0),
            );
            profile.insert(
                "encodeMs".to_string(),
                json!(state.profile_encode_ns as f64 / 1_000_000.0),
            );
            profile.insert("frames".to_string(), json!(state.profile_frames));
            profile.insert("rows".to_string(), json!(state.next_row));
            profile.insert("bytes".to_string(), json!(state.profile_bytes));
            #[cfg(feature = "direct-reader")]
            profile.insert(
                "direct".to_string(),
                json!({
                    "chunkIoMs": state.profile_direct.chunk_io_ns as f64 / 1_000_000.0,
                    "scanMs": state.profile_direct.scan_ns as f64 / 1_000_000.0,
                    "richJsonMs": state.profile_direct.rich_json_ns as f64 / 1_000_000.0,
                    "sideSortMs": state.profile_direct.side_sort_ns as f64 / 1_000_000.0,
                    "convertMs": state.profile_direct.convert_ns as f64 / 1_000_000.0,
                    "compatFallback": state.profile_direct.compat_fallback,
                }),
            );
            Value::Object(profile)
        });
        Ok(json!({
            "exportId": export_id,
            "released": true,
            "existed": existed,
            "profile": profile.unwrap_or(Value::Null),
        }))
    })
}

pub fn handle_control(
    sessions: &mut WorkbookSessions,
    command: &str,
    request: &Value,
) -> Result<Value, ExportFailure> {
    match command {
        "export_relation_begin" => begin_export(sessions, request),
        "export_relation_cancel" => cancel_export(request),
        "export_relation_release" => release_export(request),
        other => Err(failure(
            "export.invalid-request",
            format!("未知导出命令：{other}"),
        )),
    }
}

#[cfg(not(feature = "direct-reader"))]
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

fn ensure_index_ready(
    sessions: &mut WorkbookSessions,
    state: &ExportState,
) -> Result<(), ExportFailure> {
    let session = sessions
        .sessions
        .get_mut(&state.session_id)
        .ok_or_else(|| failure("export.session-lost", "Unknown workbook session."))?;
    session
        .ensure_parser(state.sheet_index)
        .map_err(|error| sidecar_failure("索引失败", error))?;
    let runtime = session.runtimes[state.sheet_index].clone();
    let (lock, condition) = &*runtime;
    let mut index = lock
        .lock()
        .map_err(|_| failure("export.session-lost", "Worksheet index lock was poisoned."))?;
    if !index.complete && index.error.is_none() {
        let deadline = Instant::now() + Duration::from_secs(120);
        while !index.complete && index.error.is_none() && Instant::now() < deadline {
            let (guard, _) = condition
                .wait_timeout(index, Duration::from_millis(250))
                .map_err(|_| failure("export.session-lost", "Worksheet index wait failed."))?;
            index = guard;
        }
    }
    if let Some(error) = &index.error {
        return Err(failure(
            "export.session-lost",
            format!("工作表索引失败：{error}"),
        ));
    }
    if !index.complete {
        return Err(failure(
            "export.indexing-incomplete",
            "工作表索引尚未完成；请稍后重试",
        ));
    }
    Ok(())
}

/// 解析本窗口涉及的 chunk 文件列表；C0/Direct 共用同一索引/锁/完整性检查。
fn window_chunk_paths(
    sessions: &WorkbookSessions,
    state: &ExportState,
    absolute_start: usize,
    row_count: usize,
) -> Result<Vec<PathBuf>, ExportFailure> {
    if row_count == 0 {
        return Ok(Vec::new());
    }
    let session = sessions
        .sessions
        .get(&state.session_id)
        .ok_or_else(|| failure("export.session-lost", "Unknown workbook session."))?;
    let runtime = session
        .runtimes
        .get(state.sheet_index)
        .cloned()
        .ok_or_else(|| failure("export.session-lost", "Unknown worksheet."))?;
    let (lock, _) = &*runtime;
    let index = lock
        .lock()
        .map_err(|_| failure("export.session-lost", "Worksheet index lock was poisoned."))?;
    if let Some(error) = &index.error {
        return Err(failure(
            "export.session-lost",
            format!("工作表索引失败：{error}"),
        ));
    }
    if !index.complete {
        return Err(failure(
            "export.indexing-incomplete",
            "工作表索引尚未完成",
        ));
    }
    let start_chunk = absolute_start / CHUNK_ROW_COUNT;
    let end_row_inclusive = absolute_start
        .checked_add(row_count.saturating_sub(1))
        .ok_or_else(|| failure("export.invalid-request", "行范围溢出"))?;
    let end_chunk = end_row_inclusive / CHUNK_ROW_COUNT;
    let paths: Vec<PathBuf> = (start_chunk..=end_chunk)
        .filter_map(|chunk| index.chunk_files.get(&chunk).cloned())
        .collect();
    Ok(paths)
}

#[cfg(not(feature = "direct-reader"))]
fn load_window_cells_from_paths(
    paths: &[PathBuf],
    state: &ExportState,
    absolute_start: usize,
    row_count: usize,
) -> Result<Vec<SourceCell>, ExportFailure> {
    if row_count == 0 {
        return Ok(Vec::new());
    }
    let min_column = *state
        .columns
        .first()
        .ok_or_else(|| failure("export.invalid-request", "导出列不能为空"))? as usize;
    let max_column = *state
        .columns
        .last()
        .ok_or_else(|| failure("export.invalid-request", "导出列不能为空"))? as usize;
    let mut cells = Vec::new();
    for path in paths {
        let chunk = crate::chunks::read_chunk(path, min_column..=max_column, false)
            .map_err(|error| sidecar_failure("读取 chunk 失败", error))?;
        for cell in chunk.cells {
            if cell.row < absolute_start || cell.row >= absolute_start + row_count {
                continue;
            }
            if state.columns.binary_search(&(cell.column as u32)).is_err() {
                continue;
            }
            cells.push(to_source_cell(cell));
        }
    }
    Ok(cells)
}

#[cfg(feature = "direct-reader")]
fn direct_reader_failure(error: crate::SidecarError) -> ExportFailure {
    match error {
        crate::SidecarError::InvalidRequest(message) => failure("export.invalid-request", message),
        other => sidecar_failure("读取 chunk 失败", other),
    }
}

fn encode_error_frame(
    sequence: u32,
    row_offset: u32,
    code: &str,
    message: impl Into<String>,
) -> Result<Vec<u8>, ExportFailure> {
    let mut frame = FrameInput::error(code, message);
    frame.sequence = sequence;
    frame.row_offset = row_offset;
    encode_frame(&frame).map_err(|error| failure("export.encode-failed", error.to_string()))
}

fn encode_cancelled_frame(sequence: u32, row_offset: u32) -> Result<Vec<u8>, ExportFailure> {
    let mut frame = FrameInput::cancelled("export.cancelled", "cancelled by client");
    frame.sequence = sequence;
    frame.row_offset = row_offset;
    encode_frame(&frame).map_err(|error| failure("export.encode-failed", error.to_string()))
}

fn empty_columns_like(state: &ExportState) -> Vec<ColumnInput> {
    let mut columns: Vec<ColumnInput> = state
        .columns
        .iter()
        .zip(state.column_types.iter())
        .map(|(source_column, kind)| {
            let data = match kind {
                RelationColumnType::Null => ColumnData::Null { row_count: 0 },
                RelationColumnType::Float64 => ColumnData::Float64(Vec::new()),
                RelationColumnType::Int64 => ColumnData::Int64(Vec::new()),
                RelationColumnType::Bool => ColumnData::Bool(Vec::new()),
                RelationColumnType::Utf8 => ColumnData::Utf8(Vec::new()),
                RelationColumnType::Mixed => ColumnData::Mixed(Vec::new()),
            };
            ColumnInput::new(*source_column, format!("c{source_column}"), data)
        })
        .collect();
    if state.options.include_style_index {
        for source_column in &state.columns {
            columns.push(
                ColumnInput::new(
                    *source_column,
                    format!("{SYSTEM_STYLE_INDEX_NAME}_c{source_column}"),
                    ColumnData::Int64(Vec::new()),
                )
                .with_system(crate::xrb1::SystemColumn::StyleIndex),
            );
        }
    }
    columns
}

fn set_frame_meta(
    frame: &mut FrameInput,
    sequence: u32,
    row_offset: usize,
    total_rows: usize,
    max_bytes: Option<usize>,
) {
    frame.sequence = sequence;
    frame.row_offset = row_offset as u32;
    frame.last = row_offset + frame.row_count() >= total_rows;
    frame.max_bytes = max_bytes;
}

fn next_encoded_frame(
    sessions: &mut WorkbookSessions,
    state: &mut ExportState,
    max_bytes_arg: usize,
) -> Result<Vec<u8>, ExportFailure> {
    let effective_max_bytes = if max_bytes_arg == 0 {
        state.max_bytes
    } else {
        state.max_bytes.min(max_bytes_arg)
    }
    .clamp(MIN_MAX_BYTES, MAX_MAX_BYTES);
    let sequence = state.next_sequence;

    if state.status == StateStatus::Cancelled {
        if !state.terminal_emitted {
            let frame = encode_cancelled_frame(sequence, state.next_row as u32)?;
            state.terminal_emitted = true;
            state.next_sequence = state.next_sequence.wrapping_add(1);
            return Ok(frame);
        }
        return encode_error_frame(sequence, state.next_row as u32, "export.terminal", "导出已处于终态");
    }
    if state.status != StateStatus::Running {
        return encode_error_frame(sequence, state.next_row as u32, "export.terminal", "导出已处于终态");
    }

    if state.pending.is_none() {
        if state.next_row >= state.total_rows {
            // 空数据集完成帧（当前 range 校验保证 total_rows>=1，保留协议完整性）
            let mut frame = FrameInput::ok(empty_columns_like(state));
            set_frame_meta(&mut frame, sequence, state.next_row, state.total_rows, None);
            state.status = StateStatus::Completed;
            state.next_sequence = state.next_sequence.wrapping_add(1);
            return encode_frame(&frame)
                .map_err(|error| failure("export.encode-failed", error.to_string()));
        }
        if !state.index_ready {
            ensure_index_ready(sessions, state)?;
            state.index_ready = true;
        }
        let remaining = state.total_rows - state.next_row;
        let window_rows = remaining.min(state.batch_rows);
        let absolute_start = state.start_row + state.next_row;
        let window = RelationWindow {
            row_start: absolute_start,
            row_count: window_rows,
            columns: state.columns.clone(),
            column_types: state.column_types.clone(),
            options: state.options.clone(),
        };
        let tLoad = Instant::now();
        let chunk_paths = window_chunk_paths(sessions, state, absolute_start, window_rows)?;
        #[cfg(feature = "direct-reader")]
        {
            let (loaded, direct_profile) =
                crate::direct_reader::load_window_direct_frame_profiled(&chunk_paths, &window)
                    .map_err(direct_reader_failure)?;
            state.profile_load_ns += tLoad.elapsed().as_nanos();
            state.profile_direct.chunk_io_ns += direct_profile.chunk_io_ns;
            state.profile_direct.scan_ns += direct_profile.scan_ns;
            state.profile_direct.rich_json_ns += direct_profile.rich_json_ns;
            state.profile_direct.side_sort_ns += direct_profile.side_sort_ns;
            state.profile_direct.convert_ns += direct_profile.convert_ns;
            state.profile_direct.compat_fallback |= direct_profile.compat_fallback;
            match loaded {
                crate::direct_reader::DirectWindowFrame::Direct(frame) => {
                    // C2b：DirectFrame 直接编码 XRB1，不再构造 Vec<Option<String>>。
                    let tEncode = Instant::now();
                    let encoded = crate::direct_reader::encode_direct_frame(
                        &frame,
                        sequence,
                        state.next_row,
                        state.total_rows,
                        Some(effective_max_bytes),
                    );
                    state.profile_encode_ns += tEncode.elapsed().as_nanos();
                    match encoded {
                        Ok(frame_bytes) => {
                            state.next_row += frame.row_count;
                            state.next_sequence = state.next_sequence.wrapping_add(1);
                            state.profile_frames += 1;
                            state.profile_bytes += frame_bytes.len() as u64;
                            if state.next_row >= state.total_rows {
                                state.status = StateStatus::Completed;
                                state.pending = None;
                            }
                            return Ok(frame_bytes);
                        }
                        Err(Xrb1Error::MaxBytesExceeded { .. }) => {
                            // maxBytes 缩行路径沿用现有 FrameInput slice 逻辑。
                            let mut input = frame
                                .into_frame_input()
                                .map_err(direct_reader_failure)?;
                            set_frame_meta(
                                &mut input,
                                sequence,
                                state.next_row,
                                state.total_rows,
                                Some(effective_max_bytes),
                            );
                            state.pending = Some(input);
                        }
                        Err(error) => {
                            return Err(failure("export.encode-failed", error.to_string()))
                        }
                    }
                }
                crate::direct_reader::DirectWindowFrame::Input(mut input) => {
                    set_frame_meta(
                        &mut input,
                        sequence,
                        state.next_row,
                        state.total_rows,
                        Some(effective_max_bytes),
                    );
                    state.pending = Some(input);
                }
            }
        }
        #[cfg(not(feature = "direct-reader"))]
        {
            let cells = load_window_cells_from_paths(&chunk_paths, state, absolute_start, window_rows)?;
            state.profile_load_ns += tLoad.elapsed().as_nanos();
            let tRelation = Instant::now();
            let mut input = build_relation_input(&window, &cells)
                .map_err(|error| failure("export.encode-failed", error.to_string()))?;
            state.profile_relation_ns += tRelation.elapsed().as_nanos();
            set_frame_meta(
                &mut input,
                sequence,
                state.next_row,
                state.total_rows,
                Some(effective_max_bytes),
            );
            state.pending = Some(input);
        }
    }

    let pending = state.pending.take().expect("pending checked");
    let pending_rows = pending.row_count();
    let mut candidate = pending.clone();
    set_frame_meta(
        &mut candidate,
        sequence,
        state.next_row,
        state.total_rows,
        Some(effective_max_bytes),
    );
    let tEncode = Instant::now();
    let encoded = encode_frame(&candidate);
    state.profile_encode_ns += tEncode.elapsed().as_nanos();
    match encoded {
        Ok(frame) => {
            state.next_row += pending_rows;
            state.next_sequence = state.next_sequence.wrapping_add(1);
            state.profile_frames += 1;
            state.profile_bytes += frame.len() as u64;
            if state.next_row >= state.total_rows {
                state.status = StateStatus::Completed;
                state.pending = None;
            }
            Ok(frame)
        }
        Err(Xrb1Error::MaxBytesExceeded { .. }) => {
            if pending_rows <= 1 {
                let frame = encode_error_frame(
                    sequence,
                    state.next_row as u32,
                    "export.batch-too-small",
                    format!("单行数据超过 maxBytes={effective_max_bytes}"),
                )?;
                state.status = StateStatus::Failed;
                state.terminal_emitted = true;
                state.pending = None;
                state.next_sequence = state.next_sequence.wrapping_add(1);
                return Ok(frame);
            }
            // 在已解码列缓冲上二分找到能放下的最大行数（不重读 chunk）
            let mut low = 1usize;
            let mut high = pending_rows - 1;
            let mut best = 0usize;
            while low <= high {
                let mid = (low + high) / 2;
                let Ok(mut sliced) = pending.slice_rows(0, mid) else {
                    break;
                };
                set_frame_meta(
                    &mut sliced,
                    sequence,
                    state.next_row,
                    state.total_rows,
                    Some(effective_max_bytes),
                );
                let tTrial = Instant::now();
                let trial = encode_frame(&sliced);
                state.profile_encode_ns += tTrial.elapsed().as_nanos();
                match trial {
                    Ok(_) => {
                        best = mid;
                        low = mid + 1;
                    }
                    Err(Xrb1Error::MaxBytesExceeded { .. }) => {
                        high = mid - 1;
                    }
                    Err(error) => {
                        return Err(failure("export.encode-failed", error.to_string()))
                    }
                }
            }
            if best == 0 {
                let frame = encode_error_frame(
                    sequence,
                    state.next_row as u32,
                    "export.batch-too-small",
                    format!("单行数据超过 maxBytes={effective_max_bytes}"),
                )?;
                state.status = StateStatus::Failed;
                state.terminal_emitted = true;
                state.pending = None;
                state.next_sequence = state.next_sequence.wrapping_add(1);
                return Ok(frame);
            }
            let mut fitted = pending
                .slice_rows(0, best)
                .map_err(|error| failure("export.encode-failed", error.to_string()))?;
            set_frame_meta(
                &mut fitted,
                sequence,
                state.next_row,
                state.total_rows,
                Some(effective_max_bytes),
            );
            let tFit = Instant::now();
            let frame = encode_frame(&fitted)
                .map_err(|error| failure("export.encode-failed", error.to_string()))?;
            state.profile_encode_ns += tFit.elapsed().as_nanos();
            let remaining_rows = pending_rows - best;
            state.next_row += best;
            state.next_sequence = state.next_sequence.wrapping_add(1);
            state.profile_frames += 1;
            state.profile_bytes += frame.len() as u64;
            if remaining_rows > 0 {
                let mut rest = pending
                    .slice_rows(best, remaining_rows)
                    .map_err(|error| failure("export.encode-failed", error.to_string()))?;
                rest.max_bytes = None;
                rest.last = state.next_row + remaining_rows >= state.total_rows;
                state.pending = Some(rest);
            } else if state.next_row >= state.total_rows {
                state.status = StateStatus::Completed;
            }
            Ok(frame)
        }
        Err(error) => Err(failure("export.encode-failed", error.to_string())),
    }
}

pub fn next_frame(
    sessions: &mut WorkbookSessions,
    export_id: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, ExportFailure> {
    let mut state = MANAGER.with(|cell| {
        let mut manager = cell.borrow_mut();
        let now = Instant::now();
        if let Some(existing) = manager.states.get(export_id) {
            if is_expired(existing, now) {
                manager.states.remove(export_id);
                return Err(failure("export.expired", format!("导出已过期：{export_id}")));
            }
        }
        cleanup_expired(&mut manager, now);
        manager
            .states
            .remove(export_id)
            .ok_or_else(|| failure("export.unknown-id", format!("未知导出：{export_id}")))
    })?;
    state.last_used_at = Instant::now();
    let result = next_encoded_frame(sessions, &mut state, max_bytes);
    state.last_used_at = Instant::now();
    MANAGER.with(|cell| {
        cell.borrow_mut().states.insert(state.export_id.clone(), state);
    });
    result
}

/// 供 wasm ABI 在 0n 时生成 last_error JSON；也供测试断言 descriptor 字段。
pub fn last_error_json(failure: &ExportFailure) -> String {
    let mut map = Map::new();
    map.insert("code".to_string(), Value::String(failure.code.to_string()));
    map.insert("message".to_string(), Value::String(failure.message.clone()));
    Value::Object(map).to_string()
}
