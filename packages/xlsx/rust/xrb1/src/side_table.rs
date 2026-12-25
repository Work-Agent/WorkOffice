//! Side Table（公式 / 错误 / 类型异常）编码（规范 §5.3）。

use super::encoder::ExportError;
use super::frame::{
    write_u16_le, write_u32_le, SIDE_HEADER_BYTES, SIDE_RECORD_BYTES,
};

pub const SIDE_KIND_FORMULA: u8 = 1;
pub const SIDE_KIND_ERROR: u8 = 2;
pub const SIDE_KIND_TYPE_MISMATCH: u8 = 3;

pub const FORMULA_FLAG_AUX_IS_FORMULA_TEXT: u8 = 1 << 0;
pub const FORMULA_FLAG_CACHED_VALUE_EXISTS: u8 = 1 << 1;
pub const FORMULA_FLAG_CACHED_VALUE_EXPORTED: u8 = 1 << 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SideKind {
    Formula,
    Error,
    TypeMismatch,
}

impl SideKind {
    pub fn code(self) -> u8 {
        match self {
            SideKind::Formula => SIDE_KIND_FORMULA,
            SideKind::Error => SIDE_KIND_ERROR,
            SideKind::TypeMismatch => SIDE_KIND_TYPE_MISMATCH,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct SideRecord {
    pub kind: SideKind,
    pub flags: u8,
    pub column_ordinal: u16,
    pub row_offset: u32,
    pub aux: Option<String>,
}

impl SideRecord {
    pub fn formula(
        column_ordinal: u16,
        row_offset: u32,
        flags: u8,
        aux: Option<String>,
    ) -> Self {
        Self {
            kind: SideKind::Formula,
            flags,
            column_ordinal,
            row_offset,
            aux,
        }
    }
    pub fn error(column_ordinal: u16, row_offset: u32, aux: impl Into<String>) -> Self {
        Self {
            kind: SideKind::Error,
            flags: 1,
            column_ordinal,
            row_offset,
            aux: Some(aux.into()),
        }
    }
    pub fn type_mismatch(column_ordinal: u16, row_offset: u32, aux: impl Into<String>) -> Self {
        Self {
            kind: SideKind::TypeMismatch,
            flags: 1,
            column_ordinal,
            row_offset,
            aux: Some(aux.into()),
        }
    }
}

pub struct EncodedSideTable {
    pub bytes: Vec<u8>,
}

/// 确定性编码：records 顺序 = 输入顺序；aux 按记录顺序拼接；
/// 与 JS 参考 Encoder 一致：即使本记录没有 aux，auxOffset 也写当前累计值（auxLen=0）。
pub fn encode_side_table(
    records: &[SideRecord],
    column_count: usize,
    row_count: usize,
) -> Result<Option<EncodedSideTable>, ExportError> {
    if records.is_empty() {
        return Ok(None);
    }
    if records.len() > u32::MAX as usize {
        return Err(ExportError::InvalidInput("side records 过多".into()));
    }
    let mut aux_offsets: Vec<(u32, u32)> = Vec::with_capacity(records.len());
    let mut aux: Vec<u8> = Vec::new();
    for (index, record) in records.iter().enumerate() {
        if record.column_ordinal as usize >= column_count {
            return Err(ExportError::InvalidInput(format!(
                "side record {index} columnOrdinal 越界"
            )));
        }
        if record.row_offset as usize >= row_count {
            return Err(ExportError::InvalidInput(format!(
                "side record {index} rowOffset 越界"
            )));
        }
        if aux.len() > u32::MAX as usize {
            return Err(ExportError::InvalidInput("side aux 过大".into()));
        }
        let aux_offset = aux.len() as u32;
        let aux_len = match &record.aux {
            Some(text) => {
                aux.extend_from_slice(text.as_bytes());
                text.as_bytes().len() as u32
            }
            None => 0,
        };
        aux_offsets.push((aux_offset, aux_len));
    }
    let aux_start = SIDE_HEADER_BYTES + records.len() * SIDE_RECORD_BYTES;
    let total = aux_start + aux.len();
    let mut bytes = vec![0u8; total];
    write_u16_le(&mut bytes, 0, 1);
    write_u16_le(&mut bytes, 2, 0);
    write_u32_le(&mut bytes, 4, records.len() as u32);
    write_u32_le(&mut bytes, 8, aux.len() as u32);
    write_u32_le(&mut bytes, 12, 0);
    for (index, record) in records.iter().enumerate() {
        let base = SIDE_HEADER_BYTES + index * SIDE_RECORD_BYTES;
        bytes[base] = record.kind.code();
        bytes[base + 1] = record.flags;
        write_u16_le(&mut bytes, base + 2, record.column_ordinal);
        write_u32_le(&mut bytes, base + 4, record.row_offset);
        let (aux_offset, aux_len) = aux_offsets[index];
        write_u32_le(&mut bytes, base + 8, aux_offset);
        write_u32_le(&mut bytes, base + 12, aux_len);
    }
    bytes[aux_start..].copy_from_slice(&aux);
    Ok(Some(EncodedSideTable { bytes }))
}
