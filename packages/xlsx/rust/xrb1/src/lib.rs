//! XRB1 v1 纯 Rust 编码器（Phase 0.5-A）。
//! 不依赖 XLSX Engine / Session / Chunk / WASM；可与 TS 参考 Encoder 逐字节对拍。

pub mod column;
pub mod encoder;
pub mod fixtures;
pub mod frame;
pub mod mixed;
pub mod relation;
pub mod side_table;

pub use self::column::{
    encode_column, schema_hash, ColumnData, ColumnInput, ColumnType, EncodedColumn, SystemColumn,
};
pub use self::encoder::{encode_frame, ErrorInfo, ExportError, FrameInput, FrameStatus};
pub use self::frame::{
    align8, fnv1a32, COLUMN_ENTRY_BYTES, HEADER_BYTES, MAGIC, MAX_MAX_BYTES, MIN_MAX_BYTES,
    SIDE_HEADER_BYTES, SIDE_RECORD_BYTES, VERSION,
};
pub use self::mixed::MixedValue;
pub use self::relation::{
    build_relation_input, is_excel_error, RelationColumnType, RelationOptions, RelationWindow,
    SourceCell, SourceValue,
};
pub use self::side_table::{
    SideKind, SideRecord, FORMULA_FLAG_AUX_IS_FORMULA_TEXT, FORMULA_FLAG_CACHED_VALUE_EXISTS,
    FORMULA_FLAG_CACHED_VALUE_EXPORTED,
};
