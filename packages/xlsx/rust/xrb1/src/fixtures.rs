//! 与 packages/xlsx/tests/helpers/xrb1-fixtures.mjs 逐字段一致的测试夹具。
//! 只服务协议测试 / 对拍；不参与正式 XLSX Engine 编码路径。

use super::column::{ColumnData, ColumnInput, SystemColumn};
use super::encoder::{encode_frame, ErrorInfo, FrameInput, FrameStatus};
use super::mixed::MixedValue;
use super::side_table::{
    SideRecord, FORMULA_FLAG_AUX_IS_FORMULA_TEXT, FORMULA_FLAG_CACHED_VALUE_EXISTS,
    FORMULA_FLAG_CACHED_VALUE_EXPORTED,
};

fn formula_flags() -> u8 {
    FORMULA_FLAG_AUX_IS_FORMULA_TEXT
        | FORMULA_FLAG_CACHED_VALUE_EXISTS
        | FORMULA_FLAG_CACHED_VALUE_EXPORTED
}

fn text(value: &str) -> Option<String> {
    Some(value.to_string())
}

fn basic() -> FrameInput {
    FrameInput {
        status: FrameStatus::Ok,
        sequence: 3,
        row_offset: 50,
        last: true,
        columns: vec![
            ColumnInput::new(
                0,
                "c0",
                ColumnData::Float64(vec![Some(0.1), None, Some(1e20), Some(-3.5)]),
            ),
            ColumnInput::new(
                1,
                "c1",
                ColumnData::Bool(vec![Some(true), Some(false), None, Some(true)]),
            ),
            ColumnInput::new(
                2,
                "c2",
                ColumnData::Utf8(vec![
                    text("中文"),
                    text(""),
                    None,
                    text("emoji😀"),
                ]),
            ),
            ColumnInput::new(
                3,
                "c3",
                ColumnData::Int64(vec![
                    Some(9_007_199_254_740_993),
                    Some(i64::MIN),
                    Some(i64::MAX),
                    None,
                ]),
            ),
            ColumnInput::new(
                9,
                "__styleIndex",
                ColumnData::Int64(vec![Some(0), Some(1), None, Some(0)]),
            )
            .with_system(SystemColumn::StyleIndex),
        ],
        side_records: vec![],
        error: None,
        max_bytes: None,
    }
}

fn mixed() -> FrameInput {
    FrameInput {
        status: FrameStatus::Ok,
        sequence: 7,
        row_offset: 0,
        last: true,
        columns: vec![ColumnInput::new(
            2,
            "mixed",
            ColumnData::Mixed(vec![
                MixedValue::Null,
                MixedValue::Float64(0.1),
                MixedValue::Int64(9_007_199_254_740_993),
                MixedValue::Bool(true),
                MixedValue::Bool(false),
                MixedValue::Utf8("中文".to_string()),
                MixedValue::Error,
                MixedValue::Utf8("".to_string()),
            ]),
        )],
        side_records: vec![SideRecord::error(0, 6, "#DIV/0!")],
        error: None,
        max_bytes: None,
    }
}

fn side_table() -> FrameInput {
    FrameInput {
        status: FrameStatus::Ok,
        sequence: 2,
        row_offset: 10,
        last: true,
        columns: vec![
            ColumnInput::new(
                0,
                "公式列",
                ColumnData::Utf8(vec![
                    text("200"),
                    None,
                    None,
                    None,
                    text("ABC"),
                    text("中文😀"),
                ]),
            ),
            ColumnInput::new(
                1,
                "数值",
                ColumnData::Float64(vec![
                    Some(1.5),
                    None,
                    Some(3.25),
                    Some(-4.5),
                    Some(0.0),
                    Some(100.0),
                ]),
            ),
        ],
        side_records: vec![
            SideRecord::formula(0, 0, formula_flags(), text("=A1*2")),
            SideRecord::formula(
                0,
                1,
                FORMULA_FLAG_AUX_IS_FORMULA_TEXT | FORMULA_FLAG_CACHED_VALUE_EXISTS,
                text("=A1*3"),
            ),
            SideRecord::formula(0, 2, 0, None),
            SideRecord::error(0, 2, "#DIV/0!"),
            SideRecord::type_mismatch(0, 4, "ABC"),
            SideRecord::formula(0, 5, formula_flags(), text("=SUM(中文😀)")),
            SideRecord::error(0, 5, "#VALUE!"),
            SideRecord::error(1, 3, "#N/A"),
        ],
        error: None,
        max_bytes: None,
    }
}

fn empty_completion() -> FrameInput {
    FrameInput {
        status: FrameStatus::Ok,
        sequence: 9,
        row_offset: 5,
        last: true,
        columns: vec![
            ColumnInput::new(0, "c0", ColumnData::Float64(vec![])),
            ColumnInput::new(1, "c1", ColumnData::Utf8(vec![])),
        ],
        side_records: vec![],
        error: None,
        max_bytes: None,
    }
}

fn error_frame() -> FrameInput {
    let mut input = FrameInput::error("export.batch-too-small", "单行超过 maxBytes");
    input.sequence = 4;
    input
}

fn cancelled_frame() -> FrameInput {
    let mut input = FrameInput::cancelled("export.cancelled", "cancelled by client");
    input.sequence = 5;
    input
}

fn dense_side() -> FrameInput {
    let mut side_records = Vec::new();
    for i in 0..30u32 {
        let row = (i % 5) as u32;
        if i % 5 == 4 {
            side_records.push(SideRecord::error(0, row, "#DIV/0!"));
        } else if i % 5 == 3 {
            side_records.push(SideRecord::type_mismatch(0, row, format!("raw:{i}")));
        } else {
            side_records.push(SideRecord::formula(
                0,
                row,
                formula_flags(),
                Some(format!("=FORMULA_{i}_中文😀_{}", "x".repeat(40))),
            ));
        }
    }
    FrameInput {
        status: FrameStatus::Ok,
        sequence: 11,
        row_offset: 20,
        last: true,
        columns: vec![ColumnInput::new(
            0,
            "f",
            ColumnData::Utf8(vec![
                text("v0"),
                text("v1"),
                text("v2"),
                text("v3"),
                text("v4"),
            ]),
        )],
        side_records,
        error: None,
        max_bytes: None,
    }
}

pub fn named_frames() -> Vec<(&'static str, FrameInput)> {
    vec![
        ("basic", basic()),
        ("mixed", mixed()),
        ("side-table", side_table()),
        ("empty-completion", empty_completion()),
        ("error-frame", error_frame()),
        ("cancelled-frame", cancelled_frame()),
        ("dense-side", dense_side()),
    ]
}

pub fn encoded_frames() -> Vec<(&'static str, Vec<u8>)> {
    named_frames()
        .into_iter()
        .map(|(name, input)| (name, encode_frame(&input).expect("fixture encode")))
        .collect()
}

pub fn encode_named(name: &str) -> Result<Vec<u8>, String> {
    named_frames()
        .into_iter()
        .find(|(candidate, _)| *candidate == name)
        .ok_or_else(|| format!("未知夹具：{name}"))
        .and_then(|(_, input)| encode_frame(&input).map_err(|error| error.to_string()))
}

pub fn error_info_marker(_info: &ErrorInfo) {}
