//! 列输入模型与列级 buffer 编码（规范 §5.2 / §5.4）。

use super::encoder::ExportError;
use super::frame::{
    fnv1a32, write_f64_le, write_i64_le, write_u32_le, COL_FLAG_HAS_NULLS,
    COL_FLAG_HAS_VALIDITY, COL_FLAG_SYSTEM_STYLE_INDEX, TYPE_BOOL, TYPE_FLOAT64,
    TYPE_INT64, TYPE_MIXED, TYPE_NULL, TYPE_UTF8,
};
use super::mixed::{encode_mixed, MixedValue};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ColumnType {
    Null,
    Float64,
    Int64,
    Bool,
    Utf8,
    Mixed,
}

impl ColumnType {
    pub fn code(self) -> u8 {
        match self {
            ColumnType::Null => TYPE_NULL,
            ColumnType::Float64 => TYPE_FLOAT64,
            ColumnType::Int64 => TYPE_INT64,
            ColumnType::Bool => TYPE_BOOL,
            ColumnType::Utf8 => TYPE_UTF8,
            ColumnType::Mixed => TYPE_MIXED,
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            ColumnType::Null => "null",
            ColumnType::Float64 => "float64",
            ColumnType::Int64 => "int64",
            ColumnType::Bool => "bool",
            ColumnType::Utf8 => "utf8",
            ColumnType::Mixed => "mixed",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SystemColumn {
    StyleIndex,
}

#[derive(Clone, Debug)]
pub enum ColumnData {
    Null { row_count: usize },
    Float64(Vec<Option<f64>>),
    Int64(Vec<Option<i64>>),
    Bool(Vec<Option<bool>>),
    Utf8(Vec<Option<String>>),
    Mixed(Vec<MixedValue>),
}

impl ColumnData {
    pub fn row_count(&self) -> usize {
        match self {
            ColumnData::Null { row_count } => *row_count,
            ColumnData::Float64(values) => values.len(),
            ColumnData::Int64(values) => values.len(),
            ColumnData::Bool(values) => values.len(),
            ColumnData::Utf8(values) => values.len(),
            ColumnData::Mixed(values) => values.len(),
        }
    }

    pub fn column_type(&self) -> ColumnType {
        match self {
            ColumnData::Null { .. } => ColumnType::Null,
            ColumnData::Float64(_) => ColumnType::Float64,
            ColumnData::Int64(_) => ColumnType::Int64,
            ColumnData::Bool(_) => ColumnType::Bool,
            ColumnData::Utf8(_) => ColumnType::Utf8,
            ColumnData::Mixed(_) => ColumnType::Mixed,
        }
    }

    pub fn slice(&self, start: usize, len: usize) -> ColumnData {
        match self {
            ColumnData::Null { .. } => ColumnData::Null { row_count: len },
            ColumnData::Float64(values) => {
                ColumnData::Float64(values[start..start + len].to_vec())
            }
            ColumnData::Int64(values) => ColumnData::Int64(values[start..start + len].to_vec()),
            ColumnData::Bool(values) => ColumnData::Bool(values[start..start + len].to_vec()),
            ColumnData::Utf8(values) => ColumnData::Utf8(values[start..start + len].to_vec()),
            ColumnData::Mixed(values) => ColumnData::Mixed(values[start..start + len].to_vec()),
        }
    }
}

#[derive(Clone, Debug)]
pub struct ColumnInput {
    pub source_column: u32,
    pub name: String,
    pub system: Option<SystemColumn>,
    pub data: ColumnData,
}

impl ColumnInput {
    pub fn new(source_column: u32, name: impl Into<String>, data: ColumnData) -> Self {
        Self {
            source_column,
            name: name.into(),
            system: None,
            data,
        }
    }

    pub fn with_system(mut self, system: SystemColumn) -> Self {
        self.system = Some(system);
        self
    }

    pub fn column_type(&self) -> ColumnType {
        self.data.column_type()
    }

    pub fn row_count(&self) -> usize {
        self.data.row_count()
    }
}

#[derive(Clone, Debug, Default)]
pub struct EncodedColumn {
    pub type_code: u8,
    pub flags: u8,
    pub validity: Option<Vec<u8>>,
    /// 8 个缓冲区；未用/零长度均为空 Vec（写目录时 offset/bytes 都写 0）。
    pub buffers: Vec<Vec<u8>>,
}

impl EncodedColumn {
    fn empty(type_code: u8, flags: u8) -> Self {
        Self {
            type_code,
            flags,
            validity: None,
            buffers: vec![Vec::new(); 8],
        }
    }
}

fn build_validity(nulls: &[bool]) -> Option<Vec<u8>> {
    if !nulls.iter().any(|flag| *flag) {
        return None;
    }
    let mut bitmap = vec![0u8; nulls.len().div_ceil(8)];
    for (row, is_null) in nulls.iter().enumerate() {
        if !*is_null {
            bitmap[row >> 3] |= 1 << (row & 7);
        }
    }
    Some(bitmap)
}

pub fn encode_column(column: &ColumnInput, row_count: usize) -> Result<EncodedColumn, ExportError> {
    if column.row_count() != row_count {
        return Err(ExportError::RowCountMismatch {
            column: column.name.clone(),
            expected: row_count,
            actual: column.row_count(),
        });
    }
    let mut system_flags = 0u8;
    if column.system == Some(SystemColumn::StyleIndex) {
        system_flags |= COL_FLAG_SYSTEM_STYLE_INDEX;
    }
    match &column.data {
        ColumnData::Null { .. } => {
            let mut encoded = EncodedColumn::empty(TYPE_NULL, system_flags | COL_FLAG_HAS_NULLS);
            encoded.validity = None;
            Ok(encoded)
        }
        ColumnData::Float64(values) => {
            let nulls: Vec<bool> = values.iter().map(|value| value.is_none()).collect();
            let validity = build_validity(&nulls);
            let mut flags = system_flags;
            if validity.is_some() {
                flags |= COL_FLAG_HAS_VALIDITY | COL_FLAG_HAS_NULLS;
            }
            let mut encoded = EncodedColumn::empty(TYPE_FLOAT64, flags);
            encoded.validity = validity;
            let mut buffer = vec![0u8; row_count * 8];
            for (row, value) in values.iter().enumerate() {
                write_f64_le(&mut buffer, row * 8, value.unwrap_or(0.0));
            }
            encoded.buffers[0] = buffer;
            Ok(encoded)
        }
        ColumnData::Int64(values) => {
            let nulls: Vec<bool> = values.iter().map(|value| value.is_none()).collect();
            let validity = build_validity(&nulls);
            let mut flags = system_flags;
            if validity.is_some() {
                flags |= COL_FLAG_HAS_VALIDITY | COL_FLAG_HAS_NULLS;
            }
            let mut encoded = EncodedColumn::empty(TYPE_INT64, flags);
            encoded.validity = validity;
            let mut buffer = vec![0u8; row_count * 8];
            for (row, value) in values.iter().enumerate() {
                write_i64_le(&mut buffer, row * 8, value.unwrap_or(0));
            }
            encoded.buffers[0] = buffer;
            Ok(encoded)
        }
        ColumnData::Bool(values) => {
            let nulls: Vec<bool> = values.iter().map(|value| value.is_none()).collect();
            let validity = build_validity(&nulls);
            let mut flags = system_flags;
            if validity.is_some() {
                flags |= COL_FLAG_HAS_VALIDITY | COL_FLAG_HAS_NULLS;
            }
            let mut encoded = EncodedColumn::empty(TYPE_BOOL, flags);
            encoded.validity = validity;
            let mut bitmap = vec![0u8; row_count.div_ceil(8)];
            for (row, value) in values.iter().enumerate() {
                if value.unwrap_or(false) {
                    bitmap[row >> 3] |= 1 << (row & 7);
                }
            }
            encoded.buffers[0] = bitmap;
            Ok(encoded)
        }
        ColumnData::Utf8(values) => {
            let nulls: Vec<bool> = values.iter().map(|value| value.is_none()).collect();
            let validity = build_validity(&nulls);
            let mut flags = system_flags;
            if validity.is_some() {
                flags |= COL_FLAG_HAS_VALIDITY | COL_FLAG_HAS_NULLS;
            }
            let mut encoded = EncodedColumn::empty(TYPE_UTF8, flags);
            encoded.validity = validity;
            let mut offsets = vec![0u8; (row_count + 1) * 4];
            let mut strings: Vec<u8> = Vec::new();
            for (row, value) in values.iter().enumerate() {
                write_u32_le(&mut offsets, row * 4, strings.len() as u32);
                if let Some(text) = value {
                    strings.extend_from_slice(text.as_bytes());
                }
            }
            write_u32_le(&mut offsets, row_count * 4, strings.len() as u32);
            encoded.buffers[0] = offsets;
            encoded.buffers[1] = strings;
            Ok(encoded)
        }
        ColumnData::Mixed(values) => {
            let mixed = encode_mixed(values)?;
            let mut flags = system_flags;
            if mixed.has_nullish {
                flags |= COL_FLAG_HAS_NULLS;
            }
            let mut encoded = EncodedColumn::empty(TYPE_MIXED, flags);
            encoded.validity = None;
            encoded.buffers[0] = mixed.kind_bytes;
            encoded.buffers[1] = mixed.slots;
            encoded.buffers[2] = mixed.bool_bitmap;
            encoded.buffers[3] = mixed.offsets;
            encoded.buffers[4] = mixed.strings;
            Ok(encoded)
        }
    }
}

/// §5.4 冻结规则：字节序列，不依赖 JSON。
pub fn schema_hash(columns: &[ColumnInput]) -> Result<u32, ExportError> {
    let mut stream: Vec<u8> = Vec::new();
    for (ordinal, column) in columns.iter().enumerate() {
        if ordinal > u32::MAX as usize {
            return Err(ExportError::InvalidInput("列数超过 u32".into()));
        }
        let name_bytes = column.name.as_bytes();
        if name_bytes.len() > u32::MAX as usize {
            return Err(ExportError::InvalidInput("列名过长".into()));
        }
        stream.extend_from_slice(&(ordinal as u32).to_le_bytes());
        stream.extend_from_slice(&column.source_column.to_le_bytes());
        stream.push(column.column_type().code());
        stream.push(if column.system == Some(SystemColumn::StyleIndex) {
            1
        } else {
            0
        });
        stream.extend_from_slice(&(name_bytes.len() as u32).to_le_bytes());
        stream.extend_from_slice(name_bytes);
    }
    Ok(fnv1a32(&stream))
}

pub fn type_code_of(column: &ColumnInput) -> u8 {
    column.column_type().code()
}
