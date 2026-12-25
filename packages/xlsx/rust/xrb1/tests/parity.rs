//! Rust 纯 Encoder 与 JS 参考 Encoder 的逐字节对拍 + 边界测试。
//! 运行：cargo test --manifest-path packages/xlsx/rust/xrb1/Cargo.toml

use xrb1::column::{ColumnData, ColumnInput};
use xrb1::encoder::{encode_frame, ExportError, FrameInput, FrameStatus};
use xrb1::fixtures::{encoded_frames, named_frames};
use xrb1::frame::{align8, HEADER_BYTES, COLUMN_ENTRY_BYTES};

const GOLDEN_BASIC: &[u8] = include_bytes!("../../../tests/fixtures/xrb1/basic.xrb");
const GOLDEN_MIXED: &[u8] = include_bytes!("../../../tests/fixtures/xrb1/mixed.xrb");
const GOLDEN_SIDE: &[u8] = include_bytes!("../../../tests/fixtures/xrb1/side-table.xrb");
const GOLDEN_EMPTY: &[u8] = include_bytes!("../../../tests/fixtures/xrb1/empty-completion.xrb");
const GOLDEN_ERROR: &[u8] = include_bytes!("../../../tests/fixtures/xrb1/error-frame.xrb");
const GOLDEN_CANCELLED: &[u8] = include_bytes!("../../../tests/fixtures/xrb1/cancelled-frame.xrb");
const GOLDEN_DENSE: &[u8] = include_bytes!("../../../tests/fixtures/xrb1/dense-side.xrb");

fn golden(name: &str) -> &'static [u8] {
    match name {
        "basic" => GOLDEN_BASIC,
        "mixed" => GOLDEN_MIXED,
        "side-table" => GOLDEN_SIDE,
        "empty-completion" => GOLDEN_EMPTY,
        "error-frame" => GOLDEN_ERROR,
        "cancelled-frame" => GOLDEN_CANCELLED,
        "dense-side" => GOLDEN_DENSE,
        other => panic!("unknown fixture {other}"),
    }
}

#[test]
fn byte_for_byte_matches_js_reference_fixtures() {
    for (name, frame) in encoded_frames() {
        let expected = golden(name);
        assert_eq!(
            frame.len(),
            expected.len(),
            "fixture {name} 长度不一致：rust={} js={}",
            frame.len(),
            expected.len()
        );
        if frame != expected {
            let first = frame
                .iter()
                .zip(expected.iter())
                .position(|(a, b)| a != b)
                .unwrap_or(0);
            let start = first.saturating_sub(16);
            let end = (first + 32).min(frame.len());
            panic!(
                "fixture {name} 字节不一致：首个差异 @{first}\n  rust={:02x?}\n  js  ={:02x?}",
                &frame[start..end],
                &expected[start..end]
            );
        }
    }
}

#[test]
fn deterministic_encoding_100_times() {
    for (name, input) in named_frames() {
        let baseline = encode_frame(&input).expect("encode");
        for _ in 0..100 {
            let again = encode_frame(&input).expect("encode");
            assert_eq!(baseline, again, "fixture {name} 非确定性");
        }
    }
}

#[test]
fn max_bytes_failure_and_slice_rows_without_reread() {
    let input = xrb1::fixtures::named_frames()
        .into_iter()
        .find(|(name, _)| *name == "basic")
        .map(|(_, input)| input)
        .expect("basic fixture");
    let full = encode_frame(&input).expect("full encode");
    let mut too_small = input.clone();
    too_small.max_bytes = Some(full.len() - 1);
    assert_eq!(
        encode_frame(&too_small),
        Err(ExportError::MaxBytesExceeded {
            frame_bytes: full.len(),
            max_bytes: full.len() - 1,
        })
    );

    // 已解码列缓冲上按行切片：不重新读取；两段分别可编码且行连续。
    let first = input.slice_rows(0, 2).expect("slice 0..2");
    let second = input.slice_rows(2, 2).expect("slice 2..2");
    assert_eq!(first.row_count(), 2);
    assert_eq!(second.row_count(), 2);
    let mut first_budget = first.clone();
    first_budget.max_bytes = Some(full.len()); // 片段应小于完整帧
    let first_frame = encode_frame(&first_budget).expect("slice 0 encode");
    let second_frame = encode_frame(&second).expect("slice 2 encode");
    assert_eq!(&first_frame[0..4], b"XRB1");
    assert_eq!(
        u32::from_le_bytes(first_frame[24..28].try_into().unwrap()),
        50
    );
    assert_eq!(
        u32::from_le_bytes(first_frame[28..32].try_into().unwrap()),
        2
    );
    assert_eq!(
        u32::from_le_bytes(second_frame[24..28].try_into().unwrap()),
        52
    );
    assert_eq!(
        u32::from_le_bytes(second_frame[28..32].try_into().unwrap()),
        2
    );
    // 切片越界应拒绝
    assert!(input.slice_rows(3, 2).is_err());
}

#[test]
fn dense_side_table_same_cell_multiple_records_and_utf8() {
    let dense = encoded_frames()
        .into_iter()
        .find(|(name, _)| *name == "dense-side")
        .map(|(_, frame)| frame)
        .expect("dense-side");
    let side_offset = u32::from_le_bytes(dense[48..52].try_into().unwrap()) as usize;
    let side_bytes = u32::from_le_bytes(dense[52..56].try_into().unwrap()) as usize;
    assert!(side_offset > 0);
    assert!(side_offset >= HEADER_BYTES + COLUMN_ENTRY_BYTES);
    assert!(side_offset % 8 == 0, "sideOffset 必须 8 字节对齐");
    assert_eq!(side_offset + side_bytes, dense.len());
    // SideHeader: version=1, records=30, auxBytes>0
    assert_eq!(u16::from_le_bytes(dense[side_offset..side_offset + 2].try_into().unwrap()), 1);
    assert_eq!(
        u32::from_le_bytes(dense[side_offset + 4..side_offset + 8].try_into().unwrap()),
        30
    );
    let aux_bytes = u32::from_le_bytes(dense[side_offset + 8..side_offset + 12].try_into().unwrap());
    assert!(aux_bytes > 1000, "aux 应包含大量 UTF-8 文本");
    // 数据区结束对齐后才是 side
    let data_offset = u32::from_le_bytes(dense[40..44].try_into().unwrap()) as usize;
    let data_bytes = u32::from_le_bytes(dense[44..48].try_into().unwrap()) as usize;
    assert_eq!(side_offset, align8(data_offset + data_bytes));
}

#[test]
fn rejects_invalid_input() {
    let mismatch = FrameInput::ok(vec![
        ColumnInput::new(0, "a", ColumnData::Float64(vec![Some(1.0)])),
        ColumnInput::new(1, "b", ColumnData::Float64(vec![Some(1.0), Some(2.0)])),
    ]);
    assert!(matches!(
        encode_frame(&mismatch),
        Err(ExportError::RowCountMismatch { .. })
    ));

    let mut missing_error = FrameInput::error("x", "y");
    missing_error.error = None;
    assert_eq!(encode_frame(&missing_error), Err(ExportError::MissingErrorInfo));

    // 空数据集完成帧合法
    let empty = FrameInput::ok(vec![
        ColumnInput::new(0, "c0", ColumnData::Float64(vec![])),
        ColumnInput::new(1, "c1", ColumnData::Utf8(vec![])),
    ]);
    let frame = encode_frame(&empty).expect("empty frame");
    assert_eq!(&frame[0..4], b"XRB1");
    assert_eq!(u16::from_le_bytes(frame[6..8].try_into().unwrap()), 1);
    assert_eq!(u32::from_le_bytes(frame[28..32].try_into().unwrap()), 0);
    assert_eq!(
        u32::from_le_bytes(frame[32..36].try_into().unwrap()),
        2
    );
    let dir_end = HEADER_BYTES + 2 * COLUMN_ENTRY_BYTES;
    assert_eq!(
        u32::from_le_bytes(frame[40..44].try_into().unwrap()) as usize,
        align8(dir_end)
    );
    // 错误帧 last 必须为 1，即使输入 last=false
    let mut cancelled = FrameInput {
        status: FrameStatus::Cancelled,
        sequence: 5,
        row_offset: 0,
        last: false,
        columns: vec![],
        side_records: vec![],
        error: Some(xrb1::ErrorInfo {
            code: "export.cancelled".into(),
            message: "cancelled by client".into(),
        }),
        max_bytes: None,
    };
    let frame = encode_frame(&cancelled).expect("cancel frame");
    assert_eq!(u16::from_le_bytes(frame[6..8].try_into().unwrap()) & 1, 1);
    cancelled.max_bytes = Some(frame.len() - 1);
    assert!(matches!(
        encode_frame(&cancelled),
        Err(ExportError::MaxBytesExceeded { .. })
    ));
}
