//! XCH2 Direct Column Reader PoC benchmark library.
//!
//! Independent benchmark crate: includes the production XCH2 codec source
//! (read-only) and depends on the production `xrb1` crate. It does not modify
//! production code or the XRB1 protocol.

#![allow(dead_code)]

use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{BufWriter, Read, Seek, Write};
use std::path::Path;

// 生产 XCH2 codec 直接以源文件形式纳入（不改动源码）：
// - chunks.rs 通过 `use super::*` 使用本模块定义的 `CellRecord`/`SidecarError` 等类型。
#[path = "../../../../rust/xlsx-engine/chunks.rs"]
pub mod chunks;

pub mod direct;
pub mod fixture;
pub mod frame_builder;
pub mod pipeline;

// `direct_reader.rs` 在生产 crate 中通过 `crate::xrb1` 访问编码器；benchmark
// crate 这里把外部 xrb1 依赖别名到 crate root，仅用于测试生产 reader。
#[cfg(test)]
pub use ::xrb1 as xrb1;

#[cfg(test)]
#[path = "../../../../rust/xlsx-engine/direct_reader.rs"]
mod direct_reader;

#[cfg(test)]
mod production_reader_tests;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(untagged)]
pub enum CellValue {
    String(String),
    Number(f64),
    Boolean(bool),
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CellRecord {
    pub row: usize,
    pub column: usize,
    pub value: Option<CellValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub formula: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub array_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub style_index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rich: Option<Vec<RichRun>>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RichRun {
    pub text: String,
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub underline_style: Option<String>,
    pub strikethrough: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub family: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vert_align: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RowProperty {
    pub row: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<f64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub custom_height: bool,
    pub hidden: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outline_level: Option<u8>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub collapsed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style_index: Option<usize>,
}

#[derive(Debug, Default)]
pub struct ChunkData {
    pub cells: Vec<CellRecord>,
    pub rows: Vec<RowProperty>,
}

#[derive(Debug)]
pub enum SidecarError {
    InvalidRequest(String),
    Io(String),
    Workbook(String),
}

impl std::fmt::Display for SidecarError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidRequest(message)
            | Self::Io(message)
            | Self::Workbook(message) => formatter.write_str(message),
        }
    }
}

impl std::error::Error for SidecarError {}

impl From<std::io::Error> for SidecarError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error.to_string())
    }
}

impl From<serde_json::Error> for SidecarError {
    fn from(error: serde_json::Error) -> Self {
        Self::Io(error.to_string())
    }
}

pub const SYSTEM_STYLE_INDEX_NAME: &str = "__styleIndex";
