// ─── Relation Layer：规范化关系模型 + RelationSet ────────────────────────
//
// Relation 是 XLSX 的派生视图：由 export_relation 的 XRB1 批次解码结果构建，
// 保留稳定内部列 ID、用户可见名、类型/角色/单位、公式/错误/类型异常血缘。
// 不依赖 Arrow/DuckDB；DuckDB 只是后续消费者。

import type { Xrb1ColumnarBatch, Xrb1ColumnBuffer, Xrb1SchemaColumn } from './xrb1'
import { Xrb1FormulaFlags, Xrb1MixedKind, Xrb1SideKind } from './xrb1'
import {
  isOwnedRawUtf8Column,
  type OwnedRawUtf8Column,
} from './owned-raw-utf8'
import type { ExportRelationRange } from './export-relation'
import { formatAddress } from '@genoffice/xlsx-gateway/domain/cell-address'
import { cellLocator } from '../../shared/search-location'

export type RelationColumnType =
  | 'number'
  | 'int64'
  | 'boolean'
  | 'string'
  | 'null'
  | 'unknown'

export type RelationRole = 'dimension' | 'measure' | 'id' | 'time' | 'text' | 'helper' | 'unknown'

/** C2：Relation 存储策略；默认 materialized，仅显式 opt-in owned-raw-utf8。 */
export type RelationStorageMode = 'materialized' | 'owned-raw-utf8'

/** Relation 内部列：普通列保持 XRB1 解码形态；Owned 路径的 Utf8 列替换为独立 owned storage。 */
export type RelationColumnBuffer = Xrb1ColumnBuffer | OwnedRawUtf8Column

/** Relation 批次不携带 rawUtf8/rawFrameOwner/lease；Owned 列也不得携带 raw view。 */
export type RelationInputBatch = Omit<
  Xrb1ColumnarBatch,
  'columns' | 'rawUtf8' | 'rawFrameOwner'
> & { columns: readonly RelationColumnBuffer[] }

export type RelationBatch = Omit<
  Xrb1ColumnarBatch,
  'columns' | 'rawUtf8' | 'rawFrameOwner'
> & { columns: RelationColumnBuffer[] }

export interface RelationColumnProvenance {
  formulaCount: number
  cachedFormulaExported: number
  errorCount: number
  typeMismatchCount: number
}

export interface RelationColumn {
  /** 稳定内部字段 ID（关系内唯一；SQL 编译使用该 ID，不依赖用户可见表头） */
  id: string
  /** 批次/descriptor 内列序（0-based） */
  ordinal: number
  /** 源工作表绝对列号（0-based） */
  sourceColumn: number
  /** 用户可见名（可重复/为空；SQL 使用 id） */
  name: string
  type: RelationColumnType
  role: RelationRole
  nullable: boolean
  unit?: string
  aggregatable: boolean
  unitUnknown?: boolean
  /** 伴随 __styleIndex 列的 ordinal（若有） */
  styleColumnOrdinal?: number
  provenance: RelationColumnProvenance
}

export interface RelationSideRecord {
  kind: Xrb1SideKind
  flags: number
  columnOrdinal: number
  /** 相对 relation 起始行（0-based） */
  rowOffset: number
  /** 源工作表绝对行（range.startRow + rowOffset） */
  absoluteRow: number
  aux: string
}

export interface RelationAnomalyColumnStats {
  typeMismatchCount: number
  errorCount: number
}

export interface RelationAnomaly {
  relation: string
  columnId: string
  columnName: string
  kind: 'typeMismatch' | 'error'
  /** 1-based Excel 绝对行号 */
  row: number
  /** 0-based 绝对行号（兼容迁移） */
  rowIndex: number
  address: string
  expectedType: RelationColumnType
  actualType: string
  rawValue: string
  rawValueTruncated: boolean
  normalizedValue: number | boolean | string | null
  coercible: boolean
  /** 实际执行路径处置：当前严格类型路径跳过异常单元格 */
  disposition: 'skipped' | 'coerced' | 'included' | 'blocked'
  locator: string
}

export interface RelationAnomalyBudget {
  maxItems: number
  maxBytes: number
  rawValueMaxChars: number
}

export interface RelationAnomalyIndex {
  items: RelationAnomaly[]
  countsByColumn: Record<string, RelationAnomalyColumnStats>
  totalCount: number
  storedCount: number
  omittedCount: number
  truncated: boolean
  diagnosticsComplete: boolean
  memoryBytes: number
  budget: RelationAnomalyBudget
  reason?: string
}

export interface RelationSource {
  ref: string
  sheetId: string
  sheetName: string
  range: ExportRelationRange
  contentHash?: string
  date1904: boolean
}

export interface RelationCoverage {
  kind: 'exact' | 'partial'
  scannedRows: number
  totalRows: number
  complete: boolean
}

export interface RelationLineage {
  sourceRef: string
  contentHash?: string
  sheetId: string
  sheetName: string
  range: ExportRelationRange
  date1904: boolean
  engine: 'xrb1'
  batches: number
}

export interface Relation {
  id: string
  name: string
  source: RelationSource
  columns: RelationColumn[]
  rowCount: number
  /** 已解码的列式批次（保持列式，不构造逐 cell 对象）；owned 模式 Utf8 列为 OwnedRawUtf8Column */
  batches: RelationBatch[]
  sideRecords: RelationSideRecord[]
  coverage: RelationCoverage
  excludedRows: number[]
  warnings: string[]
  anomalyIndex: RelationAnomalyIndex
  lineage: RelationLineage
  /** C2 内部诊断：仅显式请求 storageMode 时出现，不进统一结果协议字段 */
  storageMode?: RelationStorageMode
  ownedRawBytes?: number
  ownedRawFallbackReason?: string
}

export interface RelationDescriptorInput {
  sheetId: string
  sheetName: string
  range: ExportRelationRange
  date1904: boolean
  columns: readonly Xrb1SchemaColumn[]
  totalRows: number
}

export interface RelationColumnOverride {
  name?: string
  role?: RelationRole
  type?: RelationColumnType
  unit?: string
  aggregatable?: boolean
  unitUnknown?: boolean
}

export interface BuildRelationOptions {
  id?: string
  name: string
  ref: string
  contentHash?: string
  descriptor: RelationDescriptorInput
  batches: readonly RelationInputBatch[]
  /** 用户可见名（key 可为内部 id c{source}、sourceColumn 或 ordinal 字符串） */
  columnNames?: Record<string, string>
  /** meta.styles 的 numberFormat 列表（用于日期列识别；可选） */
  styleNumberFormats?: ReadonlyArray<string | undefined>
  overrides?: Record<string, RelationColumnOverride>
  excludedRows?: number[]
  warnings?: string[]
  coverage?: Partial<RelationCoverage>
  anomalyBudget?: Partial<RelationAnomalyBudget>
  /** C2 内部诊断（仅 opt-in owned 路径由 analyzer 传入） */
  storageMode?: RelationStorageMode
  ownedRawFallbackReason?: string
}

export interface RelationSetCatalog {
  relations: readonly Relation[]
}

const ERROR_CODE = 'relation.invalid'

function codedError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  return error
}

function columnIsNull(column: RelationColumnBuffer, row: number): boolean {
  if (isOwnedRawUtf8Column(column)) {
    if (!column.validity) return false
    return ((column.validity[row >> 3]! >> (row & 7)) & 1) === 0
  }
  if (column.type === 'null') return true
  if (column.type === 'utf8') {
    if (column.utf8Materialized === false)
      throw codedError(
        'relation.raw-utf8-unsupported',
        'Relation 不支持未物化 Utf8 列；请使用默认 materialize 模式或 raw-aware 消费路径',
      )
    return column.values[row] === null
  }
  if (column.type === 'mixed') {
    const kind = column.kinds[row]
    return kind === Xrb1MixedKind.Null || kind === Xrb1MixedKind.Error
  }
  if (!column.validity) return false
  return ((column.validity[row >> 3]! >> (row & 7)) & 1) === 0
}

function detectMixedType(
  batches: readonly RelationInputBatch[],
  ordinal: number,
): RelationColumnType {
  const seen = new Set<Xrb1MixedKind>()
  for (const batch of batches) {
    const column = batch.columns[ordinal]
    if (!column || column.type !== 'mixed') continue
    for (let row = 0; row < column.rowCount; row += 1) {
      const kind = column.kinds[row]!
      if (kind === Xrb1MixedKind.Null || kind === Xrb1MixedKind.Error) continue
      seen.add(kind)
      if (seen.size > 1) return 'unknown'
    }
  }
  if (seen.size === 0) return 'null'
  const only = [...seen][0]
  if (only === Xrb1MixedKind.Float64) return 'number'
  if (only === Xrb1MixedKind.Int64) return 'int64'
  if (only === Xrb1MixedKind.Bool) return 'boolean'
  if (only === Xrb1MixedKind.Utf8) return 'string'
  return 'unknown'
}

function relationTypeOf(
  schemaColumn: Xrb1SchemaColumn,
  batches: readonly RelationInputBatch[],
): RelationColumnType {
  switch (schemaColumn.type) {
    case 'float64':
      return 'number'
    case 'int64':
      return 'int64'
    case 'bool':
      return 'boolean'
    case 'utf8':
      return 'string'
    case 'null':
      return 'null'
    case 'mixed':
      return detectMixedType(batches, schemaColumn.ordinal)
  }
}

function columnNullable(
  batches: readonly RelationInputBatch[],
  ordinal: number,
  type: RelationColumnType,
): boolean {
  if (type === 'null') return true
  for (const batch of batches) {
    const column = batch.columns[ordinal]
    if (!column) continue
    if (column.type === 'null') return true
    if (column.type === 'utf8') {
      if (isOwnedRawUtf8Column(column)) {
        if (column.hasNulls) return true
        continue
      }
      if (column.utf8Materialized === false)
        throw codedError(
          'relation.raw-utf8-unsupported',
          'Relation 不支持未物化 Utf8 列；请使用默认 materialize 模式或 raw-aware 消费路径',
        )
      if (column.values.some((value) => value === null)) return true
      continue
    }
    if (column.type === 'mixed') {
      for (let row = 0; row < column.rowCount; row += 1) {
        const kind = column.kinds[row]!
        if (kind === Xrb1MixedKind.Null || kind === Xrb1MixedKind.Error) return true
      }
      continue
    }
    if (!column.validity) continue
    for (let row = 0; row < column.rowCount; row += 1) {
      if (((column.validity[row >> 3]! >> (row & 7)) & 1) === 0) return true
    }
  }
  return false
}

export function parseColumnUnit(name: string): { baseName: string; unit?: string } {
  const match = /[（(]([^（）()]+)[）)]\s*$/.exec(name)
  if (match && match.index > 0) {
    return { baseName: name.slice(0, match.index).trim(), unit: match[1]!.trim() }
  }
  return { baseName: name }
}

function isDateNumberFormat(format: string | undefined): boolean {
  if (!format) return false
  // 去掉引号字面量/转义后再看 y/m/d/h/s
  const stripped = format.replace(/"[^"]*"/g, '').replace(/\\./g, '')
  return /[ymdhs]/i.test(stripped)
}

export function classifyColumnRole(
  name: string,
  type: RelationColumnType,
  context: { styleIsDate: boolean; hasStyle: boolean },
): RelationRole {
  const normalized = name.trim()
  if (!normalized) return type === 'number' || type === 'int64' ? 'measure' : 'unknown'
  if (normalized.startsWith('__')) return 'helper'
  if (
    context.styleIsDate ||
    /(日期|时间|年月|月份|季度|date|time|timestamp)/i.test(normalized)
  )
    return 'time'
  if (
    /(^|[_\s\-])(id|key|code)([_\s\-]|$)|id$|编号|编码|代码|序号|工号|订单号/i.test(normalized)
  )
    return 'id'
  if (/(备注|说明|描述|remark|note|description|comment)/i.test(normalized)) return 'text'
  if (type === 'number' || type === 'int64') return 'measure'
  if (type === 'boolean' || type === 'string') return 'dimension'
  return 'unknown'
}

function lookupOverride(
  overrides: Record<string, RelationColumnOverride> | undefined,
  keys: string[],
): RelationColumnOverride | undefined {
  if (!overrides) return undefined
  for (const key of keys) {
    if (overrides[key]) return overrides[key]
  }
  return undefined
}

const DEFAULT_ANOMALY_MAX_ITEMS = 10_000
const DEFAULT_ANOMALY_MAX_BYTES = 4 * 1024 * 1024
const DEFAULT_ANOMALY_RAW_VALUE_MAX_CHARS = 256

function positiveInt(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && (value ?? 0) > 0 ? Math.floor(value!) : fallback
}

function inferAnomalyActualType(raw: string, expectedType: RelationColumnType): string {
  const text = raw.trim()
  if (expectedType === 'string') {
    if (text !== '' && Number.isFinite(Number(text))) return 'number'
    if (/^(true|false)$/i.test(text)) return 'boolean'
    return 'string'
  }
  // 数值/布尔列出现类型不匹配时，原始单元格通常是文本（如 "865.34" / 脏文本）。
  if (expectedType === 'boolean' && /^(true|false)$/i.test(text)) return 'boolean'
  return 'string'
}

function estimateAnomalyBytes(item: RelationAnomaly): number {
  const normalized =
    typeof item.normalizedValue === 'string' ? item.normalizedValue.length : 0
  return 192 + item.rawValue.length * 2 + normalized * 2 + item.columnName.length * 2
}

function buildAnomalyIndex(
  relationName: string,
  sheetName: string,
  columns: readonly RelationColumn[],
  sideRecords: readonly RelationSideRecord[],
  excludedRowSet: ReadonlySet<number>,
  budgetInput: Partial<RelationAnomalyBudget> | undefined,
): RelationAnomalyIndex {
  const budget: RelationAnomalyBudget = {
    maxItems: positiveInt(budgetInput?.maxItems, DEFAULT_ANOMALY_MAX_ITEMS),
    maxBytes: positiveInt(budgetInput?.maxBytes, DEFAULT_ANOMALY_MAX_BYTES),
    rawValueMaxChars: positiveInt(
      budgetInput?.rawValueMaxChars,
      DEFAULT_ANOMALY_RAW_VALUE_MAX_CHARS,
    ),
  }
  const countsByColumn: Record<string, RelationAnomalyColumnStats> = {}
  for (const column of columns) {
    countsByColumn[column.id] = { typeMismatchCount: 0, errorCount: 0 }
  }
  const columnByOrdinal = new Map<number, RelationColumn>()
  for (const column of columns) columnByOrdinal.set(column.ordinal, column)
  const items: RelationAnomaly[] = []
  let totalCount = 0
  let omittedCount = 0
  let memoryBytes = 0
  for (const record of sideRecords) {
    if (excludedRowSet.has(record.absoluteRow)) continue
    if (record.kind !== Xrb1SideKind.Error && record.kind !== Xrb1SideKind.TypeMismatch)
      continue
    const column = columnByOrdinal.get(record.columnOrdinal)
    if (!column) continue
    const kind = record.kind === Xrb1SideKind.Error ? 'error' : 'typeMismatch'
    const stats = countsByColumn[column.id]!
    if (kind === 'error') stats.errorCount += 1
    else stats.typeMismatchCount += 1
    totalCount += 1
    const rawFull = record.aux ?? ''
    const rawValueTruncated = rawFull.length > budget.rawValueMaxChars
    const rawValue = rawValueTruncated
      ? rawFull.slice(0, budget.rawValueMaxChars)
      : rawFull
    const address = formatAddress(record.absoluteRow, column.sourceColumn)
    let normalizedValue: RelationAnomaly['normalizedValue'] = null
    let coercible = false
    if (kind === 'typeMismatch') {
      if (column.type === 'number' || column.type === 'int64') {
        const trimmed = rawFull.trim()
        if (trimmed !== '' && Number.isFinite(Number(trimmed))) {
          const parsed = Number(trimmed)
          normalizedValue = column.type === 'int64' ? Math.trunc(parsed) : parsed
          coercible = true
        }
      } else if (column.type === 'boolean') {
        if (/^(true|false)$/i.test(rawFull.trim())) {
          normalizedValue = rawFull.trim().toLowerCase() === 'true'
          coercible = true
        }
      } else if (column.type === 'string') {
        normalizedValue = rawValue
        coercible = true
      }
    }
    const item: RelationAnomaly = {
      relation: relationName,
      columnId: column.id,
      columnName: column.name,
      kind,
      row: record.absoluteRow + 1,
      rowIndex: record.absoluteRow,
      address,
      expectedType: column.type,
      actualType:
        kind === 'error' ? 'error' : inferAnomalyActualType(rawFull, column.type),
      rawValue,
      rawValueTruncated,
      normalizedValue,
      coercible,
      disposition: 'skipped',
      locator: cellLocator(sheetName, address),
    }
    const estimated = estimateAnomalyBytes(item)
    if (
      items.length < budget.maxItems &&
      memoryBytes + estimated <= budget.maxBytes
    ) {
      items.push(item)
      memoryBytes += estimated
    } else {
      omittedCount += 1
    }
  }
  items.sort(
    (a, b) => a.rowIndex - b.rowIndex || a.columnId.localeCompare(b.columnId) || a.kind.localeCompare(b.kind),
  )
  const truncated = omittedCount > 0
  return {
    items,
    countsByColumn,
    totalCount,
    storedCount: items.length,
    omittedCount,
    truncated,
    diagnosticsComplete: !truncated,
    memoryBytes,
    budget,
    ...(truncated
      ? {
          reason: `异常样例索引达到内存预算（stored=${items.length}/${totalCount}，omitted=${omittedCount}）；计数完整，但定位样例不完整`,
        }
      : {}),
  }
}

export function buildRelation(options: BuildRelationOptions): Relation {
  if (!options.name?.trim()) throw codedError(ERROR_CODE, 'Relation 名称不能为空')
  if (options.batches.length === 0) throw codedError(ERROR_CODE, 'Relation 至少需要一个批次')
  const batches: RelationBatch[] = []
  let ownedRawBytes = 0
  let hasOwnedRaw = false
  for (const inputBatch of options.batches) {
    if (inputBatch.status !== 'ok')
      throw codedError(
        ERROR_CODE,
        `不能从状态帧 ${inputBatch.status} 构建 Relation：${inputBatch.error?.code ?? ''}`,
      )
    const columns: RelationColumnBuffer[] = []
    for (const column of inputBatch.columns) {
      if (column.type === 'utf8' && column.utf8Materialized === false) {
        if (!isOwnedRawUtf8Column(column))
          throw codedError(
            'relation.raw-utf8-unsupported',
            'Relation 不接受携带 raw view/lease 的未物化 Utf8 列；请先构建独立 OwnedRawUtf8Column',
          )
        hasOwnedRaw = true
        ownedRawBytes += column.memoryBytes
      }
      columns.push(column)
    }
    const { rawUtf8: _rawUtf8, rawFrameOwner: _rawFrameOwner, ...rest } = inputBatch as RelationInputBatch & {
      rawUtf8?: unknown
      rawFrameOwner?: unknown
    }
    batches.push({ ...rest, columns })
  }
  const descriptorColumns = options.descriptor.columns
  const dataColumns = descriptorColumns.filter((column) => !column.system)
  const styleBySource = new Map<number, number>()
  for (const column of descriptorColumns) {
    if (column.system === 'styleIndex') styleBySource.set(column.sourceColumn, column.ordinal)
  }
  const provenanceByOrdinal = new Map<number, RelationColumnProvenance>()
  for (const column of dataColumns) {
    provenanceByOrdinal.set(column.ordinal, {
      formulaCount: 0,
      cachedFormulaExported: 0,
      errorCount: 0,
      typeMismatchCount: 0,
    })
  }

  const sideRecords: RelationSideRecord[] = []
  let rowBase = 0
  for (const batch of batches) {
    for (const record of batch.sideRecords) {
      const absoluteRow = options.descriptor.range.startRow + rowBase + record.rowOffset
      sideRecords.push({
        kind: record.kind,
        flags: record.flags,
        columnOrdinal: record.columnOrdinal,
        rowOffset: rowBase + record.rowOffset,
        absoluteRow,
        aux: record.aux,
      })
      const provenance = provenanceByOrdinal.get(record.columnOrdinal)
      if (provenance) {
        if (record.kind === Xrb1SideKind.Formula) {
          provenance.formulaCount += 1
          if ((record.flags & Xrb1FormulaFlags.CachedValueExported) !== 0)
            provenance.cachedFormulaExported += 1
        } else if (record.kind === Xrb1SideKind.Error) {
          provenance.errorCount += 1
        } else if (record.kind === Xrb1SideKind.TypeMismatch) {
          provenance.typeMismatchCount += 1
        }
      }
    }
    rowBase += batch.rowCount
  }

  const columns: RelationColumn[] = []
  for (const schemaColumn of dataColumns) {
    const id = `c${schemaColumn.sourceColumn}`
    const keys = [id, String(schemaColumn.sourceColumn), String(schemaColumn.ordinal)]
    const override = lookupOverride(options.overrides, keys)
    const rawName =
      override?.name ??
      options.columnNames?.[id] ??
      options.columnNames?.[String(schemaColumn.sourceColumn)] ??
      options.columnNames?.[String(schemaColumn.ordinal)] ??
      schemaColumn.name
    const { baseName, unit: parsedUnit } = parseColumnUnit(rawName)
    const type = override?.type ?? relationTypeOf(schemaColumn, batches)
    const styleColumnOrdinal = styleBySource.get(schemaColumn.sourceColumn)
    let styleIsDate = false
    if (styleColumnOrdinal !== undefined && options.styleNumberFormats) {
      const styles = new Set<number>()
      for (const batch of batches) {
        const styleColumn = batch.columns[styleColumnOrdinal]
        if (!styleColumn || styleColumn.type !== 'int64') continue
        for (let row = 0; row < styleColumn.rowCount; row += 1) {
          if (columnIsNull(styleColumn, row)) continue
          styles.add(Number(styleColumn.values[row]))
        }
      }
      styleIsDate =
        styles.size > 0 &&
        [...styles].every((style) => isDateNumberFormat(options.styleNumberFormats?.[style]))
    }
    const role =
      override?.role ??
      classifyColumnRole(baseName, type, {
        styleIsDate,
        hasStyle: styleColumnOrdinal !== undefined,
      })
    const resolvedUnit = override?.unit ?? parsedUnit
    const unitUnknown =
      override?.unitUnknown ??
      (override?.aggregatable === true
        ? false
        : role === 'measure' && !resolvedUnit && (type === 'number' || type === 'int64'))
    const aggregatable =
      override?.aggregatable ??
      ((type === 'number' || type === 'int64') && role === 'measure' && !unitUnknown)
    const column: RelationColumn = {
      id,
      ordinal: schemaColumn.ordinal,
      sourceColumn: schemaColumn.sourceColumn,
      name: rawName,
      type,
      role,
      nullable: columnNullable(batches, schemaColumn.ordinal, type),
      ...(resolvedUnit ? { unit: resolvedUnit } : {}),
      aggregatable,
      ...(unitUnknown ? { unitUnknown: true } : {}),
      ...(styleColumnOrdinal !== undefined ? { styleColumnOrdinal } : {}),
      provenance: provenanceByOrdinal.get(schemaColumn.ordinal) ?? {
        formulaCount: 0,
        cachedFormulaExported: 0,
        errorCount: 0,
        typeMismatchCount: 0,
      },
    }
    columns.push(column)
  }

  const rowCount = batches.reduce((sum, batch) => sum + batch.rowCount, 0)
  const totalRows = options.descriptor.totalRows
  const lastBatch = batches[batches.length - 1]
  const complete =
    rowCount === totalRows &&
    batches.every((batch) => batch.status === 'ok') &&
    lastBatch?.done === true
  const excludedRowSet = new Set(options.excludedRows ?? [])
  const anomalyIndex = buildAnomalyIndex(
    options.name,
    options.descriptor.sheetName,
    columns,
    sideRecords,
    excludedRowSet,
    options.anomalyBudget,
  )
  const warnings = [...(options.warnings ?? [])]
  // warning 计数与异常索引共用同一份数据行统计（排除表头/汇总行）。
  for (const column of columns) {
    const stats = anomalyIndex.countsByColumn[column.id]
    const errorCount = stats?.errorCount ?? 0
    const mismatchCount = stats?.typeMismatchCount ?? 0
    if (errorCount > 0)
      warnings.push(`relation.column-errors:${column.id}:${errorCount}`)
    if (mismatchCount > 0)
      warnings.push(`relation.column-type-mismatch:${column.id}:${mismatchCount}`)
    if (column.type === 'unknown') warnings.push(`relation.column-unknown-type:${column.id}`)
  }
  const storageMode: RelationStorageMode | undefined =
    hasOwnedRaw ? 'owned-raw-utf8' : options.storageMode
  return {
    id: options.id ?? options.name,
    name: options.name,
    source: {
      ref: options.ref,
      sheetId: options.descriptor.sheetId,
      sheetName: options.descriptor.sheetName,
      range: options.descriptor.range,
      ...(options.contentHash ? { contentHash: options.contentHash } : {}),
      date1904: options.descriptor.date1904,
    },
    columns,
    rowCount,
    batches,
    sideRecords,
    coverage: {
      kind: complete ? 'exact' : 'partial',
      scannedRows: rowCount,
      totalRows,
      complete,
      ...(options.coverage ?? {}),
    },
    excludedRows: [...(options.excludedRows ?? [])],
    warnings,
    anomalyIndex,
    lineage: {
      sourceRef: options.ref,
      ...(options.contentHash ? { contentHash: options.contentHash } : {}),
      sheetId: options.descriptor.sheetId,
      sheetName: options.descriptor.sheetName,
      range: options.descriptor.range,
      date1904: options.descriptor.date1904,
      engine: 'xrb1',
      batches: batches.length,
    },
    ...(storageMode === undefined
      ? {}
      : {
          storageMode,
          ownedRawBytes: hasOwnedRaw ? ownedRawBytes : 0,
        }),
    ...(options.ownedRawFallbackReason
      ? { ownedRawFallbackReason: options.ownedRawFallbackReason }
      : {}),
  }
}

/** 按内部 ID 或唯一用户可见名查找列；找不到/歧义返回 undefined 或抛错由调用方决定。 */
export function findRelationColumn(
  relation: Relation,
  identifier: string,
): RelationColumn | undefined {
  const byId = relation.columns.find((column) => column.id === identifier)
  if (byId) return byId
  const matches = relation.columns.filter((column) => column.name === identifier)
  return matches.length === 1 ? matches[0] : undefined
}

export class RelationSet {
  private readonly byName = new Map<string, Relation>()

  add(relation: Relation): void {
    if (!relation.name?.trim())
      throw codedError('relation.invalid-name', 'Relation 名称不能为空')
    if (this.byName.has(relation.name))
      throw codedError('relation.duplicate-name', `Relation 已存在：${relation.name}`)
    this.byName.set(relation.name, relation)
  }

  get(name: string): Relation | undefined {
    return this.byName.get(name)
  }

  require(name: string): Relation {
    const relation = this.byName.get(name)
    if (!relation) throw codedError('relation.unknown', `未知 Relation：${name}`)
    return relation
  }

  list(): Relation[] {
    return [...this.byName.values()]
  }

  get size(): number {
    return this.byName.size
  }

  clear(): void {
    this.byName.clear()
  }
}

export function relationColumn(
  relation: Relation,
  identifier: string,
): RelationColumn {
  const column = findRelationColumn(relation, identifier)
  if (!column)
    throw codedError(
      'relation.unknown-column',
      `Relation ${relation.name} 中找不到唯一列：${identifier}`,
    )
  return column
}

/** 展开某列所有行到数组（测试/JSON 输出用；大表应保持列式/Arrow）。 */
export function relationColumnValues(
  relation: Relation,
  identifier: string,
): Array<number | bigint | boolean | string | null> {
  const column = relationColumn(relation, identifier)
  const values: Array<number | bigint | boolean | string | null> = []
  for (const batch of relation.batches) {
    const decoded = batch.columns[column.ordinal]
    if (!decoded) continue
    if (isOwnedRawUtf8Column(decoded))
      throw codedError(
        'relation.owned-raw-unsupported',
        `Relation ${relation.name} 列 ${identifier} 是 Owned Raw Utf8 存储；禁止在 JS 侧按需物化/展开，请通过 DuckDB/Arrow 消费`,
      )
    for (let row = 0; row < decoded.rowCount; row += 1) {
      if (columnIsNull(decoded, row)) values.push(null)
      else if (decoded.type === 'float64') values.push(decoded.values[row]!)
      else if (decoded.type === 'int64') values.push(decoded.values[row]!)
      else if (decoded.type === 'bool') values.push(decoded.values[row] === 1)
      else if (decoded.type === 'utf8') {
        if (decoded.utf8Materialized === false)
          throw codedError(
            'relation.raw-utf8-unsupported',
            'Relation 不支持未物化 Utf8 列；请使用默认 materialize 模式或 raw-aware 消耗路径',
          )
        values.push(decoded.values[row] ?? null)
      }
      else if (decoded.type === 'mixed') {
        const value = decoded.values[row]
        values.push(
          typeof value === 'bigint' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string'
            ? value
            : null,
        )
      } else values.push(null)
    }
  }
  return values
}
