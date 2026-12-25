//! Mixed 列的数据模型与 buffer 编码（规范 §5.2）。

use super::encoder::ExportError;
use super::frame::{write_f64_le, write_i64_le};

pub const MIXED_KIND_NULL: u8 = 0;
pub const MIXED_KIND_FLOAT64: u8 = 1;
pub const MIXED_KIND_INT64: u8 = 2;
pub const MIXED_KIND_BOOL: u8 = 3;
pub const MIXED_KIND_UTF8: u8 = 4;
pub const MIXED_KIND_ERROR: u8 = 5;

#[derive(Clone, Debug, PartialEq)]
pub enum MixedValue {
    Null,
    Float64(f64),
    Int64(i64),
    Bool(bool),
    Utf8(String),
    /// kind=5；主值为 null，必须配套 side table error 记录（由 Decoder/上层校验）。
    Error,
}

impl MixedValue {
    pub fn kind(&self) -> u8 {
        match self {
            MixedValue::Null => MIXED_KIND_NULL,
            MixedValue::Float64(_) => MIXED_KIND_FLOAT64,
            MixedValue::Int64(_) => MIXED_KIND_INT64,
            MixedValue::Bool(_) => MIXED_KIND_BOOL,
            MixedValue::Utf8(_) => MIXED_KIND_UTF8,
            MixedValue::Error => MIXED_KIND_ERROR,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct EncodedMixed {
    pub kind_bytes: Vec<u8>,
    pub slots: Vec<u8>,
    pub bool_bitmap: Vec<u8>,
    pub offsets: Vec<u8>,
    pub strings: Vec<u8>,
    pub has_nullish: bool,
}

/// 与 JS 参考 Encoder 的 encodeMixed 相同字节：
/// - kind[row]；
/// - slots[row*8..]：f64/i64 原始位，其他 kind 为 0；
/// - bool bitmap：bit=1 true；
/// - offsets：始终 (row_count+1)*4，非 utf8 行 offsets 保持不变；
/// - strings：仅 kind=4 的 UTF-8 字节（空字符串 0 字节）。
pub fn encode_mixed(values: &[MixedValue]) -> Result<EncodedMixed, ExportError> {
    let row_count = values.len();
    let mut kind_bytes = vec![0u8; row_count];
    let mut slots = vec![0u8; row_count * 8];
    let mut bool_bitmap = vec![0u8; row_count.div_ceil(8)];
    let mut offsets = vec![0u8; (row_count + 1) * 4];
    let mut strings: Vec<u8> = Vec::new();
    let mut has_nullish = false;
    for (row, value) in values.iter().enumerate() {
        let kind = value.kind();
        kind_bytes[row] = kind;
        // 与 JS encodeUtf8 一致：在处理本行前写 offsets[row]。
        write_u32_le_bytes(&mut offsets, row * 4, strings.len() as u32);
        match value {
            MixedValue::Null | MixedValue::Error => has_nullish = true,
            MixedValue::Float64(number) => {
                write_f64_le(&mut slots, row * 8, *number);
            }
            MixedValue::Int64(number) => {
                write_i64_le(&mut slots, row * 8, *number);
            }
            MixedValue::Bool(flag) => {
                if *flag {
                    bool_bitmap[row >> 3] |= 1 << (row & 7);
                }
            }
            MixedValue::Utf8(text) => {
                strings.extend_from_slice(text.as_bytes());
            }
        }
    }
    write_u32_le_bytes(&mut offsets, row_count * 4, strings.len() as u32);
    Ok(EncodedMixed {
        kind_bytes,
        slots,
        bool_bitmap,
        offsets,
        strings,
        has_nullish,
    })
}

fn write_u32_le_bytes(buf: &mut [u8], offset: usize, value: u32) {
    buf[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
}

