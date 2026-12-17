// ─── layout / format 读投影（wasm 优先，TS 兜底） ─────────────────────
//
// `layout` 读合并区/行高/列宽；`format` 读显式单元格样式（字体/填充/
// 数字格式/对齐/边框）。两条路输出同一形状，文本格式也共用。

import {
  columnIndex,
  columnLabel,
  formatAddress,
  parseAddress,
  parseRange,
  type RangeBounds,
} from '@genoffice/xlsx-gateway/domain/cell-address'

import type { XlsxFile } from './ref'
import { CommandError, invalid, notFound } from './errors'
import { hashOfFile } from './hash'
import { loadView, tsParseBudget, type LoadedView } from './read'
import { wasmLayoutRange, type WasmLayoutData } from './wasm-read'
import { usedRange, type WorkbookView } from '../shared/workbook'
import type { ColSpan } from '../shared/hidden'
import type {
  FormatCell,
  FormatRead,
  LayoutColumn,
  LayoutRead,
  LayoutRow,
  ReadBorderEdge,
  ReadStyle,
} from '../shared/layout-types'
import {
  charsFromPx,
  formatFormatText,
  formatLayoutText,
  pxFromChars,
  pxFromPt,
  ptFromPx,
} from '../shared/layout-types'
import type { WasmCellStyle } from './wasm-contract'

const MAX_LAYOUT_ROWS = 500
const MAX_LAYOUT_COLUMNS = 100
const MAX_LAYOUT_MERGES = 200
const MAX_FORMAT_CELLS = 2_000
const DEFAULT_FORMAT_LIMIT = 500

type Bounds = { startRow: number; endRow: number; startColumn: number; endColumn: number }

export interface LayoutReadResult {
  hash: string
  size: number
  text: string
  data: LayoutRead | FormatRead
}

export async function readLayoutOrFormat(
  file: XlsxFile,
  what: 'layout' | 'format',
  params: Record<string, unknown>,
): Promise<LayoutReadResult> {
  const hash = await hashOfFile(file)

  // wasm 路径：open 提供 styles / columnWidths，read_range 提供 merges / rows。
  // 当前固定 wasm 产物在部分小文件上 read_range 返回空 cells；只要 cells 为空
  // 就回退 TS，避免“有 wasm 却读不到合并区/行高”。
  try {
    const wasm = await wasmLayoutRange(file, hash, params as never)
    if (wasm) {
      // 空 cells 的小文件回退 TS（避免读不到合并区/行高）；超过 TS 预算的
      // 文件绝不回退 —— 那会把主进程拖死，直接用 wasm 的投影（空的也就是空）。
      const overBudget = wasm.range.cells.length === 0 && (await tsParseBudget(file, hash)).exceeded
      if (wasm.range.cells.length > 0 || overBudget) {
        const projection =
          what === 'layout'
            ? projectWasmLayout(wasm, params)
            : projectWasmFormat(wasm, params)
        return {
          hash,
          size: file.size,
          text: projection.text,
          data: projection.data,
        }
      }
    }
  } catch (error) {
    // 表名/范围错误是调用方问题，不能静默换成 TS；其它引擎错误降级。
    if (error instanceof CommandError && /^(command\.invalid|command\.not-found)$/.test(error.code))
      throw error
  }

  const entry = await loadView(file)
  const projection =
    what === 'layout' ? projectTsLayout(entry, params) : projectTsFormat(entry, params)
  return {
    hash: entry.hash,
    size: entry.size,
    text: projection.text,
    data: projection.data,
  }
}

// ─── wasm 投影 ────────────────────────────────────────────────────────

function projectWasmLayout(
  wasm: WasmLayoutData,
  params: Record<string, unknown>,
): { text: string; data: LayoutRead } {
  const { sheet, range, bounds } = wasm
  const merges: string[] = []
  for (const merge of range.merges) {
    if (!intersects(merge, bounds)) continue
    merges.push(`${formatAddress(merge.startRow, merge.startColumn)}:${formatAddress(merge.endRow, merge.endColumn)}`)
    if (merges.length >= MAX_LAYOUT_MERGES) break
  }

  const rows: LayoutRow[] = []
  for (const row of range.rows) {
    if (row.row < bounds.startRow || row.row > bounds.endRow) continue
    if (
      row.height === undefined &&
      row.hidden !== true &&
      row.outlineLevel === undefined &&
      row.styleIndex === undefined
    )
      continue
    rows.push({
      row: row.row + 1,
      ...(row.height === undefined ? {} : { heightPt: round(row.height), heightPx: pxFromPt(row.height) }),
      ...(row.customHeight === undefined ? {} : { customHeight: row.customHeight }),
      hidden: row.hidden === true,
      ...(row.outlineLevel === undefined ? {} : { outlineLevel: row.outlineLevel }),
      ...(row.styleIndex === undefined ? {} : { styleIndex: row.styleIndex }),
    })
    if (rows.length >= MAX_LAYOUT_ROWS) break
  }

  const columns: LayoutColumn[] = []
  for (const span of sheet.columnWidths ?? []) {
    if (span.endColumn < bounds.startColumn || span.startColumn > bounds.endColumn) continue
    const start = Math.max(span.startColumn, bounds.startColumn)
    const end = Math.min(span.endColumn, bounds.endColumn)
    for (let column = start; column <= end; column += 1) {
      columns.push({
        column: columnLabel(column),
        ...(span.width === undefined
          ? {}
          : { widthChars: round(span.width), widthPx: pxFromChars(span.width) }),
        hidden: span.hidden === true,
        ...(span.outlineLevel === undefined ? {} : { outlineLevel: span.outlineLevel }),
        ...(span.styleIndex === undefined ? {} : { styleIndex: span.styleIndex }),
      })
      if (columns.length >= MAX_LAYOUT_COLUMNS) break
    }
    if (columns.length >= MAX_LAYOUT_COLUMNS) break
  }

  const data: LayoutRead = {
    source: 'wasm',
    sheet: sheet.name,
    sheetId: sheet.id,
    range: rangeText(bounds),
    merges,
    rows,
    columns,
    defaults: {
      ...(sheet.defaultRowHeight === null || sheet.defaultRowHeight === undefined
        ? {}
        : {
            rowHeightPt: round(sheet.defaultRowHeight),
            rowHeightPx: pxFromPt(sheet.defaultRowHeight),
          }),
      ...(sheet.defaultColumnWidth === null || sheet.defaultColumnWidth === undefined
        ? {}
        : {
            columnWidthChars: round(sheet.defaultColumnWidth),
            columnWidthPx: pxFromChars(sheet.defaultColumnWidth),
          }),
    },
    truncated:
      rows.length >= MAX_LAYOUT_ROWS ||
      columns.length >= MAX_LAYOUT_COLUMNS ||
      merges.length >= MAX_LAYOUT_MERGES,
  }
  return { text: formatLayoutText(data), data }
}

function projectWasmFormat(
  wasm: WasmLayoutData,
  params: Record<string, unknown>,
): { text: string; data: FormatRead } {
  const { meta, sheet, range, bounds } = wasm
  const styles = meta.styles ?? []
  const defaultStyle = styles[0] ?? {}
  const rowStyles = new Map<number, number>()
  for (const row of range.rows)
    if (row.styleIndex !== undefined) rowStyles.set(row.row, row.styleIndex)
  const columnStyles = new Map<number, number>()
  for (const span of sheet.columnWidths ?? []) {
    if (span.styleIndex === undefined) continue
    for (let column = span.startColumn; column <= span.endColumn; column += 1)
      columnStyles.set(column, span.styleIndex)
  }

  const limit = formatLimit(params)
  const cells: FormatCell[] = []
  let truncated = range.indexingComplete === false
  for (const cell of range.cells) {
    if (cell.row < bounds.startRow || cell.row > bounds.endRow) continue
    if (cell.column < bounds.startColumn || cell.column > bounds.endColumn) continue
    const resolved = resolveStyleIndex(cell, rowStyles, columnStyles)
    const style = styles[resolved.index]
    if (!style || !styleDiffersFromDefault(style, defaultStyle)) continue
    cells.push({
      address: formatAddress(cell.row, cell.column),
      styleIndex: resolved.index,
      styleSource: resolved.source,
      style: readStyleOfWasm(style, defaultStyle),
    })
    if (cells.length >= limit) {
      truncated = true
      break
    }
  }

  const data: FormatRead = {
    source: 'wasm',
    sheet: sheet.name,
    sheetId: sheet.id,
    range: rangeText(bounds),
    cells,
    truncated,
  }
  return { text: formatFormatText(data), data }
}

function resolveStyleIndex(
  cell: { row: number; column: number; styleIndex?: number },
  rowStyles: Map<number, number>,
  columnStyles: Map<number, number>,
): { index: number; source: FormatCell['styleSource'] } {
  if (cell.styleIndex !== undefined && cell.styleIndex !== 0)
    return { index: cell.styleIndex, source: 'cell' }
  const row = rowStyles.get(cell.row)
  if (row !== undefined) return { index: row, source: 'row' }
  const column = columnStyles.get(cell.column)
  if (column !== undefined) return { index: column, source: 'column' }
  return { index: cell.styleIndex ?? 0, source: 'default' }
}

function styleDiffersFromDefault(style: WasmCellStyle, defaultStyle: WasmCellStyle): boolean {
  const keys: Array<keyof WasmCellStyle> = [
    'fontFamily', 'fontSize', 'bold', 'italic', 'underline', 'strikethrough',
    'fontColor', 'fillColor', 'numberFormat', 'horizontalAlignment',
    'verticalAlignment', 'wrapText', 'indent', 'textRotation',
    'borderTop', 'borderBottom', 'borderLeft', 'borderRight', 'borderDiagonal',
    'locked', 'hidden',
  ]
  for (const key of keys)
    if (JSON.stringify(style[key]) !== JSON.stringify(defaultStyle[key])) return true
  return false
}

function readStyleOfWasm(style: WasmCellStyle, defaultStyle: WasmCellStyle): ReadStyle {
  const out: ReadStyle = {}
  if (style.fontFamily !== undefined && style.fontFamily !== defaultStyle.fontFamily)
    out.fontFamily = style.fontFamily
  if (style.fontSize !== undefined && style.fontSize !== defaultStyle.fontSize)
    out.fontSize = style.fontSize
  if (style.bold !== undefined && style.bold !== defaultStyle.bold) out.bold = style.bold
  if (style.italic !== undefined && style.italic !== defaultStyle.italic) out.italic = style.italic
  if (style.underline !== undefined && style.underline !== defaultStyle.underline)
    out.underline = style.underline
  if (style.strikethrough !== undefined && style.strikethrough !== defaultStyle.strikethrough)
    out.strikethrough = style.strikethrough
  if (style.fontColor !== undefined && style.fontColor !== defaultStyle.fontColor)
    out.fontColor = style.fontColor
  if (style.fillColor !== undefined && style.fillColor !== defaultStyle.fillColor)
    out.fillColor = style.fillColor
  if (style.numberFormat !== undefined && style.numberFormat !== defaultStyle.numberFormat)
    out.numberFormat = style.numberFormat
  if (
    style.horizontalAlignment !== undefined &&
    style.horizontalAlignment !== defaultStyle.horizontalAlignment
  )
    out.horizontalAlign = style.horizontalAlignment
  if (
    style.verticalAlignment !== undefined &&
    style.verticalAlignment !== defaultStyle.verticalAlignment
  )
    out.verticalAlign = style.verticalAlignment
  if (style.wrapText !== undefined && style.wrapText !== defaultStyle.wrapText)
    out.wrapText = style.wrapText
  if (style.indent !== undefined && style.indent !== defaultStyle.indent) out.indent = style.indent
  if (style.textRotation !== undefined && style.textRotation !== defaultStyle.textRotation)
    out.textRotation = style.textRotation
  if (
    style.borderTop !== undefined &&
    JSON.stringify(style.borderTop) !== JSON.stringify(defaultStyle.borderTop)
  )
    out.borderTop = style.borderTop
  if (
    style.borderBottom !== undefined &&
    JSON.stringify(style.borderBottom) !== JSON.stringify(defaultStyle.borderBottom)
  )
    out.borderBottom = style.borderBottom
  if (
    style.borderLeft !== undefined &&
    JSON.stringify(style.borderLeft) !== JSON.stringify(defaultStyle.borderLeft)
  )
    out.borderLeft = style.borderLeft
  if (
    style.borderRight !== undefined &&
    JSON.stringify(style.borderRight) !== JSON.stringify(defaultStyle.borderRight)
  )
    out.borderRight = style.borderRight
  if (
    style.borderDiagonal !== undefined &&
    JSON.stringify(style.borderDiagonal) !== JSON.stringify(defaultStyle.borderDiagonal)
  )
    out.borderDiagonal = style.borderDiagonal
  if (style.locked !== undefined && style.locked !== defaultStyle.locked) out.locked = style.locked
  if (style.hidden !== undefined && style.hidden !== defaultStyle.hidden) out.hidden = style.hidden
  return out
}

// ─── TS 兜底投影 ─────────────────────────────────────────────────────

function projectTsLayout(
  entry: LoadedView,
  params: Record<string, unknown>,
): { text: string; data: LayoutRead } {
  const sheet = tsSheet(entry, params)
  const bounds = tsBounds(entry.view, sheet.name, params)
  const merges: string[] = []
  for (const ref of entry.view.merges.get(sheet.name) ?? []) {
    let area: RangeBounds
    try {
      area = parseRange(ref)
    } catch {
      continue
    }
    if (!intersects(area, bounds)) continue
    merges.push(ref)
    if (merges.length >= MAX_LAYOUT_MERGES) break
  }

  const hiddenRows = new Set(entry.view.hiddenRows.get(sheet.name) ?? [])
  const rowHeights = entry.view.heights.get(sheet.name) ?? {}
  const rowNumbers = new Set<number>()
  for (const rowText of Object.keys(rowHeights)) {
    const row = Number(rowText) - 1
    if (Number.isFinite(row)) rowNumbers.add(row)
  }
  for (const row of hiddenRows) rowNumbers.add(row)
  const rows: LayoutRow[] = []
  for (const row of [...rowNumbers].sort((a, b) => a - b)) {
    if (row < bounds.startRow || row > bounds.endRow) continue
    const px = rowHeights[String(row + 1)]
    rows.push({
      row: row + 1,
      ...(px === undefined ? {} : { heightPx: px, heightPt: ptFromPx(px) }),
      hidden: hiddenRows.has(row),
    })
    if (rows.length >= MAX_LAYOUT_ROWS) break
  }

  const hiddenCols = entry.view.hiddenCols.get(sheet.name) ?? []
  const hiddenColumnIndexes = new Set<number>()
  for (const span of hiddenCols)
    for (let column = span.start; column <= span.end; column += 1) hiddenColumnIndexes.add(column)
  const colWidths: Record<string, number> = { ...(entry.view.colWidths.get(sheet.name) ?? {}) }
  const columns: LayoutColumn[] = []
  const seenColumns = new Set<number>()
  for (const [label, px] of Object.entries(colWidths)) {
    const column = columnIndex(label)
    if (seenColumns.has(column)) continue
    seenColumns.add(column)
    if (column < bounds.startColumn || column > bounds.endColumn) continue
    columns.push({
      column: label,
      widthPx: px,
      widthChars: charsFromPx(px),
      hidden: hiddenColumnIndexes.has(column),
    })
  }
  for (const column of [...hiddenColumnIndexes].sort((a, b) => a - b)) {
    if (seenColumns.has(column)) continue
    seenColumns.add(column)
    if (column < bounds.startColumn || column > bounds.endColumn) continue
    columns.push({ column: columnLabel(column), hidden: true })
  }
  columns.sort((a, b) => columnIndex(a.column) - columnIndex(b.column))
  columns.length = Math.min(columns.length, MAX_LAYOUT_COLUMNS)

  const data: LayoutRead = {
    source: 'ts',
    sheet: sheet.name,
    sheetId: sheet.id,
    range: rangeText(bounds),
    merges,
    rows,
    columns,
    defaults: {},
    truncated:
      rows.length >= MAX_LAYOUT_ROWS ||
      columns.length >= MAX_LAYOUT_COLUMNS ||
      merges.length >= MAX_LAYOUT_MERGES,
  }
  return { text: formatLayoutText(data), data }
}

function projectTsFormat(
  entry: LoadedView,
  params: Record<string, unknown>,
): { text: string; data: FormatRead } {
  const sheet = tsSheet(entry, params)
  const bounds = tsBounds(entry.view, sheet.name, params)
  const limit = formatLimit(params)
  const patches = entry.view.formats.get(sheet.name) ?? {}
  const cells: FormatCell[] = []
  let seen = 0
  for (const [address, patch] of Object.entries(patches)) {
    let position: { row: number; column: number }
    try {
      position = parseAddress(address)
    } catch {
      continue
    }
    if (
      position.row < bounds.startRow ||
      position.row > bounds.endRow ||
      position.column < bounds.startColumn ||
      position.column > bounds.endColumn
    )
      continue
    seen += 1
    if (cells.length >= limit) continue
    cells.push({
      address,
      styleIndex: 0,
      styleSource: 'cell',
      style: readStyleOfPatch(patch),
    })
  }

  const data: FormatRead = {
    source: 'ts',
    sheet: sheet.name,
    sheetId: sheet.id,
    range: rangeText(bounds),
    cells,
    truncated: seen > limit,
  }
  return { text: formatFormatText(data), data }
}

function readStyleOfPatch(patch: Record<string, unknown>): ReadStyle {
  const style: ReadStyle = {}
  if (patch['bold'] === true) style.bold = true
  if (patch['italic'] === true) style.italic = true
  if (patch['underline'] === true) style.underline = true
  if (patch['strikethrough'] === true) style.strikethrough = true
  if (typeof patch['fontFamily'] === 'string') style.fontFamily = patch['fontFamily']
  if (typeof patch['fontSize'] === 'number') style.fontSize = patch['fontSize']
  if (typeof patch['fontColor'] === 'string') style.fontColor = patch['fontColor']
  if (typeof patch['fillColor'] === 'string') style.fillColor = patch['fillColor']
  if (typeof patch['numberFormat'] === 'string') style.numberFormat = patch['numberFormat']
  if (typeof patch['horizontalAlignment'] === 'string')
    style.horizontalAlign = patch['horizontalAlignment']
  if (typeof patch['verticalAlignment'] === 'string')
    style.verticalAlign = patch['verticalAlignment']
  if (patch['wrapText'] === true) style.wrapText = true
  if (typeof patch['indent'] === 'number') style.indent = patch['indent']
  if (typeof patch['textRotation'] === 'number') style.textRotation = patch['textRotation']
  for (const [name, key] of [
    ['top', 'borderTop'],
    ['bottom', 'borderBottom'],
    ['left', 'borderLeft'],
    ['right', 'borderRight'],
    ['diagonal', 'borderDiagonal'],
  ] as const) {
    const edge = patch[key] as ReadBorderEdge | undefined
    if (edge && typeof edge.style === 'string') style[key] = edge
  }
  return style
}

// ─── 公共小工具 ───────────────────────────────────────────────────────

function tsSheet(entry: LoadedView, params: Record<string, unknown>) {
  const wanted = String(params['sheetId'] ?? params['sheet'] ?? '')
  if (!wanted) {
    const first = entry.view.sheets[0]
    if (first) return entry.view.byName.get(first.name)!
    return notFound('工作簿没有可读工作表')
  }
  if (entry.view.byName.has(wanted)) return entry.view.byName.get(wanted)!
  const byId = entry.view.sheetNamesById[wanted]
  if (byId) return entry.view.byName.get(byId)!
  const lower = wanted.toLowerCase()
  const match = entry.view.sheets.find((sheet) => sheet.name.toLowerCase() === lower)
  if (match) return entry.view.byName.get(match.name)!
  return notFound(
    `工作表不存在：${wanted}（可用：${entry.view.sheets.map((sheet) => sheet.name).join(' / ')}）`,
  )
}

function tsBounds(view: WorkbookView, sheetName: string, params: Record<string, unknown>): Bounds {
  const raw = params['range']
  if (typeof raw === 'string' && raw) return parseRange(raw)
  if (raw && typeof raw === 'object') {
    const record = raw as Record<string, unknown>
    return {
      startRow: Number(record['startRow'] ?? 0),
      endRow: Number(record['endRow'] ?? 0),
      startColumn: Number(record['startColumn'] ?? 0),
      endColumn: Number(record['endColumn'] ?? 0),
    }
  }
  if (typeof params['start'] === 'string' || typeof params['end'] === 'string')
    return parseRange(`${params['start'] ?? 'A1'}:${params['end'] ?? params['start'] ?? 'A1'}`)
  const sheet = view.byName.get(sheetName)
  const used = sheet ? usedRange(sheet) : null
  const base = used
    ? {
        startRow: used.startRow,
        endRow: used.endRow,
        startColumn: used.startColumn,
        endColumn: used.endColumn,
      }
    : { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 }
  // 隐藏列/隐藏行可以在已用区域之外（空白列整列隐藏）：默认范围要带它们。
  for (const span of view.hiddenCols.get(sheetName) ?? ([] as ColSpan[])) {
    base.startColumn = Math.min(base.startColumn, span.start)
    base.endColumn = Math.max(base.endColumn, span.end)
  }
  for (const row of view.hiddenRows.get(sheetName) ?? []) {
    base.startRow = Math.min(base.startRow, row)
    base.endRow = Math.max(base.endRow, row)
  }
  return base
}

function formatLimit(params: Record<string, unknown>): number {
  const raw = Number(params['limit'] ?? DEFAULT_FORMAT_LIMIT)
  return Math.max(1, Math.min(MAX_FORMAT_CELLS, Number.isFinite(raw) ? Math.floor(raw) : DEFAULT_FORMAT_LIMIT))
}

function rangeText(bounds: Bounds): string {
  return `${formatAddress(bounds.startRow, bounds.startColumn)}:${formatAddress(bounds.endRow, bounds.endColumn)}`
}

function intersects(
  area: { startRow: number; endRow: number; startColumn: number; endColumn: number },
  bounds: Bounds,
): boolean {
  return (
    area.startRow <= bounds.endRow &&
    area.endRow >= bounds.startRow &&
    area.startColumn <= bounds.endColumn &&
    area.endColumn >= bounds.startColumn
  )
}

function round(value: number): number {
  return Math.round(value * 100) / 100
}
