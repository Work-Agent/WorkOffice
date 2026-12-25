//! 关系构建层测试：CellRecord（SourceCell）→ ColumnInput/FrameInput 的 Excel 语义。
use xrb1::column::{ColumnData, ColumnType};
use xrb1::encoder::{encode_frame, FrameInput};
use xrb1::mixed::MixedValue;
use xrb1::relation::{
    build_relation_input, RelationColumnType, RelationOptions, RelationWindow, SourceCell,
    SourceValue,
};
use xrb1::side_table::{SideKind, FORMULA_FLAG_AUX_IS_FORMULA_TEXT, FORMULA_FLAG_CACHED_VALUE_EXISTS, FORMULA_FLAG_CACHED_VALUE_EXPORTED};

fn cell(row: usize, column: usize, value: Option<SourceValue>, formula: Option<&str>, style: usize) -> SourceCell {
    SourceCell {
        row,
        column,
        value,
        formula: formula.map(ToOwned::to_owned),
        style_index: Some(style),
    }
}

fn num(value: f64) -> Option<SourceValue> {
    Some(SourceValue::Number(value))
}
fn text(value: &str) -> Option<SourceValue> {
    Some(SourceValue::String(value.to_string()))
}

fn window(columns: Vec<u32>, types: Vec<RelationColumnType>, options: RelationOptions) -> RelationWindow {
    RelationWindow {
        row_start: 0,
        row_count: 8,
        columns,
        column_types: types,
        options,
    }
}

#[test]
fn formula_error_mismatch_style_and_blank_rows() {
    let options = RelationOptions {
        include_formula: true,
        include_cached_value: true,
        preserve_errors: true,
        include_style_index: true,
    };
    let cells = vec![
        cell(0, 0, num(200.0), Some("=A1*2"), 3),
        cell(1, 0, None, Some("=A1*3"), 0),
        cell(2, 0, text("#DIV/0!"), None, 1),
        cell(3, 0, text("#DIV/0!"), Some("=A1/0"), 2),
        cell(4, 0, num(1.5), None, 4),
        cell(5, 0, text("ABC"), None, 0),
        // row 6 blank（无 CellRecord）
        cell(7, 0, num(2.5), None, 5),
    ];
    let win = window(
        vec![0],
        vec![RelationColumnType::Float64],
        options,
    );
    let input = build_relation_input(&win, &cells).expect("build relation");
    assert_eq!(input.columns.len(), 2, "数据列 + __styleIndex");
    let data = &input.columns[0];
    assert_eq!(data.column_type(), ColumnType::Float64);
    match &data.data {
        ColumnData::Float64(values) => {
            assert_eq!(values[0], Some(200.0));
            assert_eq!(values[1], None);
            assert_eq!(values[2], None); // error
            assert_eq!(values[3], None); // formula error
            assert_eq!(values[4], Some(1.5));
            assert_eq!(values[5], None); // type mismatch
            assert_eq!(values[6], None); // blank
            assert_eq!(values[7], Some(2.5));
        }
        other => panic!("unexpected data: {other:?}"),
    }
    let style = &input.columns[1];
    assert_eq!(style.name, "__styleIndex_c0");
    assert_eq!(style.system, Some(xrb1::SystemColumn::StyleIndex));
    match &style.data {
        ColumnData::Int64(values) => {
            assert_eq!(
                values,
                &vec![Some(3), Some(0), Some(1), Some(2), Some(4), Some(0), Some(0), Some(5)]
            );
        }
        other => panic!("unexpected style data: {other:?}"),
    }

    // side records：按 row/column 顺序：row0 formula、row1 formula、row2 error、
    // row3 formula+error、row5 mismatch（row4/7 无）
    let kinds: Vec<SideKind> = input.side_records.iter().map(|record| record.kind).collect();
    assert_eq!(
        kinds,
        vec![
            SideKind::Formula,
            SideKind::Formula,
            SideKind::Error,
            SideKind::Formula,
            SideKind::Error,
            SideKind::TypeMismatch,
        ]
    );
    // row0 formula：aux 文本 + cached exists + exported
    let f0 = &input.side_records[0];
    assert_eq!(f0.row_offset, 0);
    assert_eq!(
        f0.flags,
        FORMULA_FLAG_AUX_IS_FORMULA_TEXT
            | FORMULA_FLAG_CACHED_VALUE_EXISTS
            | FORMULA_FLAG_CACHED_VALUE_EXPORTED
    );
    assert_eq!(f0.aux.as_deref(), Some("=A1*2"));
    // row1 formula：无缓存
    let f1 = &input.side_records[1];
    assert_eq!(f1.row_offset, 1);
    assert_eq!(f1.flags, FORMULA_FLAG_AUX_IS_FORMULA_TEXT);
    assert_eq!(f1.aux.as_deref(), Some("=A1*3"));
    // row2 error
    let e2 = &input.side_records[2];
    assert_eq!(e2.row_offset, 2);
    assert_eq!(e2.aux.as_deref(), Some("#DIV/0!"));
    // row3 formula + error 同格两条
    assert_eq!(input.side_records[3].row_offset, 3);
    assert_eq!(input.side_records[4].row_offset, 3);
    assert_eq!(input.side_records[4].aux.as_deref(), Some("#DIV/0!"));
    // row5 mismatch aux 原文
    let m5 = &input.side_records[5];
    assert_eq!(m5.row_offset, 5);
    assert_eq!(m5.aux.as_deref(), Some("ABC"));

    assert!(encode_frame(&input).is_ok());
}

#[test]
fn include_cached_value_false_keeps_formula_fact_without_error_or_value() {
    let options = RelationOptions {
        include_formula: false,
        include_cached_value: false,
        preserve_errors: true,
        include_style_index: false,
    };
    let cells = vec![
        cell(0, 0, num(200.0), Some("=A1*2"), 0),
        cell(1, 0, text("#DIV/0!"), Some("=A1/0"), 0),
    ];
    let win = RelationWindow {
        row_start: 0,
        row_count: 2,
        columns: vec![0],
        column_types: vec![RelationColumnType::Float64],
        options,
    };
    let input = build_relation_input(&win, &cells).expect("build");
    match &input.columns[0].data {
        ColumnData::Float64(values) => assert_eq!(values, &vec![None, None]),
        other => panic!("{other:?}"),
    }
    // 只有两条 formula record；不产生 error record；aux 因 includeFormula=false 为空
    assert_eq!(input.side_records.len(), 2);
    for (index, record) in input.side_records.iter().enumerate() {
        assert_eq!(record.kind, SideKind::Formula);
        assert_eq!(record.row_offset, index as u32);
        assert_eq!(record.flags, FORMULA_FLAG_CACHED_VALUE_EXISTS);
        assert_eq!(record.aux, None);
    }
}

#[test]
fn preserve_errors_false_and_mixed_error_kind() {
    let options = RelationOptions {
        include_formula: false,
        include_cached_value: true,
        preserve_errors: false,
        include_style_index: false,
    };
    let cells = vec![cell(0, 0, text("#N/A"), None, 0)];
    let win = RelationWindow {
        row_start: 0,
        row_count: 1,
        columns: vec![0],
        column_types: vec![RelationColumnType::Mixed],
        options: options.clone(),
    };
    let input = build_relation_input(&win, &cells).expect("build");
    assert!(input.side_records.is_empty());
    match &input.columns[0].data {
        ColumnData::Mixed(values) => assert_eq!(values, &vec![MixedValue::Null]),
        other => panic!("{other:?}"),
    }

    let options_preserve = RelationOptions {
        preserve_errors: true,
        ..options
    };
    let win = RelationWindow {
        row_start: 0,
        row_count: 1,
        columns: vec![0],
        column_types: vec![RelationColumnType::Mixed],
        options: options_preserve,
    };
    let input = build_relation_input(&win, &cells).expect("build");
    match &input.columns[0].data {
        ColumnData::Mixed(values) => assert_eq!(values, &vec![MixedValue::Error]),
        other => panic!("{other:?}"),
    }
    assert_eq!(input.side_records.len(), 1);
    assert_eq!(input.side_records[0].kind, SideKind::Error);
    assert_eq!(input.side_records[0].aux.as_deref(), Some("#N/A"));
    // 必须能编码；Mixed error 与 side record 配套
    assert!(encode_frame(&input).is_ok());
}

#[test]
fn strict_types_and_int64_safe_bounds() {
    let cells = vec![
        cell(0, 0, num(12.5), None, 0),
        cell(0, 1, num(9007199254740991.0), None, 0),
        cell(1, 0, num(2.0), None, 0),
        cell(1, 1, num(9007199254740992.0), None, 0), // 2^53 不安全
        cell(2, 0, text("7"), None, 0),
        cell(2, 1, num(-12.0), None, 0),
        cell(3, 0, Some(SourceValue::Bool(true)), None, 0),
        cell(3, 1, num(0.5), None, 0),
    ];
    let win = RelationWindow {
        row_start: 0,
        row_count: 4,
        columns: vec![0, 1],
        column_types: vec![RelationColumnType::Int64, RelationColumnType::Int64],
        options: RelationOptions::default(),
    };
    let input = build_relation_input(&win, &cells).expect("build");
    match &input.columns[0].data {
        ColumnData::Int64(values) => assert_eq!(values, &vec![None, Some(2), None, None]),
        other => panic!("{other:?}"),
    }
    match &input.columns[1].data {
        ColumnData::Int64(values) => {
            assert_eq!(values, &vec![Some(9007199254740991), None, Some(-12), None])
        }
        other => panic!("{other:?}"),
    }
    // 5 条 mismatch（col0 12.5/字符串/布尔 + col1 2^53/0.5）
    assert_eq!(input.side_records.len(), 5);
    assert!(input
        .side_records
        .iter()
        .all(|record| record.kind == SideKind::TypeMismatch));
    let aux: Vec<&str> = input
        .side_records
        .iter()
        .map(|record| record.aux.as_deref().unwrap())
        .collect();
    assert_eq!(aux, vec!["12.5", "9007199254740992", "7", "true", "0.5"]);
}

#[test]
fn sparse_window_and_row_start_mapping() {
    let options = RelationOptions {
        include_formula: true,
        include_cached_value: true,
        preserve_errors: true,
        include_style_index: false,
    };
    let cells = vec![
        // 窗口外的行/列应被忽略
        cell(9, 1, num(9.0), None, 0),
        cell(10, 2, num(1.0), None, 0),
        cell(12, 2, num(3.0), None, 0),
    ];
    let win = RelationWindow {
        row_start: 10,
        row_count: 4,
        columns: vec![2, 3],
        column_types: vec![RelationColumnType::Utf8, RelationColumnType::Mixed],
        options,
    };
    let input = build_relation_input(&win, &cells).expect("build");
    match &input.columns[0].data {
        ColumnData::Utf8(values) => {
            // num 1.0 在 utf8 严格模式下 → mismatch，值保持 null
            assert_eq!(values, &vec![None, None, None, None])
        }
        other => panic!("{other:?}"),
    }
    match &input.columns[1].data {
        ColumnData::Mixed(values) => {
            assert_eq!(values[0], MixedValue::Null);
            assert_eq!(values[1], MixedValue::Null);
            assert_eq!(values[2], MixedValue::Null);
            assert_eq!(values[3], MixedValue::Null);
        }
        other => panic!("{other:?}"),
    }
    // 两条 mismatch（row10/row12 在 utf8 列），side rowOffset 相对窗口 0/2
    let offsets: Vec<u32> = input.side_records.iter().map(|r| r.row_offset).collect();
    assert_eq!(offsets, vec![0, 2]);
}

#[test]
fn rejects_invalid_window() {
    let cells = vec![];
    let bad_cols = RelationWindow {
        row_start: 0,
        row_count: 1,
        columns: vec![],
        column_types: vec![],
        options: RelationOptions::default(),
    };
    assert!(build_relation_input(&bad_cols, &cells).is_err());
    let bad_order = RelationWindow {
        row_start: 0,
        row_count: 1,
        columns: vec![2, 1],
        column_types: vec![RelationColumnType::Mixed; 2],
        options: RelationOptions::default(),
    };
    assert!(build_relation_input(&bad_order, &cells).is_err());
    let bad_types = RelationWindow {
        row_start: 0,
        row_count: 1,
        columns: vec![0],
        column_types: vec![RelationColumnType::Mixed, RelationColumnType::Mixed],
        options: RelationOptions::default(),
    };
    assert!(build_relation_input(&bad_types, &cells).is_err());
    let mut frame: FrameInput = build_relation_input(
        &RelationWindow {
            row_start: 0,
            row_count: 1,
            columns: vec![0],
            column_types: vec![RelationColumnType::Null],
            options: RelationOptions::default(),
        },
        &[],
    )
    .unwrap();
    frame.last = true;
    assert!(encode_frame(&frame).is_ok());
}
