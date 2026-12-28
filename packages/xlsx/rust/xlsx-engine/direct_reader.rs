//! 生产版 XCH2 Direct Column Reader。
//!
//! 直接从 `XCH2` chunk 二进制构建列式缓冲，不构造 `CellRecord` / `SourceCell`，
//! 不执行全局 sort；输出转换为现有 `FrameInput`。
//!
//! B-R5 输入顺序兼容（真实引擎证据）：
//! - 正常有序 XML：真实引擎 chunk 的列内行号严格递增，跨 chunk 也递增；
//! - 乱序行 XML / 重复单元格引用：真实引擎会按 XML 顺序写入 chunk，C0 在
//!   `read_chunk` 后对多列 chunk 做 stable sort 或按原顺序处理；
//! - 因此热路径保持“严格递增”快速 Direct 扫描；一旦发现列内行号非递增，
//!   整个窗口切换到本模块内部的兼容慢路径（仍使用同一 XCH2 校验/解析，
//!   仅按 C0 的 chunk 排序/过滤规则调用语义层 `build_relation_input`）。
//!   这不是 C0 `read_chunk` 回退，也不是错误回退；正常数据不进入慢路径。
//!
//! 生产安全门禁：
//! - 共享 `chunks.rs` 的 XCH2 常量与 checked header/directory parser；
//! - 所有被选范围列（含中间未选中列）与窗口外单元格都完整做 UTF-8 / rich JSON /
//!   截断 / trailing bytes 校验，错误类别与 C0 `read_chunk` 一致（`SidecarError::Io`）；
//! - 不使用 `.expect()` / `debug_assert!` / 静默 `as u32` 截断；
//! - 列内行号严格递增（快速路径）/ 兼容处理（慢路径）；offset/长度全部 checked；
//! - 转换 `into_frame_input(self)` 消费所有权，返回 `Result`，不再 panic。

use std::fs::File;
use std::io::{Read, Seek};
use std::path::PathBuf;
use std::time::Instant;

use crate::chunks::{
    parse_xch2_header, read_xch2_directory_entry, FLAG_ARRAY_REF, FLAG_FORMULA, FLAG_RICH,
    FLAG_STYLE_INDEX, FLAG_VALUE_BOOL, FLAG_VALUE_MASK, FLAG_VALUE_NONE, FLAG_VALUE_NUMBER,
    FLAG_VALUE_STRING, HEADER_BYTES,
};
use crate::xrb1::column::{ColumnData, ColumnInput, SystemColumn};
use crate::xrb1::encoder::{ExportError as Xrb1Error, FrameInput, FrameStatus};
use crate::xrb1::mixed::MixedValue;
use crate::xrb1::relation::{
    build_relation_input, is_excel_error, RelationColumnType, RelationWindow, SourceCell,
    SourceValue, MAX_SAFE_INTEGER_F64, SYSTEM_STYLE_INDEX_NAME,
};
use crate::xrb1::side_table::{
    encode_side_table, SideRecord, FORMULA_FLAG_AUX_IS_FORMULA_TEXT,
    FORMULA_FLAG_CACHED_VALUE_EXISTS, FORMULA_FLAG_CACHED_VALUE_EXPORTED,
};
use crate::{RichRun, SidecarError};

fn io(message: impl Into<String>) -> SidecarError {
    SidecarError::Io(message.into())
}

fn invalid_request(message: impl Into<String>) -> SidecarError {
    SidecarError::InvalidRequest(message.into())
}

fn bitmap_bytes(rows: usize) -> usize {
    rows.div_ceil(8)
}

fn bit_get(bitmap: &[u8], row: usize) -> Result<bool, SidecarError> {
    let byte = bitmap
        .get(row >> 3)
        .ok_or_else(|| io("Worksheet cache validity bitmap is truncated."))?;
    Ok(((byte >> (row & 7)) & 1) != 0)
}

fn bit_set(bitmap: &mut [u8], row: usize) -> Result<(), SidecarError> {
    let byte = bitmap
        .get_mut(row >> 3)
        .ok_or_else(|| io("Worksheet cache validity bitmap is truncated."))?;
    *byte |= 1 << (row & 7);
    Ok(())
}

fn bit_clear(bitmap: &mut [u8], row: usize) -> Result<(), SidecarError> {
    let byte = bitmap
        .get_mut(row >> 3)
        .ok_or_else(|| io("Worksheet cache validity bitmap is truncated."))?;
    *byte &= !(1 << (row & 7));
    Ok(())
}

fn next_index(row: usize) -> Result<usize, SidecarError> {
    row.checked_add(1)
        .ok_or_else(|| io("Worksheet cache row index overflow."))
}

fn row_index(row: usize, row_count: usize) -> Result<usize, SidecarError> {
    if row >= row_count {
        return Err(io("Worksheet cache row index is out of bounds."));
    }
    Ok(row)
}

fn read_u8_at(data: &[u8], cursor: &mut usize) -> Result<u8, SidecarError> {
    let value = *data
        .get(*cursor)
        .ok_or_else(|| io("Worksheet cache chunk cell is truncated."))?;
    *cursor = next_index(*cursor)?;
    Ok(value)
}

fn read_bool_at(data: &[u8], cursor: &mut usize) -> Result<u8, SidecarError> {
    let value = *data
        .get(*cursor)
        .ok_or_else(|| io("Worksheet cache chunk bool is truncated."))?;
    *cursor = next_index(*cursor)?;
    Ok(value)
}

fn read_u32_at(data: &[u8], cursor: &mut usize) -> Result<u32, SidecarError> {
    let end = cursor
        .checked_add(4)
        .ok_or_else(|| io("Worksheet cache offset overflow."))?;
    let bytes = data
        .get(*cursor..end)
        .ok_or_else(|| io("Worksheet cache chunk is truncated."))?;
    *cursor = end;
    Ok(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

fn read_f64_at(data: &[u8], cursor: &mut usize) -> Result<f64, SidecarError> {
    let end = cursor
        .checked_add(8)
        .ok_or_else(|| io("Worksheet cache offset overflow."))?;
    let bytes = data
        .get(*cursor..end)
        .ok_or_else(|| io("Worksheet cache chunk number is truncated."))?;
    *cursor = end;
    Ok(f64::from_le_bytes([
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
    ]))
}

fn read_bytes<'a>(
    data: &'a [u8],
    cursor: &mut usize,
    len: usize,
) -> Result<&'a [u8], SidecarError> {
    let end = cursor
        .checked_add(len)
        .ok_or_else(|| io("Worksheet cache offset overflow."))?;
    let bytes = data
        .get(*cursor..end)
        .ok_or_else(|| io("Worksheet cache chunk string is truncated."))?;
    *cursor = end;
    Ok(bytes)
}

fn read_string_bytes<'a>(data: &'a [u8], cursor: &mut usize) -> Result<&'a [u8], SidecarError> {
    let len_raw = read_u32_at(data, cursor)?;
    let len = usize::try_from(len_raw)
        .map_err(|_| io("Worksheet cache chunk string is too large."))?;
    read_bytes(data, cursor, len)
}

fn parse_utf8<'a>(bytes: &'a [u8]) -> Result<&'a str, SidecarError> {
    std::str::from_utf8(bytes).map_err(|_| io("Worksheet cache chunk string is not UTF-8."))
}

/// UTF-8 字符串池：offsets 长度 row_count + 1，data 为连续 bytes。
#[derive(Clone, Debug, Default)]
pub(crate) struct StringBuffer {
    offsets: Vec<u32>,
    data: Vec<u8>,
}

impl StringBuffer {
    fn new(row_count: usize) -> Result<Self, SidecarError> {
        let offsets_len = row_count
            .checked_add(1)
            .ok_or_else(|| io("Worksheet cache row count overflow."))?;
        Ok(Self {
            offsets: vec![0u32; offsets_len],
            data: Vec::new(),
        })
    }

    fn len_u32(&self) -> Result<u32, SidecarError> {
        u32::try_from(self.data.len())
            .map_err(|_| io("Worksheet cache string pool is too large."))
    }

    fn ensure_offsets_to(&mut self, row: usize, filled_row: &mut usize) -> Result<(), SidecarError> {
        if row < *filled_row {
            return Err(io("Worksheet cache rows are not scanned in ascending order."));
        }
        let len = self.len_u32()?;
        let next = next_index(row)?;
        if self.offsets.get(next).is_none() {
            return Err(io("Worksheet cache string offsets are out of bounds."));
        }
        let slots = self
            .offsets
            .get_mut(*filled_row..=row)
            .ok_or_else(|| io("Worksheet cache string offsets are out of bounds."))?;
        for slot in slots {
            *slot = len;
        }
        Ok(())
    }

    fn finish(&mut self, filled_row: &mut usize, row_count: usize) -> Result<(), SidecarError> {
        if *filled_row > row_count {
            return Err(io("Worksheet cache string offsets are invalid."));
        }
        let len = self.len_u32()?;
        let slots = self
            .offsets
            .get_mut(*filled_row..=row_count)
            .ok_or_else(|| io("Worksheet cache string offsets are out of bounds."))?;
        for slot in slots {
            *slot = len;
        }
        *filled_row = row_count;
        Ok(())
    }

    fn slice(&self, row: usize) -> Result<&[u8], SidecarError> {
        let next = next_index(row)?;
        let start_raw = *self
            .offsets
            .get(row)
            .ok_or_else(|| io("Worksheet cache string offsets are out of bounds."))?;
        let end_raw = *self
            .offsets
            .get(next)
            .ok_or_else(|| io("Worksheet cache string offsets are out of bounds."))?;
        let start = usize::try_from(start_raw)
            .map_err(|_| io("Worksheet cache string offset is too large."))?;
        let end = usize::try_from(end_raw)
            .map_err(|_| io("Worksheet cache string offset is too large."))?;
        if start > end || end > self.data.len() {
            return Err(io("Worksheet cache string offsets are invalid."));
        }
        self.data
            .get(start..end)
            .ok_or_else(|| io("Worksheet cache string offsets are invalid."))
    }
}

#[derive(Clone, Debug)]
pub(crate) enum DirectColumnData {
    Null {
        row_count: usize,
    },
    Float64 {
        row_count: usize,
        values: Vec<f64>,
        validity: Vec<u8>,
        valid_count: usize,
    },
    Int64 {
        row_count: usize,
        values: Vec<i64>,
        validity: Vec<u8>,
        valid_count: usize,
    },
    Bool {
        row_count: usize,
        values: Vec<u8>,
        validity: Vec<u8>,
        valid_count: usize,
    },
    Utf8 {
        row_count: usize,
        strings: StringBuffer,
        validity: Vec<u8>,
        valid_count: usize,
        filled_row: usize,
    },
    Mixed {
        row_count: usize,
        kinds: Vec<u8>,
        slots: Vec<u8>,
        bool_bitmap: Vec<u8>,
        offsets: Vec<u32>,
        strings: Vec<u8>,
        filled_row: usize,
    },
}

impl DirectColumnData {
    fn new(kind: RelationColumnType, row_count: usize) -> Result<Self, SidecarError> {
        let validity_len = bitmap_bytes(row_count);
        match kind {
            RelationColumnType::Null => Ok(DirectColumnData::Null { row_count }),
            RelationColumnType::Float64 => Ok(DirectColumnData::Float64 {
                row_count,
                values: vec![0.0; row_count],
                validity: vec![0u8; validity_len],
                valid_count: 0,
            }),
            RelationColumnType::Int64 => Ok(DirectColumnData::Int64 {
                row_count,
                values: vec![0i64; row_count],
                validity: vec![0u8; validity_len],
                valid_count: 0,
            }),
            RelationColumnType::Bool => Ok(DirectColumnData::Bool {
                row_count,
                values: vec![0u8; validity_len],
                validity: vec![0u8; validity_len],
                valid_count: 0,
            }),
            RelationColumnType::Utf8 => Ok(DirectColumnData::Utf8 {
                row_count,
                strings: StringBuffer::new(row_count)?,
                validity: vec![0u8; validity_len],
                valid_count: 0,
                filled_row: 0,
            }),
            RelationColumnType::Mixed => {
                let slots_len = row_count
                    .checked_mul(8)
                    .ok_or_else(|| io("Worksheet cache row count overflow."))?;
                let offsets_len = row_count
                    .checked_add(1)
                    .ok_or_else(|| io("Worksheet cache row count overflow."))?;
                Ok(DirectColumnData::Mixed {
                    row_count,
                    kinds: vec![0u8; row_count],
                    slots: vec![0u8; slots_len],
                    bool_bitmap: vec![0u8; validity_len],
                    offsets: vec![0u32; offsets_len],
                    strings: Vec::new(),
                    filled_row: 0,
                })
            }
        }
    }

    fn new_all_valid_int(row_count: usize) -> Result<Self, SidecarError> {
        let mut data = Self::new(RelationColumnType::Int64, row_count)?;
        if let DirectColumnData::Int64 {
            validity,
            valid_count,
            ..
        } = &mut data
        {
            for byte in validity.iter_mut() {
                *byte = 0xff;
            }
            *valid_count = row_count;
        }
        Ok(data)
    }

    fn mark_valid(validity: &mut [u8], valid_count: &mut usize, row: usize) -> Result<(), SidecarError> {
        if !bit_get(validity, row)? {
            bit_set(validity, row)?;
            *valid_count = valid_count
                .checked_add(1)
                .ok_or_else(|| io("Worksheet cache valid count overflow."))?;
        }
        Ok(())
    }

    fn mark_null(validity: &mut [u8], valid_count: &mut usize, row: usize) -> Result<(), SidecarError> {
        if bit_get(validity, row)? {
            bit_clear(validity, row)?;
            *valid_count = valid_count.saturating_sub(1);
        }
        Ok(())
    }

    fn set_null(&mut self, row: usize) -> Result<(), SidecarError> {
        match self {
            DirectColumnData::Null { row_count } => {
                row_index(row, *row_count)?;
                Ok(())
            }
            DirectColumnData::Float64 {
                row_count,
                validity,
                valid_count,
                ..
            }
            | DirectColumnData::Int64 {
                row_count,
                validity,
                valid_count,
                ..
            }
            | DirectColumnData::Bool {
                row_count,
                validity,
                valid_count,
                ..
            } => {
                row_index(row, *row_count)?;
                Self::mark_null(validity, valid_count, row)
            }
            DirectColumnData::Utf8 {
                row_count,
                strings,
                validity,
                valid_count,
                filled_row,
            } => {
                row_index(row, *row_count)?;
                Self::mark_null(validity, valid_count, row)?;
                if row >= *filled_row {
                    strings.ensure_offsets_to(row, filled_row)?;
                    let len = strings.len_u32()?;
                    let next = next_index(row)?;
                    *strings
                        .offsets
                        .get_mut(next)
                        .ok_or_else(|| io("Worksheet cache string offsets are out of bounds."))? =
                        len;
                    *filled_row = next;
                }
                Ok(())
            }
            DirectColumnData::Mixed {
                row_count,
                kinds,
                offsets,
                strings,
                filled_row,
                ..
            } => {
                row_index(row, *row_count)?;
                if row >= *filled_row {
                    let len = u32::try_from(strings.len())
                        .map_err(|_| io("Worksheet cache string pool is too large."))?;
                    let next = next_index(row)?;
                    let slots = offsets
                        .get_mut(*filled_row..=row)
                        .ok_or_else(|| io("Worksheet cache mixed offsets are out of bounds."))?;
                    for slot in slots {
                        *slot = len;
                    }
                    *offsets
                        .get_mut(next)
                        .ok_or_else(|| io("Worksheet cache mixed offsets are out of bounds."))? =
                        len;
                    *filled_row = next;
                }
                *kinds
                    .get_mut(row)
                    .ok_or_else(|| io("Worksheet cache mixed kinds are out of bounds."))? = 0;
                Ok(())
            }
        }
    }

    fn set_float(&mut self, row: usize, value: f64) -> Result<(), SidecarError> {
        if let DirectColumnData::Float64 {
            row_count,
            values,
            validity,
            valid_count,
        } = self
        {
            row_index(row, *row_count)?;
            *values
                .get_mut(row)
                .ok_or_else(|| io("Worksheet cache float values are out of bounds."))? = value;
            Self::mark_valid(validity, valid_count, row)?;
        }
        Ok(())
    }

    fn set_int(&mut self, row: usize, value: i64) -> Result<(), SidecarError> {
        if let DirectColumnData::Int64 {
            row_count,
            values,
            validity,
            valid_count,
        } = self
        {
            row_index(row, *row_count)?;
            *values
                .get_mut(row)
                .ok_or_else(|| io("Worksheet cache int values are out of bounds."))? = value;
            Self::mark_valid(validity, valid_count, row)?;
        }
        Ok(())
    }

    fn overwrite_int_valid(&mut self, row: usize, value: i64) -> Result<(), SidecarError> {
        if let DirectColumnData::Int64 {
            row_count, values, ..
        } = self
        {
            row_index(row, *row_count)?;
            *values
                .get_mut(row)
                .ok_or_else(|| io("Worksheet cache int values are out of bounds."))? = value;
        }
        Ok(())
    }

    fn set_bool(&mut self, row: usize, value: bool) -> Result<(), SidecarError> {
        if let DirectColumnData::Bool {
            row_count,
            values,
            validity,
            valid_count,
        } = self
        {
            row_index(row, *row_count)?;
            if value {
                bit_set(values, row)?;
            } else {
                bit_clear(values, row)?;
            }
            Self::mark_valid(validity, valid_count, row)?;
        }
        Ok(())
    }

    fn set_utf8(&mut self, row: usize, text: &str) -> Result<(), SidecarError> {
        if let DirectColumnData::Utf8 {
            row_count,
            strings,
            validity,
            valid_count,
            filled_row,
        } = self
        {
            row_index(row, *row_count)?;
            strings.ensure_offsets_to(row, filled_row)?;
            strings.data.extend_from_slice(text.as_bytes());
            let len = strings.len_u32()?;
            let next = next_index(row)?;
            *strings
                .offsets
                .get_mut(next)
                .ok_or_else(|| io("Worksheet cache string offsets are out of bounds."))? = len;
            *filled_row = next;
            Self::mark_valid(validity, valid_count, row)?;
        }
        Ok(())
    }

    fn ensure_mixed_offsets(&mut self, row: usize) -> Result<(), SidecarError> {
        if let DirectColumnData::Mixed {
            row_count,
            offsets,
            strings,
            filled_row,
            ..
        } = self
        {
            row_index(row, *row_count)?;
            if row < *filled_row {
                return Err(io("Worksheet cache rows are not scanned in ascending order."));
            }
            if row >= *filled_row {
                let len = u32::try_from(strings.len())
                    .map_err(|_| io("Worksheet cache string pool is too large."))?;
                let next = next_index(row)?;
                let slots = offsets
                    .get_mut(*filled_row..=row)
                    .ok_or_else(|| io("Worksheet cache mixed offsets are out of bounds."))?;
                for slot in slots {
                    *slot = len;
                }
                *offsets
                    .get_mut(next)
                    .ok_or_else(|| io("Worksheet cache mixed offsets are out of bounds."))? = len;
                *filled_row = next;
            }
        }
        Ok(())
    }

    fn set_mixed_null(&mut self, row: usize) -> Result<(), SidecarError> {
        self.ensure_mixed_offsets(row)?;
        if let DirectColumnData::Mixed {
            row_count, kinds, ..
        } = self
        {
            row_index(row, *row_count)?;
            *kinds
                .get_mut(row)
                .ok_or_else(|| io("Worksheet cache mixed kinds are out of bounds."))? = 0;
        }
        Ok(())
    }

    fn set_mixed_float(&mut self, row: usize, value: f64) -> Result<(), SidecarError> {
        self.ensure_mixed_offsets(row)?;
        if let DirectColumnData::Mixed {
            row_count,
            kinds,
            slots,
            offsets,
            strings,
            ..
        } = self
        {
            row_index(row, *row_count)?;
            *kinds
                .get_mut(row)
                .ok_or_else(|| io("Worksheet cache mixed kinds are out of bounds."))? = 1;
            let len = u32::try_from(strings.len())
                .map_err(|_| io("Worksheet cache string pool is too large."))?;
            let next = next_index(row)?;
            *offsets
                .get_mut(next)
                .ok_or_else(|| io("Worksheet cache mixed offsets are out of bounds."))? = len;
            let start = row
                .checked_mul(8)
                .ok_or_else(|| io("Worksheet cache mixed slot overflow."))?;
            let end = start
                .checked_add(8)
                .ok_or_else(|| io("Worksheet cache mixed slot overflow."))?;
            let slot = slots
                .get_mut(start..end)
                .ok_or_else(|| io("Worksheet cache mixed slots are out of bounds."))?;
            slot.copy_from_slice(&value.to_le_bytes());
        }
        Ok(())
    }

    fn set_mixed_bool(&mut self, row: usize, value: bool) -> Result<(), SidecarError> {
        self.ensure_mixed_offsets(row)?;
        if let DirectColumnData::Mixed {
            row_count,
            kinds,
            bool_bitmap,
            offsets,
            strings,
            ..
        } = self
        {
            row_index(row, *row_count)?;
            *kinds
                .get_mut(row)
                .ok_or_else(|| io("Worksheet cache mixed kinds are out of bounds."))? = 3;
            let len = u32::try_from(strings.len())
                .map_err(|_| io("Worksheet cache string pool is too large."))?;
            let next = next_index(row)?;
            *offsets
                .get_mut(next)
                .ok_or_else(|| io("Worksheet cache mixed offsets are out of bounds."))? = len;
            if value {
                bit_set(bool_bitmap, row)?;
            } else {
                bit_clear(bool_bitmap, row)?;
            }
        }
        Ok(())
    }

    fn set_mixed_utf8(&mut self, row: usize, text: &str) -> Result<(), SidecarError> {
        self.ensure_mixed_offsets(row)?;
        if let DirectColumnData::Mixed {
            row_count,
            kinds,
            offsets,
            strings,
            ..
        } = self
        {
            row_index(row, *row_count)?;
            *kinds
                .get_mut(row)
                .ok_or_else(|| io("Worksheet cache mixed kinds are out of bounds."))? = 4;
            strings.extend_from_slice(text.as_bytes());
            let len = u32::try_from(strings.len())
                .map_err(|_| io("Worksheet cache string pool is too large."))?;
            let next = next_index(row)?;
            *offsets
                .get_mut(next)
                .ok_or_else(|| io("Worksheet cache mixed offsets are out of bounds."))? = len;
        }
        Ok(())
    }

    fn set_mixed_error(&mut self, row: usize, preserve_errors: bool) -> Result<(), SidecarError> {
        if preserve_errors {
            self.ensure_mixed_offsets(row)?;
            if let DirectColumnData::Mixed {
                row_count, kinds, ..
            } = self
            {
                row_index(row, *row_count)?;
                *kinds
                    .get_mut(row)
                    .ok_or_else(|| io("Worksheet cache mixed kinds are out of bounds."))? = 5;
            }
            Ok(())
        } else {
            self.set_mixed_null(row)
        }
    }

    fn finish(&mut self) -> Result<(), SidecarError> {
        match self {
            DirectColumnData::Utf8 {
                strings,
                filled_row,
                row_count,
                ..
            } => strings.finish(filled_row, *row_count),
            DirectColumnData::Mixed {
                offsets,
                strings,
                filled_row,
                row_count,
                ..
            } => {
                if *filled_row > *row_count {
                    return Err(io("Worksheet cache mixed offsets are invalid."));
                }
                let len = u32::try_from(strings.len())
                    .map_err(|_| io("Worksheet cache string pool is too large."))?;
                let slots = offsets
                    .get_mut(*filled_row..=*row_count)
                    .ok_or_else(|| io("Worksheet cache mixed offsets are out of bounds."))?;
                for slot in slots {
                    *slot = len;
                }
                *filled_row = *row_count;
                Ok(())
            }
            _ => Ok(()),
        }
    }

    fn into_column_data(self) -> Result<ColumnData, SidecarError> {
        match self {
            DirectColumnData::Null { row_count } => Ok(ColumnData::Null { row_count }),
            DirectColumnData::Float64 {
                row_count,
                values,
                validity,
                ..
            } => {
                let mut out = Vec::with_capacity(row_count);
                for row in 0..row_count {
                    if bit_get(&validity, row)? {
                        let value = *values
                            .get(row)
                            .ok_or_else(|| io("Worksheet cache float values are out of bounds."))?;
                        out.push(Some(value));
                    } else {
                        out.push(None);
                    }
                }
                Ok(ColumnData::Float64(out))
            }
            DirectColumnData::Int64 {
                row_count,
                values,
                validity,
                ..
            } => {
                let mut out = Vec::with_capacity(row_count);
                for row in 0..row_count {
                    if bit_get(&validity, row)? {
                        let value = *values
                            .get(row)
                            .ok_or_else(|| io("Worksheet cache int values are out of bounds."))?;
                        out.push(Some(value));
                    } else {
                        out.push(None);
                    }
                }
                Ok(ColumnData::Int64(out))
            }
            DirectColumnData::Bool {
                row_count,
                values,
                validity,
                ..
            } => {
                let mut out = Vec::with_capacity(row_count);
                for row in 0..row_count {
                    if bit_get(&validity, row)? {
                        out.push(Some(bit_get(&values, row)?));
                    } else {
                        out.push(None);
                    }
                }
                Ok(ColumnData::Bool(out))
            }
            DirectColumnData::Utf8 {
                row_count,
                strings,
                validity,
                ..
            } => {
                let mut out = Vec::with_capacity(row_count);
                for row in 0..row_count {
                    if bit_get(&validity, row)? {
                        let bytes = strings.slice(row)?;
                        let text = parse_utf8(bytes)?.to_owned();
                        out.push(Some(text));
                    } else {
                        out.push(None);
                    }
                }
                Ok(ColumnData::Utf8(out))
            }
            DirectColumnData::Mixed {
                row_count,
                kinds,
                slots,
                bool_bitmap,
                offsets,
                strings,
                ..
            } => {
                let mut out = Vec::with_capacity(row_count);
                for row in 0..row_count {
                    let kind = *kinds
                        .get(row)
                        .ok_or_else(|| io("Worksheet cache mixed kinds are out of bounds."))?;
                    let value = match kind {
                        0 => MixedValue::Null,
                        1 => {
                            let bytes = mixed_slot(&slots, row)?;
                            MixedValue::Float64(f64::from_le_bytes(bytes))
                        }
                        2 => {
                            let bytes = mixed_slot(&slots, row)?;
                            MixedValue::Int64(i64::from_le_bytes(bytes))
                        }
                        3 => MixedValue::Bool(bit_get(&bool_bitmap, row)?),
                        4 => {
                            let next = next_index(row)?;
                            let start_raw = *offsets
                                .get(row)
                                .ok_or_else(|| io("Worksheet cache mixed offsets are out of bounds."))?;
                            let end_raw = *offsets
                                .get(next)
                                .ok_or_else(|| io("Worksheet cache mixed offsets are out of bounds."))?;
                            let start = usize::try_from(start_raw)
                                .map_err(|_| io("Worksheet cache mixed offset is too large."))?;
                            let end = usize::try_from(end_raw)
                                .map_err(|_| io("Worksheet cache mixed offset is too large."))?;
                            if start > end || end > strings.len() {
                                return Err(io("Worksheet cache mixed string offsets are invalid."));
                            }
                            let bytes = strings
                                .get(start..end)
                                .ok_or_else(|| io("Worksheet cache mixed string offsets are invalid."))?;
                            MixedValue::Utf8(parse_utf8(bytes)?.to_owned())
                        }
                        5 => MixedValue::Error,
                        other => {
                            return Err(io(format!(
                                "Worksheet cache has invalid mixed value kind {other}."
                            )))
                        }
                    };
                    out.push(value);
                }
                Ok(ColumnData::Mixed(out))
            }
        }
    }
}

fn mixed_slot(slots: &[u8], row: usize) -> Result<[u8; 8], SidecarError> {
    let start = row
        .checked_mul(8)
        .ok_or_else(|| io("Worksheet cache mixed slot overflow."))?;
    let end = start
        .checked_add(8)
        .ok_or_else(|| io("Worksheet cache mixed slot overflow."))?;
    let bytes = slots
        .get(start..end)
        .ok_or_else(|| io("Worksheet cache mixed slots are out of bounds."))?;
    let mut out = [0u8; 8];
    out.copy_from_slice(bytes);
    Ok(out)
}

#[derive(Clone, Debug)]
pub(crate) struct DirectColumn {
    pub source_column: u32,
    pub name: String,
    pub system: Option<SystemColumn>,
    pub data: DirectColumnData,
}

#[derive(Clone, Debug)]
pub struct DirectFrame {
    #[allow(dead_code)]
    pub row_count: usize,
    pub columns: Vec<DirectColumn>,
    pub side_records: Vec<SideRecord>,
}

/// Direct Reader 阶段耗时（用于 release profile 与生产验收；不改变行为）。
#[derive(Clone, Copy, Default, Debug)]
pub struct DirectProfile {
    pub chunk_io_ns: u128,
    pub scan_ns: u128,
    pub rich_json_ns: u128,
    pub side_sort_ns: u128,
    pub convert_ns: u128,
    pub compat_fallback: bool,
}

impl DirectFrame {
    /// 消费 DirectFrame，转成现有 XRB1 FrameInput（保留兼容转换；提交 C 接入）。
    pub fn into_frame_input(self) -> Result<FrameInput, SidecarError> {
        let mut columns = Vec::with_capacity(self.columns.len());
        for column in self.columns {
            let data = column.data.into_column_data()?;
            let mut input = ColumnInput::new(column.source_column, column.name, data);
            if let Some(system) = column.system {
                input = input.with_system(system);
            }
            columns.push(input);
        }
        Ok(FrameInput {
            status: FrameStatus::Ok,
            sequence: 0,
            row_offset: 0,
            last: true,
            columns,
            side_records: self.side_records,
            error: None,
            max_bytes: None,
        })
    }
}

struct PendingSide {
    row: u32,
    ordinal: u16,
    cell_index: usize,
    seq: u32,
    record: SideRecord,
}

#[derive(Clone, Copy)]
enum ParsedValue<'a> {
    None,
    String(&'a str),
    Number(f64),
    Bool(bool),
}

impl<'a> ParsedValue<'a> {
    fn raw_text(&self) -> String {
        match self {
            ParsedValue::None => String::new(),
            ParsedValue::String(text) => (*text).to_string(),
            ParsedValue::Number(number) => format!("{number}"),
            ParsedValue::Bool(flag) => {
                if *flag {
                    "true".to_string()
                } else {
                    "false".to_string()
                }
            }
        }
    }
}

struct ParsedCell<'a> {
    absolute_row: usize,
    value_kind: u8,
    value: ParsedValue<'a>,
    formula: Option<&'a str>,
    style_index: Option<u32>,
}

/// 单个 XCH2 列块的完整解析/校验迭代器；错误类别与 C0 `read_chunk` 一致。
/// 行号单调性由调用方决定（快速路径严格校验；兼容慢路径不要求）。
fn walk_column<'a, E, F>(
    data: &'a [u8],
    rich_json_ns: &mut u128,
    mut on_cell: F,
) -> Result<(), E>
where
    E: From<SidecarError>,
    F: FnMut(ParsedCell<'a>, usize) -> Result<(), E>,
{
    let mut cursor = 0usize;
    let count_raw = read_u32_at(data, &mut cursor).map_err(E::from)?;
    let count = usize::try_from(count_raw)
        .map_err(|_| E::from(io("Worksheet cache chunk column has too many cells.")))?;
    for cell_index in 0..count {
        let absolute_row_raw = read_u32_at(data, &mut cursor).map_err(E::from)?;
        let absolute_row = usize::try_from(absolute_row_raw)
            .map_err(|_| E::from(io("Worksheet cache row is too large.")))?;
        let flags = read_u8_at(data, &mut cursor).map_err(E::from)?;
        let value_kind = flags & FLAG_VALUE_MASK;
        let value = match value_kind {
            FLAG_VALUE_NONE => ParsedValue::None,
            FLAG_VALUE_STRING => {
                let bytes = read_string_bytes(data, &mut cursor).map_err(E::from)?;
                ParsedValue::String(parse_utf8(bytes).map_err(E::from)?)
            }
            FLAG_VALUE_NUMBER => {
                ParsedValue::Number(read_f64_at(data, &mut cursor).map_err(E::from)?)
            }
            FLAG_VALUE_BOOL => {
                let value = read_bool_at(data, &mut cursor).map_err(E::from)?;
                ParsedValue::Bool(value != 0)
            }
            other => {
                return Err(E::from(io(format!(
                    "Worksheet cache chunk has invalid value kind {other}."
                ))))
            }
        };
        let formula = if flags & FLAG_FORMULA != 0 {
            let bytes = read_string_bytes(data, &mut cursor).map_err(E::from)?;
            Some(parse_utf8(bytes).map_err(E::from)?)
        } else {
            None
        };
        if flags & FLAG_ARRAY_REF != 0 {
            let bytes = read_string_bytes(data, &mut cursor).map_err(E::from)?;
            let _ = parse_utf8(bytes).map_err(E::from)?;
        }
        let style_index = if flags & FLAG_STYLE_INDEX != 0 {
            Some(read_u32_at(data, &mut cursor).map_err(E::from)?)
        } else {
            None
        };
        if flags & FLAG_RICH != 0 {
            let bytes = read_string_bytes(data, &mut cursor).map_err(E::from)?;
            let rich_started = Instant::now();
            let parsed = serde_json::from_slice::<Vec<RichRun>>(bytes);
            *rich_json_ns += rich_started.elapsed().as_nanos();
            let _ = parsed.map_err(SidecarError::from).map_err(E::from)?;
        }
        on_cell(
            ParsedCell {
                absolute_row,
                value_kind,
                value,
                formula,
                style_index,
            },
            cell_index,
        )?;
    }
    if cursor != data.len() {
        return Err(E::from(io("Worksheet cache chunk has trailing bytes.")));
    }
    Ok(())
}

fn push_type_mismatch(
    side_records: &mut Vec<PendingSide>,
    row: u32,
    ordinal: u16,
    cell_index: usize,
    seq: &mut u32,
    value: &ParsedValue<'_>,
) -> Result<(), SidecarError> {
    side_records.push(PendingSide {
        row,
        ordinal,
        cell_index,
        seq: *seq,
        record: SideRecord::type_mismatch(ordinal, row, value.raw_text()),
    });
    *seq = seq
        .checked_add(1)
        .ok_or_else(|| io("Worksheet cache side record sequence overflow."))?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn apply_typed(
    builder: &mut DirectColumnData,
    row: usize,
    value: ParsedValue<'_>,
    ordinal: u16,
    row_u32: u32,
    cell_index: usize,
    side_records: &mut Vec<PendingSide>,
    seq: &mut u32,
) -> Result<(), SidecarError> {
    match builder {
        DirectColumnData::Null { .. } => {
            push_type_mismatch(side_records, row_u32, ordinal, cell_index, seq, &value)
        }
        DirectColumnData::Float64 { .. } => match value {
            ParsedValue::Number(number) if number.is_finite() => builder.set_float(row, number),
            other => push_type_mismatch(
                side_records,
                row_u32,
                ordinal,
                cell_index,
                seq,
                &other,
            ),
        },
        DirectColumnData::Int64 { .. } => match value {
            ParsedValue::Number(number)
                if number.is_finite()
                    && number.fract() == 0.0
                    && number.abs() <= MAX_SAFE_INTEGER_F64 =>
            {
                builder.set_int(row, number as i64)
            }
            other => push_type_mismatch(
                side_records,
                row_u32,
                ordinal,
                cell_index,
                seq,
                &other,
            ),
        },
        DirectColumnData::Bool { .. } => match value {
            ParsedValue::Bool(flag) => builder.set_bool(row, flag),
            other => push_type_mismatch(
                side_records,
                row_u32,
                ordinal,
                cell_index,
                seq,
                &other,
            ),
        },
        DirectColumnData::Utf8 { .. } => match value {
            ParsedValue::String(text) => builder.set_utf8(row, text),
            other => push_type_mismatch(
                side_records,
                row_u32,
                ordinal,
                cell_index,
                seq,
                &other,
            ),
        },
        DirectColumnData::Mixed { .. } => match value {
            ParsedValue::Number(number) => builder.set_mixed_float(row, number),
            ParsedValue::Bool(flag) => builder.set_mixed_bool(row, flag),
            ParsedValue::String(text) => builder.set_mixed_utf8(row, text),
            ParsedValue::None => builder.set_mixed_null(row),
        },
    }
}

#[allow(clippy::too_many_arguments)]
fn apply_cell_to_builders(
    cell: &ParsedCell<'_>,
    cell_index: usize,
    ordinal: usize,
    window: &RelationWindow,
    row_end: usize,
    builders: &mut [DirectColumnData],
    style_columns: &mut [DirectColumnData],
    chunk_sides: &mut Vec<PendingSide>,
) -> Result<(), SidecarError> {
    if cell.absolute_row < window.row_start || cell.absolute_row >= row_end {
        return Ok(());
    }
    let row = cell
        .absolute_row
        .checked_sub(window.row_start)
        .ok_or_else(|| io("Worksheet cache row offset underflow."))?;
    if row >= window.row_count {
        return Err(io("Worksheet cache row offset is out of range."));
    }
    let row_u32 = u32::try_from(row).map_err(|_| io("Worksheet cache row is too large."))?;
    let ordinal_u16 = u16::try_from(ordinal)
        .map_err(|_| io("导出列数量超过 XRB1 side record ordinal 上限."))?;
    if !style_columns.is_empty() {
        let style = i64::from(cell.style_index.unwrap_or(0));
        style_columns
            .get_mut(ordinal)
            .ok_or_else(|| io("Worksheet cache style column is missing."))?
            .overwrite_int_valid(row, style)?;
    }

    let mut seq = 0u32;
    if let Some(formula_text) = cell.formula {
        let mut formula_flags = 0u8;
        let aux = if window.options.include_formula && !formula_text.is_empty() {
            formula_flags |= FORMULA_FLAG_AUX_IS_FORMULA_TEXT;
            Some(formula_text.to_string())
        } else {
            None
        };
        let cached_exists = cell.value_kind != FLAG_VALUE_NONE;
        let cached_exported = window.options.include_cached_value && cached_exists;
        if cached_exists {
            formula_flags |= FORMULA_FLAG_CACHED_VALUE_EXISTS;
        }
        if cached_exported {
            formula_flags |= FORMULA_FLAG_CACHED_VALUE_EXPORTED;
        }
        chunk_sides.push(PendingSide {
            row: row_u32,
            ordinal: ordinal_u16,
            cell_index,
            seq,
            record: SideRecord::formula(ordinal_u16, row_u32, formula_flags, aux),
        });
        seq = seq
            .checked_add(1)
            .ok_or_else(|| io("Worksheet cache side record sequence overflow."))?;
    }

    let effective_value = if cell.formula.is_some() && !window.options.include_cached_value {
        ParsedValue::None
    } else {
        cell.value
    };
    let builder = builders
        .get_mut(ordinal)
        .ok_or_else(|| io("Worksheet cache column builder is missing."))?;
    match effective_value {
        ParsedValue::None => {
            if matches!(builder, DirectColumnData::Mixed { .. }) {
                builder.set_mixed_null(row)?;
            } else {
                builder.set_null(row)?;
            }
        }
        ParsedValue::String(text) if is_excel_error(text) => {
            if window.options.preserve_errors {
                chunk_sides.push(PendingSide {
                    row: row_u32,
                    ordinal: ordinal_u16,
                    cell_index,
                    seq,
                    record: SideRecord::error(ordinal_u16, row_u32, text),
                });
            }
            if matches!(builder, DirectColumnData::Mixed { .. }) {
                builder.set_mixed_error(row, window.options.preserve_errors)?;
            } else {
                builder.set_null(row)?;
            }
        }
        value => {
            apply_typed(
                builder,
                row,
                value,
                ordinal_u16,
                row_u32,
                cell_index,
                chunk_sides,
                &mut seq,
            )?;
        }
    }
    Ok(())
}

fn validate_window(window: &RelationWindow) -> Result<(usize, u32, u32), SidecarError> {
    if window.columns.is_empty() {
        return Err(invalid_request("导出列不能为空"));
    }
    if window.column_types.len() != window.columns.len() {
        return Err(invalid_request("column_types 数量必须与 columns 一致"));
    }
    for pair in window.columns.windows(2) {
        if pair[0] >= pair[1] {
            return Err(invalid_request("columns 必须严格递增且不重复"));
        }
    }
    let row_end = window
        .row_start
        .checked_add(window.row_count)
        .ok_or_else(|| invalid_request("行范围溢出"))?;
    let min_column = *window
        .columns
        .first()
        .ok_or_else(|| invalid_request("导出列不能为空"))?;
    let max_column = *window
        .columns
        .last()
        .ok_or_else(|| invalid_request("导出列不能为空"))?;
    if u16::try_from(window.columns.len()).is_err() {
        return Err(invalid_request("导出列数量超过 XRB1 side record ordinal 上限"));
    }
    Ok((row_end, min_column, max_column))
}

struct ChunkColumnMeta {
    column: u32,
    start: usize,
    end: usize,
}

/// 读取一个 chunk 的 header/directory/offset 校验，并把 `[min,max]` 内的列
/// 切片偏移写入 `columns`（`data_buf` 内）；返回范围内目录项数（C0 的 last-first）。
fn read_chunk_into(
    path: &PathBuf,
    min_column: u32,
    max_column: u32,
    data_buf: &mut Vec<u8>,
    directory: &mut Vec<u8>,
    columns: &mut Vec<ChunkColumnMeta>,
) -> Result<usize, SidecarError> {
    columns.clear();
    let mut file = File::open(path)?;
    let file_len_u64 = file.metadata()?.len();
    let file_len =
        usize::try_from(file_len_u64).map_err(|_| io("Worksheet cache chunk is too large."))?;
    if file_len < HEADER_BYTES {
        return Err(io("Worksheet cache chunk is truncated."));
    }
    let mut header = [0u8; HEADER_BYTES];
    file.read_exact(&mut header)?;
    let parsed = parse_xch2_header(&header, file_len)?;
    let count = parsed.column_count;
    let rows_len = parsed.rows_len;
    let payload_start = parsed.payload_start;
    directory.resize(parsed.directory_len, 0);
    file.read_exact(directory)?;

    // directory 解析：校验列号严格递增（valid writer 按 BTreeMap 输出），
    // 同时定位 [min_column, max_column] 范围。
    let mut first = count;
    let mut last = count;
    let mut previous_column: Option<u32> = None;
    for index in 0..count {
        let entry = read_xch2_directory_entry(directory, index)?;
        if let Some(previous) = previous_column {
            if entry.column <= previous {
                return Err(io(
                    "Worksheet cache directory columns are not strictly increasing.",
                ));
            }
        }
        previous_column = Some(entry.column);
        if first == count && entry.column >= min_column {
            first = index;
            last = index;
        }
        if first != count && index >= first && entry.column <= max_column {
            last = index + 1;
        }
    }
    if first >= last {
        return Ok(0);
    }

    let payload_end = file_len
        .checked_sub(payload_start)
        .ok_or_else(|| io("Worksheet cache offset overflow."))?;
    let start = directory_offset(directory, first)?;
    let end = if last < count {
        directory_offset(directory, last)?
    } else {
        payload_end
    };
    if end < start || start < rows_len || end > payload_end {
        return Err(io("Worksheet cache column offsets are invalid."));
    }
    let mut previous_offset = start;
    for index in first..last {
        let offset = directory_offset(directory, index)?;
        if offset < rows_len || offset < previous_offset || offset > payload_end {
            return Err(io("Worksheet cache column offsets are invalid."));
        }
        previous_offset = offset;
    }
    if end < previous_offset {
        return Err(io("Worksheet cache column offsets are invalid."));
    }

    let absolute_start = payload_start
        .checked_add(start)
        .ok_or_else(|| io("Worksheet cache offset overflow."))?;
    let absolute_end = payload_start
        .checked_add(end)
        .ok_or_else(|| io("Worksheet cache offset overflow."))?;
    let data_len = absolute_end
        .checked_sub(absolute_start)
        .ok_or_else(|| io("Worksheet cache offset overflow."))?;
    file.seek(std::io::SeekFrom::Start(
        u64::try_from(absolute_start).map_err(|_| io("Worksheet cache offset overflow."))?,
    ))?;
    data_buf.resize(data_len, 0);
    file.read_exact(data_buf)?;

    for index in first..last {
        let entry = read_xch2_directory_entry(directory, index)?;
        let column_start_abs = directory_offset(directory, index)?;
        let column_end_abs = if index + 1 < count {
            directory_offset(directory, index + 1)?
        } else {
            end
        };
        let column_start = column_start_abs
            .checked_sub(start)
            .ok_or_else(|| io("Worksheet cache column slice is invalid."))?;
        let column_end = column_end_abs
            .checked_sub(start)
            .ok_or_else(|| io("Worksheet cache column slice is invalid."))?;
        if column_start > column_end || column_end > data_buf.len() {
            return Err(io("Worksheet cache column slice is invalid."));
        }
        columns.push(ChunkColumnMeta {
            column: entry.column,
            start: column_start,
            end: column_end,
        });
    }
    Ok(last - first)
}

fn directory_offset(directory: &[u8], index: usize) -> Result<usize, SidecarError> {
    let entry = read_xch2_directory_entry(directory, index)?;
    usize::try_from(entry.offset).map_err(|_| io("Worksheet cache chunk is too large."))
}

enum LoadAttemptError {
    Corrupt(SidecarError),
    UnsortedRows,
}

impl From<SidecarError> for LoadAttemptError {
    fn from(error: SidecarError) -> Self {
        Self::Corrupt(error)
    }
}

fn finish_direct_frame(
    builders: Vec<DirectColumnData>,
    style_columns: Vec<DirectColumnData>,
    side_records: Vec<SideRecord>,
    window: &RelationWindow,
) -> Result<DirectFrame, SidecarError> {
    let mut builders = builders;
    for builder in &mut builders {
        builder.finish()?;
    }
    let mut columns: Vec<DirectColumn> = builders
        .into_iter()
        .zip(window.columns.iter())
        .map(|(data, source_column)| DirectColumn {
            source_column: *source_column,
            name: format!("c{source_column}"),
            system: None,
            data,
        })
        .collect();
    if window.options.include_style_index {
        for (data, source_column) in style_columns.into_iter().zip(window.columns.iter()) {
            columns.push(DirectColumn {
                source_column: *source_column,
                name: format!("{SYSTEM_STYLE_INDEX_NAME}_c{source_column}"),
                system: Some(SystemColumn::StyleIndex),
                data,
            });
        }
    }
    Ok(DirectFrame {
        row_count: window.row_count,
        columns,
        side_records,
    })
}

fn load_window_fast(
    chunk_paths: &[PathBuf],
    window: &RelationWindow,
    row_end: usize,
    min_column: u32,
    max_column: u32,
) -> Result<(DirectFrame, DirectProfile), LoadAttemptError> {
    let mut profile = DirectProfile::default();
    let mut builders: Vec<DirectColumnData> = window
        .column_types
        .iter()
        .map(|kind| DirectColumnData::new(*kind, window.row_count))
        .collect::<Result<_, _>>()?;
    let mut style_columns: Vec<DirectColumnData> = if window.options.include_style_index {
        (0..window.columns.len())
            .map(|_| DirectColumnData::new_all_valid_int(window.row_count))
            .collect::<Result<_, _>>()?
    } else {
        Vec::new()
    };
    let mut side_records: Vec<SideRecord> = Vec::new();
    let mut chunk_sides: Vec<PendingSide> = Vec::new();
    let mut chunk_columns: Vec<ChunkColumnMeta> = Vec::new();
    let mut data_buf: Vec<u8> = Vec::new();
    let mut directory: Vec<u8> = Vec::new();

    for path in chunk_paths {
        let chunk_io_started = Instant::now();
        let range_columns = read_chunk_into(
            path,
            min_column,
            max_column,
            &mut data_buf,
            &mut directory,
            &mut chunk_columns,
        )?;
        profile.chunk_io_ns += chunk_io_started.elapsed().as_nanos();
        if range_columns == 0 {
            continue;
        }
        let scan_started = Instant::now();
        for meta in &chunk_columns {
            let target_ordinal = window.columns.binary_search(&meta.column).ok();
            let slice = data_buf
                .get(meta.start..meta.end)
                .ok_or_else(|| LoadAttemptError::Corrupt(io("Worksheet cache column slice is invalid.")))?;
            let mut last_row: Option<usize> = None;
            walk_column::<LoadAttemptError, _>(slice, &mut profile.rich_json_ns, |cell, cell_index| {
                if let Some(previous) = last_row {
                    if cell.absolute_row <= previous {
                        return Err(LoadAttemptError::UnsortedRows);
                    }
                }
                last_row = Some(cell.absolute_row);
                if let Some(ordinal) = target_ordinal {
                    apply_cell_to_builders(
                        &cell,
                        cell_index,
                        ordinal,
                        window,
                        row_end,
                        &mut builders,
                        &mut style_columns,
                        &mut chunk_sides,
                    )
                    .map_err(LoadAttemptError::Corrupt)?;
                }
                Ok(())
            })?;
        }
        profile.scan_ns += scan_started.elapsed().as_nanos();
        let sort_started = Instant::now();
        if range_columns > 1 {
            chunk_sides.sort_by_key(|item| (item.row, item.ordinal, item.cell_index, item.seq));
        } else {
            chunk_sides.sort_by_key(|item| (item.cell_index, item.seq));
        }
        profile.side_sort_ns += sort_started.elapsed().as_nanos();
        side_records.extend(chunk_sides.drain(..).map(|item| item.record));
    }
    let frame = finish_direct_frame(builders, style_columns, side_records, window)
        .map_err(LoadAttemptError::Corrupt)?;
    Ok((frame, profile))
}

/// 输入顺序兼容慢路径：仍由本模块解析/校验 XCH2，只按 C0 的 chunk 排序规则
/// (多列目录项 stable sort by (row,column)；单列保持原顺序) 组装 SourceCell，
/// 再交给语义层 build_relation_input 生成完全同形的 FrameInput。
fn load_window_compat(
    chunk_paths: &[PathBuf],
    window: &RelationWindow,
    row_end: usize,
    min_column: u32,
    max_column: u32,
) -> Result<(FrameInput, DirectProfile), SidecarError> {
    let mut profile = DirectProfile {
        compat_fallback: true,
        ..DirectProfile::default()
    };
    let mut all_cells: Vec<SourceCell> = Vec::new();
    let mut chunk_cells: Vec<SourceCell> = Vec::new();
    let mut chunk_columns: Vec<ChunkColumnMeta> = Vec::new();
    let mut data_buf: Vec<u8> = Vec::new();
    let mut directory: Vec<u8> = Vec::new();

    for path in chunk_paths {
        let chunk_io_started = Instant::now();
        let range_columns = read_chunk_into(
            path,
            min_column,
            max_column,
            &mut data_buf,
            &mut directory,
            &mut chunk_columns,
        )?;
        profile.chunk_io_ns += chunk_io_started.elapsed().as_nanos();
        if range_columns == 0 {
            continue;
        }
        let scan_started = Instant::now();
        chunk_cells.clear();
        for meta in &chunk_columns {
            let selected = window.columns.binary_search(&meta.column).is_ok();
            let slice = data_buf
                .get(meta.start..meta.end)
                .ok_or_else(|| io("Worksheet cache column slice is invalid."))?;
            if !selected {
                walk_column::<SidecarError, _>(slice, &mut profile.rich_json_ns, |_cell, _| Ok(()))?;
                continue;
            }
            let column_usize = usize::try_from(meta.column)
                .map_err(|_| io("Worksheet cache column is too large."))?;
            walk_column::<SidecarError, _>(slice, &mut profile.rich_json_ns, |cell, _| {
                if cell.absolute_row < window.row_start || cell.absolute_row >= row_end {
                    return Ok(());
                }
                let value = match cell.value {
                    ParsedValue::None => None,
                    ParsedValue::String(text) => Some(SourceValue::String(text.to_string())),
                    ParsedValue::Number(number) => Some(SourceValue::Number(number)),
                    ParsedValue::Bool(flag) => Some(SourceValue::Bool(flag)),
                };
                let style_index = match cell.style_index {
                    Some(value) => Some(
                        usize::try_from(value)
                            .map_err(|_| io("Worksheet cache style index is too large."))?,
                    ),
                    None => None,
                };
                chunk_cells.push(SourceCell {
                    row: cell.absolute_row,
                    column: column_usize,
                    value,
                    formula: cell.formula.map(str::to_string),
                    style_index,
                });
                Ok(())
            })?;
        }
        profile.scan_ns += scan_started.elapsed().as_nanos();
        let sort_started = Instant::now();
        if range_columns > 1 {
            chunk_cells.sort_by_key(|cell| (cell.row, cell.column));
        }
        profile.side_sort_ns += sort_started.elapsed().as_nanos();
        all_cells.extend(chunk_cells.drain(..));
    }
    let convert_started = Instant::now();
    let frame = build_relation_input(window, &all_cells)
        .map_err(|error| io(error.to_string()))?;
    profile.convert_ns += convert_started.elapsed().as_nanos();
    Ok((frame, profile))
}

/// 生产帧构建入口：返回与 C0 `read_chunk + build_relation_input` 同形的 FrameInput。
pub fn load_window_frame(
    chunk_paths: &[PathBuf],
    window: &RelationWindow,
) -> Result<FrameInput, SidecarError> {
    load_window_frame_profiled(chunk_paths, window).map(|(frame, _profile)| frame)
}

/// 与 `load_window_frame` 相同，同时返回 Direct Reader 阶段耗时（供 release profile）。
pub fn load_window_frame_profiled(
    chunk_paths: &[PathBuf],
    window: &RelationWindow,
) -> Result<(FrameInput, DirectProfile), SidecarError> {
    let (row_end, min_column, max_column) = validate_window(window)?;
    match load_window_fast(chunk_paths, window, row_end, min_column, max_column) {
        Ok((frame, mut profile)) => {
            let convert_started = Instant::now();
            let input = frame.into_frame_input()?;
            profile.convert_ns += convert_started.elapsed().as_nanos();
            Ok((input, profile))
        }
        Err(LoadAttemptError::Corrupt(error)) => Err(error),
        Err(LoadAttemptError::UnsortedRows) => {
            load_window_compat(chunk_paths, window, row_end, min_column, max_column)
        }
    }
}


// ─── C2b：DirectFrame → XRB1 字节直达编码（不构造 Vec<Option<String>>）────────
//
// Direct Column Buffers 已经是 XRB1 列 buffer 的同形 SoA 表示（offsets+data /
// mixed kinds+slots+bitmap+offsets+data）；这里按既有 encode_frame 的布局直接写帧，
// 不再为每个字符串创建 String，也不构造 ColumnInput/ColumnData 中间层。
// 字节布局、schemaHash、validity/flags、side table 与 xrb1::encode_frame 完全一致。

fn direct_column_row_count(data: &DirectColumnData) -> usize {
    match data {
        DirectColumnData::Null { row_count }
        | DirectColumnData::Float64 { row_count, .. }
        | DirectColumnData::Int64 { row_count, .. }
        | DirectColumnData::Bool { row_count, .. }
        | DirectColumnData::Utf8 { row_count, .. }
        | DirectColumnData::Mixed { row_count, .. } => *row_count,
    }
}

fn direct_column_type_code(data: &DirectColumnData) -> u8 {
    match data {
        DirectColumnData::Null { .. } => crate::xrb1::frame::TYPE_NULL,
        DirectColumnData::Float64 { .. } => crate::xrb1::frame::TYPE_FLOAT64,
        DirectColumnData::Int64 { .. } => crate::xrb1::frame::TYPE_INT64,
        DirectColumnData::Bool { .. } => crate::xrb1::frame::TYPE_BOOL,
        DirectColumnData::Utf8 { .. } => crate::xrb1::frame::TYPE_UTF8,
        DirectColumnData::Mixed { .. } => crate::xrb1::frame::TYPE_MIXED,
    }
}

fn direct_schema_hash(columns: &[DirectColumn]) -> Result<u32, Xrb1Error> {
    let mut stream: Vec<u8> = Vec::new();
    for (ordinal, column) in columns.iter().enumerate() {
        let ordinal_u32 = u32::try_from(ordinal)
            .map_err(|_| Xrb1Error::InvalidInput("列数超过 u32".into()))?;
        let name_bytes = column.name.as_bytes();
        let name_len = u32::try_from(name_bytes.len())
            .map_err(|_| Xrb1Error::InvalidInput("列名过长".into()))?;
        stream.extend_from_slice(&ordinal_u32.to_le_bytes());
        stream.extend_from_slice(&column.source_column.to_le_bytes());
        stream.push(direct_column_type_code(&column.data));
        stream.push(if column.system == Some(SystemColumn::StyleIndex) {
            1
        } else {
            0
        });
        stream.extend_from_slice(&name_len.to_le_bytes());
        stream.extend_from_slice(name_bytes);
    }
    Ok(crate::xrb1::frame::fnv1a32(&stream))
}

#[derive(Clone, Copy)]
struct DirectBufferLayout {
    offset: u32,
    bytes: u32,
}

impl Default for DirectBufferLayout {
    fn default() -> Self {
        Self { offset: 0, bytes: 0 }
    }
}

struct DirectColumnPlan {
    type_code: u8,
    flags: u8,
    has_validity: bool,
    validity_len: usize,
    buffer_lens: [usize; 8],
    validity: DirectBufferLayout,
    buffers: [DirectBufferLayout; 8],
}

fn validate_direct_validity(
    row_count: usize,
    valid_count: usize,
    validity: &[u8],
) -> Result<bool, Xrb1Error> {
    if valid_count > row_count {
        return Err(Xrb1Error::InvalidInput("valid_count 超过 row_count".into()));
    }
    let expected = row_count.div_ceil(8);
    if validity.len() != expected {
        return Err(Xrb1Error::InvalidInput("validity bitmap 长度非法".into()));
    }
    Ok(valid_count < row_count)
}

fn validate_direct_offsets(
    offsets: &[u32],
    expected_len: usize,
    data_len: usize,
) -> Result<(), Xrb1Error> {
    if offsets.len() != expected_len || offsets.is_empty() {
        return Err(Xrb1Error::InvalidInput("字符串 offsets 长度非法".into()));
    }
    let mut previous = 0usize;
    for offset in offsets {
        let value = usize::try_from(*offset)
            .map_err(|_| Xrb1Error::InvalidInput("字符串 offset 过大".into()))?;
        if value < previous || value > data_len {
            return Err(Xrb1Error::InvalidInput("字符串 offsets 非单调或越界".into()));
        }
        previous = value;
    }
    if previous != data_len {
        return Err(Xrb1Error::InvalidInput("字符串 offsets 末尾与 data 不一致".into()));
    }
    Ok(())
}

fn plan_direct_column(column: &DirectColumn) -> Result<DirectColumnPlan, Xrb1Error> {
    let mut flags = if column.system == Some(SystemColumn::StyleIndex) {
        crate::xrb1::frame::COL_FLAG_SYSTEM_STYLE_INDEX
    } else {
        0
    };
    let mut buffer_lens = [0usize; 8];
    let mut has_validity = false;
    let mut validity_len = 0usize;
    let type_code = match &column.data {
        DirectColumnData::Null { .. } => {
            flags |= crate::xrb1::frame::COL_FLAG_HAS_NULLS;
            crate::xrb1::frame::TYPE_NULL
        }
        DirectColumnData::Float64 {
            row_count,
            values,
            validity,
            valid_count,
        } => {
            if values.len() != *row_count {
                return Err(Xrb1Error::InvalidInput("float64 values 长度非法".into()));
            }
            has_validity = validate_direct_validity(*row_count, *valid_count, validity)?;
            if has_validity {
                flags |= crate::xrb1::frame::COL_FLAG_HAS_VALIDITY
                    | crate::xrb1::frame::COL_FLAG_HAS_NULLS;
                validity_len = validity.len();
            }
            buffer_lens[0] = row_count
                .checked_mul(8)
                .ok_or_else(|| Xrb1Error::InvalidInput("float64 buffer 过大".into()))?;
            crate::xrb1::frame::TYPE_FLOAT64
        }
        DirectColumnData::Int64 {
            row_count,
            values,
            validity,
            valid_count,
        } => {
            if values.len() != *row_count {
                return Err(Xrb1Error::InvalidInput("int64 values 长度非法".into()));
            }
            has_validity = validate_direct_validity(*row_count, *valid_count, validity)?;
            if has_validity {
                flags |= crate::xrb1::frame::COL_FLAG_HAS_VALIDITY
                    | crate::xrb1::frame::COL_FLAG_HAS_NULLS;
                validity_len = validity.len();
            }
            buffer_lens[0] = row_count
                .checked_mul(8)
                .ok_or_else(|| Xrb1Error::InvalidInput("int64 buffer 过大".into()))?;
            crate::xrb1::frame::TYPE_INT64
        }
        DirectColumnData::Bool {
            row_count,
            values,
            validity,
            valid_count,
        } => {
            if values.len() != row_count.div_ceil(8) {
                return Err(Xrb1Error::InvalidInput("bool bitmap 长度非法".into()));
            }
            has_validity = validate_direct_validity(*row_count, *valid_count, validity)?;
            if has_validity {
                flags |= crate::xrb1::frame::COL_FLAG_HAS_VALIDITY
                    | crate::xrb1::frame::COL_FLAG_HAS_NULLS;
                validity_len = validity.len();
            }
            buffer_lens[0] = values.len();
            crate::xrb1::frame::TYPE_BOOL
        }
        DirectColumnData::Utf8 {
            row_count,
            strings,
            validity,
            valid_count,
            ..
        } => {
            has_validity = validate_direct_validity(*row_count, *valid_count, validity)?;
            if has_validity {
                flags |= crate::xrb1::frame::COL_FLAG_HAS_VALIDITY
                    | crate::xrb1::frame::COL_FLAG_HAS_NULLS;
                validity_len = validity.len();
            }
            validate_direct_offsets(&strings.offsets, row_count + 1, strings.data.len())?;
            buffer_lens[0] = (row_count + 1)
                .checked_mul(4)
                .ok_or_else(|| Xrb1Error::InvalidInput("utf8 offsets 过大".into()))?;
            buffer_lens[1] = strings.data.len();
            crate::xrb1::frame::TYPE_UTF8
        }
        DirectColumnData::Mixed {
            row_count,
            kinds,
            slots,
            bool_bitmap,
            offsets,
            strings,
            ..
        } => {
            if kinds.len() != *row_count {
                return Err(Xrb1Error::InvalidInput("mixed kinds 长度非法".into()));
            }
            if slots.len() != row_count.saturating_mul(8) {
                return Err(Xrb1Error::InvalidInput("mixed slots 长度非法".into()));
            }
            if bool_bitmap.len() != row_count.div_ceil(8) {
                return Err(Xrb1Error::InvalidInput("mixed bool bitmap 长度非法".into()));
            }
            if kinds.iter().any(|kind| *kind > 5) {
                return Err(Xrb1Error::InvalidInput("mixed kind 非法".into()));
            }
            if kinds.iter().any(|kind| *kind == 0 || *kind == 5) {
                flags |= crate::xrb1::frame::COL_FLAG_HAS_NULLS;
            }
            validate_direct_offsets(offsets, row_count + 1, strings.len())?;
            buffer_lens[0] = kinds.len();
            buffer_lens[1] = slots.len();
            buffer_lens[2] = bool_bitmap.len();
            buffer_lens[3] = (row_count + 1)
                .checked_mul(4)
                .ok_or_else(|| Xrb1Error::InvalidInput("mixed offsets 过大".into()))?;
            buffer_lens[4] = strings.len();
            crate::xrb1::frame::TYPE_MIXED
        }
    };
    Ok(DirectColumnPlan {
        type_code,
        flags,
        has_validity,
        validity_len,
        buffer_lens,
        validity: DirectBufferLayout::default(),
        buffers: [DirectBufferLayout::default(); 8],
    })
}

fn direct_plan_offsets(value: usize, label: &str) -> Result<u32, Xrb1Error> {
    u32::try_from(value).map_err(|_| Xrb1Error::InvalidInput(format!("{label}超过 u32")))
}

fn write_frame_bytes(
    frame: &mut [u8],
    layout: DirectBufferLayout,
    bytes: &[u8],
    label: &str,
) -> Result<(), Xrb1Error> {
    if bytes.is_empty() {
        return Ok(());
    }
    let start = usize::try_from(layout.offset)
        .map_err(|_| Xrb1Error::InvalidInput(format!("{label}偏移过大")))?;
    let end = start
        .checked_add(bytes.len())
        .ok_or_else(|| Xrb1Error::InvalidInput(format!("{label}范围溢出")))?;
    let target = frame
        .get_mut(start..end)
        .ok_or_else(|| Xrb1Error::InvalidInput(format!("{label}越界")))?;
    target.copy_from_slice(bytes);
    Ok(())
}

fn write_u32_offsets(
    frame: &mut [u8],
    layout: DirectBufferLayout,
    offsets: &[u32],
    label: &str,
) -> Result<(), Xrb1Error> {
    let start = usize::try_from(layout.offset)
        .map_err(|_| Xrb1Error::InvalidInput(format!("{label}偏移过大")))?;
    let len = offsets.len().checked_mul(4).ok_or_else(|| {
        Xrb1Error::InvalidInput(format!("{label}长度溢出"))
    })?;
    let end = start
        .checked_add(len)
        .ok_or_else(|| Xrb1Error::InvalidInput(format!("{label}范围溢出")))?;
    let target = frame
        .get_mut(start..end)
        .ok_or_else(|| Xrb1Error::InvalidInput(format!("{label}越界")))?;
    for (slot, value) in target.chunks_exact_mut(4).zip(offsets.iter()) {
        slot.copy_from_slice(&value.to_le_bytes());
    }
    Ok(())
}

fn direct_validity_slice(column: &DirectColumn) -> Option<&[u8]> {
    match &column.data {
        DirectColumnData::Float64 { validity, .. }
        | DirectColumnData::Int64 { validity, .. }
        | DirectColumnData::Bool { validity, .. }
        | DirectColumnData::Utf8 { validity, .. } => Some(validity),
        DirectColumnData::Null { .. } | DirectColumnData::Mixed { .. } => None,
    }
}

fn write_direct_column(
    frame_buf: &mut [u8],
    column: &DirectColumn,
    plan: &DirectColumnPlan,
) -> Result<(), Xrb1Error> {
    if plan.has_validity {
        if let Some(validity) = direct_validity_slice(column) {
            let bytes = validity
                .get(..plan.validity_len)
                .ok_or_else(|| Xrb1Error::InvalidInput("validity bitmap 截断".into()))?;
            write_frame_bytes(frame_buf, plan.validity, bytes, "validity ")?;
        }
    }
    match &column.data {
        DirectColumnData::Null { .. } => {}
        DirectColumnData::Float64 { values, .. } => {
            let layout = plan.buffers[0];
            let start = usize::try_from(layout.offset)
                .map_err(|_| Xrb1Error::InvalidInput("float64 偏移过大".into()))?;
            let len = usize::try_from(layout.bytes)
                .map_err(|_| Xrb1Error::InvalidInput("float64 长度过大".into()))?;
            let end = start
                .checked_add(len)
                .ok_or_else(|| Xrb1Error::InvalidInput("float64 范围溢出".into()))?;
            let target = frame_buf
                .get_mut(start..end)
                .ok_or_else(|| Xrb1Error::InvalidInput("float64 buffer 越界".into()))?;
            for (slot, value) in target.chunks_exact_mut(8).zip(values.iter()) {
                slot.copy_from_slice(&value.to_le_bytes());
            }
        }
        DirectColumnData::Int64 { values, .. } => {
            let layout = plan.buffers[0];
            let start = usize::try_from(layout.offset)
                .map_err(|_| Xrb1Error::InvalidInput("int64 偏移过大".into()))?;
            let len = usize::try_from(layout.bytes)
                .map_err(|_| Xrb1Error::InvalidInput("int64 长度过大".into()))?;
            let end = start
                .checked_add(len)
                .ok_or_else(|| Xrb1Error::InvalidInput("int64 范围溢出".into()))?;
            let target = frame_buf
                .get_mut(start..end)
                .ok_or_else(|| Xrb1Error::InvalidInput("int64 buffer 越界".into()))?;
            for (slot, value) in target.chunks_exact_mut(8).zip(values.iter()) {
                slot.copy_from_slice(&value.to_le_bytes());
            }
        }
        DirectColumnData::Bool { values, .. } => {
            write_frame_bytes(frame_buf, plan.buffers[0], values, "bool ")?;
        }
        DirectColumnData::Utf8 { strings, .. } => {
            write_u32_offsets(frame_buf, plan.buffers[0], &strings.offsets, "utf8 offsets ")?;
            write_frame_bytes(frame_buf, plan.buffers[1], &strings.data, "utf8 strings ")?;
        }
        DirectColumnData::Mixed {
            kinds,
            slots,
            bool_bitmap,
            offsets,
            strings,
            ..
        } => {
            write_frame_bytes(frame_buf, plan.buffers[0], kinds, "mixed kinds ")?;
            write_frame_bytes(frame_buf, plan.buffers[1], slots, "mixed slots ")?;
            write_frame_bytes(frame_buf, plan.buffers[2], bool_bitmap, "mixed bool ")?;
            write_u32_offsets(frame_buf, plan.buffers[3], offsets, "mixed offsets ")?;
            write_frame_bytes(frame_buf, plan.buffers[4], strings, "mixed strings ")?;
        }
    }
    Ok(())
}

/// C2b：把 DirectFrame 直接编码为与 xrb1::encode_frame 逐字节一致的 XRB1 帧。
/// frame_buf 是一次性输出分配；列数据从 DirectFrame 直接写入，不构造列临时 buffer。
pub fn encode_direct_frame(
    frame: &DirectFrame,
    sequence: u32,
    row_offset: usize,
    total_rows: usize,
    max_bytes: Option<usize>,
) -> Result<Vec<u8>, Xrb1Error> {
    let row_count = frame.row_count;
    if frame.columns.is_empty() {
        return Err(Xrb1Error::InvalidInput("XRB1 帧至少需要一列".into()));
    }
    if u32::try_from(row_count).is_err() {
        return Err(Xrb1Error::InvalidInput("行/列数超过 u32".into()));
    }
    for column in &frame.columns {
        let actual = direct_column_row_count(&column.data);
        if actual != row_count {
            return Err(Xrb1Error::RowCountMismatch {
                column: column.name.clone(),
                expected: row_count,
                actual,
            });
        }
    }
    let column_count = frame.columns.len();
    if u32::try_from(column_count).is_err() {
        return Err(Xrb1Error::InvalidInput("行/列数超过 u32".into()));
    }
    let row_offset_u32 = u32::try_from(row_offset)
        .map_err(|_| Xrb1Error::InvalidInput("row_offset 超过 u32".into()))?;
    let schema_hash = direct_schema_hash(&frame.columns)?;
    let side_table = encode_side_table(&frame.side_records, column_count, row_count)?;
    let mut plans = Vec::with_capacity(column_count);
    for column in &frame.columns {
        plans.push(plan_direct_column(column)?);
    }

    let dir_start = crate::xrb1::frame::HEADER_BYTES;
    let dir_end = dir_start
        .checked_add(
            column_count
                .checked_mul(crate::xrb1::frame::COLUMN_ENTRY_BYTES)
                .ok_or_else(|| Xrb1Error::InvalidInput("列目录过大".into()))?,
        )
        .ok_or_else(|| Xrb1Error::InvalidInput("列目录过大".into()))?;
    let data_start = crate::xrb1::frame::align8(dir_end);
    let mut cursor = data_start;
    for plan in &mut plans {
        if plan.has_validity && plan.validity_len > 0 {
            plan.validity = DirectBufferLayout {
                offset: direct_plan_offsets(cursor, "validity ")?,
                bytes: direct_plan_offsets(plan.validity_len, "validity ")?,
            };
            cursor = crate::xrb1::frame::align8(
                cursor
                    .checked_add(plan.validity_len)
                    .ok_or_else(|| Xrb1Error::InvalidInput("帧大小溢出".into()))?,
            );
        }
        for index in 0..8 {
            let len = plan.buffer_lens[index];
            if len == 0 {
                continue;
            }
            plan.buffers[index] = DirectBufferLayout {
                offset: direct_plan_offsets(cursor, "列 buffer ")?,
                bytes: direct_plan_offsets(len, "列 buffer ")?,
            };
            cursor = crate::xrb1::frame::align8(
                cursor
                    .checked_add(len)
                    .ok_or_else(|| Xrb1Error::InvalidInput("帧大小溢出".into()))?,
            );
        }
    }
    let data_end = cursor;
    let (side_offset, side_bytes) = match &side_table {
        Some(table) => (
            crate::xrb1::frame::align8(data_end),
            table.bytes.len(),
        ),
        None => (0, 0),
    };
    let frame_bytes = if side_offset > 0 {
        side_offset
            .checked_add(side_bytes)
            .ok_or_else(|| Xrb1Error::InvalidInput("帧大小溢出".into()))?
    } else {
        data_end
    };
    if let Some(max_bytes) = max_bytes {
        if frame_bytes > max_bytes {
            return Err(Xrb1Error::MaxBytesExceeded {
                frame_bytes,
                max_bytes,
            });
        }
    }
    let mut frame_buf = vec![0u8; frame_bytes];
    let frame_len_u32 = direct_plan_offsets(frame_bytes, "帧")?;
    let row_count_u32 = direct_plan_offsets(row_count, "行数")?;
    let column_count_u32 = direct_plan_offsets(column_count, "列数")?;
    let dir_start_u32 = direct_plan_offsets(dir_start, "列目录偏移")?;
    let data_start_u32 = direct_plan_offsets(data_start, "数据段偏移")?;
    let data_bytes_u32 = direct_plan_offsets(data_end - data_start, "data 段")?;
    let side_offset_u32 = direct_plan_offsets(side_offset, "side 表偏移")?;
    let side_bytes_u32 = direct_plan_offsets(side_bytes, "side 表")?;
    let last = row_offset.saturating_add(row_count) >= total_rows;
    frame_buf[0..4].copy_from_slice(&crate::xrb1::frame::MAGIC);
    crate::xrb1::frame::write_u16_le(&mut frame_buf, 4, crate::xrb1::frame::VERSION);
    crate::xrb1::frame::write_u16_le(
        &mut frame_buf,
        6,
        if last { crate::xrb1::frame::FRAME_FLAG_LAST } else { 0 },
    );
    crate::xrb1::frame::write_u32_le(&mut frame_buf, 8, crate::xrb1::frame::STATUS_OK);
    crate::xrb1::frame::write_u32_le(&mut frame_buf, 12, frame_len_u32);
    crate::xrb1::frame::write_u32_le(
        &mut frame_buf,
        16,
        direct_plan_offsets(crate::xrb1::frame::HEADER_BYTES, "头部长度")?,
    );
    crate::xrb1::frame::write_u32_le(&mut frame_buf, 20, sequence);
    crate::xrb1::frame::write_u32_le(&mut frame_buf, 24, row_offset_u32);
    crate::xrb1::frame::write_u32_le(&mut frame_buf, 28, row_count_u32);
    crate::xrb1::frame::write_u32_le(&mut frame_buf, 32, column_count_u32);
    crate::xrb1::frame::write_u32_le(&mut frame_buf, 36, dir_start_u32);
    crate::xrb1::frame::write_u32_le(&mut frame_buf, 40, data_start_u32);
    crate::xrb1::frame::write_u32_le(&mut frame_buf, 44, data_bytes_u32);
    crate::xrb1::frame::write_u32_le(&mut frame_buf, 48, side_offset_u32);
    crate::xrb1::frame::write_u32_le(&mut frame_buf, 52, side_bytes_u32);
    crate::xrb1::frame::write_u32_le(&mut frame_buf, 56, schema_hash);
    crate::xrb1::frame::write_u32_le(&mut frame_buf, 60, 0);
    for (index, plan) in plans.iter().enumerate() {
        let base = dir_start + index * crate::xrb1::frame::COLUMN_ENTRY_BYTES;
        crate::xrb1::frame::write_u32_le(
            &mut frame_buf,
            base,
            u32::try_from(index).map_err(|_| Xrb1Error::InvalidInput("列序号超过 u32".into()))?,
        );
        frame_buf[base + 4] = plan.type_code;
        frame_buf[base + 5] = plan.flags;
        crate::xrb1::frame::write_u32_le(&mut frame_buf, base + 8, row_count_u32);
        crate::xrb1::frame::write_u32_le(&mut frame_buf, base + 16, plan.validity.offset);
        crate::xrb1::frame::write_u32_le(&mut frame_buf, base + 20, plan.validity.bytes);
        for k in 0..8 {
            crate::xrb1::frame::write_u32_le(
                &mut frame_buf,
                base + 24 + k * 4,
                plan.buffers[k].offset,
            );
            crate::xrb1::frame::write_u32_le(
                &mut frame_buf,
                base + 56 + k * 4,
                plan.buffers[k].bytes,
            );
        }
        write_direct_column(&mut frame_buf, &frame.columns[index], plan)?;
    }
    if let Some(table) = side_table {
        let start = usize::try_from(side_offset_u32)
            .map_err(|_| Xrb1Error::InvalidInput("side 表偏移过大".into()))?;
        let end = start
            .checked_add(table.bytes.len())
            .ok_or_else(|| Xrb1Error::InvalidInput("side 表范围溢出".into()))?;
        let target = frame_buf
            .get_mut(start..end)
            .ok_or_else(|| Xrb1Error::InvalidInput("side 表越界".into()))?;
        target.copy_from_slice(&table.bytes);
    }
    Ok(frame_buf)
}

pub enum DirectWindowFrame {
    Direct(DirectFrame),
    Input(FrameInput),
}

/// 生产 C2b 入口：有序快路径返回 DirectFrame 供直达编码；乱序兼容路径返回 FrameInput。
pub fn load_window_direct_frame_profiled(
    chunk_paths: &[PathBuf],
    window: &RelationWindow,
) -> Result<(DirectWindowFrame, DirectProfile), SidecarError> {
    let (row_end, min_column, max_column) = validate_window(window)?;
    match load_window_fast(chunk_paths, window, row_end, min_column, max_column) {
        Ok((frame, profile)) => Ok((DirectWindowFrame::Direct(frame), profile)),
        Err(LoadAttemptError::Corrupt(error)) => Err(error),
        Err(LoadAttemptError::UnsortedRows) => {
            let (input, profile) =
                load_window_compat(chunk_paths, window, row_end, min_column, max_column)?;
            Ok((DirectWindowFrame::Input(input), profile))
        }
    }
}
