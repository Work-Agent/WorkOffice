//! XLSX CellRecord（中立输入）→ ColumnInput/FrameInput 的关系构建层。
//!
//! 这一层负责 Excel 语义到 XRB1 列式输入的转换：严格类型、公式缓存事实、
//! 错误值、Mixed、styleIndex 系统列、稀疏/空行填充。它不读 chunk、不碰 WASM，
//! 便于在 xrb1 crate 内独立测试。

use super::column::{ColumnData, ColumnInput, SystemColumn};
use super::encoder::{ExportError, FrameInput, FrameStatus};
use super::mixed::MixedValue;
use super::side_table::{
    SideRecord, FORMULA_FLAG_AUX_IS_FORMULA_TEXT, FORMULA_FLAG_CACHED_VALUE_EXISTS,
    FORMULA_FLAG_CACHED_VALUE_EXPORTED,
};

pub const SYSTEM_STYLE_INDEX_NAME: &str = "__styleIndex";
pub const MAX_SAFE_INTEGER_F64: f64 = 9_007_199_254_740_991.0; // 2^53 - 1

#[derive(Clone, Debug, PartialEq)]
pub enum SourceValue {
    String(String),
    Number(f64),
    Bool(bool),
}

#[derive(Clone, Debug, PartialEq)]
pub struct SourceCell {
    pub row: usize,
    pub column: usize,
    pub value: Option<SourceValue>,
    pub formula: Option<String>,
    pub style_index: Option<usize>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RelationColumnType {
    Null,
    Float64,
    Int64,
    Bool,
    Utf8,
    Mixed,
}

impl RelationColumnType {
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "null" => Some(Self::Null),
            "float64" => Some(Self::Float64),
            "int64" => Some(Self::Int64),
            "bool" => Some(Self::Bool),
            "utf8" => Some(Self::Utf8),
            "mixed" => Some(Self::Mixed),
            _ => None,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Null => "null",
            Self::Float64 => "float64",
            Self::Int64 => "int64",
            Self::Bool => "bool",
            Self::Utf8 => "utf8",
            Self::Mixed => "mixed",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelationOptions {
    pub include_formula: bool,
    pub include_cached_value: bool,
    pub preserve_errors: bool,
    pub include_style_index: bool,
}

impl Default for RelationOptions {
    fn default() -> Self {
        Self {
            include_formula: false,
            include_cached_value: true,
            preserve_errors: true,
            include_style_index: false,
        }
    }
}

#[derive(Clone, Debug)]
pub struct RelationWindow {
    /// 绝对 0-based 起始行
    pub row_start: usize,
    pub row_count: usize,
    /// 选中的绝对 0-based 源列号（严格递增、在 range 内）
    pub columns: Vec<u32>,
    /// 与 columns 一一对应的严格类型提示
    pub column_types: Vec<RelationColumnType>,
    pub options: RelationOptions,
}

impl RelationWindow {
    pub fn page_row_offset(&self) -> usize {
        self.row_start
    }
}

const EXCEL_ERRORS: &[&str] = &[
    "#DIV/0!", "#N/A", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#NULL!", "#SPILL!", "#CALC!",
];

pub fn is_excel_error(text: &str) -> bool {
    EXCEL_ERRORS.contains(&text)
}

fn raw_text(value: &SourceValue) -> String {
    match value {
        SourceValue::String(text) => text.clone(),
        SourceValue::Number(number) => format!("{number}"),
        SourceValue::Bool(flag) => {
            if *flag {
                "true".to_string()
            } else {
                "false".to_string()
            }
        }
    }
}

enum ColumnBuilder {
    Null { row_count: usize },
    Float64(Vec<Option<f64>>),
    Int64(Vec<Option<i64>>),
    Bool(Vec<Option<bool>>),
    Utf8(Vec<Option<String>>),
    Mixed(Vec<MixedValue>),
}

impl ColumnBuilder {
    fn new(kind: RelationColumnType, row_count: usize) -> Self {
        match kind {
            RelationColumnType::Null => ColumnBuilder::Null { row_count },
            RelationColumnType::Float64 => ColumnBuilder::Float64(vec![None; row_count]),
            RelationColumnType::Int64 => ColumnBuilder::Int64(vec![None; row_count]),
            RelationColumnType::Bool => ColumnBuilder::Bool(vec![None; row_count]),
            RelationColumnType::Utf8 => ColumnBuilder::Utf8(vec![None; row_count]),
            RelationColumnType::Mixed => {
                ColumnBuilder::Mixed(vec![MixedValue::Null; row_count])
            }
        }
    }

    fn set_typed(
        &mut self,
        row: usize,
        value: Option<&SourceValue>,
        ordinal: u16,
        side_records: &mut Vec<SideRecord>,
    ) {
        let Some(value) = value else {
            return;
        };
        match self {
            ColumnBuilder::Null { .. } => {
                side_records.push(SideRecord::type_mismatch(
                    ordinal,
                    row as u32,
                    raw_text(value),
                ));
            }
            ColumnBuilder::Float64(values) => match value {
                SourceValue::Number(number) if number.is_finite() => {
                    values[row] = Some(*number);
                }
                _ => {
                    side_records.push(SideRecord::type_mismatch(
                        ordinal,
                        row as u32,
                        raw_text(value),
                    ));
                }
            },
            ColumnBuilder::Int64(values) => match value {
                SourceValue::Number(number)
                    if number.is_finite()
                        && number.fract() == 0.0
                        && number.abs() <= MAX_SAFE_INTEGER_F64 =>
                {
                    values[row] = Some(*number as i64);
                }
                _ => {
                    side_records.push(SideRecord::type_mismatch(
                        ordinal,
                        row as u32,
                        raw_text(value),
                    ));
                }
            },
            ColumnBuilder::Bool(values) => match value {
                SourceValue::Bool(flag) => values[row] = Some(*flag),
                _ => {
                    side_records.push(SideRecord::type_mismatch(
                        ordinal,
                        row as u32,
                        raw_text(value),
                    ));
                }
            },
            ColumnBuilder::Utf8(values) => match value {
                SourceValue::String(text) => values[row] = Some(text.clone()),
                _ => {
                    side_records.push(SideRecord::type_mismatch(
                        ordinal,
                        row as u32,
                        raw_text(value),
                    ));
                }
            },
            ColumnBuilder::Mixed(values) => {
                values[row] = match value {
                    SourceValue::Number(number) => MixedValue::Float64(*number),
                    SourceValue::Bool(flag) => MixedValue::Bool(*flag),
                    SourceValue::String(text) => MixedValue::Utf8(text.clone()),
                };
            }
        }
    }

    fn set_null(&mut self, row: usize) {
        match self {
            ColumnBuilder::Null { .. } => {}
            ColumnBuilder::Float64(values) => values[row] = None,
            ColumnBuilder::Int64(values) => values[row] = None,
            ColumnBuilder::Bool(values) => values[row] = None,
            ColumnBuilder::Utf8(values) => values[row] = None,
            ColumnBuilder::Mixed(values) => values[row] = MixedValue::Null,
        }
    }

    fn set_mixed_error(&mut self, row: usize, preserve_errors: bool) {
        if let ColumnBuilder::Mixed(values) = self {
            values[row] = if preserve_errors {
                MixedValue::Error
            } else {
                MixedValue::Null
            };
        }
    }

    fn into_column(self, source_column: u32) -> ColumnInput {
        let name = format!("c{source_column}");
        match self {
            ColumnBuilder::Null { row_count } => {
                ColumnInput::new(source_column, name, ColumnData::Null { row_count })
            }
            ColumnBuilder::Float64(values) => {
                ColumnInput::new(source_column, name, ColumnData::Float64(values))
            }
            ColumnBuilder::Int64(values) => {
                ColumnInput::new(source_column, name, ColumnData::Int64(values))
            }
            ColumnBuilder::Bool(values) => {
                ColumnInput::new(source_column, name, ColumnData::Bool(values))
            }
            ColumnBuilder::Utf8(values) => {
                ColumnInput::new(source_column, name, ColumnData::Utf8(values))
            }
            ColumnBuilder::Mixed(values) => {
                ColumnInput::new(source_column, name, ColumnData::Mixed(values))
            }
        }
    }
}

/// 把窗口内 CellRecord（中立 SourceCell）转换为 FrameInput（status=Ok, sequence/row_offset=0, last=true）。
/// 行号约定：SourceCell.row 为绝对 0-based 行；side record 的 row_offset 为本帧相对行号（0..row_count）。
pub fn build_relation_input(
    window: &RelationWindow,
    cells: &[SourceCell],
) -> Result<FrameInput, ExportError> {
    if window.columns.is_empty() {
        return Err(ExportError::InvalidInput("导出列不能为空".into()));
    }
    if window.column_types.len() != window.columns.len() {
        return Err(ExportError::InvalidInput(
            "column_types 数量必须与 columns 一致".into(),
        ));
    }
    for pair in window.columns.windows(2) {
        if pair[0] >= pair[1] {
            return Err(ExportError::InvalidInput(
                "columns 必须严格递增且不重复".into(),
            ));
        }
    }
    let row_end = window
        .row_start
        .checked_add(window.row_count)
        .ok_or_else(|| ExportError::InvalidInput("行范围溢出".into()))?;
    let mut builders: Vec<ColumnBuilder> = window
        .column_types
        .iter()
        .map(|kind| ColumnBuilder::new(*kind, window.row_count))
        .collect();
    // 每个源列一个 styleIndex 伴随列（Excel 样式是逐单元格的，不能按行共享）
    let mut style_columns: Vec<Vec<Option<i64>>> = if window.options.include_style_index {
        (0..window.columns.len())
            .map(|_| vec![Some(0); window.row_count])
            .collect()
    } else {
        Vec::new()
    };
    let mut side_records: Vec<SideRecord> = Vec::new();

    // 直接按输入顺序填充列缓冲（chunk 读取路径已按 (row, column) 排序）；
    // 不再构建 HashMap<坐标, &SourceCell> 逐格查找，避免大表每帧额外 4 万次哈希。
    for cell in cells {
        if cell.row < window.row_start || cell.row >= row_end {
            continue;
        }
        let Ok(ordinal) = window.columns.binary_search(&(cell.column as u32)) else {
            continue;
        };
        let row = cell.row - window.row_start;
        if !style_columns.is_empty() {
            style_columns[ordinal][row] = Some(cell.style_index.unwrap_or(0) as i64);
        }
        let has_formula = cell.formula.is_some();
        if let Some(formula) = &cell.formula {
            let mut flags = 0u8;
            let aux = if window.options.include_formula && !formula.is_empty() {
                flags |= FORMULA_FLAG_AUX_IS_FORMULA_TEXT;
                Some(formula.clone())
            } else {
                None
            };
            let cached_exists = cell.value.is_some();
            let cached_exported = window.options.include_cached_value && cached_exists;
            if cached_exists {
                flags |= FORMULA_FLAG_CACHED_VALUE_EXISTS;
            }
            if cached_exported {
                flags |= FORMULA_FLAG_CACHED_VALUE_EXPORTED;
            }
            side_records.push(SideRecord::formula(
                ordinal as u16,
                row as u32,
                flags,
                aux,
            ));
        }
        let value = if has_formula && !window.options.include_cached_value {
            None
        } else {
            cell.value.as_ref()
        };
        let Some(value) = value else {
            builders[ordinal].set_null(row);
            continue;
        };
        if let SourceValue::String(text) = value {
            if is_excel_error(text) {
                if window.options.preserve_errors {
                    side_records.push(SideRecord::error(ordinal as u16, row as u32, text.clone()));
                }
                match &mut builders[ordinal] {
                    ColumnBuilder::Mixed(_) => {
                        builders[ordinal].set_mixed_error(row, window.options.preserve_errors)
                    }
                    other => other.set_null(row),
                }
                continue;
            }
        }
        builders[ordinal].set_typed(row, Some(value), ordinal as u16, &mut side_records);
    }

    let mut columns: Vec<ColumnInput> = builders
        .into_iter()
        .zip(window.columns.iter())
        .map(|(builder, source_column)| builder.into_column(*source_column))
        .collect();
    if window.options.include_style_index {
        for (values, source_column) in style_columns.into_iter().zip(window.columns.iter()) {
            columns.push(
                ColumnInput::new(
                    *source_column,
                    format!("{SYSTEM_STYLE_INDEX_NAME}_c{source_column}"),
                    ColumnData::Int64(values),
                )
                .with_system(SystemColumn::StyleIndex),
            );
        }
    }
    Ok(FrameInput {
        status: FrameStatus::Ok,
        sequence: 0,
        row_offset: 0,
        last: true,
        columns,
        side_records,
        error: None,
        max_bytes: None,
    })
}
