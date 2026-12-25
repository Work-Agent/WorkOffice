// ─── wasm 引擎 JSON 契约（只描述读投影用到的字段） ─────────────────────
//
// 来源：vendor/genoffice/apps/sheets/native/xlsx-engine/src/types.rs /
// visuals.rs。这里不复制 Rust 的全部类型，只保留 xlsx.read 需要的读面。

export interface WasmBorderEdge {
  style: string
  color?: string
}

export interface WasmCellStyle {
  fontFamily?: string
  fontSize?: number
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strikethrough?: boolean
  fontColor?: string
  fillColor?: string
  numberFormat?: string
  horizontalAlignment?: string
  verticalAlignment?: string
  wrapText?: boolean
  indent?: number
  textRotation?: number
  borderTop?: WasmBorderEdge
  borderBottom?: WasmBorderEdge
  borderLeft?: WasmBorderEdge
  borderRight?: WasmBorderEdge
  borderDiagonal?: WasmBorderEdge
  locked?: boolean
  hidden?: boolean
}

export interface WasmColumnWidth {
  startColumn: number
  endColumn: number
  width?: number
  hidden: boolean
  outlineLevel?: number
  styleIndex?: number
}

export interface WasmSheetMeta {
  id: string
  name: string
  rowCount: number
  columnCount: number
  columnWidths: WasmColumnWidth[]
  defaultRowHeight: number | null
  defaultColumnWidth: number | null
  valueRowCount?: number
  valueColumnCount?: number
  storedCellCount?: number
  valueCellCount?: number
}

export interface WasmWorkbookMeta {
  sessionId: string
  sheets: WasmSheetMeta[]
  styles: WasmCellStyle[]
  dxfStyles?: WasmCellStyle[]
  activeTab?: number
  normalFontName?: string
}

export interface WasmCellRecord {
  row: number
  column: number
  value?: unknown
  formula?: string
  styleIndex?: number
}

export interface WasmRowProperty {
  row: number
  height?: number
  customHeight?: boolean
  hidden: boolean
  outlineLevel?: number
  styleIndex?: number
}

export interface WasmMergedRange {
  startRow: number
  startColumn: number
  endRow: number
  endColumn: number
}

/// 一张 `<f t="shared">` 组：master 的公式 + 继承它的 followers。
/// `range` 在 followers 正好填满声明区间时给出，否则用 `cells` 逐格列出。
export interface WasmSharedFormulaGroup {
  si: number
  row: number
  column: number
  formula: string
  range?: WasmMergedRange
  cells?: Array<[number, number]>
}

/// wasm `read_formula_cells` 的结果（闭包分析用；`truncated` 时列表不可用）。
export interface WasmFormulaCellsResult {
  cells: WasmCellRecord[]
  sharedGroups: WasmSharedFormulaGroup[]
  indexingComplete: boolean
  truncated: boolean
}

export interface WasmRangeResult {
  cells: WasmCellRecord[]
  rows: WasmRowProperty[]
  merges: WasmMergedRange[]
  /** 页面 range 用到的其余字段；layout/format 不读，但空表回包要保持同形。 */
  hyperlinks?: unknown[]
  conditionalRules?: unknown[]
  autoFilter?: unknown | null
  autoFilterColumns?: unknown[]
  dataValidations?: unknown[]
  sheetProtection?: unknown | null
  rowBreaks?: number[]
  colBreaks?: number[]
  pageSetup?: unknown | null
  protectedRanges?: unknown[]
  indexedThroughRow?: number
  indexingComplete: boolean
}
