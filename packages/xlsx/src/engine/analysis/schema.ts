// ─── Schema 识别（多区域 / 非平表基线）─────────────────────────────────
//
// 从预览导出的 XRB1 批次构建单元格网格，按空行/空列切分多个区域，识别：
// flat / matrix / key-value / repeated-cards / outline-list / text / summary-only。
// 每个区域提供内部模型（regionModels）与公开 RegionSchema；profile/aggregate
// 通过 resolveSchemaRegion 选择区域与默认规范化视图。

import type { Xrb1ColumnarBatch, Xrb1ColumnBuffer } from './xrb1'
import { Xrb1MixedKind } from './xrb1'
import type { RelationDescriptorInput } from './relation'
import {
  classifyColumnRole,
  parseColumnUnit,
  type RelationColumnType,
  type RelationRole,
} from './relation'
import type { ExportRelationRange } from './export-relation'
import { columnLabel, formatAddress } from '@genoffice/xlsx-gateway/domain/cell-address'

const ANALYSIS_SCHEMA_PLAN_VERSION = 1

export type RegionKind =
  | 'flat'
  | 'matrix'
  | 'key-value'
  | 'repeated-cards'
  | 'outline-list'
  | 'text'
  | 'summary-only'
  | 'unknown'

export interface SchemaColumn {
  id: string
  sourceColumn: number
  name: string
  type: RelationColumnType
  role: RelationRole
  unit?: string
  aggregatable: boolean
  unitUnknown?: boolean
  nullable?: boolean
  styleColumnOrdinal?: number
}

export interface SchemaConfirmation {
  id: string
  blocking: boolean
  question: string
}

export interface SchemaOverrides {
  /** 绝对工作表行号（0-based） */
  headerRows?: number[]
  /** 绝对工作表行号（0-based） */
  summaryRows?: number[]
  /** key: 内部 id c{source} / sourceColumn / 列名 */
  columns?: Record<
    string,
    {
      name?: string
      role?: RelationRole
      type?: RelationColumnType
      unit?: string
      aggregatable?: boolean
    }
  >
}

export interface SchemaView {
  id: string
  kind: string
  default: boolean
  sourceRanges: string[]
}

export interface SchemaRegionColumn {
  id: string
  col: string
  index: number
  header: string
  role: RelationRole
  type: string
  aggregatable: boolean
  unitUnknown?: boolean
  unit?: string
  key?: boolean
  defaultAgg?: string
}

export interface SchemaRegion {
  id: string
  sheet: string
  kind: RegionKind
  range: string
  headerRange?: string
  headerRows: number[]
  dataRange?: string
  dataRowCount: number
  dataColumnCount: number
  columns: SchemaRegionColumn[]
  excludedRows: Array<{ row: number; reason: string; score: number; evidence: string[] }>
  summaryBlocks: Array<{ range: string; kind: string; provenance: string }>
  views: SchemaView[]
  matrix?: {
    rowDimensions: Array<{ id: string; col?: string; header?: string }>
    columnDimensions: Array<{ id: string; col?: string; header?: string }>
    measure: { id: string; col?: string; header?: string }
  }
  confidence: number
  evidence: string[]
  warnings: string[]
  needsConfirmation: boolean
  confirmations: SchemaConfirmation[]
  questions: string[]
}

export interface SchemaRegionModel {
  id: string
  kind: RegionKind
  range: ExportRelationRange
  headerRows: number[]
  summaryRows: number[]
  excludedRows: number[]
  /** 规范化视图列（flat 为原表列；matrix/key-value 等为规范化后列） */
  columns: SchemaColumn[]
  /** 原始网格列（非平表物化转换用；flat 与 columns 相同） */
  rawColumns: SchemaColumn[]
  confidence: number
  evidence: string[]
  warnings: string[]
  questions: string[]
  confirmations: SchemaConfirmation[]
  appliedOverrides: string[]
  views: SchemaView[]
  matrix?: SchemaRegion['matrix']
}

export interface DetectedSchema {
  schemaVersion: 1
  planVersion: string
  primaryRegionId: string
  regions: SchemaRegion[]
  regionModels: SchemaRegionModel[]
  sheetId: string
  sheetName: string
  range: ExportRelationRange
  /** 绝对工作表行号（0-based） */
  headerRows: number[]
  summaryRows: number[]
  excludedRows: number[]
  columns: SchemaColumn[]
  confidence: number
  evidence: string[]
  warnings: string[]
  questions: string[]
  confirmations: SchemaConfirmation[]
  appliedOverrides: string[]
  /** 预览窗口的轻量质量统计（inspect 用；未扫描整表时只代表 preview rows） */
  preview?: {
    rows: number
    complete: boolean
    quality: Record<
      string,
      {
        typeMismatchCount: number
        errorCount: number
        formulaCount: number
        cachedFormulaExported: number
      }
    >
  }
}

export interface DetectSchemaOptions {
  descriptor: RelationDescriptorInput
  batches: readonly Xrb1ColumnarBatch[]
  styleNumberFormats?: ReadonlyArray<string | undefined>
  overrides?: SchemaOverrides
}

interface GridCell {
  value: unknown
  text: string
  rawText: string
  styleFormat?: string
}

interface Grid {
  rows: number
  cols: number
  startRow: number
  startColumn: number
  sourceColumns: number[]
  cells: GridCell[][]
}

function schemaUnsupportedRawUtf8(): Error & { code: string } {
  const error = new Error(
    'Schema 预览不支持未物化 Utf8 列；请使用默认 materialize 模式或 raw-aware 消费路径',
  ) as Error & { code: string }
  error.code = 'schema.raw-utf8-unsupported'
  return error
}

function gridCellNull(column: Xrb1ColumnBuffer, row: number): boolean {
  if (column.type === 'null') return true
  if (column.type === 'utf8') {
    if (column.values === null) throw schemaUnsupportedRawUtf8()
    return column.values[row] === null
  }
  if (column.type === 'mixed') {
    const kind = column.kinds[row]
    return kind === Xrb1MixedKind.Null || kind === Xrb1MixedKind.Error
  }
  if (!column.validity) return false
  return ((column.validity[row >> 3]! >> (row & 7)) & 1) === 0
}

function gridCellValue(column: Xrb1ColumnBuffer, row: number): unknown {
  if (gridCellNull(column, row)) return null
  if (column.type === 'float64') return column.values[row]
  if (column.type === 'int64') return column.values[row]
  if (column.type === 'bool') return column.values[row] === 1
  if (column.type === 'utf8') {
    if (column.values === null) throw schemaUnsupportedRawUtf8()
    return column.values[row] ?? null
  }
  if (column.type === 'mixed') return column.values[row] ?? null
  return null
}

function gridCellText(column: Xrb1ColumnBuffer, row: number): string {
  const value = gridCellValue(column, row)
  if (value === null || value === undefined) return ''
  if (typeof value === 'bigint') return value.toString()
  return String(value).trim()
}

function isDateNumberFormat(format: string | undefined): boolean {
  if (!format) return false
  const stripped = format.replace(/"[^"]*"/g, '').replace(/\\./g, '')
  return /[ymdhs]/i.test(stripped)
}

function buildGrid(options: DetectSchemaOptions): Grid {
  const { descriptor, batches } = options
  const styleNumberFormats = options.styleNumberFormats
  const dataColumns = descriptor.columns.filter((column) => !column.system)
  const styleBySource = new Map<number, number>()
  for (const column of descriptor.columns) {
    if (column.system === 'styleIndex') styleBySource.set(column.sourceColumn, column.ordinal)
  }
  const rawRowCount = batches.reduce((sum, batch) => sum + batch.rowCount, 0)
  const findCell = (
    absoluteOffset: number,
  ): { batch: Xrb1ColumnarBatch; row: number } | null => {
    let base = 0
    for (const batch of batches) {
      if (absoluteOffset < base + batch.rowCount) return { batch, row: absoluteOffset - base }
      base += batch.rowCount
    }
    return null
  }
  const cells: GridCell[][] = []
  for (let offset = 0; offset < rawRowCount; offset += 1) {
    const holder = findCell(offset)
    const rowCells: GridCell[] = []
    for (const column of dataColumns) {
      if (!holder) {
        rowCells.push({ value: null, text: '', rawText: '' })
        continue
      }
      const decoded = holder.batch.columns[column.ordinal]
      const value = decoded ? gridCellValue(decoded, holder.row) : null
      const text = decoded ? gridCellText(decoded, holder.row) : ''
      const rawText =
        value === null || value === undefined
          ? ''
          : typeof value === 'string'
            ? value
            : String(value)
      let styleFormat: string | undefined
      const styleOrdinal = styleBySource.get(column.sourceColumn)
      if (styleOrdinal !== undefined && styleNumberFormats) {
        const styleColumn = holder.batch.columns[styleOrdinal]
        if (styleColumn && styleColumn.type === 'int64' && !gridCellNull(styleColumn, holder.row)) {
          styleFormat = styleNumberFormats[Number(styleColumn.values[holder.row])]
        }
      }
      rowCells.push({
        value,
        text,
        rawText,
        ...(styleFormat === undefined ? {} : { styleFormat }),
      })
    }
    cells.push(rowCells)
  }
  return {
    rows: rawRowCount,
    cols: dataColumns.length,
    startRow: descriptor.range.startRow,
    startColumn: descriptor.range.startColumn,
    sourceColumns: dataColumns.map((column) => column.sourceColumn),
    cells,
  }
}

interface Block {
  r0: number
  r1: number
  c0: number
  c1: number
  r0Abs: number
  r1Abs: number
  c0Source: number
  c1Source: number
  sourceColumns: number[]
  cells: GridCell[][]
  kindHint?: RegionKind
}

function cellNonEmpty(cell: GridCell | undefined): boolean {
  return Boolean(cell && cell.text !== '')
}

function rangeFromBlock(block: Block): ExportRelationRange {
  return {
    startRow: block.r0Abs,
    endRow: block.r1Abs,
    startColumn: block.c0Source,
    endColumn: block.c1Source,
  }
}

function canonicalText(range: ExportRelationRange): string {
  const first = formatAddress(range.startRow, range.startColumn)
  const last = formatAddress(range.endRow, range.endColumn)
  return first === last ? first : `${first}:${last}`
}

function makeBlock(
  grid: Grid,
  r0: number,
  r1: number,
  c0: number,
  c1: number,
  hint?: RegionKind,
): Block {
  const cells: GridCell[][] = []
  for (let r = r0; r <= r1; r += 1) {
    const row: GridCell[] = []
    for (let c = c0; c <= c1; c += 1) row.push(grid.cells[r]?.[c] ?? { value: null, text: '', rawText: '' })
    cells.push(row)
  }
  const sourceColumns = grid.sourceColumns.slice(c0, c1 + 1)
  return {
    r0,
    r1,
    c0,
    c1,
    r0Abs: grid.startRow + r0,
    r1Abs: grid.startRow + r1,
    c0Source: sourceColumns[0] ?? grid.startColumn + c0,
    c1Source: sourceColumns[sourceColumns.length - 1] ?? grid.startColumn + c1,
    sourceColumns,
    cells,
    ...(hint ? { kindHint: hint } : {}),
  }
}

function classifyBlock(block: Block): RegionKind {
  const height = block.cells.length
  const width = block.cells[0]?.length ?? 0
  if (height === 0 || width === 0) return 'unknown'
  const texts: string[] = []
  let numeric = 0
  let nonEmpty = 0
  let indentRows = 0
  let colonRows = 0
  let firstColNonEmpty = 0
  let firstColStrings = 0
  for (const row of block.cells) {
    for (const cell of row) {
      if (!cellNonEmpty(cell)) continue
      nonEmpty += 1
      texts.push(cell.text)
      if (typeof cell.value === 'number') numeric += 1
    }
    const firstColumn = row[0]
    if (cellNonEmpty(firstColumn)) {
      firstColNonEmpty += 1
      if (typeof firstColumn?.value === 'string') firstColStrings += 1
    }
    const first = row.find((cell) => cellNonEmpty(cell))
    if (first) {
      if (/^[\s\u3000]+\S/.test(first.rawText || first.text)) indentRows += 1
      if (/(:|：)/.test(first.text)) colonRows += 1
    }
  }
  const firstRow = block.cells[0] ?? []
  const firstNonEmpty = firstRow.filter((cell) => cellNonEmpty(cell))
  const firstStrings = firstNonEmpty.filter(
    (cell) => typeof cell.value === 'string' && cell.text,
  ).length
  const second = block.cells[1] ?? []
  const secondNonString = second.some(
    (cell) => cell.value !== null && cell.value !== undefined && typeof cell.value !== 'string',
  )
  // 全字符串的窄表（如两列维度 CSV：客户ID/地区）第二行也没有非字符串值，
  // 仅靠「第二行含数字」会把它误判成 key-value；用表头关键词补一条弱信号。
  const headerHint = (text: string): boolean =>
    /(?:ID|编号|编码|名称|姓名|地区|区域|城市|品类|品牌|等级|来源|日期|金额|数量|单价|标价|成本价|年龄|渠道|方式)$/i.test(
      text.trim(),
    )
  const firstHeaderHints = firstNonEmpty.filter(
    (cell) => typeof cell.value === 'string' && headerHint(cell.text),
  ).length
  const looksHeader =
    width > 0 &&
    firstNonEmpty.length >= Math.max(1, Math.ceil(width / 2)) &&
    firstStrings >= Math.max(1, Math.floor(firstNonEmpty.length / 2)) &&
    (secondNonString ||
      height === 1 ||
      (height >= 2 &&
        firstHeaderHints >= Math.max(1, Math.ceil(firstNonEmpty.length * 0.5))))

  if (height >= 3 && width >= 3) {
    const topHeaders = firstRow.slice(1).filter((cell) => cellNonEmpty(cell)).length
    let rowLabels = 0
    let rowLabelStrings = 0
    for (let r = 1; r < height; r += 1) {
      const cell = block.cells[r]?.[0]
      if (!cellNonEmpty(cell)) continue
      rowLabels += 1
      if (typeof cell?.value === 'string') rowLabelStrings += 1
    }
    let interiorNonEmpty = 0
    let interiorNumeric = 0
    for (let r = 1; r < height; r += 1) {
      for (let c = 1; c < width; c += 1) {
        const cell = block.cells[r]?.[c]
        if (!cellNonEmpty(cell)) continue
        interiorNonEmpty += 1
        if (typeof cell?.value === 'number') interiorNumeric += 1
      }
    }
    const topTexts = block.cells[0]?.slice(1).map((cell) => cell.text) ?? []
    const labelLikeTop = topTexts.filter((text) => cellNonEmpty({ value: text, text, rawText: text }))
    const measureHeader = (text: string): boolean =>
      /[（(][^）)]+[）)]|金额|数量|单价|价格|销量|销售额|收入|成本|利润|日期|时间|备注|编号|名称|amount|price|qty|date|time|total|sum/i.test(
        text,
      )
    if (
      topHeaders >= Math.max(2, width - 2) &&
      rowLabels >= Math.max(2, height - 2) &&
      rowLabelStrings >= Math.max(2, Math.ceil(rowLabels * 0.8)) &&
      interiorNonEmpty >= 2 &&
      interiorNumeric / interiorNonEmpty >= 0.6 &&
      !labelLikeTop.some((text) => measureHeader(text))
    )
      return 'matrix'
  }

  if (width <= 2) {
    if (looksHeader) return 'flat'
    const labelLike =
      firstColStrings > 0 &&
      firstColStrings / Math.max(1, firstColNonEmpty) >= 0.8
    if (indentRows > 0 && colonRows === 0) return 'outline-list'
    if ((colonRows > 0 || width === 2) && labelLike) return 'key-value'
    if (indentRows > 0) return 'outline-list'
  }
  if (width === 1 && height === 1) {
    if (/^(合计|小计|总计|汇总|(?:total|subtotal|sum)\b)/i.test(block.cells[0]?.[0]?.text ?? ''))
      return 'summary-only'
    if (block.cells[0]?.[0]?.text) return 'summary-only'
  }
  if (height === 1 && width > 1 && nonEmpty > 0 && !looksHeader) return 'text'
  if (nonEmpty > 0 && numeric === nonEmpty && width === 1) return 'text'
  return 'flat'
}

function detectBlocks(grid: Grid): Block[] {
  if (grid.rows === 0 || grid.cols === 0)
    return [makeBlock(grid, 0, 0, 0, 0, 'unknown')]
  const rowActive = new Array<boolean>(grid.rows).fill(false)
  for (let r = 0; r < grid.rows; r += 1)
    rowActive[r] = (grid.cells[r] ?? []).some((cell) => cellNonEmpty(cell))
  const bands: Array<{ r0: number; r1: number }> = []
  let row = 0
  while (row < grid.rows) {
    while (row < grid.rows && !rowActive[row]) row += 1
    if (row >= grid.rows) break
    const start = row
    while (row < grid.rows && rowActive[row]) row += 1
    bands.push({ r0: start, r1: row - 1 })
  }
  if (bands.length === 0)
    return [makeBlock(grid, 0, grid.rows - 1, 0, grid.cols - 1, 'unknown')]
  const blocks: Block[] = []
  for (const band of bands) {
    const colActive = new Array<boolean>(grid.cols).fill(false)
    for (let r = band.r0; r <= band.r1; r += 1) {
      for (let c = 0; c < grid.cols; c += 1)
        if (cellNonEmpty(grid.cells[r]?.[c])) colActive[c] = true
    }
    let col = 0
    while (col < grid.cols) {
      while (col < grid.cols && !colActive[col]) col += 1
      if (col >= grid.cols) break
      const start = col
      while (col < grid.cols && colActive[col]) col += 1
      blocks.push(makeBlock(grid, band.r0, band.r1, start, col - 1))
    }
  }
  if (
    blocks.length >= 2 &&
    blocks.every((block) => {
      if (block.c1 - block.c0 + 1 > 2) return false
      let nonEmpty = 0
      let numeric = 0
      for (const row of block.cells)
        for (const cell of row) {
          if (!cellNonEmpty(cell)) continue
          nonEmpty += 1
          if (typeof cell.value === 'number') numeric += 1
        }
      return nonEmpty > 0 && numeric / nonEmpty < 0.3
    })
  ) {
    const first = blocks[0]!
    const last = blocks[blocks.length - 1]!
    const sameSpan = blocks.every(
      (block) => block.c0 === first.c0 && block.c1 === first.c1,
    )
    if (sameSpan)
      return [makeBlock(grid, first.r0, last.r1, first.c0, first.c1, 'repeated-cards')]
  }
  return blocks
}

function inferTypeFromCells(
  cells: GridCell[][],
  column: number,
  excluded: Set<number>,
): { type: RelationColumnType; nulls: number; rows: number; mixedKinds: Set<string> } {
  const seen = new Set<string>()
  const mixedKinds = new Set<string>()
  let nulls = 0
  let rows = 0
  for (let r = 0; r < cells.length; r += 1) {
    if (excluded.has(r)) continue
    rows += 1
    const cell = cells[r]?.[column]
    const value = cell?.value
    if (value === null || value === undefined) {
      nulls += 1
      continue
    }
    if (typeof value === 'number' || typeof value === 'bigint') {
      if (cell?.text === '') {
        nulls += 1
        continue
      }
      seen.add('number')
      mixedKinds.add('number')
    } else if (typeof value === 'boolean') {
      seen.add('boolean')
      mixedKinds.add('boolean')
    } else if (typeof value === 'string') {
      if (value.trim() === '') {
        nulls += 1
        continue
      }
      seen.add('string')
      mixedKinds.add('string')
    }
  }
  let type: RelationColumnType
  if (seen.size === 0) type = 'unknown'
  else if (seen.size === 1) {
    const only = [...seen][0]
    type = only === 'number' ? 'number' : only === 'boolean' ? 'boolean' : 'string'
  } else type = 'unknown'
  return { type, nulls, rows, mixedKinds }
}

function rawColumnsForBlock(block: Block): SchemaColumn[] {
  const width = block.cells[0]?.length ?? 0
  const columns: SchemaColumn[] = []
  for (let c = 0; c < width; c += 1) {
    const sourceColumn = block.sourceColumns[c] ?? block.c0Source + c
    const inferred = inferTypeFromCells(block.cells, c, new Set())
    columns.push({
      id: `c${sourceColumn}`,
      sourceColumn,
      name: `c${sourceColumn}`,
      type: inferred.type,
      role: 'dimension',
      aggregatable: false,
      nullable: inferred.nulls > 0,
    })
  }
  return columns
}

function syntheticColumn(
  id: string,
  sourceColumn: number,
  name: string,
  type: RelationColumnType,
  role: RelationRole,
  options: { aggregatable?: boolean; unit?: string; unitUnknown?: boolean } = {},
): SchemaColumn {
  return {
    id,
    sourceColumn,
    name,
    type,
    role,
    aggregatable: options.aggregatable ?? false,
    ...(options.unit ? { unit: options.unit } : {}),
    ...(options.unitUnknown ? { unitUnknown: true } : {}),
    nullable: true,
  }
}

function detectFlatModel(
  block: Block,
  sheetName: string,
  overrides: SchemaOverrides,
): SchemaRegionModel {
  const range = rangeFromBlock(block)
  const cells = block.cells
  const height = cells.length
  const width = cells[0]?.length ?? 0
  const evidence: string[] = []
  const warnings: string[] = []
  const appliedOverrides: string[] = []
  const questions: string[] = []
  const confirmations: SchemaConfirmation[] = []

  let headerOffsets: number[] = []
  if (overrides.headerRows !== undefined) {
    headerOffsets = [...overrides.headerRows]
      .map((row) => row - range.startRow)
      .filter((offset) => offset >= 0 && offset < height)
      .sort((a, b) => a - b)
    if (headerOffsets.length > 0) {
      appliedOverrides.push('headerRows')
      evidence.push('user-override:headerRows')
    }
  } else if (height > 0 && width > 0) {
    const first = cells[0] ?? []
    const firstStrings = first.filter(
      (cell) => typeof cell.value === 'string' && cell.text,
    ).length
    const firstNonEmpty = first.filter((cell) => cellNonEmpty(cell)).length
    const second = cells[1] ?? []
    const secondNonString = second.some(
      (cell) =>
        cell.value !== null && cell.value !== undefined && typeof cell.value !== 'string',
    )
    if (
      firstNonEmpty >= Math.max(1, Math.ceil(width / 2)) &&
      firstStrings >= Math.max(1, Math.floor(firstNonEmpty / 2)) &&
      (secondNonString || height === 1)
    ) {
      headerOffsets = [0]
      evidence.push('header:first-row-heuristic')
    } else if (height > 0 && firstNonEmpty > 0) {
      const question = '未识别到表头行；如需使用首行作为列名，请提供 overrides.headerRows'
      questions.push(question)
      confirmations.push({ id: 'header', blocking: false, question })
    }
  }
  const headerSet = new Set(headerOffsets)

  const summaryOffsets = new Set<number>()
  if (overrides.summaryRows !== undefined) {
    for (const row of overrides.summaryRows) {
      const offset = row - range.startRow
      if (offset >= 0 && offset < height) summaryOffsets.add(offset)
    }
    appliedOverrides.push('summaryRows')
    evidence.push('user-override:summaryRows')
  } else {
    for (let offset = 0; offset < height; offset += 1) {
      if (headerSet.has(offset)) continue
      const row = cells[offset] ?? []
      const hit = row
        .slice(0, 3)
        .find((cell) => /^(合计|小计|总计|汇总|(?:total|subtotal|sum)\b)/i.test(cell.text))
      if (hit) {
        summaryOffsets.add(offset)
        evidence.push(`summary:keyword:${hit.text}:row${range.startRow + offset}`)
      }
    }
  }
  const excludedOffsets = new Set<number>([...headerSet, ...summaryOffsets])

  const columns: SchemaColumn[] = []
  const usedNames = new Set<string>()
  const headerRow = headerOffsets.length > 0 ? cells[headerOffsets[0]!] ?? [] : null
  for (let index = 0; index < width; index += 1) {
    const sourceColumn = block.sourceColumns[index] ?? block.c0Source + index
    const id = `c${sourceColumn}`
    let candidate = headerRow?.[index]?.text ?? ''
    if (!candidate) candidate = `column_${sourceColumn}`
    let name = candidate
    if (usedNames.has(name)) {
      let suffix = 2
      while (usedNames.has(`${candidate}_${suffix}`)) suffix += 1
      name = `${candidate}_${suffix}`
      warnings.push(`structure.duplicate-header:${id}:${candidate}`)
    }
    usedNames.add(name)
    const inferred = inferTypeFromCells(cells, index, excludedOffsets)
    let type = inferred.type
    let role: RelationRole
    let unit: string | undefined
    let aggregatable: boolean
    let unitUnknown = false
    const styles = new Set<string>()
    for (let offset = 0; offset < height; offset += 1) {
      if (excludedOffsets.has(offset)) continue
      const format = cells[offset]?.[index]?.styleFormat
      if (format) styles.add(format)
    }
    const styleIsDate =
      styles.size > 0 && [...styles].every((format) => isDateNumberFormat(format))
    if (styleIsDate) evidence.push(`style-date:${id}`)
    const parsed = parseColumnUnit(name)
    role = classifyColumnRole(parsed.baseName, type, {
      styleIsDate,
      hasStyle: styles.size > 0,
    })
    unit = parsed.unit
    const override =
      overrides.columns?.[id] ??
      overrides.columns?.[String(sourceColumn)] ??
      overrides.columns?.[name]
    if (override) {
      if (override.name !== undefined) name = override.name
      if (override.type !== undefined) type = override.type
      if (override.role !== undefined) role = override.role
      if (override.unit !== undefined) unit = override.unit
      if (
        override.name !== undefined ||
        override.role !== undefined ||
        override.type !== undefined ||
        override.unit !== undefined ||
        override.aggregatable !== undefined
      )
        appliedOverrides.push(`columns:${id}`)
    }
    unitUnknown =
      override?.aggregatable === true
        ? false
        : role === 'measure' && !unit && (type === 'number' || type === 'int64')
    aggregatable =
      override?.aggregatable ??
      ((type === 'number' || type === 'int64') && role === 'measure' && !unitUnknown)
    if (unitUnknown) {
      warnings.push(`structure.unit-unknown:${id}`)
      const question = `列 ${name}（${id}）单位/口径未确认；做 sum/avg/median 前请通过 overrides.columns 提供 unit 或 aggregatable:true 确认`
      questions.push(question)
      confirmations.push({ id: `unit:${id}`, blocking: false, question })
    }
    if (inferred.mixedKinds.size > 1)
      warnings.push(`structure.column-mixed-type:${id}:${[...inferred.mixedKinds].join(',')}`)
    if (type === 'unknown') warnings.push(`structure.column-unknown-type:${id}`)
    columns.push({
      id,
      sourceColumn,
      name,
      type,
      role,
      ...(unit ? { unit } : {}),
      aggregatable,
      ...(unitUnknown ? { unitUnknown: true } : {}),
      nullable: inferred.nulls > 0 || inferred.rows === 0,
    })
  }

  const hasOverride = appliedOverrides.length > 0
  let confidence = headerOffsets.length > 0 ? 0.85 : 0.6
  if (summaryOffsets.size > 0) confidence = Math.min(1, confidence + 0.05)
  if (columns.some((column) => column.type === 'unknown'))
    confidence = Math.max(0, confidence - 0.15)
  if (headerOffsets.length === 0) confidence = Math.max(0, confidence - 0.1)
  if (hasOverride) confidence = 1
  confidence = Math.round(Math.min(1, Math.max(0, confidence)) * 100) / 100

  const headerRows = headerOffsets.map((offset) => range.startRow + offset)
  const summaryRows = [...summaryOffsets]
    .sort((a, b) => a - b)
    .map((offset) => range.startRow + offset)
  const excludedRows = [...new Set([...headerRows, ...summaryRows])].sort((a, b) => a - b)
  const canonical = canonicalText(range)
  return {
    id: `${sheetName}!${canonical}`,
    kind: 'flat',
    range,
    headerRows,
    summaryRows,
    excludedRows,
    columns,
    rawColumns: columns,
    confidence,
    evidence,
    warnings,
    questions,
    confirmations,
    appliedOverrides: [...new Set(appliedOverrides)],
    views: [{ id: 'main', kind: 'flat', default: true, sourceRanges: [canonical] }],
  }
}

function detectNonFlatModel(
  block: Block,
  kind: RegionKind,
  sheetName: string,
): SchemaRegionModel {
  const range = rangeFromBlock(block)
  const canonical = canonicalText(range)
  const rawColumns = rawColumnsForBlock(block)
  let columns: SchemaColumn[]
  let views: SchemaView[]
  let matrix: SchemaRegion['matrix'] | undefined
  let headerRows: number[] = []
  const summaryRows: number[] = []
  const evidence = [`region:${kind}`, `bounds:${canonical}`]
  let confidence = 0.78
  if (kind === 'matrix') {
    const corner = block.cells[0]?.[0]?.text || '矩阵'
    const firstSource = block.sourceColumns[0] ?? block.c0Source
    const secondSource = block.sourceColumns[1] ?? firstSource + 1
    const thirdSource = block.sourceColumns[2] ?? secondSource + 1
    columns = [
      syntheticColumn('c0', firstSource, '行维度', 'string', 'dimension'),
      syntheticColumn('c1', secondSource, '列维度', 'string', 'dimension'),
      syntheticColumn('c2', thirdSource, corner || '值', 'number', 'measure', {
        aggregatable: true,
      }),
    ]
    headerRows = [range.startRow]
    matrix = {
      rowDimensions: [{ id: 'c0', header: '行维度' }],
      columnDimensions: [{ id: 'c1', header: '列维度' }],
      measure: { id: 'c2', header: corner || '值' },
    }
    views = [{ id: 'melted', kind: 'melted', default: true, sourceRanges: [canonical] }]
    confidence = 0.82
  } else if (kind === 'key-value') {
    const pairs: Array<{ key: string; value: unknown }> = []
    for (const row of block.cells) {
      const nonEmpty = row.filter((cell) => cellNonEmpty(cell))
      if (nonEmpty.length === 0) continue
      const first = nonEmpty[0]!
      const colon = /^([^:：]+)[:：]\s*(.*)$/.exec(first.text)
      if (colon) {
        const value = colon[2]?.trim() ? colon[2].trim() : nonEmpty[1]?.value ?? null
        pairs.push({ key: colon[1]!.trim(), value })
      } else if (nonEmpty.length >= 2) {
        pairs.push({ key: first.text, value: nonEmpty[1]!.value ?? null })
      }
    }
    const values = pairs
      .map((pair) => pair.value)
      .filter((value) => value !== null && value !== undefined)
    let valueType: RelationColumnType = 'unknown'
    if (values.length > 0) {
      if (values.every((value) => typeof value === 'number')) valueType = 'number'
      else if (values.every((value) => typeof value === 'boolean')) valueType = 'boolean'
      else if (values.every((value) => typeof value === 'string')) valueType = 'string'
    }
    columns = [
      syntheticColumn('c0', block.sourceColumns[0] ?? block.c0Source, '字段', 'string', 'dimension'),
      syntheticColumn(
        'c1',
        block.sourceColumns[1] ?? block.c0Source + 1,
        '值',
        valueType,
        valueType === 'number' ? 'measure' : 'dimension',
        { aggregatable: valueType === 'number' },
      ),
    ]
    views = [{ id: 'fields', kind: 'fields', default: true, sourceRanges: [canonical] }]
  } else if (kind === 'repeated-cards') {
    columns = [
      syntheticColumn('c0', block.sourceColumns[0] ?? block.c0Source, '块', 'int64', 'id'),
      syntheticColumn('c1', block.sourceColumns[1] ?? block.c0Source + 1, '内容', 'string', 'text'),
    ]
    views = [{ id: 'records', kind: 'records', default: true, sourceRanges: [canonical] }]
  } else if (kind === 'outline-list') {
    columns = [
      syntheticColumn('c0', block.sourceColumns[0] ?? block.c0Source, '层级', 'int64', 'dimension'),
      syntheticColumn('c1', block.sourceColumns[1] ?? block.c0Source + 1, '内容', 'string', 'text'),
    ]
    views = [{ id: 'outline', kind: 'outline', default: true, sourceRanges: [canonical] }]
  } else {
    columns = [
      syntheticColumn('c0', block.sourceColumns[0] ?? block.c0Source, '内容', 'string', 'text'),
    ]
    views = [{ id: 'text', kind: 'text', default: true, sourceRanges: [canonical] }]
  }
  const excludedRows = [...headerRows, ...summaryRows].sort((a, b) => a - b)
  return {
    id: `${sheetName}!${canonical}`,
    kind,
    range,
    headerRows,
    summaryRows,
    excludedRows,
    columns,
    rawColumns,
    confidence,
    evidence,
    warnings: [],
    questions: [],
    confirmations: [],
    appliedOverrides: [],
    views,
    ...(matrix ? { matrix } : {}),
  }
}

function designTypeOf(column: SchemaColumn): string {
  if (column.role === 'time') return 'date'
  if (column.type === 'boolean') return 'boolean'
  if (column.type === 'number' || column.type === 'int64') return 'number'
  if (column.type === 'null') return 'empty'
  if (column.type === 'string') {
    if (column.role === 'id') return 'id'
    if (column.role === 'text') return 'text'
    if (column.role === 'dimension') return 'category'
  }
  return 'unknown'
}

function toPublicRegion(model: SchemaRegionModel, sheetName: string): SchemaRegion {
  const canonical = canonicalText(model.range)
  const headerRange =
    model.headerRows.length === 0
      ? undefined
      : (() => {
          const first = formatAddress(Math.min(...model.headerRows), model.range.startColumn)
          const last = formatAddress(Math.max(...model.headerRows), model.range.endColumn)
          return first === last ? first : `${first}:${last}`
        })()
  const excluded = new Set(model.excludedRows)
  const dataRows: number[] = []
  for (let row = model.range.startRow; row <= model.range.endRow; row += 1)
    if (!excluded.has(row)) dataRows.push(row)
  const dataRange =
    dataRows.length === 0
      ? undefined
      : (() => {
          const first = formatAddress(Math.min(...dataRows), model.range.startColumn)
          const last = formatAddress(Math.max(...dataRows), model.range.endColumn)
          return first === last ? first : `${first}:${last}`
        })()
  const summaryBlocks = model.summaryRows.map((row) => {
    const first = formatAddress(row, model.range.startColumn)
    const last = formatAddress(row, model.range.endColumn)
    return {
      range: first === last ? first : `${first}:${last}`,
      kind: 'input-summary',
      provenance: 'literal',
    }
  })
  return {
    id: model.id,
    sheet: sheetName,
    kind: model.kind,
    range: canonical,
    ...(headerRange === undefined ? {} : { headerRange }),
    headerRows: model.headerRows.map((row) => row + 1),
    ...(dataRange === undefined ? {} : { dataRange }),
    dataRowCount: dataRows.length,
    dataColumnCount: model.columns.length,
    columns: model.columns.map((column) => ({
      id: column.id,
      col: columnLabel(column.sourceColumn),
      index: column.sourceColumn,
      header: column.name,
      role: column.role,
      type: designTypeOf(column),
      aggregatable: column.aggregatable,
      ...(column.unitUnknown ? { unitUnknown: true } : {}),
      ...(column.unit ? { unit: column.unit } : {}),
      ...(column.role === 'id' ? { key: true } : {}),
      ...(column.role === 'measure' && column.aggregatable ? { defaultAgg: 'sum' } : {}),
    })),
    excludedRows: model.summaryRows.map((row) => ({
      row: row + 1,
      reason: 'total',
      score: 1,
      evidence: [`summary:keyword:row${row + 1}`],
    })),
    summaryBlocks,
    views: model.views,
    ...(model.matrix ? { matrix: model.matrix } : {}),
    confidence: model.confidence,
    evidence: [...model.evidence],
    warnings: [...model.warnings],
    needsConfirmation: model.confirmations.length > 0,
    confirmations: [...model.confirmations],
    questions: [...model.questions],
  }
}

export function detectSchema(options: DetectSchemaOptions): DetectedSchema {
  const { descriptor } = options
  const overrides = options.overrides ?? {}
  const grid = buildGrid(options)
  const blocks = detectBlocks(grid)
  const models: SchemaRegionModel[] = blocks.map((block) => {
    const forcedFlat =
      overrides.headerRows?.some(
        (row) => row >= block.r0Abs && row <= block.r1Abs,
      ) === true
    const kind = block.kindHint ?? (forcedFlat ? 'flat' : classifyBlock(block))
    if (kind === 'flat') return detectFlatModel(block, descriptor.sheetName, overrides)
    return detectNonFlatModel(block, kind, descriptor.sheetName)
  })
  const scoreOf = (model: SchemaRegionModel): number => {
    const rows = Math.max(0, model.range.endRow - model.range.startRow + 1)
    const cols = Math.max(0, model.range.endColumn - model.range.startColumn + 1)
    return (model.kind === 'flat' ? 1_000_000 : 0) + rows * cols
  }
  let primary = models[0]!
  for (const model of models) if (scoreOf(model) > scoreOf(primary)) primary = model
  const ordered = [primary, ...models.filter((model) => model !== primary)]
  const regions = ordered.map((model) => toPublicRegion(model, descriptor.sheetName))
  return {
    schemaVersion: 1,
    planVersion: String(ANALYSIS_SCHEMA_PLAN_VERSION),
    primaryRegionId: primary.id,
    regions,
    regionModels: ordered,
    sheetId: descriptor.sheetId,
    sheetName: descriptor.sheetName,
    range: primary.range,
    headerRows: primary.headerRows,
    summaryRows: primary.summaryRows,
    excludedRows: primary.excludedRows,
    columns: primary.columns,
    confidence: primary.confidence,
    evidence: primary.evidence,
    warnings: primary.warnings,
    questions: primary.questions,
    confirmations: primary.confirmations,
    appliedOverrides: [...new Set(ordered.flatMap((model) => model.appliedOverrides))],
  }
}

function schemaError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  return error
}

export function resolveSchemaRegion(
  schema: DetectedSchema,
  regionToken?: unknown,
  viewToken?: unknown,
): { model: SchemaRegionModel; view: SchemaView } {
  const models = schema.regionModels?.length
    ? schema.regionModels
    : [
        {
          id: schema.primaryRegionId,
          kind: 'flat' as const,
          range: schema.range,
          headerRows: schema.headerRows,
          summaryRows: schema.summaryRows,
          excludedRows: schema.excludedRows,
          columns: schema.columns,
          rawColumns: schema.columns,
          confidence: schema.confidence,
          evidence: schema.evidence,
          warnings: schema.warnings,
          questions: schema.questions,
          confirmations: schema.confirmations,
          appliedOverrides: schema.appliedOverrides,
          views: [
            {
              id: 'main',
              kind: 'flat',
              default: true,
              sourceRanges: [canonicalText(schema.range)],
            },
          ],
        },
      ]
  let model: SchemaRegionModel
  if (regionToken === undefined || regionToken === null || regionToken === '') {
    model = models.find((item) => item.id === schema.primaryRegionId) ?? models[0]!
  } else {
    const token = String(regionToken).trim()
    const found = models.find(
      (item) =>
        item.id === token ||
        canonicalText(item.range) === token ||
        `${schema.sheetName}!${canonicalText(item.range)}` === token,
    )
    if (!found)
      throw schemaError(
        'analysis.unknown-region',
        `未知区域：${token}（可用：${models.map((item) => item.id).join(' / ')}）`,
      )
    model = found
  }
  let view: SchemaView | undefined
  if (viewToken !== undefined && viewToken !== null && viewToken !== '') {
    const token = String(viewToken).trim()
    view = model.views.find((item) => item.id === token)
    if (!view)
      throw schemaError(
        'analysis.unknown-view',
        `区域 ${model.id} 没有视图 ${token}（可用：${model.views.map((item) => item.id).join(' / ')}）`,
      )
  } else {
    view = model.views.find((item) => item.default) ?? model.views[0]
  }
  if (!view)
    view = {
      id: 'main',
      kind: 'flat',
      default: true,
      sourceRanges: [canonicalText(model.range)],
    }
  return { model, view }
}

export function focusedSchema(schema: DetectedSchema, model: SchemaRegionModel): DetectedSchema {
  return {
    ...schema,
    primaryRegionId: model.id,
    range: model.range,
    headerRows: model.headerRows,
    summaryRows: model.summaryRows,
    excludedRows: model.excludedRows,
    columns: model.columns,
    confidence: model.confidence,
    evidence: model.evidence,
    warnings: model.warnings,
    questions: model.questions,
    confirmations: model.confirmations,
  }
}

/** 把 SchemaColumn.type 映射为 export_relation 严格类型提示。 */
export function exportColumnTypeForSchema(
  type: RelationColumnType,
): 'null' | 'float64' | 'int64' | 'bool' | 'utf8' | 'mixed' {
  switch (type) {
    case 'number':
      return 'float64'
    case 'int64':
      return 'int64'
    case 'boolean':
      return 'bool'
    case 'string':
      return 'utf8'
    case 'null':
      return 'null'
    default:
      return 'mixed'
  }
}
