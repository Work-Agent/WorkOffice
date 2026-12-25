//! C2: XCH2 direct column scanner → Direct Column Buffers.
//!
//! 不构造 `CellRecord`，不构造 `SourceCell`，不执行全局 sort；
//! UTF-8 字符串直接写入 column byte pool（offsets + data），不为每个字符串分配 String；
//! 未请求的 formula/array_ref/rich 元数据只跳过长度和字节，不解析内容。

use std::fs::File;
use std::io::{Read, Seek};
use std::path::PathBuf;
use std::time::Instant;

use xrb1::column::{ColumnData, ColumnInput, SystemColumn};
use xrb1::encoder::{FrameInput, FrameStatus};
use xrb1::mixed::MixedValue;
use xrb1::relation::{is_excel_error, RelationColumnType, RelationWindow};
use xrb1::side_table::{
    SideRecord, FORMULA_FLAG_AUX_IS_FORMULA_TEXT, FORMULA_FLAG_CACHED_VALUE_EXISTS,
    FORMULA_FLAG_CACHED_VALUE_EXPORTED,
};

use crate::{SidecarError, SYSTEM_STYLE_INDEX_NAME};

const CHUNK_MAGIC: &[u8; 4] = b"XCH2";
const HEADER_BYTES: usize = 16;
const DIR_ENTRY_BYTES: usize = 8;

const FLAG_VALUE_NONE: u8 = 0;
const FLAG_VALUE_STRING: u8 = 1;
const FLAG_VALUE_NUMBER: u8 = 2;
const FLAG_VALUE_BOOL: u8 = 3;
const FLAG_VALUE_MASK: u8 = 0b0000_0011;
const FLAG_FORMULA: u8 = 1 << 2;
const FLAG_ARRAY_REF: u8 = 1 << 3;
const FLAG_STYLE_INDEX: u8 = 1 << 4;
const FLAG_RICH: u8 = 1 << 5;

const MAX_SAFE_INTEGER_F64: f64 = 9_007_199_254_740_991.0;

fn io(message: impl Into<String>) -> SidecarError {
    SidecarError::Io(message.into())
}

fn bitmap_bytes(rows: usize) -> usize {
    rows.div_ceil(8)
}

fn bit_get(bitmap: &[u8], row: usize) -> bool {
    ((bitmap[row >> 3] >> (row & 7)) & 1) != 0
}

fn bit_set(bitmap: &mut [u8], row: usize) {
    bitmap[row >> 3] |= 1 << (row & 7);
}

fn bit_clear(bitmap: &mut [u8], row: usize) {
    bitmap[row >> 3] &= !(1 << (row & 7));
}

fn read_u8_at(data: &[u8], cursor: &mut usize) -> Result<u8, SidecarError> {
    let value = *data
        .get(*cursor)
        .ok_or_else(|| io("Worksheet cache chunk cell is truncated."))?;
    *cursor += 1;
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

/// UTF-8 字符串池：offsets 长度 row_count + 1，data 为连续 bytes。
#[derive(Clone, Debug, Default)]
pub struct StringBuffer {
    pub offsets: Vec<u32>,
    pub data: Vec<u8>,
}

impl StringBuffer {
    fn new(row_count: usize) -> Self {
        Self {
            offsets: vec![0u32; row_count + 1],
            data: Vec::new(),
        }
    }

    fn ensure_offsets_to(&mut self, row: usize, filled_row: &mut usize) {
        debug_assert!(row >= *filled_row, "rows must be scanned in ascending order");
        let len = self.data.len() as u32;
        for slot in &mut self.offsets[*filled_row..=row] {
            *slot = len;
        }
    }

    fn finish(&mut self, filled_row: &mut usize, row_count: usize) {
        let len = self.data.len() as u32;
        for slot in &mut self.offsets[*filled_row..=row_count] {
            *slot = len;
        }
        *filled_row = row_count;
    }

    fn slice(&self, row: usize) -> &[u8] {
        let start = self.offsets[row] as usize;
        let end = self.offsets[row + 1] as usize;
        &self.data[start..end]
    }
}

#[derive(Clone, Debug)]
pub enum DirectColumnData {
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
    pub fn new(kind: RelationColumnType, row_count: usize) -> Self {
        match kind {
            RelationColumnType::Null => DirectColumnData::Null { row_count },
            RelationColumnType::Float64 => DirectColumnData::Float64 {
                row_count,
                values: vec![0.0; row_count],
                validity: vec![0u8; bitmap_bytes(row_count)],
                valid_count: 0,
            },
            RelationColumnType::Int64 => DirectColumnData::Int64 {
                row_count,
                values: vec![0i64; row_count],
                validity: vec![0u8; bitmap_bytes(row_count)],
                valid_count: 0,
            },
            RelationColumnType::Bool => DirectColumnData::Bool {
                row_count,
                values: vec![0u8; bitmap_bytes(row_count)],
                validity: vec![0u8; bitmap_bytes(row_count)],
                valid_count: 0,
            },
            RelationColumnType::Utf8 => DirectColumnData::Utf8 {
                row_count,
                strings: StringBuffer::new(row_count),
                validity: vec![0u8; bitmap_bytes(row_count)],
                valid_count: 0,
                filled_row: 0,
            },
            RelationColumnType::Mixed => DirectColumnData::Mixed {
                row_count,
                kinds: vec![0u8; row_count],
                slots: vec![0u8; row_count * 8],
                bool_bitmap: vec![0u8; bitmap_bytes(row_count)],
                offsets: vec![0u32; row_count + 1],
                strings: Vec::new(),
                filled_row: 0,
            },
        }
    }

    pub fn new_all_valid_int(row_count: usize) -> Self {
        let mut data = Self::new(RelationColumnType::Int64, row_count);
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
        data
    }

    pub fn row_count(&self) -> usize {
        match self {
            DirectColumnData::Null { row_count }
            | DirectColumnData::Float64 { row_count, .. }
            | DirectColumnData::Int64 { row_count, .. }
            | DirectColumnData::Bool { row_count, .. }
            | DirectColumnData::Utf8 { row_count, .. }
            | DirectColumnData::Mixed { row_count, .. } => *row_count,
        }
    }

    fn mark_valid(validity: &mut [u8], valid_count: &mut usize, row: usize) {
        if !bit_get(validity, row) {
            bit_set(validity, row);
            *valid_count += 1;
        }
    }

    fn mark_null(validity: &mut [u8], valid_count: &mut usize, row: usize) {
        if bit_get(validity, row) {
            bit_clear(validity, row);
            *valid_count = valid_count.saturating_sub(1);
        }
    }

    fn set_null(&mut self, row: usize) {
        match self {
            DirectColumnData::Null { .. } => {}
            DirectColumnData::Float64 {
                validity,
                valid_count,
                ..
            }
            | DirectColumnData::Int64 {
                validity,
                valid_count,
                ..
            }
            | DirectColumnData::Bool {
                validity,
                valid_count,
                ..
            } => Self::mark_null(validity, valid_count, row),
            DirectColumnData::Utf8 {
                strings,
                validity,
                valid_count,
                filled_row,
                ..
            } => {
                Self::mark_null(validity, valid_count, row);
                if row >= *filled_row {
                    strings.ensure_offsets_to(row, filled_row);
                    let len = strings.data.len() as u32;
                    strings.offsets[row + 1] = len;
                    *filled_row = row + 1;
                }
            }
            DirectColumnData::Mixed {
                kinds,
                offsets,
                strings,
                filled_row,
                ..
            } => {
                if row >= *filled_row {
                    let len = strings.len() as u32;
                    for slot in &mut offsets[*filled_row..=row] {
                        *slot = len;
                    }
                    offsets[row + 1] = len;
                    *filled_row = row + 1;
                }
                kinds[row] = 0;
            }
        }
    }

    fn set_float(&mut self, row: usize, value: f64) {
        if let DirectColumnData::Float64 {
            values,
            validity,
            valid_count,
            ..
        } = self
        {
            values[row] = value;
            Self::mark_valid(validity, valid_count, row);
        }
    }

    fn set_int(&mut self, row: usize, value: i64) {
        if let DirectColumnData::Int64 {
            values,
            validity,
            valid_count,
            ..
        } = self
        {
            values[row] = value;
            Self::mark_valid(validity, valid_count, row);
        }
    }

    fn overwrite_int_valid(&mut self, row: usize, value: i64) {
        if let DirectColumnData::Int64 { values, .. } = self {
            values[row] = value;
        }
    }

    fn set_bool(&mut self, row: usize, value: bool) {
        if let DirectColumnData::Bool {
            values,
            validity,
            valid_count,
            ..
        } = self
        {
            if value {
                bit_set(values, row);
            } else {
                bit_clear(values, row);
            }
            Self::mark_valid(validity, valid_count, row);
        }
    }

    fn set_utf8(&mut self, row: usize, text: &str) {
        if let DirectColumnData::Utf8 {
            strings,
            validity,
            valid_count,
            filled_row,
            ..
        } = self
        {
            strings.ensure_offsets_to(row, filled_row);
            strings.data.extend_from_slice(text.as_bytes());
            let len = strings.data.len() as u32;
            strings.offsets[row + 1] = len;
            *filled_row = row + 1;
            Self::mark_valid(validity, valid_count, row);
        }
    }

    fn ensure_mixed_offsets(&mut self, row: usize) {
        if let DirectColumnData::Mixed {
            offsets,
            strings,
            filled_row,
            ..
        } = self
        {
            if row >= *filled_row {
                let len = strings.len() as u32;
                for slot in &mut offsets[*filled_row..=row] {
                    *slot = len;
                }
                offsets[row + 1] = len;
                *filled_row = row + 1;
            }
        }
    }

    fn set_mixed_null(&mut self, row: usize) {
        self.ensure_mixed_offsets(row);
        if let DirectColumnData::Mixed { kinds, .. } = self {
            kinds[row] = 0;
        }
    }

    fn set_mixed_float(&mut self, row: usize, value: f64) {
        self.ensure_mixed_offsets(row);
        if let DirectColumnData::Mixed {
            kinds,
            slots,
            offsets,
            strings,
            ..
        } = self
        {
            kinds[row] = 1;
            offsets[row + 1] = strings.len() as u32;
            slots[row * 8..row * 8 + 8].copy_from_slice(&value.to_le_bytes());
        }
    }

    fn set_mixed_bool(&mut self, row: usize, value: bool) {
        self.ensure_mixed_offsets(row);
        if let DirectColumnData::Mixed {
            kinds,
            bool_bitmap,
            offsets,
            strings,
            ..
        } = self
        {
            kinds[row] = 3;
            offsets[row + 1] = strings.len() as u32;
            if value {
                bit_set(bool_bitmap, row);
            } else {
                bit_clear(bool_bitmap, row);
            }
        }
    }

    fn set_mixed_utf8(&mut self, row: usize, text: &str) {
        self.ensure_mixed_offsets(row);
        if let DirectColumnData::Mixed {
            kinds,
            offsets,
            strings,
            ..
        } = self
        {
            kinds[row] = 4;
            strings.extend_from_slice(text.as_bytes());
            offsets[row + 1] = strings.len() as u32;
        }
    }

    fn set_mixed_error(&mut self, row: usize, preserve_errors: bool) {
        if preserve_errors {
            self.ensure_mixed_offsets(row);
            if let DirectColumnData::Mixed { kinds, .. } = self {
                kinds[row] = 5;
            }
        } else {
            self.set_mixed_null(row);
        }
    }

    fn finish(&mut self) {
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
                let len = strings.len() as u32;
                for slot in &mut offsets[*filled_row..=*row_count] {
                    *slot = len;
                }
                *filled_row = *row_count;
            }
            _ => {}
        }
    }

    pub fn has_nulls(&self) -> bool {
        match self {
            DirectColumnData::Null { .. } => true,
            DirectColumnData::Float64 {
                row_count,
                valid_count,
                ..
            }
            | DirectColumnData::Int64 {
                row_count,
                valid_count,
                ..
            }
            | DirectColumnData::Bool {
                row_count,
                valid_count,
                ..
            }
            | DirectColumnData::Utf8 {
                row_count,
                valid_count,
                ..
            } => *valid_count < *row_count,
            DirectColumnData::Mixed { kinds, .. } => {
                kinds.iter().any(|kind| *kind == 0 || *kind == 5)
            }
        }
    }

    pub fn string_bytes(&self) -> u64 {
        match self {
            DirectColumnData::Utf8 { strings, .. } => strings.data.len() as u64,
            DirectColumnData::Mixed { strings, .. } => strings.len() as u64,
            _ => 0,
        }
    }

    pub fn to_column_data(&self) -> ColumnData {
        match self {
            DirectColumnData::Null { row_count } => ColumnData::Null {
                row_count: *row_count,
            },
            DirectColumnData::Float64 {
                row_count,
                values,
                validity,
                ..
            } => ColumnData::Float64(
                (0..*row_count)
                    .map(|row| {
                        if bit_get(validity, row) {
                            Some(values[row])
                        } else {
                            None
                        }
                    })
                    .collect(),
            ),
            DirectColumnData::Int64 {
                row_count,
                values,
                validity,
                ..
            } => ColumnData::Int64(
                (0..*row_count)
                    .map(|row| {
                        if bit_get(validity, row) {
                            Some(values[row])
                        } else {
                            None
                        }
                    })
                    .collect(),
            ),
            DirectColumnData::Bool {
                row_count,
                values,
                validity,
                ..
            } => ColumnData::Bool(
                (0..*row_count)
                    .map(|row| {
                        if bit_get(validity, row) {
                            Some(bit_get(values, row))
                        } else {
                            None
                        }
                    })
                    .collect(),
            ),
            DirectColumnData::Utf8 {
                row_count,
                strings,
                validity,
                ..
            } => ColumnData::Utf8(
                (0..*row_count)
                    .map(|row| {
                        if bit_get(validity, row) {
                            Some(
                                String::from_utf8(strings.slice(row).to_vec())
                                    .expect("XCH2 string is valid UTF-8"),
                            )
                        } else {
                            None
                        }
                    })
                    .collect(),
            ),
            DirectColumnData::Mixed {
                row_count,
                kinds,
                slots,
                bool_bitmap,
                offsets,
                strings,
                ..
            } => ColumnData::Mixed(
                (0..*row_count)
                    .map(|row| match kinds[row] {
                        0 => MixedValue::Null,
                        1 => {
                            let bytes = &slots[row * 8..row * 8 + 8];
                            MixedValue::Float64(f64::from_le_bytes([
                                bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5],
                                bytes[6], bytes[7],
                            ]))
                        }
                        2 => {
                            let bytes = &slots[row * 8..row * 8 + 8];
                            MixedValue::Int64(i64::from_le_bytes([
                                bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5],
                                bytes[6], bytes[7],
                            ]))
                        }
                        3 => MixedValue::Bool(bit_get(bool_bitmap, row)),
                        4 => {
                            let start = offsets[row] as usize;
                            let end = offsets[row + 1] as usize;
                            MixedValue::Utf8(
                                String::from_utf8(strings[start..end].to_vec())
                                    .expect("XCH2 string is valid UTF-8"),
                            )
                        }
                        5 => MixedValue::Error,
                        _ => MixedValue::Null,
                    })
                    .collect(),
            ),
        }
    }
}

#[derive(Clone, Debug)]
pub struct DirectColumn {
    pub source_column: u32,
    pub name: String,
    pub system: Option<SystemColumn>,
    pub data: DirectColumnData,
}

#[derive(Clone, Debug)]
pub struct DirectFrame {
    pub row_count: usize,
    pub columns: Vec<DirectColumn>,
    pub side_records: Vec<SideRecord>,
}

impl DirectFrame {
    pub fn to_frame_input(&self) -> FrameInput {
        let columns = self
            .columns
            .iter()
            .map(|column| {
                let mut input = ColumnInput::new(
                    column.source_column,
                    column.name.clone(),
                    column.data.to_column_data(),
                );
                if let Some(system) = column.system {
                    input = input.with_system(system);
                }
                input
            })
            .collect();
        FrameInput {
            status: FrameStatus::Ok,
            sequence: 0,
            row_offset: 0,
            last: true,
            columns,
            side_records: self.side_records.clone(),
            error: None,
            max_bytes: None,
        }
    }
}

#[derive(Default, Clone, Copy, Debug)]
pub struct DirectBreakdown {
    pub file_io_ns: u128,
    pub scan_ns: u128,
    pub side_sort_ns: u128,
    pub bytes_read: u64,
    pub chunks: u64,
}

struct PendingSide {
    row: u32,
    ordinal: u16,
    seq: u16,
    record: SideRecord,
}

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

fn push_type_mismatch(
    side_records: &mut Vec<PendingSide>,
    row: usize,
    ordinal: u16,
    seq: &mut u16,
    value: ParsedValue<'_>,
) {
    side_records.push(PendingSide {
        row: row as u32,
        ordinal,
        seq: *seq,
        record: SideRecord::type_mismatch(ordinal, row as u32, value.raw_text()),
    });
    *seq += 1;
}

fn apply_typed(
    builder: &mut DirectColumnData,
    row: usize,
    value: ParsedValue<'_>,
    ordinal: u16,
    side_records: &mut Vec<PendingSide>,
    seq: &mut u16,
) {
    match builder {
        DirectColumnData::Null { .. } => {
            push_type_mismatch(side_records, row, ordinal, seq, value);
        }
        DirectColumnData::Float64 { .. } => match value {
            ParsedValue::Number(number) if number.is_finite() => builder.set_float(row, number),
            other => push_type_mismatch(side_records, row, ordinal, seq, other),
        },
        DirectColumnData::Int64 { .. } => match value {
            ParsedValue::Number(number)
                if number.is_finite()
                    && number.fract() == 0.0
                    && number.abs() <= MAX_SAFE_INTEGER_F64 =>
            {
                builder.set_int(row, number as i64);
            }
            other => push_type_mismatch(side_records, row, ordinal, seq, other),
        },
        DirectColumnData::Bool { .. } => match value {
            ParsedValue::Bool(flag) => builder.set_bool(row, flag),
            other => push_type_mismatch(side_records, row, ordinal, seq, other),
        },
        DirectColumnData::Utf8 { .. } => match value {
            ParsedValue::String(text) => builder.set_utf8(row, text),
            other => push_type_mismatch(side_records, row, ordinal, seq, other),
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
fn scan_column_impl(
    data: &[u8],
    column_ordinal: usize,
    window: &RelationWindow,
    builders: &mut [DirectColumnData],
    style_columns: &mut [DirectColumnData],
    pending_sides: &mut Vec<PendingSide>,
    row_start: usize,
    row_end: usize,
) -> Result<(), SidecarError> {
    let mut cursor = 0usize;
    let count = read_u32_at(data, &mut cursor)? as usize;
    for _ in 0..count {
        let absolute_row = read_u32_at(data, &mut cursor)? as usize;
        let flags = read_u8_at(data, &mut cursor)?;
        let in_window = absolute_row >= row_start && absolute_row < row_end;
        let value_kind = flags & FLAG_VALUE_MASK;
        let parsed_value = match value_kind {
            FLAG_VALUE_NONE => ParsedValue::None,
            FLAG_VALUE_STRING => {
                let len = read_u32_at(data, &mut cursor)? as usize;
                let bytes = read_bytes(data, &mut cursor, len)?;
                if in_window {
                    let text = std::str::from_utf8(bytes)
                        .map_err(|_| io("Worksheet cache chunk string is not UTF-8."))?;
                    ParsedValue::String(text)
                } else {
                    ParsedValue::None
                }
            }
            FLAG_VALUE_NUMBER => {
                let value = read_f64_at(data, &mut cursor)?;
                if in_window {
                    ParsedValue::Number(value)
                } else {
                    ParsedValue::None
                }
            }
            FLAG_VALUE_BOOL => {
                let value = read_u8_at(data, &mut cursor)?;
                if in_window {
                    ParsedValue::Bool(value != 0)
                } else {
                    ParsedValue::None
                }
            }
            other => {
                return Err(io(format!(
                    "Worksheet cache chunk has invalid value kind {other}."
                )))
            }
        };

        let has_formula = flags & FLAG_FORMULA != 0;
        let mut formula_len = 0usize;
        let formula_text = if has_formula {
            formula_len = read_u32_at(data, &mut cursor)? as usize;
            let bytes = read_bytes(data, &mut cursor, formula_len)?;
            if in_window && window.options.include_formula && formula_len > 0 {
                Some(
                    std::str::from_utf8(bytes)
                        .map_err(|_| io("Worksheet cache chunk string is not UTF-8."))?,
                )
            } else {
                None
            }
        } else {
            None
        };

        if flags & FLAG_ARRAY_REF != 0 {
            let len = read_u32_at(data, &mut cursor)? as usize;
            let _ = read_bytes(data, &mut cursor, len)?;
        }
        let style_value = if flags & FLAG_STYLE_INDEX != 0 {
            let value = read_u32_at(data, &mut cursor)?;
            if in_window {
                Some(value)
            } else {
                None
            }
        } else {
            None
        };
        if flags & FLAG_RICH != 0 {
            let len = read_u32_at(data, &mut cursor)? as usize;
            let _ = read_bytes(data, &mut cursor, len)?;
        }

        if !in_window {
            continue;
        }
        let row = absolute_row - row_start;
        if !style_columns.is_empty() {
            style_columns[column_ordinal].overwrite_int_valid(row, style_value.unwrap_or(0) as i64);
        }
        let mut seq = 0u16;
        if has_formula {
            let mut formula_flags = 0u8;
            let aux = if window.options.include_formula && formula_len > 0 {
                formula_flags |= FORMULA_FLAG_AUX_IS_FORMULA_TEXT;
                formula_text.map(str::to_string)
            } else {
                None
            };
            let cached_exists = value_kind != FLAG_VALUE_NONE;
            let cached_exported = window.options.include_cached_value && cached_exists;
            if cached_exists {
                formula_flags |= FORMULA_FLAG_CACHED_VALUE_EXISTS;
            }
            if cached_exported {
                formula_flags |= FORMULA_FLAG_CACHED_VALUE_EXPORTED;
            }
            pending_sides.push(PendingSide {
                row: row as u32,
                ordinal: column_ordinal as u16,
                seq,
                record: SideRecord::formula(
                    column_ordinal as u16,
                    row as u32,
                    formula_flags,
                    aux,
                ),
            });
            seq += 1;
        }
        let effective_value = if has_formula && !window.options.include_cached_value {
            ParsedValue::None
        } else {
            parsed_value
        };
        match effective_value {
            ParsedValue::None => {
                if matches!(builders[column_ordinal], DirectColumnData::Mixed { .. }) {
                    builders[column_ordinal].set_mixed_null(row);
                } else {
                    builders[column_ordinal].set_null(row);
                }
            }
            ParsedValue::String(text) if is_excel_error(text) => {
                if window.options.preserve_errors {
                    pending_sides.push(PendingSide {
                        row: row as u32,
                        ordinal: column_ordinal as u16,
                        seq,
                        record: SideRecord::error(column_ordinal as u16, row as u32, text),
                    });
                    let _ = seq;
                }
                if matches!(builders[column_ordinal], DirectColumnData::Mixed { .. }) {
                    builders[column_ordinal]
                        .set_mixed_error(row, window.options.preserve_errors);
                } else {
                    builders[column_ordinal].set_null(row);
                }
            }
            value => {
                apply_typed(
                    &mut builders[column_ordinal],
                    row,
                    value,
                    column_ordinal as u16,
                    pending_sides,
                    &mut seq,
                );
            }
        }
    }
    if cursor != data.len() {
        return Err(io("Worksheet cache chunk has trailing bytes."));
    }
    Ok(())
}

pub fn load_window_direct(
    chunk_paths: &[PathBuf],
    window: &RelationWindow,
) -> Result<(DirectFrame, DirectBreakdown), SidecarError> {
    let row_end = window
        .row_start
        .checked_add(window.row_count)
        .ok_or_else(|| io("行范围溢出"))?;
    let mut builders: Vec<DirectColumnData> = window
        .column_types
        .iter()
        .map(|kind| DirectColumnData::new(*kind, window.row_count))
        .collect();
    let mut style_columns: Vec<DirectColumnData> = if window.options.include_style_index {
        (0..window.columns.len())
            .map(|_| DirectColumnData::new_all_valid_int(window.row_count))
            .collect()
    } else {
        Vec::new()
    };
    let mut pending_sides: Vec<PendingSide> = Vec::new();
    let mut breakdown = DirectBreakdown::default();
    let mut data_buf: Vec<u8> = Vec::new();
    let mut directory: Vec<u8> = Vec::new();
    let min_column = *window
        .columns
        .first()
        .ok_or_else(|| io("导出列不能为空"))?;
    let max_column = *window
        .columns
        .last()
        .ok_or_else(|| io("导出列不能为空"))?;

    for path in chunk_paths {
        let t_io = Instant::now();
        let mut file = File::open(path)?;
        let file_len = file.metadata()?.len() as usize;
        if file_len < HEADER_BYTES {
            return Err(io("Worksheet cache chunk is truncated."));
        }
        let mut header = [0u8; HEADER_BYTES];
        file.read_exact(&mut header)?;
        if &header[0..4] != CHUNK_MAGIC {
            return Err(io("Worksheet cache chunk has an unknown format."));
        }
        let count = u32::from_le_bytes([header[4], header[5], header[6], header[7]]) as usize;
        let rows_len = u32::from_le_bytes([header[8], header[9], header[10], header[11]]) as usize;
        let directory_len = count
            .checked_mul(DIR_ENTRY_BYTES)
            .ok_or_else(|| io("Worksheet cache directory overflow."))?;
        let payload_start = HEADER_BYTES
            .checked_add(directory_len)
            .ok_or_else(|| io("Worksheet cache offset overflow."))?;
        if payload_start > file_len || rows_len > file_len - payload_start {
            return Err(io("Worksheet cache chunk is truncated."));
        }
        directory.resize(directory_len, 0);
        file.read_exact(&mut directory)?;
        let column_at = |index: usize| -> usize {
            let base = index * DIR_ENTRY_BYTES;
            u32::from_le_bytes([
                directory[base],
                directory[base + 1],
                directory[base + 2],
                directory[base + 3],
            ]) as usize
        };
        let offset_at = |index: usize| -> usize {
            let base = index * DIR_ENTRY_BYTES + 4;
            u32::from_le_bytes([
                directory[base],
                directory[base + 1],
                directory[base + 2],
                directory[base + 3],
            ]) as usize
        };
        let mut first = 0usize;
        while first < count && column_at(first) < min_column as usize {
            first += 1;
        }
        let mut last = first;
        while last < count && column_at(last) <= max_column as usize {
            last += 1;
        }
        if first >= last {
            breakdown.file_io_ns += t_io.elapsed().as_nanos();
            breakdown.chunks += 1;
            continue;
        }
        let start = offset_at(first);
        let end = if last < count {
            offset_at(last)
        } else {
            file_len - payload_start
        };
        if start < rows_len || end < start || payload_start + end > file_len {
            return Err(io("Worksheet cache column offsets are invalid."));
        }
        file.seek(std::io::SeekFrom::Start((payload_start + start) as u64))?;
        data_buf.resize(end - start, 0);
        file.read_exact(&mut data_buf)?;
        breakdown.file_io_ns += t_io.elapsed().as_nanos();
        breakdown.bytes_read += (end - start) as u64;
        breakdown.chunks += 1;

        let t_scan = Instant::now();
        for index in first..last {
            let column = column_at(index);
            let Ok(column_ordinal) = window.columns.binary_search(&(column as u32)) else {
                continue;
            };
            let column_start = offset_at(index) - start;
            let column_end = if index + 1 < count {
                offset_at(index + 1) - start
            } else {
                end - start
            };
            if column_start > column_end || column_end > data_buf.len() {
                return Err(io("Worksheet cache column slice is invalid."));
            }
            scan_column_impl(
                &data_buf[column_start..column_end],
                column_ordinal as usize,
                window,
                &mut builders,
                &mut style_columns,
                &mut pending_sides,
                window.row_start,
                row_end,
            )?;
        }
        breakdown.scan_ns += t_scan.elapsed().as_nanos();
    }

    let t_finish = Instant::now();
    for builder in &mut builders {
        builder.finish();
    }
    breakdown.scan_ns += t_finish.elapsed().as_nanos();

    let t_sort = Instant::now();
    pending_sides.sort_by_key(|item| (item.row, item.ordinal, item.seq));
    let side_records: Vec<SideRecord> = pending_sides.into_iter().map(|item| item.record).collect();
    breakdown.side_sort_ns += t_sort.elapsed().as_nanos();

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
    Ok((
        DirectFrame {
            row_count: window.row_count,
            columns,
            side_records,
        },
        breakdown,
    ))
}
