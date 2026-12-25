//! C0/C1/C2 benchmark runners and semantic parity checks.

use std::path::{Path, PathBuf};
use std::time::Instant;

use serde::Serialize;
use xrb1::encoder::{encode_frame, FrameInput};
use xrb1::relation::{
    build_relation_input, RelationColumnType, RelationOptions, RelationWindow, SourceCell,
    SourceValue,
};

use crate::direct::{load_window_direct, DirectBreakdown};
use crate::fixture::CHUNK_ROW_COUNT;
use crate::frame_builder::FrameBuilder;
use crate::{chunks, CellRecord, CellValue, ChunkData, RichRun, SidecarError};

#[derive(Clone, Debug)]
pub struct ExportPlan {
    pub total_rows: usize,
    pub batch_rows: usize,
    pub columns: Vec<u32>,
    pub column_types: Vec<RelationColumnType>,
    pub options: RelationOptions,
}

impl ExportPlan {
    pub fn frames(&self) -> usize {
        self.total_rows.div_ceil(self.batch_rows)
    }

    pub fn window(&self, start: usize, count: usize) -> RelationWindow {
        RelationWindow {
            row_start: start,
            row_count: count,
            columns: self.columns.clone(),
            column_types: self.column_types.clone(),
            options: self.options.clone(),
        }
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathMetrics {
    pub implementation: String,
    pub frames: usize,
    pub rows: usize,
    pub chunk_read_ms: f64,
    pub aos_convert_ms: f64,
    pub column_build_ms: f64,
    pub frame_input_convert_ms: f64,
    pub load_relation_ms: f64,
    pub encode_ms: Option<f64>,
    pub export_total_ms: f64,
    pub complete_export: bool,
    pub encoded_bytes: u64,
    pub side_records: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alloc_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alloc_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peak_live_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direct: Option<DirectMetrics>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectMetrics {
    pub file_io_ms: f64,
    pub scan_ms: f64,
    pub side_sort_ms: f64,
    pub bytes_read: u64,
    pub chunks: u64,
}

impl From<DirectBreakdown> for DirectMetrics {
    fn from(value: DirectBreakdown) -> Self {
        Self {
            file_io_ms: ns_to_ms(value.file_io_ns),
            scan_ms: ns_to_ms(value.scan_ns),
            side_sort_ms: ns_to_ms(value.side_sort_ns),
            bytes_read: value.bytes_read,
            chunks: value.chunks,
        }
    }
}

fn ns_to_ms(ns: u128) -> f64 {
    ns as f64 / 1_000_000.0
}

fn chunk_slice<'a>(
    paths: &'a [PathBuf],
    start_row: usize,
    row_count: usize,
) -> Result<&'a [PathBuf], SidecarError> {
    let last_row = start_row + row_count - 1;
    let start_chunk = start_row / CHUNK_ROW_COUNT;
    let end_chunk = last_row / CHUNK_ROW_COUNT;
    let end = (end_chunk + 1).min(paths.len());
    if start_chunk >= end {
        return Ok(&[]);
    }
    Ok(&paths[start_chunk..end])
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

fn map_xrb1_error(error: impl std::fmt::Display) -> SidecarError {
    SidecarError::InvalidRequest(error.to_string())
}

pub fn run_c0(paths: &[PathBuf], plan: &ExportPlan) -> Result<PathMetrics, SidecarError> {
    let mut chunk_read_ns = 0u128;
    let mut aos_ns = 0u128;
    let mut relation_ns = 0u128;
    let mut encode_ns = 0u128;
    let mut encoded_bytes = 0u64;
    let mut side_records = 0u64;
    let mut rows = 0usize;
    let frames = plan.frames();
    let min_column = *plan.columns.first().ok_or_else(|| SidecarError::InvalidRequest("导出列不能为空".into()))?;
    let max_column = *plan.columns.last().ok_or_else(|| SidecarError::InvalidRequest("导出列不能为空".into()))?;
    for frame_index in 0..frames {
        let start = frame_index * plan.batch_rows;
        let count = plan.batch_rows.min(plan.total_rows - start);
        let window = plan.window(start, count);
        let row_end = start + count;
        let slice = chunk_slice(paths, start, count)?;
        let mut cells: Vec<SourceCell> = Vec::new();
        for path in slice {
            let t = Instant::now();
            let chunk = chunks::read_chunk(path, min_column as usize..=max_column as usize, false)?;
            chunk_read_ns += t.elapsed().as_nanos();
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
            aos_ns += t.elapsed().as_nanos();
        }
        let t = Instant::now();
        let input = build_relation_input(&window, &cells).map_err(map_xrb1_error)?;
        relation_ns += t.elapsed().as_nanos();
        let t = Instant::now();
        let encoded = encode_frame(&input).map_err(map_xrb1_error)?;
        encode_ns += t.elapsed().as_nanos();
        encoded_bytes += encoded.len() as u64;
        side_records += input.side_records.len() as u64;
        rows += input.row_count();
    }
    let chunk_read_ms = ns_to_ms(chunk_read_ns);
    let aos_ms = ns_to_ms(aos_ns);
    let relation_ms = ns_to_ms(relation_ns);
    let encode_ms = ns_to_ms(encode_ns);
    let load_relation_ms = chunk_read_ms + aos_ms + relation_ms;
    Ok(PathMetrics {
        implementation: "C0".into(),
        frames,
        rows,
        chunk_read_ms,
        aos_convert_ms: aos_ms,
        column_build_ms: relation_ms,
        frame_input_convert_ms: 0.0,
        load_relation_ms,
        encode_ms: Some(encode_ms),
        export_total_ms: load_relation_ms + encode_ms,
        complete_export: true,
        encoded_bytes,
        side_records,
        alloc_count: None,
        alloc_bytes: None,
        peak_live_bytes: None,
        direct: None,
    })
}

pub fn run_c1(paths: &[PathBuf], plan: &ExportPlan) -> Result<PathMetrics, SidecarError> {
    let mut chunk_read_ns = 0u128;
    let mut build_ns = 0u128;
    let mut encode_ns = 0u128;
    let mut encoded_bytes = 0u64;
    let mut side_records = 0u64;
    let mut rows = 0usize;
    let frames = plan.frames();
    let min_column = *plan.columns.first().ok_or_else(|| SidecarError::InvalidRequest("导出列不能为空".into()))?;
    let max_column = *plan.columns.last().ok_or_else(|| SidecarError::InvalidRequest("导出列不能为空".into()))?;
    for frame_index in 0..frames {
        let start = frame_index * plan.batch_rows;
        let count = plan.batch_rows.min(plan.total_rows - start);
        let window = plan.window(start, count);
        let slice = chunk_slice(paths, start, count)?;
        let t = Instant::now();
        let mut builder = FrameBuilder::new(&window).map_err(map_xrb1_error)?;
        build_ns += t.elapsed().as_nanos();
        for path in slice {
            let t = Instant::now();
            let chunk = chunks::read_chunk(path, min_column as usize..=max_column as usize, false)?;
            chunk_read_ns += t.elapsed().as_nanos();
            let t = Instant::now();
            for cell in chunk.cells {
                builder.push_cell(cell);
            }
            build_ns += t.elapsed().as_nanos();
        }
        let t = Instant::now();
        let input = builder.finish();
        build_ns += t.elapsed().as_nanos();
        let t = Instant::now();
        let encoded = encode_frame(&input).map_err(map_xrb1_error)?;
        encode_ns += t.elapsed().as_nanos();
        encoded_bytes += encoded.len() as u64;
        side_records += input.side_records.len() as u64;
        rows += input.row_count();
    }
    let chunk_read_ms = ns_to_ms(chunk_read_ns);
    let build_ms = ns_to_ms(build_ns);
    let encode_ms = ns_to_ms(encode_ns);
    let load_relation_ms = chunk_read_ms + build_ms;
    Ok(PathMetrics {
        implementation: "C1".into(),
        frames,
        rows,
        chunk_read_ms,
        aos_convert_ms: 0.0,
        column_build_ms: build_ms,
        frame_input_convert_ms: 0.0,
        load_relation_ms,
        encode_ms: Some(encode_ms),
        export_total_ms: load_relation_ms + encode_ms,
        complete_export: true,
        encoded_bytes,
        side_records,
        alloc_count: None,
        alloc_bytes: None,
        peak_live_bytes: None,
        direct: None,
    })
}

pub fn run_c2(paths: &[PathBuf], plan: &ExportPlan) -> Result<PathMetrics, SidecarError> {
    let mut scan_ns = 0u128;
    let mut file_io_ns = 0u128;
    let mut side_sort_ns = 0u128;
    let mut bytes_read = 0u64;
    let mut chunks_count = 0u64;
    let mut side_records = 0u64;
    let mut rows = 0usize;
    let frames = plan.frames();
    for frame_index in 0..frames {
        let start = frame_index * plan.batch_rows;
        let count = plan.batch_rows.min(plan.total_rows - start);
        let window = plan.window(start, count);
        let slice = chunk_slice(paths, start, count)?;
        let t = Instant::now();
        let (frame, breakdown) = load_window_direct(slice, &window)?;
        scan_ns += t.elapsed().as_nanos();
        file_io_ns += breakdown.file_io_ns;
        side_sort_ns += breakdown.side_sort_ns;
        bytes_read += breakdown.bytes_read;
        chunks_count += breakdown.chunks;
        rows += frame.row_count;
        side_records += frame.side_records.len() as u64;
    }
    let total_ms = ns_to_ms(scan_ns);
    Ok(PathMetrics {
        implementation: "C2".into(),
        frames,
        rows,
        chunk_read_ms: 0.0,
        aos_convert_ms: 0.0,
        column_build_ms: total_ms,
        frame_input_convert_ms: 0.0,
        load_relation_ms: total_ms,
        // C2 只测 Direct Column Buffers 构建；完整导出由 C2a 测量（含 FrameInput 转换 + encode）。
        encode_ms: None,
        export_total_ms: total_ms,
        complete_export: false,
        encoded_bytes: 0,
        side_records,
        alloc_count: None,
        alloc_bytes: None,
        peak_live_bytes: None,
        direct: Some(DirectMetrics {
            file_io_ms: ns_to_ms(file_io_ns),
            scan_ms: ns_to_ms(scan_ns.saturating_sub(file_io_ns + side_sort_ns)),
            side_sort_ms: ns_to_ms(side_sort_ns),
            bytes_read,
            chunks: chunks_count,
        }),
    })
}

/// C2a: 完整导出 = XCH2 direct scan → Direct Column Buffers → 现有 FrameInput → 现有 XRB1 Encoder。
/// 转换成本与 encode 都计入完整导出时间。
pub fn run_c2a(paths: &[PathBuf], plan: &ExportPlan) -> Result<PathMetrics, SidecarError> {
    let mut direct_ns = 0u128;
    let mut convert_ns = 0u128;
    let mut encode_ns = 0u128;
    let mut file_io_ns = 0u128;
    let mut side_sort_ns = 0u128;
    let mut bytes_read = 0u64;
    let mut chunks_count = 0u64;
    let mut encoded_bytes = 0u64;
    let mut side_records = 0u64;
    let mut rows = 0usize;
    let frames = plan.frames();
    for frame_index in 0..frames {
        let start = frame_index * plan.batch_rows;
        let count = plan.batch_rows.min(plan.total_rows - start);
        let window = plan.window(start, count);
        let slice = chunk_slice(paths, start, count)?;

        let t = Instant::now();
        let (direct_frame, breakdown) = load_window_direct(slice, &window)?;
        direct_ns += t.elapsed().as_nanos();
        file_io_ns += breakdown.file_io_ns;
        side_sort_ns += breakdown.side_sort_ns;
        bytes_read += breakdown.bytes_read;
        chunks_count += breakdown.chunks;
        rows += direct_frame.row_count;
        side_records += direct_frame.side_records.len() as u64;

        let t = Instant::now();
        let input = direct_frame.to_frame_input();
        convert_ns += t.elapsed().as_nanos();

        let t = Instant::now();
        let encoded = encode_frame(&input).map_err(map_xrb1_error)?;
        encode_ns += t.elapsed().as_nanos();
        encoded_bytes += encoded.len() as u64;
    }
    let direct_ms = ns_to_ms(direct_ns);
    let convert_ms = ns_to_ms(convert_ns);
    let encode_ms = ns_to_ms(encode_ns);
    let load_relation_ms = direct_ms + convert_ms;
    Ok(PathMetrics {
        implementation: "C2a".into(),
        frames,
        rows,
        chunk_read_ms: 0.0,
        aos_convert_ms: 0.0,
        column_build_ms: direct_ms,
        frame_input_convert_ms: convert_ms,
        load_relation_ms,
        encode_ms: Some(encode_ms),
        export_total_ms: load_relation_ms + encode_ms,
        complete_export: true,
        encoded_bytes,
        side_records,
        alloc_count: None,
        alloc_bytes: None,
        peak_live_bytes: None,
        direct: Some(DirectMetrics {
            file_io_ms: ns_to_ms(file_io_ns),
            scan_ms: ns_to_ms(direct_ns.saturating_sub(file_io_ns + side_sort_ns)),
            side_sort_ms: ns_to_ms(side_sort_ns),
            bytes_read,
            chunks: chunks_count,
        }),
    })
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryStats {
    pub runs: usize,
    pub p50_ms: f64,
    pub p90_ms: f64,
    pub min_ms: f64,
    pub max_ms: f64,
    pub mean_ms: f64,
}

fn percentile(sorted: &[f64], fraction: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let index = ((sorted.len() as f64 - 1.0) * fraction).round() as usize;
    sorted[index.min(sorted.len() - 1)]
}

pub fn summarize(samples: &[f64]) -> SummaryStats {
    if samples.is_empty() {
        return SummaryStats {
            runs: 0,
            p50_ms: 0.0,
            p90_ms: 0.0,
            min_ms: 0.0,
            max_ms: 0.0,
            mean_ms: 0.0,
        };
    }
    let mut sorted = samples.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let sum: f64 = sorted.iter().sum();
    SummaryStats {
        runs: sorted.len(),
        p50_ms: percentile(&sorted, 0.5),
        p90_ms: percentile(&sorted, 0.9),
        min_ms: sorted[0],
        max_ms: sorted[sorted.len() - 1],
        mean_ms: sum / sorted.len() as f64,
    }
}

// ─── Semantic parity fixtures ───────────────────────────────────────────

fn edge_cell(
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

fn edge_cells() -> Vec<CellRecord> {
    let rich = vec![RichRun {
        text: "富文本".into(),
        bold: true,
        italic: false,
        underline: false,
        underline_style: None,
        strikethrough: false,
        color: Some("FF0000".into()),
        size: Some(11.0),
        family: Some("Calibri".into()),
        vert_align: None,
    }];
    let mut cells = vec![
        edge_cell(0, 0, Some(CellValue::Number(200.0)), Some("=A1*2"), Some("A1:B2"), Some(3), None),
        edge_cell(1, 0, None, Some("=A1*3"), None, Some(0), None),
        edge_cell(2, 0, Some(CellValue::String("#DIV/0!".into())), None, None, Some(1), None),
        edge_cell(3, 0, Some(CellValue::String("#DIV/0!".into())), Some("=A1/0"), None, Some(2), None),
        edge_cell(4, 0, Some(CellValue::Number(1.5)), None, None, Some(4), None),
        edge_cell(5, 0, Some(CellValue::String("ABC".into())), None, None, Some(0), None),
        edge_cell(7, 0, Some(CellValue::Number(2.5)), None, None, Some(5), None),
        edge_cell(0, 1, Some(CellValue::String("hello".into())), None, None, Some(0), Some(rich.clone())),
        edge_cell(1, 1, Some(CellValue::String(String::new())), None, None, Some(0), None),
        edge_cell(3, 1, Some(CellValue::String("中文🚀".into())), None, None, None, None),
        edge_cell(4, 1, Some(CellValue::Number(42.0)), None, None, None, None),
        edge_cell(5, 1, Some(CellValue::String("x".into())), None, None, Some(2), None),
        edge_cell(6, 1, Some(CellValue::String("#N/A".into())), None, None, None, None),
        edge_cell(7, 1, Some(CellValue::String("cached".into())), Some("=B1"), None, None, None),
        edge_cell(0, 2, Some(CellValue::Number(1.0)), None, None, None, None),
        edge_cell(1, 2, Some(CellValue::String("text".into())), None, None, None, None),
        edge_cell(2, 2, Some(CellValue::Boolean(true)), None, None, None, None),
        edge_cell(3, 2, Some(CellValue::String("#DIV/0!".into())), None, None, None, None),
        edge_cell(4, 2, None, Some("=SUM(1,2)"), None, None, None),
        edge_cell(6, 2, Some(CellValue::Number(3.5)), None, None, Some(3), None),
        edge_cell(7, 2, Some(CellValue::String("end".into())), Some(""), None, None, None),
        edge_cell(0, 3, Some(CellValue::Boolean(true)), None, None, None, None),
        edge_cell(1, 3, Some(CellValue::Boolean(false)), None, None, None, None),
        edge_cell(2, 3, Some(CellValue::Number(1.0)), None, None, None, None),
        edge_cell(3, 3, Some(CellValue::String("x".into())), None, None, None, None),
        edge_cell(4, 4, Some(CellValue::Number(3.0)), None, None, None, None),
        edge_cell(5, 4, Some(CellValue::Number(3.5)), None, None, None, None),
        edge_cell(6, 4, Some(CellValue::Number(9.007_199_254_740_993e15)), None, None, None, None),
        edge_cell(7, 4, Some(CellValue::String("bad".into())), None, None, None, None),
        edge_cell(0, 5, Some(CellValue::Number(1.0)), None, None, None, None),
        edge_cell(1, 5, Some(CellValue::String("x".into())), None, None, None, None),
        edge_cell(3, 5, Some(CellValue::String("#N/A".into())), None, None, None, None),
        edge_cell(255, 0, Some(CellValue::Number(9.0)), None, None, Some(1), None),
        edge_cell(256, 0, Some(CellValue::Number(10.0)), Some("=A257+1"), None, None, None),
        edge_cell(256, 1, Some(CellValue::String("after-chunk".into())), None, None, None, None),
        edge_cell(257, 2, Some(CellValue::Boolean(false)), None, None, None, None),
        edge_cell(258, 3, Some(CellValue::Boolean(true)), None, None, Some(4), None),
        edge_cell(259, 4, Some(CellValue::Number(-7.0)), None, None, None, None),
        edge_cell(259, 5, Some(CellValue::String("#REF!".into())), None, None, None, None),
    ];
    cells.sort_by_key(|cell| (cell.row, cell.column));
    cells
}

pub fn generate_edge_fixture(
    dir: &Path,
) -> Result<(Vec<PathBuf>, usize, Vec<u32>, Vec<RelationColumnType>), SidecarError> {
    std::fs::create_dir_all(dir)?;
    let cells = edge_cells();
    let mut chunks: [ChunkData; 2] = [ChunkData::default(), ChunkData::default()];
    for cell in cells {
        let index = cell.row / CHUNK_ROW_COUNT;
        chunks[index].cells.push(cell);
    }
    let mut paths = Vec::new();
    for (index, chunk) in chunks.iter().enumerate() {
        let path = dir.join(format!("edge-chunk-{index}.xch2"));
        chunks::write_chunk(&path, chunk, |_| Ok(()))?;
        paths.push(path);
    }
    let columns: Vec<u32> = (0..6).collect();
    let column_types = vec![
        RelationColumnType::Float64,
        RelationColumnType::Utf8,
        RelationColumnType::Mixed,
        RelationColumnType::Bool,
        RelationColumnType::Int64,
        RelationColumnType::Null,
    ];
    Ok((paths, 260, columns, column_types))
}

fn build_frame_c0(
    paths: &[PathBuf],
    plan: &ExportPlan,
    frame_index: usize,
) -> Result<FrameInput, SidecarError> {
    let start = frame_index * plan.batch_rows;
    let count = plan.batch_rows.min(plan.total_rows - start);
    let window = plan.window(start, count);
    let row_end = start + count;
    let min_column = *plan.columns.first().ok_or_else(|| SidecarError::InvalidRequest("导出列不能为空".into()))?;
    let max_column = *plan.columns.last().ok_or_else(|| SidecarError::InvalidRequest("导出列不能为空".into()))?;
    let slice = chunk_slice(paths, start, count)?;
    let mut cells = Vec::new();
    for path in slice {
        let chunk = chunks::read_chunk(path, min_column as usize..=max_column as usize, false)?;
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
    build_relation_input(&window, &cells).map_err(map_xrb1_error)
}

fn build_frame_c1(
    paths: &[PathBuf],
    plan: &ExportPlan,
    frame_index: usize,
) -> Result<FrameInput, SidecarError> {
    let start = frame_index * plan.batch_rows;
    let count = plan.batch_rows.min(plan.total_rows - start);
    let window = plan.window(start, count);
    let min_column = *plan.columns.first().ok_or_else(|| SidecarError::InvalidRequest("导出列不能为空".into()))?;
    let max_column = *plan.columns.last().ok_or_else(|| SidecarError::InvalidRequest("导出列不能为空".into()))?;
    let slice = chunk_slice(paths, start, count)?;
    let mut builder = FrameBuilder::new(&window).map_err(map_xrb1_error)?;
    for path in slice {
        let chunk = chunks::read_chunk(path, min_column as usize..=max_column as usize, false)?;
        for cell in chunk.cells {
            builder.push_cell(cell);
        }
    }
    Ok(builder.finish())
}

fn build_frame_c2(
    paths: &[PathBuf],
    plan: &ExportPlan,
    frame_index: usize,
) -> Result<FrameInput, SidecarError> {
    let start = frame_index * plan.batch_rows;
    let count = plan.batch_rows.min(plan.total_rows - start);
    let window = plan.window(start, count);
    let slice = chunk_slice(paths, start, count)?;
    let (frame, _) = load_window_direct(slice, &window)?;
    Ok(frame.to_frame_input())
}

fn validate_frame(
    paths: &[PathBuf],
    plan: &ExportPlan,
    frame_index: usize,
) -> Result<(), String> {
    let c0 = build_frame_c0(paths, plan, frame_index)
        .map_err(|error| format!("C0 frame {frame_index}: {error}"))?;
    let c1 = build_frame_c1(paths, plan, frame_index)
        .map_err(|error| format!("C1 frame {frame_index}: {error}"))?;
    let c2 = build_frame_c2(paths, plan, frame_index)
        .map_err(|error| format!("C2 frame {frame_index}: {error}"))?;
    let bytes0 = encode_frame(&c0).map_err(|error| format!("C0 encode {frame_index}: {error}"))?;
    let bytes1 = encode_frame(&c1).map_err(|error| format!("C1 encode {frame_index}: {error}"))?;
    let bytes2 = encode_frame(&c2).map_err(|error| format!("C2 encode {frame_index}: {error}"))?;
    if bytes0 != bytes1 {
        return Err(format!(
            "C1 XRB1 bytes differ from C0 at frame {frame_index} (len C0={} C1={})",
            bytes0.len(),
            bytes1.len()
        ));
    }
    if bytes0 != bytes2 {
        return Err(format!(
            "C2 XRB1 bytes differ from C0 at frame {frame_index} (len C0={} C2={})",
            bytes0.len(),
            bytes2.len()
        ));
    }
    Ok(())
}

pub fn validate_all(
    paths: &[PathBuf],
    plan: &ExportPlan,
    frame_indices: Option<&[usize]>,
) -> Result<usize, String> {
    let total_frames = plan.frames();
    if let Some(indices) = frame_indices {
        let mut checked = 0;
        for &index in indices {
            if index >= total_frames {
                return Err(format!("frame index {index} 超出范围 {total_frames}"));
            }
            validate_frame(paths, plan, index)?;
            checked += 1;
        }
        return Ok(checked);
    }
    for index in 0..total_frames {
        validate_frame(paths, plan, index)?;
    }
    Ok(total_frames)
}
