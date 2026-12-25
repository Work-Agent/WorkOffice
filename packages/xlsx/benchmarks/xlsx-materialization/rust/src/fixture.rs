//! Deterministic XCH2 fixture generator (Dataset A numeric / Dataset B mixed).
//! Generates chunk files at runtime; no binary fixtures are committed.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::{chunks, CellRecord, CellValue, ChunkData, RichRun, SidecarError};

pub const CHUNK_ROW_COUNT: usize = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DatasetKind {
    Numeric,
    Mixed,
}

impl DatasetKind {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "numeric" => Some(Self::Numeric),
            "mixed" => Some(Self::Mixed),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Numeric => "numeric",
            Self::Mixed => "mixed",
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FixtureStats {
    pub dataset: String,
    pub rows: usize,
    pub cols: usize,
    pub logical_cells: u64,
    pub stored_cells: u64,
    pub chunks: u64,
    pub chunk_bytes: u64,
    pub value_none: u64,
    pub value_number: u64,
    pub value_bool: u64,
    pub value_string: u64,
    pub string_bytes: u64,
    pub empty_string_cells: u64,
    pub error_cells: u64,
    pub formula_cells: u64,
    pub formula_bytes: u64,
    pub array_ref_cells: u64,
    pub rich_cells: u64,
    pub style_cells: u64,
}

const MIXED_TYPES: [&str; 20] = [
    "int64", "float64", "int64", "float64", "int64", "float64", "int64", "float64", "int64",
    "float64", "utf8", "utf8", "utf8", "utf8", "bool", "int64", "mixed", "int64", "float64",
    "utf8",
];

pub fn column_type(dataset: DatasetKind, col: usize) -> &'static str {
    match dataset {
        DatasetKind::Numeric => "float64",
        DatasetKind::Mixed => MIXED_TYPES[col % MIXED_TYPES.len()],
    }
}

fn mixed_string(seed: usize, col: usize, row: usize) -> String {
    match col % 20 {
        10 => {
            const REGIONS: [&str; 7] = ["华东", "华南", "华北", "西南", "华中", "东北", "西北"];
            REGIONS[(row + seed) % REGIONS.len()].to_string()
        }
        11 => format!("SKU-{:06}", (row * 37 + col * 11 + seed) % 50_000),
        12 => {
            const NOTES: [&str; 8] = [
                "订单商品明细说明-华东仓-批次备货核对备注",
                "备注：客户要求加急发货 🚚✨ 请核对收货地址与发票信息",
                "商品规格：标准装/礼盒装，含税单价与折扣说明",
                "跨区调拨记录：入库批次、质检状态与库位编码",
                "客户反馈：包装完好，配送及时，请勿拆分包裹",
                "财务备注：月结客户，对账单编号与税率说明",
                "仓储说明：恒温保存，避免阳光直射，先进先出",
                "售后备注：七天内支持换货，保留原始包装与吊牌",
            ];
            NOTES[(row + seed) % NOTES.len()].to_string()
        }
        13 => {
            if row % 23 == 0 {
                String::new()
            } else {
                format!("描述-{}", (row + seed) % 997)
            }
        }
        19 => {
            const CHANNELS: [&str; 9] = [
                "直营", "经销商", "电商", "商超", "团购", "跨境", "代理", "门店", "其他",
            ];
            CHANNELS[(row / 5 + seed) % CHANNELS.len()].to_string()
        }
        _ => format!("文本-{}", (row + seed) % 500),
    }
}

fn make_rich(row: usize) -> Vec<RichRun> {
    vec![
        RichRun {
            text: format!("富文本-{row}-"),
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

fn push_mixed_cell(
    stats: &mut FixtureStats,
    cells: &mut Vec<CellRecord>,
    row: usize,
    col: usize,
    seed: usize,
) {
    let kind = col % 20;
    if (kind == 2 && row % 19 == 0)
        || (kind == 13 && row % 29 == 0)
        || (kind == 3 && row % 31 == 0)
        || (kind == 19 && row % 5 == 0)
    {
        return;
    }
    let mut style_index: Option<usize> = None;
    let mut formula: Option<String> = None;
    let mut array_ref: Option<String> = None;
    let mut rich: Option<Vec<RichRun>> = None;
    let value = match kind {
        0 => Some(CellValue::Number(((row as u64 * 2027 + 11 + seed as u64) % 100_000) as f64)),
        1 => Some(CellValue::Number(
            (((row as u64 * 31 + 7 + seed as u64) % 100_000) as f64) / 3.0,
        )),
        2 => Some(CellValue::Number((row % 5_000) as f64)),
        3 => Some(CellValue::Number(
            (((row as u64 * 17 + seed as u64) % 10_007) as f64) / 7.0,
        )),
        4 => Some(CellValue::Number(((row as u64 * 13 + 3) % 50_000) as f64)),
        5 => Some(CellValue::Number(
            (((row as u64 * 29 + 5) % 50_000) as f64) / 9.0,
        )),
        6 => Some(CellValue::Number(((row as u64 * 43 + 9) % 100_000) as f64)),
        7 => Some(CellValue::Number(
            (((row as u64 * 19 + 1) % 100_000) as f64) / 11.0,
        )),
        8 => Some(CellValue::Number((row % 20_000) as f64)),
        9 => Some(CellValue::Number(
            (((row as u64 * 23 + 4) % 100_000) as f64) / 13.0,
        )),
        10 => Some(CellValue::String(mixed_string(seed, col, row))),
        11 => Some(CellValue::String(mixed_string(seed, col, row))),
        12 => {
            if row % 64 == 0 {
                rich = Some(make_rich(row));
            }
            Some(CellValue::String(mixed_string(seed, col, row)))
        }
        13 => {
            if row % 128 == 0 {
                rich = Some(make_rich(row));
            }
            Some(CellValue::String(mixed_string(seed, col, row)))
        }
        14 => Some(CellValue::Boolean((row + seed) % 2 == 0)),
        15 => {
            style_index = Some(1);
            Some(CellValue::Number((45_000 + row % 3_000) as f64))
        }
        16 => {
            if row % 3 == 0 {
                style_index = Some(2);
            }
            match (row + seed) % 6 {
                0 => Some(CellValue::Number((row % 1_000) as f64)),
                1 => Some(CellValue::String(format!("文本-{}", (row + seed) % 500))),
                2 => Some(CellValue::Boolean(row % 2 == 0)),
                3 => Some(CellValue::String("#DIV/0!".to_string())),
                4 => Some(CellValue::Number((row as f64) * 0.5)),
                _ => Some(CellValue::String("混合".to_string())),
            }
        }
        17 => {
            if row % 8 == 0 {
                formula = Some(format!("=C{}+1", row + 1));
                if row % 16 == 0 {
                    array_ref = Some("A1:B2".to_string());
                }
            }
            Some(CellValue::Number((row % 1_000) as f64))
        }
        18 => {
            if row % 11 == 0 {
                formula = Some(format!("=SUM(A{}:A{})", row + 1, row + 5));
                None
            } else {
                Some(CellValue::Number(
                    (((row as u64 * 13) % 10_000) as f64) / 4.0,
                ))
            }
        }
        _ => Some(CellValue::String(mixed_string(seed, col, row))),
    };
    let mut color_style = style_index;
    if kind == 0 && row % 7 == 0 {
        color_style = Some(0);
    }
    let record = CellRecord {
        row,
        column: col,
        value,
        formula,
        array_ref,
        style_index: color_style,
        rich,
    };
    stats.stored_cells += 1;
    if let Some(value) = &record.value {
        match value {
            CellValue::Number(_) => stats.value_number += 1,
            CellValue::Boolean(_) => stats.value_bool += 1,
            CellValue::String(text) => {
                stats.value_string += 1;
                stats.string_bytes += text.len() as u64;
                if text.is_empty() {
                    stats.empty_string_cells += 1;
                }
                if matches!(
                    text.as_str(),
                    "#DIV/0!" | "#N/A" | "#VALUE!" | "#REF!" | "#NAME?" | "#NUM!" | "#NULL!"
                        | "#SPILL!" | "#CALC!"
                ) {
                    stats.error_cells += 1;
                }
            }
        }
    } else {
        stats.value_none += 1;
    }
    if let Some(formula) = &record.formula {
        stats.formula_cells += 1;
        stats.formula_bytes += formula.len() as u64;
    }
    if record.array_ref.is_some() {
        stats.array_ref_cells += 1;
    }
    if record.rich.is_some() {
        stats.rich_cells += 1;
    }
    if record.style_index.is_some() {
        stats.style_cells += 1;
    }
    cells.push(record);
}

pub fn generate_dataset(
    dir: &Path,
    dataset: DatasetKind,
    rows: usize,
    cols: usize,
    seed: usize,
) -> Result<(Vec<PathBuf>, FixtureStats), SidecarError> {
    fs::create_dir_all(dir)?;
    let mut paths = Vec::new();
    let mut stats = FixtureStats {
        dataset: dataset.as_str().to_string(),
        rows,
        cols,
        logical_cells: (rows as u64) * (cols as u64),
        stored_cells: 0,
        chunks: 0,
        chunk_bytes: 0,
        value_none: 0,
        value_number: 0,
        value_bool: 0,
        value_string: 0,
        string_bytes: 0,
        empty_string_cells: 0,
        error_cells: 0,
        formula_cells: 0,
        formula_bytes: 0,
        array_ref_cells: 0,
        rich_cells: 0,
        style_cells: 0,
    };

    let chunk_count = rows.div_ceil(CHUNK_ROW_COUNT);
    for chunk_index in 0..chunk_count {
        let start_row = chunk_index * CHUNK_ROW_COUNT;
        let end_row = (start_row + CHUNK_ROW_COUNT).min(rows);
        let mut cells = Vec::with_capacity((end_row - start_row) * cols);
        for row in start_row..end_row {
            for col in 0..cols {
                match dataset {
                    DatasetKind::Numeric => {
                        let value = (((row + 1) as u64 * 31 + col as u64 * 7) % 100_000) as f64;
                        cells.push(CellRecord {
                            row,
                            column: col,
                            value: Some(CellValue::Number(value)),
                            formula: None,
                            array_ref: None,
                            style_index: None,
                            rich: None,
                        });
                        stats.stored_cells += 1;
                        stats.value_number += 1;
                    }
                    DatasetKind::Mixed => {
                        push_mixed_cell(&mut stats, &mut cells, row, col, seed);
                    }
                }
            }
        }
        let chunk = ChunkData { cells, rows: Vec::new() };
        let file_name = format!("chunk-{chunk_index:06}.xch2");
        let path = dir.join(&file_name);
        chunks::write_chunk(&path, &chunk, |_| Ok(()))?;
        let bytes = fs::metadata(&path)?.len();
        stats.chunks += 1;
        stats.chunk_bytes += bytes;
        paths.push(path);
    }
    Ok((paths, stats))
}
