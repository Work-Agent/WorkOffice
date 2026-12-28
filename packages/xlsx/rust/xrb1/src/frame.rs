//! XRB1 v1 frame constants and little-endian helpers.
//! 规范见 docs/xlsx/xlsx-export-relation-design.md §5。

pub const MAGIC: [u8; 4] = *b"XRB1";
pub const VERSION: u16 = 1;
pub const HEADER_BYTES: usize = 64;
pub const COLUMN_ENTRY_BYTES: usize = 96;
pub const SIDE_HEADER_BYTES: usize = 16;
pub const SIDE_RECORD_BYTES: usize = 16;

pub const MIN_MAX_BYTES: usize = 1024;
pub const MAX_MAX_BYTES: usize = 16 * 1024 * 1024;

pub const FRAME_FLAG_LAST: u16 = 1;

pub const STATUS_OK: u32 = 0;
pub const STATUS_ERROR: u32 = 1;
pub const STATUS_CANCELLED: u32 = 2;

pub const TYPE_NULL: u8 = 0;
pub const TYPE_FLOAT64: u8 = 1;
pub const TYPE_INT64: u8 = 2;
pub const TYPE_BOOL: u8 = 3;
pub const TYPE_UTF8: u8 = 4;
pub const TYPE_MIXED: u8 = 5;

pub const COL_FLAG_HAS_VALIDITY: u8 = 1 << 0;
pub const COL_FLAG_HAS_NULLS: u8 = 1 << 1;
pub const COL_FLAG_SYSTEM_STYLE_INDEX: u8 = 1 << 2;

pub fn align8(value: usize) -> usize {
    (value + 7) & !7
}

pub fn write_u16_le(buf: &mut [u8], offset: usize, value: u16) {
    buf[offset..offset + 2].copy_from_slice(&value.to_le_bytes());
}

pub fn write_u32_le(buf: &mut [u8], offset: usize, value: u32) {
    buf[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
}

pub fn write_f64_le(buf: &mut [u8], offset: usize, value: f64) {
    buf[offset..offset + 8].copy_from_slice(&value.to_le_bytes());
}

pub fn write_i64_le(buf: &mut [u8], offset: usize, value: i64) {
    buf[offset..offset + 8].copy_from_slice(&value.to_le_bytes());
}

pub fn fnv1a32(bytes: &[u8]) -> u32 {
    let mut hash: u32 = 0x811c9dc5;
    for byte in bytes {
        hash ^= *byte as u32;
        hash = hash.wrapping_mul(0x01000193);
    }
    hash
}
