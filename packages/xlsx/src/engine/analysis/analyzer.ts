// ─── Analysis 内部编排：export → schema → Relation → Cache → DuckDB ──────
//
// 尚未接入插件命令面；供上层 schema/profile/aggregate 命令与测试使用。
// 所有分析都遵守：源文件只读、缓存派生、DuckDB 临时计算、结果带覆盖度/血缘。

import type { EngineTransport } from '../transport'
import { limits } from '../limits'
import {
  AnalysisCache,
  ANALYSIS_CACHE_VERSIONS,
  relationPlanCacheKey,
  structureCacheKey,
} from './cache'
import type { DuckDbEngine } from './duckdb'
import { QueryService } from './query-service'
import { buildUnifiedResult } from './result-processor'
import {
  buildQueryQuality,
  relationSemanticWarnings,
  type QueryQuality,
} from './query-quality'
import { parseSql, validateSqlAst } from './sql-ast'
import {
  analyzeSqlDependencies,
  dependencyMapOf,
  type SqlDependencyAnalysis,
} from './sql-dependencies'
import type { UnifiedDependencies } from './result-processor'
import {
  validateQuerySemantics,
  type SemanticValidationResult,
} from './semantic-validator'
import { CommandError } from '../errors'
import {
  beginExportRelation,
  collectExportRelation,
  collectExportRelationWithFrames,
  iterateExportRelationFrames,
  releaseExportRelation,
  type ExportRelationDescriptor,
  type ExportRelationRange,
} from './export-relation'
import {
  buildRelation,
  findRelationColumn,
  RelationSet,
  type Relation,
  type RelationBatch,
  type RelationColumnBuffer,
  type RelationColumnOverride,
  type RelationInputBatch,
  type RelationStorageMode,
} from './relation'
import {
  adjustPendingOwnedRawBytes,
  buildOwnedRawUtf8Column,
  DEFAULT_OWNED_RAW_MAX_BYTES_PER_RELATION,
} from './owned-raw-utf8'
import type { Xrb1RawFrameLease } from './raw-frame'
import {
  detectSchema,
  exportColumnTypeForSchema,
  type DetectedSchema,
  type SchemaOverrides,
} from './schema'
import {
  compileAnalysisSpec,
  type AnalysisSpec,
  type CompileOptions,
  type CompiledSql,
} from './sql-compiler'
import {
  decodeXrb1Frame,
  Xrb1SideKind,
  type Xrb1ColumnarBatch,
  type Xrb1ColumnBuffer,
  type Xrb1SchemaColumn,
} from './xrb1'
import {
  RegistrationPayloadBuilder,
  releaseRegistrationPayloads,
  type MaterializedRelationHandle,
  type RelationRegistrationPayload,
} from './registration-payload'
import { formatAddress } from '@genoffice/xlsx-gateway/domain/cell-address'
import { cellLocator } from '../../shared/search-location'

export type {
  MaterializedRelationHandle,
  RelationRegistrationPayload,
} from './registration-payload'

export interface AnalysisSource {
  ref: string
  contentHash?: string
  sessionId: string
  sheetId: string
  sheetName: string
  range: ExportRelationRange
  styleNumberFormats?: ReadonlyArray<string | undefined>
}

export interface AnalysisCoverage {
  kind: 'exact' | 'sampled' | 'partial'
  scannedRows?: number
  totalRows?: number
  complete: boolean
}

export interface AnalysisEnvelope<T> {
  what: 'schema' | 'profile' | 'aggregate' | 'inspect' | 'query' | 'diagnose'
  text: string
  data: T
  warnings: string[]
  coverage: AnalysisCoverage
  lineage?: unknown
  truncated?: boolean
  elapsedMs?: number
  cached?: boolean
}

function rangeKey(range: ExportRelationRange): string {
  return `${range.startRow}:${range.endRow}:${range.startColumn}:${range.endColumn}`
}

function stableKeyValue(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableKeyValue).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableKeyValue(record[key])}`)
    .join(',')}}`
}

function structureKey(
  source: AnalysisSource,
  overrides: SchemaOverrides | undefined,
  previewRows: number,
): string {
  const content = source.contentHash ?? source.ref
  return structureCacheKey(
    `${content}|${source.sheetId}|${rangeKey(source.range)}|preview=${previewRows}|overrides=${stableKeyValue(overrides)}`,
    ANALYSIS_CACHE_VERSIONS.structure,
  )
}

async function exportAll(
  engine: EngineTransport,
  request: Parameters<typeof beginExportRelation>[1],
  captureFrames = false,
): Promise<{
  descriptor: ExportRelationDescriptor
  batches: Xrb1ColumnarBatch[]
  frames: Uint8Array[]
  release: Record<string, unknown>
}> {
  const descriptor = await beginExportRelation(engine, request)
  let batches: Xrb1ColumnarBatch[]
  let frames: Uint8Array[] = []
  let release: Record<string, unknown>
  try {
    if (captureFrames) {
      const collected = await collectExportRelationWithFrames(engine, descriptor)
      batches = collected.batches
      frames = collected.frames
    } else {
      batches = await collectExportRelation(engine, descriptor)
    }
  } finally {
    release = await releaseExportRelation(engine, descriptor.exportId).catch(() => ({}))
  }
  return { descriptor, batches, frames, release }
}

export interface DetectAnalysisSchemaOptions {
  engine: EngineTransport
  source: AnalysisSource
  overrides?: SchemaOverrides
  previewRows?: number
  cache?: AnalysisCache
  batchRows?: number
  maxBytes?: number
}

/** 导出预览批次 → 识别 schema（L1 缓存落盘；命中则跳过预览导出）。 */
export async function detectAnalysisSchema(
  options: DetectAnalysisSchemaOptions,
): Promise<{ schema: DetectedSchema; cached: boolean }> {
  const { engine, source, cache } = options
  const previewRows = Math.max(1, Math.floor(options.previewRows ?? 100))
  const cacheKey = structureKey(source, options.overrides, previewRows)
  if (cache) {
    const cached = await cache.getJson<DetectedSchema>(cacheKey)
    if (
      cached &&
      cached.schemaVersion === 1 &&
      Array.isArray(cached.regionModels) &&
      cached.sheetId === source.sheetId &&
      cached.range.startRow === source.range.startRow &&
      cached.range.endRow === source.range.endRow
    ) {
      return { schema: cached, cached: true }
    }
  }
  const previewRange: ExportRelationRange = {
    ...source.range,
    endRow: Math.min(source.range.endRow, source.range.startRow + previewRows - 1),
  }
  const { descriptor, batches } = await exportAll(engine, {
    sessionId: source.sessionId,
    sheetId: source.sheetId,
    range: previewRange,
    options: {
      includeFormula: false,
      includeCachedValue: true,
      preserveErrors: true,
      includeStyleIndex: true,
      dateSystem: 'auto',
    },
    batchRows: options.batchRows ?? Math.min(previewRows, 2048),
    maxBytes: options.maxBytes ?? 4 * 1024 * 1024,
  })
  const schema = detectSchema({
    descriptor,
    batches,
    styleNumberFormats: source.styleNumberFormats,
    overrides: options.overrides,
  })
  // 预览窗口会截断大表：若主区域为 flat 且延伸到预览末尾，把区域范围扩回完整 source.range，
  // 确保后续 materializeRelation 导出完整数据（而不是只导出前 100 行）。
  if (previewRange.endRow < source.range.endRow) {
    const primaryModel = schema.regionModels.find(
      (model) => model.id === schema.primaryRegionId,
    )
    if (
      primaryModel &&
      primaryModel.kind === 'flat' &&
      primaryModel.range.endRow === previewRange.endRow
    ) {
      const fullRange: ExportRelationRange = {
        ...primaryModel.range,
        endRow: source.range.endRow,
      }
      const canonicalRange = (() => {
        const first = formatAddress(fullRange.startRow, fullRange.startColumn)
        const last = formatAddress(fullRange.endRow, fullRange.endColumn)
        return first === last ? first : `${first}:${last}`
      })()
      const oldId = primaryModel.id
      const newId = `${source.sheetName}!${canonicalRange}`
      primaryModel.id = newId
      primaryModel.range = fullRange
      primaryModel.views = primaryModel.views.map((view) => ({
        ...view,
        sourceRanges: [canonicalRange],
      }))
      schema.primaryRegionId = newId
      schema.range = fullRange
      const publicRegion = schema.regions.find((region) => region.id === oldId)
      if (publicRegion) {
        publicRegion.id = newId
        publicRegion.range = canonicalRange
        publicRegion.views = primaryModel.views
        const excludedSet = new Set(primaryModel.excludedRows)
        let firstData = -1
        let lastData = -1
        let count = 0
        for (let row = fullRange.startRow; row <= fullRange.endRow; row += 1) {
          if (excludedSet.has(row)) continue
          count += 1
          if (firstData < 0) firstData = row
          lastData = row
        }
        if (firstData >= 0) {
          const first = formatAddress(firstData, fullRange.startColumn)
          const last = formatAddress(lastData, fullRange.endColumn)
          publicRegion.dataRange = first === last ? first : `${first}:${last}`
          publicRegion.dataRowCount = count
        }
      }
    }
  }
  const previewQuality: NonNullable<DetectedSchema['preview']>['quality'] = {}
  for (const column of schema.columns) {
    previewQuality[column.id] = {
      typeMismatchCount: 0,
      errorCount: 0,
      formulaCount: 0,
      cachedFormulaExported: 0,
    }
  }
  const excluded = new Set(schema.excludedRows)
  let previewRowCount = 0
  let rowBase = 0
  for (const batch of batches) {
    previewRowCount += batch.rowCount
    for (const record of batch.sideRecords) {
      const absoluteRow = descriptor.range.startRow + rowBase + record.rowOffset
      if (excluded.has(absoluteRow)) continue
      const descriptorColumn = descriptor.columns[record.columnOrdinal]
      if (!descriptorColumn) continue
      const id = `c${descriptorColumn.sourceColumn}`
      const stats = previewQuality[id]
      if (!stats) continue
      if (record.kind === Xrb1SideKind.TypeMismatch) stats.typeMismatchCount += 1
      else if (record.kind === Xrb1SideKind.Error) stats.errorCount += 1
      else if (record.kind === Xrb1SideKind.Formula) {
        stats.formulaCount += 1
        if ((record.flags & 2) !== 0) stats.cachedFormulaExported += 1
      }
    }
    rowBase += batch.rowCount
  }
  schema.preview = {
    rows: previewRowCount,
    complete: previewRange.endRow >= source.range.endRow,
    quality: previewQuality,
  }
  if (cache) await cache.putJson(cacheKey, schema)
  return { schema, cached: false }
}

export interface MaterializeRelationOptions {
  engine: EngineTransport
  source: AnalysisSource
  schema: DetectedSchema
  relationName: string
  relationId?: string
  /** 显式纳入汇总行（表头仍排除）；默认排除 summaryRows */
  includeSummaryRows?: boolean
  /** L2 落盘缓存（按 contentHash + relation plan 复用原始 XRB1 帧） */
  cache?: AnalysisCache
  /** 只导出这些源列（sourceColumn）；缺省导出 schema 全部列 */
  selectSourceColumns?: readonly number[]
  batchRows?: number
  maxBytes?: number
  /** B3：fresh export 时同时捕获临时 Registration Payload（不进入 Relation/LRU） */
  rawRegistrationPayload?: boolean
  /** 与 service schemaFingerprint 对齐的指纹（用于 payload 归属校验） */
  registrationFingerprint?: string
  /** C2-B opt-in：'owned-raw-utf8' 将 Utf8 列替换为 batch-level OwnedRawUtf8Column；默认 materialized */
  relationStorageMode?: RelationStorageMode
  /** C2-B PoC：单 Relation Owned 字节预算（默认 256 MiB；超限回退 materialized + warning） */
  ownedRawMaxBytesPerRelation?: number
}

const RELATION_CACHE_MAGIC = [0x58, 0x52, 0x4c, 0x32] // XRL2

interface CachedRelationDescriptor {
  sheetId: string
  sheetName: string
  range: ExportRelationRange
  date1904: boolean
  totalRows: number
  maxBytes: number
  columns: Xrb1SchemaColumn[]
}

interface CachedRelationPayload {
  descriptor: CachedRelationDescriptor
  frames: Uint8Array[]
}

function relationPlanKeyFor(
  source: AnalysisSource,
  schema: DetectedSchema,
  includeSummaryRows: boolean,
  includeStyleIndex: boolean,
  selectedSourceColumns?: readonly number[],
): string {
  const plan = stableKeyValue({
    sheetId: source.sheetId,
    sourceRange: source.range,
    range: schema.range,
    columns: schema.columns
      .slice()
      .sort((a, b) => a.sourceColumn - b.sourceColumn)
      .map((column) => ({
        id: column.id,
        sourceColumn: column.sourceColumn,
        name: column.name,
        type: column.type,
        role: column.role,
        unit: column.unit,
      })),
    headerRows: schema.headerRows,
    summaryRows: schema.summaryRows,
    excludedRows: includeSummaryRows ? schema.headerRows : schema.excludedRows,
    includeSummaryRows: includeSummaryRows === true,
    includeStyleIndex,
    ...(selectedSourceColumns ? { selectedColumns: selectedSourceColumns } : {}),
  })
  return relationPlanCacheKey(
    source.contentHash ?? source.ref,
    plan,
    ANALYSIS_CACHE_VERSIONS.relation,
  )
}

function cachedRelationHeaderBytes(
  descriptor: ExportRelationDescriptor,
  frameCount: number,
): Uint8Array {
  const header = {
    v: 1,
    descriptor: {
      sheetId: descriptor.sheetId,
      sheetName: descriptor.sheetName,
      range: descriptor.range,
      date1904: descriptor.date1904,
      totalRows: descriptor.totalRows,
      maxBytes: Math.max(1, descriptor.maxBytes),
      columns: descriptor.columns,
    },
    frameCount,
  }
  const headerBytes = new TextEncoder().encode(JSON.stringify(header))
  const out = new Uint8Array(12 + headerBytes.byteLength)
  const view = new DataView(out.buffer)
  out.set(RELATION_CACHE_MAGIC, 0)
  view.setUint32(4, 1, true)
  view.setUint32(8, headerBytes.byteLength, true)
  out.set(headerBytes, 12)
  return out
}

function decodeCachedRelation(bytes: Uint8Array): CachedRelationPayload | null {
  if (bytes.byteLength < 12) return null
  for (let index = 0; index < 4; index += 1) {
    if (bytes[index] !== RELATION_CACHE_MAGIC[index]) return null
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(4, true) !== 1) return null
  const headerLength = view.getUint32(8, true)
  if (headerLength <= 0 || 12 + headerLength > bytes.byteLength) return null
  let header: unknown
  try {
    header = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + headerLength)))
  } catch {
    return null
  }
  if (!header || typeof header !== 'object' || Array.isArray(header)) return null
  const record = header as Record<string, unknown>
  if (record['v'] !== 1) return null
  const descriptorRaw = record['descriptor']
  if (!descriptorRaw || typeof descriptorRaw !== 'object' || Array.isArray(descriptorRaw))
    return null
  const descriptor = descriptorRaw as Record<string, unknown>
  if (typeof descriptor['sheetId'] !== 'string' || typeof descriptor['sheetName'] !== 'string')
    return null
  const range = descriptor['range'] as Record<string, unknown> | undefined
  if (
    !range ||
    !['startRow', 'endRow', 'startColumn', 'endColumn'].every(
      (key) => Number.isInteger(range[key]) && Number(range[key]) >= 0,
    )
  )
    return null
  if (typeof descriptor['date1904'] !== 'boolean') return null
  const totalRows = Number(descriptor['totalRows'])
  if (!Number.isInteger(totalRows) || totalRows < 0) return null
  const maxBytes = Number(descriptor['maxBytes'])
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) return null
  if (!Array.isArray(descriptor['columns'])) return null
  const frameCount = Number(record['frameCount'])
  const streaming = frameCount === 0
  if (!streaming && (!Number.isInteger(frameCount) || frameCount <= 0 || frameCount > 1_000_000))
    return null
  const frames: Uint8Array[] = []
  let offset = 12 + headerLength
  if (streaming) {
    while (offset < bytes.byteLength) {
      if (offset + 4 > bytes.byteLength) return null
      const length = view.getUint32(offset, true)
      offset += 4
      if (length <= 0 || offset + length > bytes.byteLength) return null
      frames.push(bytes.subarray(offset, offset + length))
      offset += length
    }
    if (frames.length === 0) return null
  } else {
    for (let index = 0; index < frameCount; index += 1) {
      if (offset + 4 > bytes.byteLength) return null
      const length = view.getUint32(offset, true)
      offset += 4
      if (length <= 0 || offset + length > bytes.byteLength) return null
      frames.push(bytes.subarray(offset, offset + length))
      offset += length
    }
    if (offset !== bytes.byteLength) return null
  }
  return {
    descriptor: {
      sheetId: descriptor['sheetId'],
      sheetName: descriptor['sheetName'],
      range: {
        startRow: Number(range['startRow']),
        endRow: Number(range['endRow']),
        startColumn: Number(range['startColumn']),
        endColumn: Number(range['endColumn']),
      },
      date1904: descriptor['date1904'],
      totalRows,
      maxBytes,
      columns: descriptor['columns'] as Xrb1SchemaColumn[],
    },
    frames,
  }
}

function decodeCachedRelationBatches(
  payload: CachedRelationPayload,
): Xrb1ColumnarBatch[] | null {
  const batches: Xrb1ColumnarBatch[] = []
  let expectedSequence = 0
  let expectedOffset = 0
  try {
    for (const frame of payload.frames) {
      const batch = decodeXrb1Frame(frame, {
        descriptor: { columns: payload.descriptor.columns },
        rangeStartRow: payload.descriptor.range.startRow,
        maxBytes: Math.max(payload.descriptor.maxBytes, frame.byteLength),
      })
      if (batch.sequence !== expectedSequence || batch.rowOffset !== expectedOffset) return null
      expectedSequence += 1
      expectedOffset += batch.rowCount
      batches.push(batch)
    }
  } catch {
    return null
  }
  const last = batches[batches.length - 1]
  if (!last || !last.done) return null
  if (last.status === 'ok' && expectedOffset !== payload.descriptor.totalRows) return null
  return batches
}

function analyzerCodedError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  return error
}

const ownedFallbackUtf8Decoder = new TextDecoder('utf-8', { fatal: true })

function attachOwnedDiagnostics(
  relation: Relation,
  storageMode: RelationStorageMode,
  ownedRawBytes: number,
  fallbackReason?: string,
): Relation {
  const warnings = fallbackReason
    ? [...new Set([...relation.warnings, `relation.owned-raw-fallback:${fallbackReason}`])]
    : relation.warnings
  return {
    ...relation,
    storageMode,
    ownedRawBytes,
    ...(fallbackReason ? { ownedRawFallbackReason: fallbackReason } : {}),
    warnings,
  }
}

/** 把单帧 raw skip 解码结果转换为 Owned Relation 批次（Utf8 列 = OwnedRawUtf8Column；不保留 raw/owner/lease）。 */
function convertRawBatchToOwned(batch: Xrb1ColumnarBatch): {
  batch: RelationBatch
  memoryBytes: number
} {
  if (batch.status !== 'ok') {
    const { rawUtf8: _rawUtf8, rawFrameOwner: _rawFrameOwner, ...rest } = batch
    return { batch: { ...rest, columns: [] }, memoryBytes: 0 }
  }
  const columns: RelationColumnBuffer[] = []
  let memoryBytes = 0
  for (const column of batch.columns) {
    if (column.type === 'utf8') {
      if (column.utf8Materialized !== false || !column.raw)
        throw analyzerCodedError(
          'relation.owned-raw-unsupported',
          `Owned Raw 路径要求 Utf8 列以 raw skip 解码（列 ${column.ordinal} 不是 raw 列）`,
        )
      const owned = buildOwnedRawUtf8Column(column.raw)
      memoryBytes += owned.memoryBytes
      columns.push(owned)
    } else {
      columns.push(column)
    }
  }
  const { rawUtf8: _rawUtf8, rawFrameOwner: _rawFrameOwner, ...rest } = batch
  return { batch: { ...rest, columns }, memoryBytes }
}

/** 预算超限回退：从仍有效的 raw inputs 物化 JS String 批次（不持有 raw owner/lease/frame 引用）。 */
function materializeRawBatchFromRawInput(batch: Xrb1ColumnarBatch): Xrb1ColumnarBatch {
  if (batch.status !== 'ok') {
    const { rawUtf8: _rawUtf8, rawFrameOwner: _rawFrameOwner, ...rest } = batch
    return rest
  }
  const columns: Xrb1ColumnBuffer[] = []
  for (const column of batch.columns) {
    if (column.type === 'utf8' && column.utf8Materialized === false) {
      const raw = column.raw
      if (!raw || raw.lease.active !== true)
        throw analyzerCodedError(
          'owned-raw-utf8.lease-released',
          `回退 materialized 时 raw view lease 已释放（列 ${column.ordinal}）`,
        )
      const values = new Array<string | null>(column.rowCount)
      for (let row = 0; row < column.rowCount; row += 1) {
        if (
          column.validity &&
          ((column.validity[row >> 3]! >> (row & 7)) & 1) === 0
        ) {
          values[row] = null
          continue
        }
        const start = raw.offsets[row]!
        const end = raw.offsets[row + 1]!
        if (start > end || end > raw.data.byteLength)
          throw analyzerCodedError(
            'owned-raw-utf8.invalid-source',
            `回退 materialized 时 raw offsets 越界（列 ${column.ordinal} 行 ${row}）`,
          )
        try {
          values[row] = ownedFallbackUtf8Decoder.decode(raw.data.subarray(start, end))
        } catch {
          throw analyzerCodedError(
            'xrb1.invalid-utf8',
            `回退 materialized 时 Utf8 列 ${column.ordinal} 第 ${row} 行非法`,
          )
        }
      }
      columns.push({
        ordinal: column.ordinal,
        type: 'utf8',
        rowCount: column.rowCount,
        hasNulls: column.hasNulls,
        values,
        validity: column.validity ? column.validity.slice() : null,
        utf8Materialized: true,
      })
    } else {
      columns.push(column)
    }
  }
  const { rawUtf8: _rawUtf8, rawFrameOwner: _rawFrameOwner, ...rest } = batch
  return { ...rest, columns }
}

/** 按 schema 严格类型导出完整范围 → Relation（含 excludedRows/provenance/lineage）。 */
export async function materializeRelation(
  options: MaterializeRelationOptions & { rawRegistrationPayload: true },
): Promise<MaterializedRelationHandle>
export async function materializeRelation(
  options: MaterializeRelationOptions,
): Promise<Relation>
export async function materializeRelation(
  options: MaterializeRelationOptions,
): Promise<Relation | MaterializedRelationHandle> {
  const { engine, source, schema } = options
  const requestedStorageMode: RelationStorageMode =
    options.relationStorageMode ?? 'materialized'
  if (requestedStorageMode !== 'materialized' && requestedStorageMode !== 'owned-raw-utf8')
    throw analyzerCodedError(
      'relation.invalid-storage-mode',
      `relationStorageMode 非法：${String(requestedStorageMode)}`,
    )
  const ownedRequested = requestedStorageMode === 'owned-raw-utf8'
  if (ownedRequested && options.rawRegistrationPayload === true)
    throw analyzerCodedError(
      'relation.owned-raw-payload-conflict',
      'owned-raw-utf8 模式不创建 B3 Registration Payload，不能同时设置 rawRegistrationPayload:true',
    )
  const ownedMaxBytes =
    options.ownedRawMaxBytesPerRelation ?? DEFAULT_OWNED_RAW_MAX_BYTES_PER_RELATION
  if (!Number.isSafeInteger(ownedMaxBytes) || ownedMaxBytes <= 0)
    throw analyzerCodedError(
      'relation.invalid-options',
      `ownedRawMaxBytesPerRelation 必须是正安全整数：${String(ownedMaxBytes)}`,
    )
  const rawRegistrationPayload = options.rawRegistrationPayload === true
  const registrationFingerprint =
    options.registrationFingerprint ??
    `${options.relationName}|${source.contentHash ?? source.ref}|${source.sheetId}|${rangeKey(schema.range)}`
  const payloadBuilder = rawRegistrationPayload
    ? new RegistrationPayloadBuilder(options.relationName, registrationFingerprint)
    : null
  const includeSummaryRows = options.includeSummaryRows === true
  const requestedColumns = options.selectSourceColumns
    ? new Set(options.selectSourceColumns)
    : null
  let selectedSchemaColumns = requestedColumns
    ? schema.columns.filter((column) => requestedColumns.has(column.sourceColumn))
    : schema.columns
  if (selectedSchemaColumns.length === 0) selectedSchemaColumns = schema.columns
  const selectedSourceColumns =
    requestedColumns && selectedSchemaColumns.length < schema.columns.length
      ? selectedSchemaColumns.map((column) => column.sourceColumn).sort((a, b) => a - b)
      : undefined
  const orderedSchemaColumns = selectedSchemaColumns
    .slice()
    .sort((a, b) => a.sourceColumn - b.sourceColumn)
  const columns = orderedSchemaColumns.map((column) => column.sourceColumn)
  const columnTypes = orderedSchemaColumns.map((column) => ({
    column: column.sourceColumn,
    type: exportColumnTypeForSchema(column.type),
  }))
  const includeStyleIndex = orderedSchemaColumns.some((column) => column.role === 'time')
  const overrides: Record<string, RelationColumnOverride> = {}
  const columnNames: Record<string, string> = {}
  for (const column of orderedSchemaColumns) {
    columnNames[column.id] = column.name
    overrides[column.id] = {
      name: column.name,
      role: column.role,
      type: column.type,
      aggregatable: column.aggregatable,
      ...(column.unit ? { unit: column.unit } : {}),
      ...(column.unitUnknown ? { unitUnknown: true } : {}),
    }
  }
  const excludedRows = includeSummaryRows ? schema.headerRows : schema.excludedRows
  const limitsNow = limits()
  const anomalyBudget = {
    maxItems: limitsNow.analysisAnomalyIndexMaxItems,
    maxBytes: limitsNow.analysisAnomalyIndexMaxBytes,
    rawValueMaxChars: limitsNow.analysisAnomalyRawValueMaxChars,
  }
  const build = (
    descriptorInput: {
      sheetId: string
      sheetName: string
      range: ExportRelationRange
      date1904: boolean
      columns: readonly Xrb1SchemaColumn[]
      totalRows: number
    },
    batches: readonly RelationInputBatch[],
  ): Relation =>
    buildRelation({
      id: options.relationId ?? options.relationName,
      name: options.relationName,
      ref: source.ref,
      ...(source.contentHash ? { contentHash: source.contentHash } : {}),
      descriptor: descriptorInput,
      batches,
      columnNames,
      ...(source.styleNumberFormats ? { styleNumberFormats: source.styleNumberFormats } : {}),
      overrides,
      excludedRows,
      warnings: schema.warnings,
      anomalyBudget,
    })

  const cache = options.cache
  const cacheKey = cache
    ? relationPlanKeyFor(
        source,
        schema,
        includeSummaryRows,
        includeStyleIndex,
        selectedSourceColumns,
      )
    : null
  if (cache && cacheKey) {
    try {
      const bytes = await cache.getBytes(cacheKey)
      if (bytes) {
        const payload = decodeCachedRelation(bytes)
        if (
          payload &&
          payload.descriptor.sheetId === source.sheetId &&
          payload.descriptor.sheetName === schema.sheetName &&
          rangeKey(payload.descriptor.range) === rangeKey(schema.range)
        ) {
          const batches = decodeCachedRelationBatches(payload)
          if (batches) {
            const cachedRelation = build(
              {
                sheetId: payload.descriptor.sheetId,
                sheetName: payload.descriptor.sheetName,
                range: payload.descriptor.range,
                date1904: payload.descriptor.date1904,
                columns: payload.descriptor.columns,
                totalRows: payload.descriptor.totalRows,
              },
              batches,
            )
            // C2 第一阶段：L2 命中保持 materialized fallback（不做 owned reconstruction）。
            if (ownedRequested)
              return attachOwnedDiagnostics(cachedRelation, 'materialized', 0, 'l2-cache-hit')
            // B0/B3 决策：L2 缓存命中第一版不使用 raw payload（回退 JS String/Arrow Builder）。
            return rawRegistrationPayload ? { relation: cachedRelation } : cachedRelation
          }
        }
        await cache.delete(cacheKey).catch(() => undefined)
      }
    } catch {
      await cache.delete(cacheKey).catch(() => undefined)
    }
  }

  const request = {
    sessionId: source.sessionId,
    sheetId: source.sheetId,
    range: schema.range,
    columns,
    columnTypes,
    options: {
      includeFormula: false,
      includeCachedValue: true,
      preserveErrors: true,
      includeStyleIndex,
      dateSystem: 'auto' as const,
    },
    batchRows: options.batchRows ?? 2048,
    maxBytes: options.maxBytes ?? 4 * 1024 * 1024,
  }
  const rangeRows = schema.range.endRow - schema.range.startRow + 1
  const estimatedCacheBytes = rangeRows * columns.length * 9 + 256 * 1024
  const canWriteCache = Boolean(
    cache && cacheKey && estimatedCacheBytes <= cache.maxBytes,
  )
  const descriptor = await beginExportRelation(engine, request)
  const batches: Xrb1ColumnarBatch[] = []
  let writer: Awaited<ReturnType<AnalysisCache['openWriter']>> | null = null
  let cacheBytes = 0
  let cacheAborted = false
  let released = false
  let frameCount = 0

  // C2-B Owned Relation 事务状态：全部 batch 构建成功前不提交；raw inputs 在
  // 提交或 fallback 完成前保持 lease 活跃，提交/回退/失败后统一释放。
  const ownedBatches: RelationBatch[] = []
  const rawInputs: Xrb1ColumnarBatch[] = []
  const rawLeases = new Set<Xrb1RawFrameLease>()
  let ownedPendingBytes = 0
  let pendingDelta = 0
  let ownedFallbackReason: string | undefined
  let rawInputsReleased = false
  const captureRawInput = (batch: Xrb1ColumnarBatch): void => {
    rawInputs.push(batch)
    if (batch.rawUtf8) {
      for (const view of batch.rawUtf8.values()) rawLeases.add(view.lease)
    }
    for (const column of batch.columns) {
      if (column.type === 'utf8' && column.utf8Materialized === false && column.raw)
        rawLeases.add(column.raw.lease)
    }
  }
  const releaseRawInputs = (): void => {
    if (rawInputsReleased) return
    rawInputsReleased = true
    for (const lease of rawLeases) lease.release()
    rawLeases.clear()
    rawInputs.length = 0
  }
  const finishPendingOwnedBytes = (): void => {
    if (pendingDelta > 0) {
      adjustPendingOwnedRawBytes(-pendingDelta)
      pendingDelta = 0
    }
  }
  try {
    if (cache && cacheKey && canWriteCache) {
      try {
        writer = await cache.openWriter(cacheKey)
        const headerBytes = cachedRelationHeaderBytes(descriptor, 0)
        await writer.write(headerBytes)
        cacheBytes = headerBytes.byteLength
      } catch {
        if (writer) await writer.abort().catch(() => undefined)
        writer = null
        cacheAborted = true
      }
    }
    const decodeOptions = ownedRequested
      ? { rawUtf8: true as const, utf8Materialization: 'skip' as const }
      : rawRegistrationPayload
        ? { rawUtf8: true as const, utf8Materialization: 'materialize' as const }
        : undefined
    for await (const item of iterateExportRelationFrames(
      engine,
      descriptor,
      decodeOptions ? { decodeOptions } : {},
    )) {
      if (ownedRequested) {
        captureRawInput(item.batch)
        if (!ownedFallbackReason) {
          const converted = convertRawBatchToOwned(item.batch)
          if (converted.memoryBytes > 0) {
            adjustPendingOwnedRawBytes(converted.memoryBytes)
            pendingDelta += converted.memoryBytes
            ownedPendingBytes += converted.memoryBytes
          }
          if (ownedPendingBytes > ownedMaxBytes) {
            // 预算超限：整 Relation 回退 materialized；partial owned 引用丢弃，等待 GC。
            ownedFallbackReason = 'budget'
            ownedBatches.length = 0
          } else {
            ownedBatches.push(converted.batch)
          }
        }
      } else {
        const relationBatch = payloadBuilder ? payloadBuilder.captureBatch(item.batch) : item.batch
        batches.push(relationBatch)
      }
      frameCount += 1
      if (writer && cache && !cacheAborted) {
        const needed = 4 + item.frame.byteLength
        if (cacheBytes + needed > cache.maxBytes) {
          cacheAborted = true
          await writer.abort().catch(() => undefined)
          writer = null
          continue
        }
        try {
          const lengthBytes = new Uint8Array(4)
          new DataView(lengthBytes.buffer).setUint32(0, item.frame.byteLength, true)
          await writer.write(lengthBytes)
          await writer.write(item.frame)
          cacheBytes += needed
        } catch {
          cacheAborted = true
          await writer.abort().catch(() => undefined)
          writer = null
        }
      }
    }
  } catch (error) {
    payloadBuilder?.release()
    if (ownedRequested) releaseRawInputs()
    finishPendingOwnedBytes()
    if (writer) await writer.abort().catch(() => undefined)
    if (!released) {
      await releaseExportRelation(engine, descriptor.exportId).catch(() => ({}))
      released = true
    }
    throw error
  }
  if (!released) {
    await releaseExportRelation(engine, descriptor.exportId).catch(() => ({}))
    released = true
  }
  let relation: Relation
  try {
    if (ownedRequested) {
      if (ownedFallbackReason) {
        const materializedBatches = rawInputs.map(materializeRawBatchFromRawInput)
        ownedBatches.length = 0
        const fallbackRelation = build(
          {
            sheetId: descriptor.sheetId,
            sheetName: descriptor.sheetName,
            range: descriptor.range,
            date1904: descriptor.date1904,
            columns: descriptor.columns,
            totalRows: descriptor.totalRows,
          },
          materializedBatches,
        )
        relation = attachOwnedDiagnostics(
          fallbackRelation,
          'materialized',
          0,
          ownedFallbackReason,
        )
      } else {
        const ownedRelation = build(
          {
            sheetId: descriptor.sheetId,
            sheetName: descriptor.sheetName,
            range: descriptor.range,
            date1904: descriptor.date1904,
            columns: descriptor.columns,
            totalRows: descriptor.totalRows,
          },
          ownedBatches,
        )
        relation = attachOwnedDiagnostics(
          ownedRelation,
          'owned-raw-utf8',
          ownedPendingBytes,
        )
      }
    } else {
      relation = build(
        {
          sheetId: descriptor.sheetId,
          sheetName: descriptor.sheetName,
          range: descriptor.range,
          date1904: descriptor.date1904,
          columns: descriptor.columns,
          totalRows: descriptor.totalRows,
        },
        batches,
      )
    }
  } catch (error) {
    payloadBuilder?.release()
    if (ownedRequested) releaseRawInputs()
    finishPendingOwnedBytes()
    if (writer) await writer.abort().catch(() => undefined)
    throw error
  }
  if (ownedRequested) {
    releaseRawInputs()
    finishPendingOwnedBytes()
  }
  if (writer) {
    if (relation.coverage.complete && frameCount > 0)
      await writer.commit().catch(() => undefined)
    else await writer.abort().catch(() => undefined)
  }
  if (ownedRequested) return relation
  if (rawRegistrationPayload) {
    const registrationPayload = payloadBuilder?.build()
    return registrationPayload ? { relation, registrationPayload } : { relation }
  }
  return relation
}

export async function registerRelations(
  duck: DuckDbEngine,
  relations: Relation | RelationSet | readonly Relation[],
  payloads?: readonly (RelationRegistrationPayload | undefined)[],
): Promise<Array<Awaited<ReturnType<DuckDbEngine['registerRelation']>>>> {
  const list =
    relations instanceof RelationSet
      ? relations.list()
      : Array.isArray(relations)
        ? [...relations]
        : [relations as Relation]
  const results = []
  try {
    for (let index = 0; index < list.length; index += 1) {
      const payload = payloads?.[index]
      results.push(await duck.registerRelation(list[index]!, payload))
      payload?.release()
    }
  } finally {
    releaseRegistrationPayloads(payloads)
  }
  return results
}

function semanticWarnings(relations: readonly Relation[]): string[] {
  return relations.flatMap((relation) => relationSemanticWarnings(relation))
}

export function renderTableText(columns: string[], rows: Record<string, unknown>[]): string {
  const lines = [columns.join('\t')]
  for (const row of rows) {
    lines.push(
      columns
        .map((column) => {
          const value = row[column]
          if (value === null || value === undefined) return ''
          if (typeof value === 'object') return JSON.stringify(value)
          return String(value)
        })
        .join('\t'),
    )
  }
  let text = lines.join('\n')
  if (text.length > 20_000) text = `${text.slice(0, 20_000)}\n…（text 已截断）`
  return text
}

export interface RunAggregateOptions extends CompileOptions {
  timeoutMs?: number
  maxRows?: number
  maxBytes?: number
  /** 统一 Query Service（与 pivot 预检/其他 SQL 共享同一注册表） */
  queryService?: QueryService
  /** 已应用的口径 overrides（语义校验确认记录） */
  appliedOverrides?: readonly string[]
  /** 命令路径强制语义门禁（低层直接调用 runAggregate 默认保留旧执行行为） */
  enforceSemantics?: boolean
}

export interface AggregateData {
  rows: Record<string, unknown>[]
  columns: string[]
  rowCount: number
  totalRows: number
  truncated: boolean
  sql: string
  select: CompiledSql['select']
  spec: AnalysisSpec
  engineVersion: string
  planVersion?: string
  appliedOverrides?: string[]
  nextCursor?: string
  /** pivot 展开元信息（仅 pivot 查询） */
  pivot?: unknown
}

/** 结构化 spec → SQL Compiler → DuckDB 查询 → 带 coverage/lineage 的信封。 */
export async function runAggregate(
  duck: DuckDbEngine,
  relations: RelationSet,
  spec: AnalysisSpec,
  options: RunAggregateOptions = {},
): Promise<AnalysisEnvelope<AggregateData>> {
  const compiled = compileAnalysisSpec(spec, relations, options)
  const queryService = options.queryService ?? new QueryService(duck)
  const result = await queryService.execute(compiled.sql, {
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.maxRows === undefined ? {} : { maxRows: options.maxRows }),
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
  })
  const fromRelation = relations.require(spec.from)
  const warnings = [
    ...new Set([
      ...relations.list().flatMap((relation) => relation.warnings),
      ...semanticWarnings(relations.list()),
      ...result.engineWarnings,
    ]),
  ]
  const relationMetas = relations.list().map((relation) => ({
    name: relation.name,
    columns: relation.columns.map((column) => ({
      id: column.id,
      name: column.name,
    })),
  }))
  let dependencyAnalysis: SqlDependencyAnalysis | null = null
  let dependencyFailure: string | undefined
  try {
    const parsedCompiled = parseSql(compiled.sql)
    validateSqlAst(parsedCompiled)
    dependencyAnalysis = analyzeSqlDependencies(parsedCompiled.ast, relationMetas)
  } catch (error) {
    dependencyFailure = error instanceof Error ? error.message : String(error)
  }
  const referencedRelations = new Set(compiled.referencedRelations)
  if (dependencyAnalysis) {
    for (const name of Object.keys(dependencyAnalysis.byRelation)) referencedRelations.add(name)
  }
  // T3 coverage 口径：coverage.scannedRows/totalRows 为数据源范围行数；
  // effectiveScannedRows/effectiveTotalRows 由 Result Processor 扣除 excludedRows 得出。
  const coverageRelations = relations
    .list()
    .filter((relation) =>
      dependencyAnalysis
        ? referencedRelations.size === 0 || referencedRelations.has(relation.name)
        : relation.name === fromRelation.name,
    )
  const coverageRelationsFinal =
    coverageRelations.length > 0
      ? coverageRelations
      : relations.list().filter((relation) => relation.name === fromRelation.name)
  const coverage = {
    kind: coverageRelationsFinal.some((relation) => relation.coverage.kind !== 'exact')
      ? ('partial' as const)
      : ('exact' as const),
    scannedRows: coverageRelationsFinal.reduce(
      (sum, relation) => sum + relation.coverage.scannedRows,
      0,
    ),
    totalRows: coverageRelationsFinal.reduce(
      (sum, relation) => sum + relation.coverage.totalRows,
      0,
    ),
    complete: coverageRelationsFinal.every((relation) => relation.coverage.complete),
  }
  const excludedRowsCount = coverageRelationsFinal.reduce(
    (sum, relation) => sum + relation.excludedRows.length,
    0,
  )
  const lineage = {
    relations: relations.list().map((relation) => ({
      name: relation.name,
      id: relation.id,
      source: relation.source,
      coverage: relation.coverage,
      excludedRows: relation.excludedRows,
      columns: relation.columns.map((column) => ({
        id: column.id,
        name: column.name,
        role: column.role,
        type: column.type,
        unit: column.unit,
        provenance: column.provenance,
      })),
    })),
    from: spec.from,
    referencedRelations: compiled.referencedRelations,
    sql: compiled.sql,
    select: compiled.select,
    excludedRows: fromRelation.excludedRows,
    spec,
  }
  let dependenciesSection: UnifiedDependencies
  let qualitySection: QueryQuality
  let semanticsSection: SemanticValidationResult
  if (dependencyAnalysis) {
    const semanticResult = validateQuerySemantics({
      dependencies: dependencyAnalysis,
      relations: relations.list(),
      appliedOverrides: options.appliedOverrides ?? [],
    })
    if (options.enforceSemantics === true && semanticResult.blocking) {
      const issue = semanticResult.issues.find((entry) => entry.severity === 'blocking')
      if (issue) throw new CommandError(issue.code, issue.message)
    }
    semanticsSection = semanticResult
    dependenciesSection = {
      status: dependencyAnalysis.status,
      complete: dependencyAnalysis.complete,
      byRelation: dependencyAnalysis.byRelation,
      byRole: dependencyAnalysis.byRole,
      ...(dependencyAnalysis.reasons.length > 0
        ? { reason: dependencyAnalysis.reasons.join('; ') }
        : {}),
    }
    qualitySection = buildQueryQuality(
      relations.list(),
      dependencyMapOf(dependencyAnalysis),
      {
        dependenciesComplete: dependencyAnalysis.complete,
        ...(dependencyAnalysis.reasons.length > 0
          ? { reason: dependencyAnalysis.reasons.join('; ') }
          : {}),
      },
    )
  } else {
    dependenciesSection = {
      status: 'unavailable',
      complete: false,
      reason: `编译 SQL 依赖分析失败：${dependencyFailure ?? 'unknown'}`,
    }
    qualitySection = {
      status: 'unavailable',
      complete: false,
      reason: '依赖分析失败，未计算查询级质量（不伪造空数组/needsDiagnose）',
      affectedWarnings: [],
      unrelatedWarnings: [],
      globalWarnings: [],
      affectedIssues: [],
      unrelatedIssues: [],
      skippedRows: 0,
      skippedCells: 0,
      coercedRows: 0,
      needsDiagnose: false,
    }
    semanticsSection = {
      status: 'unavailable',
      complete: false,
      blocking: false,
      issues: [],
      appliedOverrides: [...(options.appliedOverrides ?? [])],
      confirmations: [],
      warnings: [],
      reason: '编译 SQL 依赖分析失败，语义校验仅保留旧 aggregate 预校验结果',
    }
  }
  const effectiveReferencedRelations = dependencyAnalysis
    ? Object.keys(dependencyAnalysis.byRelation)
    : compiled.referencedRelations
  // T2/T3：query 与 aggregate 共用 Result Processor 统一协议。
  const unified = buildUnifiedResult({
    what: 'aggregate',
    rows: result.rows,
    columns: result.columns,
    rowCount: result.rows.length,
    totalRows: result.totalRows,
    truncated: result.truncated,
    sql: compiled.sql,
    coverage: {
      ...coverage,
      excludedRows: excludedRowsCount,
    },
    execution: {
      engine: 'duckdb',
      engineVersion: result.engineVersion,
      durationMs: result.elapsedMs,
      truncated: result.truncated,
      referencedRelations: effectiveReferencedRelations,
    },
    dependencies: dependenciesSection,
    semantics: semanticsSection,
    quality: qualitySection,
    warnings,
    lineage,
    elapsedMs: result.elapsedMs,
    extras: {
      select: compiled.select,
      spec,
      engineVersion: result.engineVersion,
    },
  })
  const data = {
    ...unified,
    select: compiled.select,
    spec,
    engineVersion: result.engineVersion,
  } as AggregateData & Record<string, unknown>
  return {
    what: 'aggregate',
    text: renderTableText(result.columns, result.rows),
    data,
    warnings,
    coverage,
    lineage,
    truncated: result.truncated,
    elapsedMs: result.elapsedMs,
  }
}

export interface ProfileColumnResult {
  id: string
  name: string
  type: Relation['columns'][number]['type']
  role: Relation['columns'][number]['role']
  rowCount: number
  nonNull: number
  nonEmpty: number
  nullCount: number
  blanks: number
  blankRatio: number
  distinctCount: number
  distinctCapped: boolean
  min: unknown
  max: unknown
  topValues?: Array<{ value: string; count: number }>
  numeric?: { min: number; max: number; sum?: number; mean?: number; sampled: boolean }
  date?: { min: string; max: string }
  formulaCells: number
  errors?: Array<{ address: string; value: string; locator?: string }>
  typeMismatch: number
  provenance: Relation['columns'][number]['provenance']
}

export interface ProfileData {
  relation: string
  rowCount: number
  scannedRows: number
  sampled: boolean
  columns: ProfileColumnResult[]
  planVersion?: string
  appliedOverrides?: string[]
}

export interface RunProfileOptions {
  timeoutMs?: number
  sample?: number | 'auto'
  exact?: boolean
  exactMaxRows?: number
  sampleThreshold?: number
  autoSampleRows?: number
}

const PROFILE_EXACT_MAX_ROWS = 200_000
const PROFILE_AUTO_SAMPLE_THRESHOLD = 50_000
const PROFILE_AUTO_SAMPLE_ROWS = 256

function stratifiedIndices(totalRows: number, sampleSize: number): number[] {
  if (sampleSize >= totalRows) {
    return Array.from({ length: totalRows }, (_, index) => index)
  }
  const indices = new Set<number>()
  if (sampleSize <= 128) {
    for (let index = 0; index < sampleSize; index += 1) {
      const position = Math.round((index * (totalRows - 1)) / Math.max(1, sampleSize - 1))
      indices.add(position)
    }
  } else {
    for (let index = 0; index < 32; index += 1) indices.add(index)
    for (let index = 0; index < 32; index += 1) indices.add(totalRows - 1 - index)
    const remaining = sampleSize - 64
    const start = 32
    const end = Math.max(start, totalRows - 33)
    for (let index = 0; index < remaining; index += 1) {
      const position = Math.round(start + (index * Math.max(0, end - start)) / Math.max(1, remaining - 1))
      indices.add(Math.min(totalRows - 1, Math.max(0, position)))
    }
  }
  return [...indices].filter((index) => index >= 0 && index < totalRows).sort((a, b) => a - b)
}

function excelSerialToIso(serial: number, date1904: boolean): string | null {
  if (!Number.isFinite(serial)) return null
  const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)
  let days = Math.floor(serial)
  if (!date1904 && serial < 60) days += 1
  const date = new Date(base + days * 86_400_000)
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString().slice(0, 10)
}

function profileDataRowCount(relation: Relation): number {
  const start = relation.source.range.startRow
  const end = relation.source.range.endRow
  const excluded = relation.excludedRows.filter((row) => row >= start && row <= end).length
  return Math.max(0, relation.rowCount - excluded)
}

/** 逐列 DuckDB 画像（精确/采样、异常/公式/错误样例 + provenance）。 */
export async function runProfile(
  duck: DuckDbEngine,
  relation: Relation,
  identifiers?: string[],
  options: RunProfileOptions = {},
): Promise<AnalysisEnvelope<ProfileData>> {
  const warnings = [
    ...new Set([...relation.warnings, ...semanticWarnings([relation]), ...duck.warnings]),
  ]
  const selected = identifiers
    ? identifiers.map((identifier) => {
        const column = findRelationColumn(relation, identifier)
        if (!column)
          throw Object.assign(new Error(`找不到列：${identifier}`), {
            code: 'relation.unknown-column',
          })
        return column
      })
    : relation.columns
  const totalDataRows = profileDataRowCount(relation)
  const exactMaxRows = Math.max(1, Math.floor(options.exactMaxRows ?? PROFILE_EXACT_MAX_ROWS))
  const sampleThreshold = Math.max(
    0,
    Math.floor(options.sampleThreshold ?? PROFILE_AUTO_SAMPLE_THRESHOLD),
  )
  const autoSampleRows = Math.max(
    1,
    Math.floor(options.autoSampleRows ?? PROFILE_AUTO_SAMPLE_ROWS),
  )
  if (options.exact === true && totalDataRows > exactMaxRows)
    throw Object.assign(
      new Error(
        `精确画像行数 ${totalDataRows} 超过预算 ${exactMaxRows}；请使用 sample 或缩小 range`,
      ),
      { code: 'command.too-large' },
    )
  let sampleCount: number | null = null
  let sampleRequested = false
  if (options.sample === 'auto') {
    if (totalDataRows > sampleThreshold) {
      sampleCount = Math.min(autoSampleRows, totalDataRows)
      sampleRequested = true
    }
  } else if (typeof options.sample === 'number') {
    if (!Number.isInteger(options.sample) || options.sample <= 0)
      throw Object.assign(new Error(`sample 必须是正整数或 auto：${String(options.sample)}`), {
        code: 'command.invalid',
      })
    if (options.sample < totalDataRows) {
      sampleCount = options.sample
      sampleRequested = true
    }
  }
  const sampled = sampleCount !== null
  const sampleIndices = sampled ? stratifiedIndices(totalDataRows, sampleCount!) : null
  const table = `"${relation.name.replace(/"/g, '""')}"`
  const fromSql =
    sampled && sampleIndices
      ? `(SELECT * FROM (SELECT *, row_number() OVER () - 1 AS "__row_index" FROM ${table}) WHERE "__row_index" IN (${sampleIndices.join(',') || '-1'}))`
      : table
  if (sampled && sampleIndices)
    warnings.push(`profile.sampled:${sampleIndices.length}/${totalDataRows}`)
  const results: ProfileColumnResult[] = []
  const excluded = new Set(relation.excludedRows)
  for (const column of selected) {
    const id = `"${column.id.replace(/"/g, '""')}"`
    const sql =
      `SELECT COUNT(*) AS row_count, COUNT(${id}) AS non_null, ` +
      `COUNT(DISTINCT ${id}) AS distinct_count, MIN(${id}) AS min_value, MAX(${id}) AS max_value, ` +
      `SUM(CASE WHEN ${id} IS NULL OR TRIM(CAST(${id} AS VARCHAR)) = '' THEN 1 ELSE 0 END) AS blank_count, ` +
      `SUM(TRY_CAST(${id} AS DOUBLE)) AS numeric_sum, AVG(TRY_CAST(${id} AS DOUBLE)) AS numeric_mean ` +
      `FROM ${fromSql}`
    try {
      const result = await duck.query(sql, {
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        maxRows: 1,
      })
      const row = result.rows[0] ?? {}
      const scanned = Number(row.row_count ?? 0)
      const nonNull = Number(row.non_null ?? 0)
      const blanks = Number(row.blank_count ?? scanned - nonNull)
      const distinctCount = Number(row.distinct_count ?? 0)
      let topValues: Array<{ value: string; count: number }> | undefined
      if (column.type !== 'number' && column.type !== 'int64' && column.type !== 'boolean') {
        try {
          const top = await duck.query(
            `SELECT CAST(${id} AS VARCHAR) AS value, COUNT(*) AS count FROM ${fromSql} ` +
              `WHERE ${id} IS NOT NULL GROUP BY 1 ORDER BY count DESC, value ASC LIMIT 10`,
            {
              ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
              maxRows: 10,
            },
          )
          topValues = top.rows.map((item) => ({
            value: String(item['value'] ?? ''),
            count: Number(item['count'] ?? 0),
          }))
        } catch {
          /* topValues 可选 */
        }
      }
      let numeric: ProfileColumnResult['numeric']
      if (
        (column.type === 'number' || column.type === 'int64') &&
        row['min_value'] !== null &&
        row['min_value'] !== undefined
      ) {
        numeric = {
          min: Number(row['min_value']),
          max: Number(row['max_value']),
          sampled,
          ...(row['numeric_sum'] !== null && row['numeric_sum'] !== undefined
            ? { sum: Number(row['numeric_sum']) }
            : {}),
          ...(row['numeric_mean'] !== null && row['numeric_mean'] !== undefined
            ? { mean: Number(row['numeric_mean']) }
            : {}),
        }
      }
      let date: ProfileColumnResult['date']
      if (
        column.role === 'time' &&
        row['min_value'] !== null &&
        row['max_value'] !== null &&
        row['min_value'] !== undefined &&
        row['max_value'] !== undefined
      ) {
        const minIso = excelSerialToIso(Number(row['min_value']), relation.source.date1904)
        const maxIso = excelSerialToIso(Number(row['max_value']), relation.source.date1904)
        if (minIso && maxIso) date = { min: minIso, max: maxIso }
      }
      if (distinctCount > 1000)
        warnings.push(`profile.high-cardinality:${column.id}:${distinctCount}`)
      const errors: ProfileColumnResult['errors'] = []
      const anomalyStats = relation.anomalyIndex?.countsByColumn[column.id]
      const actualTypeMismatch = anomalyStats?.typeMismatchCount ?? 0
      const errorCount = anomalyStats?.errorCount ?? 0
      for (const item of relation.anomalyIndex?.items ?? []) {
        if (errors.length >= 20) break
        if (item.columnId !== column.id || item.kind !== 'error') continue
        errors.push({
          address: item.address,
          value: item.rawValue,
          locator: item.locator,
        })
      }
      if (errorCount > errors.length)
        warnings.push(
          `profile.anomaly-samples-truncated:${column.id}:${errors.length}/${errorCount}`,
        )
      results.push({
        id: column.id,
        name: column.name,
        type: column.type,
        role: column.role,
        rowCount: scanned,
        nonNull,
        nonEmpty: scanned - blanks,
        nullCount: scanned - nonNull,
        blanks,
        blankRatio: scanned === 0 ? 0 : Math.round((blanks / scanned) * 10000) / 10000,
        distinctCount,
        distinctCapped: false,
        min: row['min_value'] ?? null,
        max: row['max_value'] ?? null,
        ...(topValues && topValues.length > 0 ? { topValues } : {}),
        ...(numeric ? { numeric } : {}),
        ...(date ? { date } : {}),
        formulaCells: column.provenance.formulaCount,
        ...(errors.length > 0 ? { errors } : {}),
        typeMismatch: actualTypeMismatch,
        provenance: column.provenance,
      })
    } catch (error) {
      warnings.push(
        `profile.column-failed:${column.id}:${error instanceof Error ? error.message : String(error)}`,
      )
      results.push({
        id: column.id,
        name: column.name,
        type: column.type,
        role: column.role,
        rowCount: 0,
        nonNull: 0,
        nonEmpty: 0,
        nullCount: 0,
        blanks: 0,
        blankRatio: 0,
        distinctCount: 0,
        distinctCapped: false,
        min: null,
        max: null,
        formulaCells: column.provenance.formulaCount,
        typeMismatch: column.provenance.typeMismatchCount,
        provenance: column.provenance,
      })
    }
  }
  const scannedRows = sampled && sampleIndices ? sampleIndices.length : totalDataRows
  const lines = [
    `relation=${relation.name} rows=${totalDataRows}${sampled ? ` sampled=${scannedRows}` : ''}`,
    ...results.map(
      (column) =>
        `${column.id}	${column.name}	type=${column.type} role=${column.role} ` +
        `nonNull=${column.nonNull} nulls=${column.nullCount} distinct=${column.distinctCount} ` +
        `min=${String(column.min ?? '')} max=${String(column.max ?? '')}`,
    ),
  ]
  return {
    what: 'profile',
    text: lines.join('\n'),
    data: {
      relation: relation.name,
      rowCount: totalDataRows,
      scannedRows,
      sampled,
      columns: results,
    },
    warnings,
    coverage: sampled
      ? {
          kind: 'sampled',
          scannedRows,
          totalRows: totalDataRows,
          complete: false,
        }
      : {
          kind: relation.coverage.kind,
          scannedRows: relation.coverage.scannedRows,
          totalRows: relation.coverage.totalRows,
          complete: relation.coverage.complete,
        },
    lineage: {
      relation: relation.name,
      id: relation.id,
      source: relation.source,
      excludedRows: relation.excludedRows,
      sampled,
      columns: relation.columns.map((column) => ({
        id: column.id,
        name: column.name,
        role: column.role,
        type: column.type,
        unit: column.unit,
        provenance: column.provenance,
      })),
    },
  }
}

/** schema 结果 → 通用信封（保持与 schema/profile/aggregate 同形）。 */
export function schemaEnvelope(
  schema: DetectedSchema,
  options: { cached?: boolean; warnings?: string[] } = {},
): AnalysisEnvelope<DetectedSchema> {
  const lines = [
    `sheet=${schema.sheetName} range=${rangeKey(schema.range)} confidence=${schema.confidence}`,
    `headerRows=${schema.headerRows.join(',') || '(none)'} summaryRows=${schema.summaryRows.join(',') || '(none)'}`,
    ...schema.columns.map(
      (column) =>
        `${column.id}\t${column.name}\ttype=${column.type} role=${column.role}` +
        (column.unit ? ` unit=${column.unit}` : ''),
    ),
  ]
  return {
    what: 'schema',
    text: lines.join('\n'),
    data: schema,
    warnings: [...new Set([...(options.warnings ?? []), ...schema.warnings])],
    coverage: { kind: 'exact', complete: true },
    lineage: { sheetId: schema.sheetId, sheetName: schema.sheetName, range: schema.range },
    cached: options.cached,
  }
}
