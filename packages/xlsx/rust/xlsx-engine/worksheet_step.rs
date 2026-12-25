// ─── P0-0 Spike：单线程 WASM 可恢复流式行索引原型 ─────────────────────
//
// 这个文件由 scripts/build-wasm.mjs 注入到副本的 src/worksheet_step.rs，并在
// 副本 src/worksheet.rs 末尾 `include!`，因此可以直接复用 worksheet 模块内的
// CellBuilder / flush_chunk / SharedFormulas 等未公开实现，而不修改上游语义。
//
// 目标不是立刻替代正式索引，而是验证：
//   1. 从原始 sheet XML 的 byte offset 开始分段解析；
//   2. 每步只解析有界行数/字节数，在 </row> 安全边界返回 offset；
//   3. 分段产出 chunk 文件并通过现有 flush_chunk 写入 WASI /tmp；
//   4. 结果与完整一次性索引（行数/格数/边界单元格）一致；
//   5. 支持 release 清理临时目录。正式实现再扩展 sharedStrings/公式/样式
//      完整语义与 Task Engine 集成。

use std::cell::RefCell;

use serde_json::{json, Value};

struct SpikeState {
    path: PathBuf,
    cache_dir: PathBuf,
    sheet_index: usize,
    offset: u64,
    rows: usize,
    cells: usize,
    chunk_index: usize,
    chunk: ChunkData,
    pending_formulas: Vec<CellRecord>,
    shared_formulas: shared_formulas::SharedFormulas,
    cell_counts: Option<IndexedCellCounts>,
    latest_row: usize,
    next_row: usize,
    complete: bool,
    state: IndexState,
    chunk_files: Vec<String>,
}

thread_local! {
    static SPIKE_STATES: RefCell<HashMap<String, SpikeState>> = RefCell::new(HashMap::new());
}

fn spike_error(request_id: &str, code: &str, message: &str) -> String {
    serde_json::json!({
        "version": 1,
        "requestId": request_id,
        "ok": false,
        "error": { "code": code, "message": message }
    })
    .to_string()
}

fn spike_ok(request_id: &str, result: Value) -> String {
    serde_json::json!({
        "version": 1,
        "requestId": request_id,
        "ok": true,
        "result": result
    })
    .to_string()
}

fn spike_flush_chunk(state: &mut SpikeState, indexed_through: usize) -> Result<(), SidecarError> {
    let chunk_index = state.chunk_index;
    let path = state
        .cache_dir
        .join(format!("sheet-{}-chunk-{}.bin", state.sheet_index, chunk_index));
    let had_content =
        !state.chunk.cells.is_empty() || !state.chunk.rows.is_empty();
    let cancelled = AtomicBool::new(false);
    flush_chunk(
        state.sheet_index,
        chunk_index,
        &mut state.chunk,
        &mut state.pending_formulas,
        &state.cache_dir,
        &state.state,
        &cancelled,
        indexed_through,
    )?;
    if had_content && path.exists() {
        let text = path.to_string_lossy().to_string();
        if !state.chunk_files.contains(&text) {
            state.chunk_files.push(text);
        }
    }
    Ok(())
}

fn spike_advance_chunk(state: &mut SpikeState, cell_chunk: usize) -> Result<(), SidecarError> {
    if cell_chunk != state.chunk_index {
        let through = cell_chunk
            .saturating_mul(CHUNK_ROW_COUNT)
            .saturating_sub(1);
        spike_flush_chunk(state, through)?;
        state.chunk_index = cell_chunk;
    }
    Ok(())
}

fn spike_finish_cell(
    state: &mut SpikeState,
    builder: CellBuilder,
    shared_strings: &mut SharedStringReader<'_>,
    cells_this_step: &mut usize,
    first_cell: &mut Option<CellRecord>,
    last_cell: &mut Option<CellRecord>,
) -> Result<(), SidecarError> {
    let styled_xfs_empty: [bool; 0] = [];
    let rich_empty: std::collections::HashSet<(usize, usize)> = std::collections::HashSet::new();
    let shared_follower = builder.shared_follower;
    if let Some(counts) = state.cell_counts.as_mut() {
        counts.stored_cell_count += usize::from(builder.has_style || !builder.raw_value.is_empty());
        if !builder.raw_value.is_empty() || builder.formula != "" || builder.inline_text != "" {
            counts.value_cell_count += 1;
            counts.value_row_count = counts.value_row_count.max(builder.row + 1);
            counts.value_column_count = counts.value_column_count.max(builder.column + 1);
        }
    }
    // `CellBuilder::finish` needs a styled_xfs slice; an empty slice makes
    // style_index look unknown → styled=true, i.e. keeps every cell. That is
    // fine for the spike fixture (all cells numeric/inline string).
    if let Some(cell) = builder.finish(
        shared_strings,
        &styled_xfs_empty,
        &rich_empty,
    )? {
        state.latest_row = state.latest_row.max(cell.row);
        state.cells += 1;
        *cells_this_step += 1;
        if first_cell.is_none() {
            *first_cell = Some(cell.clone());
        }
        *last_cell = Some(cell.clone());
        if let Some(formula) = cell.formula.as_deref().filter(|_| !shared_follower) {
            state.pending_formulas.push(cell.clone());
            let _ = formula;
        }
        spike_advance_chunk(state, cell.row / CHUNK_ROW_COUNT)?;
        state.chunk.cells.push(cell);
    }
    Ok(())
}

fn spike_run_step(
    state_id: &str,
    path: &Path,
    max_rows: usize,
    max_bytes: u64,
) -> Result<Value, SidecarError> {
    let mut state = SPIKE_STATES.with(|states| {
        states.borrow_mut().remove(state_id)
    });
    let mut created = false;
    if state.is_none() {
        let cache_dir = PathBuf::from(format!("/tmp/spike-cache-{state_id}"));
        fs::create_dir_all(&cache_dir)?;
        created = true;
        state = Some(SpikeState {
            path: path.to_path_buf(),
            cache_dir,
            sheet_index: 0,
            offset: 0,
            rows: 0,
            cells: 0,
            chunk_index: 0,
            chunk: ChunkData::default(),
            pending_formulas: Vec::new(),
            shared_formulas: shared_formulas::SharedFormulas::default(),
            cell_counts: Some(IndexedCellCounts::default()),
            latest_row: 0,
            next_row: 0,
            complete: false,
            state: Arc::new((Mutex::new(SheetIndex::default()), Condvar::new())),
            chunk_files: Vec::new(),
        });
    }
    let mut state = state.expect("spike state initialized");
    if state.path != path {
        SPIKE_STATES.with(|states| {
            states.borrow_mut().insert(state_id.to_owned(), state);
        });
        return Err(SidecarError::InvalidRequest(
            "spike state path changed".into(),
        ));
    }

    let step_start_offset = state.offset;
    let max_bytes = max_bytes.max(1);
    let max_rows = max_rows.max(1);
    let mut file = File::open(path)?;
    file.seek(std::io::SeekFrom::Start(step_start_offset))?;
    let mut reader = Reader::from_reader(BufReader::with_capacity(64 * 1024, file));
    // 从行边界 seek 续读时，文件开头就是 </row> 之后的标签或文档尾部
    // （</sheetData></worksheet>），没有对应的开标签；关闭标签配对校验只
    // 对完整文档有意义，分段读取必须允许孤立关闭标签。
    reader.config_mut().allow_unmatched_ends = true;
    // `Reader<BufReader<File>>` assumes UTF-8 (the fixture is UTF-8).
    // Production step should reuse xml_reader_from_buf with encoding support.
    let mut shared_strings = SharedStringReader::Memory(&[]);
    let mut buffer = Vec::new();
    let mut cell_builder: Option<CellBuilder> = None;
    let mut current_row = state.next_row;
    let mut next_column = 0usize;
    let mut in_formula = false;
    let mut in_value = false;
    let mut in_text = false;
    let mut text_preserve = false;
    let mut text_node = String::new();
    let mut cell_has_value = false;
    let mut cell_shared_si: Option<u32> = None;
    let mut cell_shared_ref: Option<MergedRange> = None;
    let mut rows_this_step = 0usize;
    let mut cells_this_step = 0usize;
    let mut first_cell: Option<CellRecord> = None;
    let mut last_cell: Option<CellRecord> = None;
    let mut done = state.complete;
    let mut hit_budget = false;
    let mut finish_row = false;

    loop {
        let event = reader.read_event_into(&mut buffer)?;
        match event {
            Event::Start(element) if element.local_name().as_ref() == "row" => {
                current_row = attribute_value(&reader, &element, "r")?
                    .and_then(|value| value.parse::<usize>().ok())
                    .filter(|value| *value > 0)
                    .map(|value| value - 1)
                    .unwrap_or(state.next_row);
                state.next_row = current_row + 1;
                next_column = 0;
                if let Some(property) = row_property(&reader, &element, current_row)? {
                    state.chunk.rows.push(property);
                }
            }
            Event::Empty(element) if element.local_name().as_ref() == "row" => {
                current_row = attribute_value(&reader, &element, "r")?
                    .and_then(|value| value.parse::<usize>().ok())
                    .filter(|value| *value > 0)
                    .map(|value| value - 1)
                    .unwrap_or(state.next_row);
                state.next_row = current_row + 1;
                if let Some(property) = row_property(&reader, &element, current_row)? {
                    state.chunk.rows.push(property);
                }
                state.latest_row = state.latest_row.max(current_row);
                state.rows += 1;
                rows_this_step += 1;
                if rows_this_step >= max_rows || reader.buffer_position() >= max_bytes {
                    hit_budget = true;
                    finish_row = true;
                }
            }
            Event::Start(element) if element.local_name().as_ref() == "c" => {
                let builder =
                    CellBuilder::from_element(&reader, &element, current_row, next_column)?;
                next_column = builder.column + 1;
                cell_builder = Some(builder);
                cell_has_value = false;
            }
            Event::Empty(element) if element.local_name().as_ref() == "c" => {
                let builder =
                    CellBuilder::from_element(&reader, &element, current_row, next_column)?;
                next_column = builder.column + 1;
                spike_finish_cell(
                    &mut state,
                    builder,
                    &mut shared_strings,
                    &mut cells_this_step,
                    &mut first_cell,
                    &mut last_cell,
                )?;
            }
            Event::Start(element) if element.local_name().as_ref() == "f" => {
                in_formula = true;
                cell_shared_si = shared_formula_si(&reader, &element)?;
                cell_shared_ref = if cell_shared_si.is_some() {
                    attribute_value(&reader, &element, "ref")?
                        .and_then(|reference| parse_range_reference(&reference))
                } else {
                    None
                };
                if let Some(builder) = cell_builder.as_mut() {
                    builder.array_ref = array_formula_ref(&reader, &element)?;
                }
            }
            Event::Empty(element) if element.local_name().as_ref() == "f" => {
                if let (Some(si), Some(builder)) =
                    (shared_formula_si(&reader, &element)?, cell_builder.as_mut())
                {
                    if let Some(formula) =
                        state.shared_formulas.expand(si, builder.row, builder.column)
                    {
                        builder.formula = formula;
                        builder.shared_follower = true;
                    }
                }
            }
            Event::Start(element) if element.local_name().as_ref() == "v" => {
                in_value = true;
            }
            Event::Start(element) if element.local_name().as_ref() == "t" => {
                in_text = true;
                text_preserve = preserves_space(&reader, &element)?;
                text_node.clear();
            }
            Event::Start(element)
                if element.local_name().as_ref() == "is" && cell_builder.is_some() =>
            {
                cell_has_value = true;
            }
            event @ (Event::Text(_) | Event::CData(_)) => {
                let decoded = match &event {
                    Event::Text(text) => decode_text(text)?,
                    Event::CData(text) => decode_cdata(text)?,
                    _ => unreachable!(),
                };
                if let Some(builder) = &mut cell_builder {
                    if in_formula {
                        builder.formula.push_str(&decoded);
                    } else if in_value {
                        builder.raw_value.push_str(&decoded);
                    } else if in_text {
                        text_node.push_str(&decoded);
                    }
                }
            }
            Event::GeneralRef(reference) => {
                let decoded = general_ref_text(&reference)?;
                if let Some(builder) = &mut cell_builder {
                    if in_formula {
                        builder.formula.push_str(&decoded);
                    } else if in_value {
                        builder.raw_value.push_str(&decoded);
                    } else if in_text {
                        text_node.push_str(&decoded);
                    }
                }
            }
            Event::End(element) if element.local_name().as_ref() == "f" => {
                in_formula = false;
                if let (Some(si), Some(builder)) =
                    (cell_shared_si.take(), cell_builder.as_mut())
                {
                    if builder.formula.is_empty() {
                        if let Some(formula) =
                            state.shared_formulas.expand(si, builder.row, builder.column)
                        {
                            builder.formula = formula;
                            builder.shared_follower = true;
                        }
                    } else {
                        state.shared_formulas.register(
                            si,
                            builder.row,
                            builder.column,
                            &builder.formula,
                            cell_shared_ref.take(),
                        );
                    }
                }
            }
            Event::End(element) if element.local_name().as_ref() == "v" => {
                in_value = false;
            }
            Event::End(element) if element.local_name().as_ref() == "t" => {
                if in_text {
                    let text = text_node_content(std::mem::take(&mut text_node), text_preserve);
                    if let Some(builder) = &mut cell_builder {
                        builder.inline_text.push_str(&text);
                    }
                }
                in_text = false;
            }
            Event::End(element) if element.local_name().as_ref() == "c" => {
                if let Some(builder) = cell_builder.take() {
                    if let Some(counts) = state.cell_counts.as_mut() {
                        counts.record(&builder, cell_has_value);
                    }
                    spike_finish_cell(
                        &mut state,
                        builder,
                        &mut shared_strings,
                        &mut cells_this_step,
                        &mut first_cell,
                        &mut last_cell,
                    )?;
                }
            }
            Event::End(element) if element.local_name().as_ref() == "row" => {
                state.latest_row = state.latest_row.max(current_row);
                state.rows += 1;
                rows_this_step += 1;
                finish_row = true;
                if rows_this_step >= max_rows || reader.buffer_position() >= max_bytes {
                    hit_budget = true;
                }
            }
            Event::Eof => {
                done = true;
                break;
            }
            _ => {}
        }
        buffer.clear();
        if hit_budget {
            break;
        }
        if finish_row {
            finish_row = false;
        }
    }

    // Current XML reader position is relative to the seeked file start.
    let consumed = reader.buffer_position();
    state.offset = step_start_offset.saturating_add(consumed);

    if done {
        // Flush any partially accumulated chunk.
        let through = state.latest_row.max(current_row);
        if !state.chunk.cells.is_empty() || !state.chunk.rows.is_empty() {
            spike_flush_chunk(&mut state, through)?;
        }
        state.complete = true;
    } else if state.chunk_index != (current_row + 1) / CHUNK_ROW_COUNT
        && (current_row + 1) % CHUNK_ROW_COUNT == 0
    {
        spike_flush_chunk(&mut state, current_row)?;
        state.chunk_index = (current_row + 1) / CHUNK_ROW_COUNT;
    }

    let result = json!({
        "stateId": state_id,
        "created": created,
        "offset": state.offset,
        "bytesRead": consumed,
        "rowsThisStep": rows_this_step,
        "cellsThisStep": cells_this_step,
        "rows": state.rows,
        "cells": state.cells,
        "complete": state.complete,
        "latestRow": state.latest_row,
        "chunkIndex": state.chunk_index,
        "chunkFiles": state.chunk_files,
        "firstCell": first_cell,
        "lastCell": last_cell,
    });

    if state.complete {
        let cache = state.cache_dir.clone();
        // Keep state for a final read/cleanup call; caller invokes spike_end.
        SPIKE_STATES.with(|states| {
            states.borrow_mut().insert(state_id.to_owned(), state);
        });
        let _ = cache;
    } else {
        SPIKE_STATES.with(|states| {
            states.borrow_mut().insert(state_id.to_owned(), state);
        });
    }
    Ok(result)
}

pub(crate) fn spike_dispatch(line: &str) -> Option<String> {
    let value: Value = serde_json::from_str(line).ok()?;
    let command = value.get("command")?.as_str()?;
    if command != "spike_index_step" && command != "spike_end" {
        return None;
    }
    let request_id = value
        .get("requestId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let state_id = value
        .get("stateId")
        .and_then(Value::as_str)
        .unwrap_or("default");
    if command == "spike_end" {
        let removed = SPIKE_STATES.with(|states| states.borrow_mut().remove(state_id));
        let mut cleaned = true;
        if let Some(state) = removed {
            // WASI 下 remove_dir_all 依赖 fd_readdir；这里按已知文件显式删除
            // 再 remove_dir，避免目录枚举能力差异。
            for file in &state.chunk_files {
                let _ = fs::remove_file(file);
            }
            let _ = fs::remove_dir(&state.cache_dir);
            cleaned = !state.cache_dir.exists();
        }
        return Some(spike_ok(request_id, json!({ "cleaned": cleaned })));
    }
    let path = value
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or("");
    if path.is_empty() {
        return Some(spike_error(request_id, "invalid_request", "缺少 path"));
    }
    let max_rows = value
        .get("maxRows")
        .and_then(Value::as_u64)
        .unwrap_or(256) as usize;
    let max_bytes = value
        .get("maxBytes")
        .and_then(Value::as_u64)
        .unwrap_or(1024 * 1024);
    match spike_run_step(state_id, Path::new(path), max_rows, max_bytes) {
        Ok(result) => Some(spike_ok(request_id, result)),
        Err(error) => {
            SPIKE_STATES.with(|states| {
                states.borrow_mut().remove(state_id);
            });
            Some(spike_error(request_id, "io_error", &error.to_string()))
        }
    }
}
