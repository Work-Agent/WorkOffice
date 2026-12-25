//! C1: CellRecord -> ColumnBuilder/FrameInput，不构造 Vec<SourceCell>。
//! 语义与 `xrb1::relation::build_relation_input` 保持一致；
//! 在 benchmark 内先通过字节级 parity 校验，再用于计时对比。

use xrb1::column::{ColumnData, ColumnInput, SystemColumn};
use xrb1::encoder::{ExportError, FrameInput, FrameStatus};
use xrb1::mixed::MixedValue;
use xrb1::relation::{is_excel_error, RelationColumnType, RelationOptions, RelationWindow};
use xrb1::side_table::{
    SideRecord, FORMULA_FLAG_AUX_IS_FORMULA_TEXT, FORMULA_FLAG_CACHED_VALUE_EXISTS,
    FORMULA_FLAG_CACHED_VALUE_EXPORTED,
};

use crate::{CellRecord, CellValue, SYSTEM_STYLE_INDEX_NAME};

const MAX_SAFE_INTEGER_F64: f64 = 9_007_199_254_740_991.0; // 2^53 - 1

fn raw_text(value: CellValue) -> String {
    match value {
        CellValue::String(text) => text,
        CellValue::Number(number) => format!("{number}"),
        CellValue::Boolean(flag) => {
            if flag {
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
            RelationColumnType::Mixed => ColumnBuilder::Mixed(vec![MixedValue::Null; row_count]),
        }
    }

    fn set_typed(
        &mut self,
        row: usize,
        value: CellValue,
        ordinal: u16,
        side_records: &mut Vec<SideRecord>,
    ) {
        match self {
            ColumnBuilder::Null { .. } => {
                side_records.push(SideRecord::type_mismatch(
                    ordinal,
                    row as u32,
                    raw_text(value),
                ));
            }
            ColumnBuilder::Float64(values) => match value {
                CellValue::Number(number) if number.is_finite() => values[row] = Some(number),
                other => {
                    side_records.push(SideRecord::type_mismatch(
                        ordinal,
                        row as u32,
                        raw_text(other),
                    ));
                }
            },
            ColumnBuilder::Int64(values) => match value {
                CellValue::Number(number)
                    if number.is_finite()
                        && number.fract() == 0.0
                        && number.abs() <= MAX_SAFE_INTEGER_F64 =>
                {
                    values[row] = Some(number as i64);
                }
                other => {
                    side_records.push(SideRecord::type_mismatch(
                        ordinal,
                        row as u32,
                        raw_text(other),
                    ));
                }
            },
            ColumnBuilder::Bool(values) => match value {
                CellValue::Boolean(flag) => values[row] = Some(flag),
                other => {
                    side_records.push(SideRecord::type_mismatch(
                        ordinal,
                        row as u32,
                        raw_text(other),
                    ));
                }
            },
            ColumnBuilder::Utf8(values) => match value {
                CellValue::String(text) => values[row] = Some(text),
                other => {
                    side_records.push(SideRecord::type_mismatch(
                        ordinal,
                        row as u32,
                        raw_text(other),
                    ));
                }
            },
            ColumnBuilder::Mixed(values) => {
                values[row] = match value {
                    CellValue::Number(number) => MixedValue::Float64(number),
                    CellValue::Boolean(flag) => MixedValue::Bool(flag),
                    CellValue::String(text) => MixedValue::Utf8(text),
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

pub struct FrameBuilder {
    row_start: usize,
    row_end: usize,
    columns: Vec<u32>,
    column_types: Vec<RelationColumnType>,
    options: RelationOptions,
    builders: Vec<ColumnBuilder>,
    style_columns: Vec<Vec<i64>>,
    side_records: Vec<SideRecord>,
}

impl FrameBuilder {
    pub fn new(window: &RelationWindow) -> Result<Self, ExportError> {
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
        let builders = window
            .column_types
            .iter()
            .map(|kind| ColumnBuilder::new(*kind, window.row_count))
            .collect();
        let style_columns = if window.options.include_style_index {
            (0..window.columns.len())
                .map(|_| vec![0i64; window.row_count])
                .collect()
        } else {
            Vec::new()
        };
        Ok(Self {
            row_start: window.row_start,
            row_end,
            columns: window.columns.clone(),
            column_types: window.column_types.clone(),
            options: window.options.clone(),
            builders,
            style_columns,
            side_records: Vec::new(),
        })
    }

    pub fn push_cell(&mut self, cell: CellRecord) {
        if cell.row < self.row_start || cell.row >= self.row_end {
            return;
        }
        let Ok(ordinal) = self.columns.binary_search(&(cell.column as u32)) else {
            return;
        };
        let row = cell.row - self.row_start;
        if !self.style_columns.is_empty() {
            self.style_columns[ordinal][row] = cell.style_index.unwrap_or(0) as i64;
        }
        let CellRecord {
            value,
            formula,
            style_index: _,
            array_ref: _,
            rich: _,
            row: _,
            column: _,
        } = cell;
        let has_formula = formula.is_some();
        if let Some(formula) = formula {
            let mut flags = 0u8;
            let aux = if self.options.include_formula && !formula.is_empty() {
                flags |= FORMULA_FLAG_AUX_IS_FORMULA_TEXT;
                Some(formula)
            } else {
                None
            };
            let cached_exists = value.is_some();
            let cached_exported = self.options.include_cached_value && cached_exists;
            if cached_exists {
                flags |= FORMULA_FLAG_CACHED_VALUE_EXISTS;
            }
            if cached_exported {
                flags |= FORMULA_FLAG_CACHED_VALUE_EXPORTED;
            }
            self.side_records.push(SideRecord::formula(
                ordinal as u16,
                row as u32,
                flags,
                aux,
            ));
        }
        if has_formula && !self.options.include_cached_value {
            self.builders[ordinal].set_null(row);
            return;
        }
        let Some(value) = value else {
            self.builders[ordinal].set_null(row);
            return;
        };
        if let CellValue::String(text) = value {
            if is_excel_error(&text) {
                if self.options.preserve_errors {
                    self.side_records
                        .push(SideRecord::error(ordinal as u16, row as u32, text));
                }
                match &mut self.builders[ordinal] {
                    ColumnBuilder::Mixed(_) => {
                        self.builders[ordinal].set_mixed_error(row, self.options.preserve_errors)
                    }
                    other => other.set_null(row),
                }
                return;
            }
            self.builders[ordinal].set_typed(row, CellValue::String(text), ordinal as u16, &mut self.side_records);
            return;
        }
        self.builders[ordinal].set_typed(row, value, ordinal as u16, &mut self.side_records);
    }

    pub fn finish(self) -> FrameInput {
        let mut columns: Vec<ColumnInput> = self
            .builders
            .into_iter()
            .zip(self.columns.iter())
            .map(|(builder, source_column)| builder.into_column(*source_column))
            .collect();
        if self.options.include_style_index {
            for (values, source_column) in self.style_columns.into_iter().zip(self.columns.iter()) {
                let data = ColumnData::Int64(values.into_iter().map(Some).collect());
                columns.push(
                    ColumnInput::new(
                        *source_column,
                        format!("{SYSTEM_STYLE_INDEX_NAME}_c{source_column}"),
                        data,
                    )
                    .with_system(SystemColumn::StyleIndex),
                );
            }
        }
        let _ = &self.column_types;
        FrameInput {
            status: FrameStatus::Ok,
            sequence: 0,
            row_offset: 0,
            last: true,
            columns,
            side_records: self.side_records,
            error: None,
            max_bytes: None,
        }
    }
}
