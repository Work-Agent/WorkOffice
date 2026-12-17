// ─── 版式 / 样式读投影（wasm 与 TS 共用同一形状与文本格式） ─────────────

import { columnIndex } from '@genoffice/xlsx-gateway/domain/cell-address'
import { hiddenColumnsText, hiddenRowsText } from './hidden'

export interface ReadBorderEdge {
  style: string
  color?: string
}

export interface ReadStyle {
  fontFamily?: string
  fontSize?: number
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strikethrough?: boolean
  fontColor?: string
  fillColor?: string
  numberFormat?: string
  horizontalAlign?: string
  verticalAlign?: string
  wrapText?: boolean
  indent?: number
  textRotation?: number | 'vertical'
  borderTop?: ReadBorderEdge
  borderBottom?: ReadBorderEdge
  borderLeft?: ReadBorderEdge
  borderRight?: ReadBorderEdge
  borderDiagonal?: ReadBorderEdge
  locked?: boolean
  hidden?: boolean
}

export interface LayoutRow {
  /** 1-based row number. */
  row: number
  heightPt?: number
  heightPx?: number
  customHeight?: boolean
  hidden: boolean
  outlineLevel?: number
  styleIndex?: number
}

export interface LayoutColumn {
  /** Column letters, e.g. "A". */
  column: string
  widthChars?: number
  widthPx?: number
  hidden: boolean
  outlineLevel?: number
  styleIndex?: number
}

export interface LayoutRead {
  source: 'wasm' | 'ts' | 'page'
  sheet: string
  sheetId: string
  range: string | null
  merges: string[]
  rows: LayoutRow[]
  columns: LayoutColumn[]
  defaults: {
    rowHeightPt?: number
    rowHeightPx?: number
    columnWidthChars?: number
    columnWidthPx?: number
  }
  truncated: boolean
}

export interface FormatCell {
  address: string
  styleIndex: number
  styleSource: 'cell' | 'row' | 'column' | 'default'
  style: ReadStyle
}

export interface FormatRead {
  source: 'wasm' | 'ts' | 'page'
  sheet: string
  sheetId: string
  range: string
  cells: FormatCell[]
  truncated: boolean
}

export function pxFromPt(points: number): number {
  return Math.round((points * 96) / 72)
}

export function ptFromPx(px: number): number {
  return Math.round((px * 72) / 96)
}

/**
 * OOXML `<col width>` 是字符宽度，不是像素。这里沿用 TS 解析器原有的近似
 * 换算，保证 wasm / TS 两条路输出一致；Excel 的 MDW 精确换算由渲染层负责。
 */
export function pxFromChars(chars: number): number {
  return Math.max(32, Math.min(480, Math.round(chars * 7 + 5)))
}

export function charsFromPx(px: number): number {
  return Math.round(((px - 5) / 7) * 100) / 100
}

export function formatLayoutText(layout: LayoutRead): string {
  const lines = [`# layout ${layout.sheet} source=${layout.source}`]
  lines.push(`used=${layout.range ?? '(empty)'}`)
  lines.push(`merges=${layout.merges.length}${layout.merges.length > 0 ? ` ${layout.merges.join(',')}` : ''}`)
  const hiddenCols = hiddenColumnsText(
    layout.columns
      .filter((column) => column.hidden)
      .map((column) => ({ start: columnIndex(column.column), end: columnIndex(column.column) })),
  )
  const hiddenRows = hiddenRowsText(layout.rows.filter((row) => row.hidden).map((row) => row.row - 1))
  if (hiddenCols) lines.push(`hiddenCols=${hiddenCols}`)
  if (hiddenRows) lines.push(`hiddenRows=${hiddenRows}`)
  if (layout.columns.length > 0) {
    lines.push(
      `cols=${layout.columns
        .map((column) => `${column.column}:${formatColumnSize(column)}${column.hidden ? ' hidden' : ''}`)
        .join(',')}`,
    )
  } else {
    lines.push('cols=(default)')
  }
  if (layout.rows.length > 0) {
    lines.push(
      `rows=${layout.rows
        .map(
          (row) =>
            `${row.row}:${formatRowSize(row)}${row.customHeight ? '(custom)' : ''}${row.hidden ? '(hidden)' : ''}`,
        )
        .join(',')}`,
    )
  } else {
    lines.push('rows=(default)')
  }
  const defaults: string[] = []
  if (layout.defaults.rowHeightPt !== undefined || layout.defaults.rowHeightPx !== undefined)
    defaults.push(
      `row:${layout.defaults.rowHeightPt ?? '?'}pt/${layout.defaults.rowHeightPx ?? '?'}px`,
    )
  if (
    layout.defaults.columnWidthChars !== undefined ||
    layout.defaults.columnWidthPx !== undefined
  )
    defaults.push(
      `col:${layout.defaults.columnWidthChars ?? '?'}ch/${layout.defaults.columnWidthPx ?? '?'}px`,
    )
  lines.push(`defaults=${defaults.length > 0 ? defaults.join(',') : '(unknown)'}`)
  if (layout.truncated) lines.push('…（超过上限，已截断）')
  return lines.join('\n')
}

export function formatFormatText(read: FormatRead): string {
  const lines = [
    `# format ${read.sheet}!${read.range} source=${read.source} cells=${read.cells.length}${read.truncated ? ' (truncated)' : ''}`,
  ]
  for (const cell of read.cells) {
    lines.push(`${cell.address}\t${describeReadStyle(cell.style)}`)
  }
  if (read.cells.length === 0) lines.push('(no explicit formats)')
  return lines.join('\n')
}

export function describeReadStyle(style: ReadStyle): string {
  const parts: string[] = []
  if (style.bold) parts.push('bold')
  if (style.italic) parts.push('italic')
  if (style.underline) parts.push('underline')
  if (style.strikethrough) parts.push('strikethrough')
  if (style.fontFamily || style.fontSize || style.fontColor) {
    const font = [style.fontFamily, style.fontSize === undefined ? undefined : String(style.fontSize), style.fontColor]
      .filter(Boolean)
      .join(' ')
    if (font) parts.push(`font=${font}`)
  }
  if (style.fillColor) parts.push(`fill=${style.fillColor}`)
  if (style.numberFormat) parts.push(`numFmt=${style.numberFormat}`)
  if (style.horizontalAlign) parts.push(`align=${style.horizontalAlign}`)
  if (style.verticalAlign) parts.push(`valign=${style.verticalAlign}`)
  if (style.wrapText) parts.push('wrap')
  if (style.textRotation !== undefined) parts.push(`rotate=${style.textRotation}`)
  if (style.indent !== undefined) parts.push(`indent=${style.indent}`)
  for (const [name, edge] of [
    ['top', style.borderTop],
    ['bottom', style.borderBottom],
    ['left', style.borderLeft],
    ['right', style.borderRight],
    ['diagonal', style.borderDiagonal],
  ] as const) {
    if (edge) parts.push(`border-${name}=${edge.style}${edge.color ? ` ${edge.color}` : ''}`)
  }
  if (style.locked === false) parts.push('unlocked')
  if (style.hidden) parts.push('formula-hidden')
  return parts.length > 0 ? parts.join(' ') : '(default)'
}

function formatColumnSize(column: LayoutColumn): string {
  const sizes: string[] = []
  if (column.widthChars !== undefined) sizes.push(`${column.widthChars}ch`)
  if (column.widthPx !== undefined) sizes.push(`${column.widthPx}px`)
  return sizes.length > 0 ? sizes.join('/') : 'default'
}

function formatRowSize(row: LayoutRow): string {
  const sizes: string[] = []
  if (row.heightPt !== undefined) sizes.push(`${row.heightPt}pt`)
  if (row.heightPx !== undefined) sizes.push(`${row.heightPx}px`)
  return sizes.length > 0 ? sizes.join('/') : 'default'
}
