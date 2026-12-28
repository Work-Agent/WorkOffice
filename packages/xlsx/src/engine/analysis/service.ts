// ─── Analysis 命令面服务：缓存/引擎生命周期/live 回退/规格归一 ──────────
//
// 供 `xlsx.read { what: 'schema' | 'profile' | 'aggregate' }` 调用：
//   - 解析 spec（对象或 JSON 字符串；也接受顶层字段透传）
//   - 统一 Schema overrides / 列选择 / 聚合 spec 别名
//   - 复用独立 DuckDB 分析引擎（串行队列；超时死亡后自动重建）
//   - L1 结构缓存 + L3 结果缓存（AnalysisCache，目录 scope.dataDir/analysis-cache）
//   - 页面有租约时显式回退磁盘并给出 live-edits-not-included warning

import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'

import { CommandError, invalid } from '../errors'
import { hashOfFile } from '../hash'
import { limits } from '../limits'
import { assertXlsxFile, isCsvPath, pathOf, type XlsxFile } from '../ref'
import { getScope } from '../scope'
import type { EngineTransport } from '../transport'
import { wasmSession } from '../wasm-read'
import { clearCsvBaselineCache, csvInspectPreview, csvTextSource, type CsvTextSource } from '../csv-source'
import { csvRows, isNumericCell } from '@genoffice/xlsx-gateway/gateway/csv-import'
import type { WasmSheetMeta, WasmWorkbookMeta } from '../wasm-contract'
import {
  AnalysisCache,
  ANALYSIS_CACHE_VERSIONS,
  queryCacheKey,
  structureCacheKey,
} from './cache'
import {
  detectAnalysisSchema,
  materializeRelation,
  runAggregate,
  runProfile,
  renderTableText,
  schemaEnvelope,
  type AnalysisCoverage,
  type AnalysisEnvelope,
  type AggregateData,
  type AnalysisSource,
  type ProfileData,
} from './analyzer'
import { DuckDbEngine } from './duckdb'
import { QueryService } from './query-service'
import {
  releaseRegistrationPayloads,
  type RelationRegistrationPayload,
} from './registration-payload'
import {
  DEFAULT_OWNED_RAW_CACHE_MAX_BYTES,
  ownedRawPendingMetrics,
  resetOwnedRawPendingMetrics,
} from './owned-raw-utf8'
import {
  buildUnifiedFailureResult,
  buildUnifiedResult,
  refreshUnifiedResultPaging,
  UNIFIED_RESULT_PROTOCOL,
} from './result-processor'
import {
  analyzeSqlDependencies,
  dependencyMapOf,
} from './sql-dependencies'
import {
  validateAggregateColumn,
  validateQuerySemantics,
} from './semantic-validator'
import {
  buildQueryQuality,
  type QueryQuality,
  type QueryQualityIssue,
} from './query-quality'
import {
  buildRelation,
  findRelationColumn,
  relationColumnValues,
  RelationSet,
  type Relation,
  type RelationColumnOverride,
  type RelationStorageMode,
} from './relation'
import {
  compileAnalysisSpec,
  type AnalysisFilter,
  type AnalysisGroupBy,
  type AnalysisJoin,
  type AnalysisMeasure,
  type AnalysisOrderBy,
  type AnalysisPivot,
  type AnalysisSpec,
  type DateBucket,
  type FilterOp,
  type MeasureOp,
} from './sql-compiler'
import {
  detectSchema,
  exportColumnTypeForSchema,
  focusedSchema,
  resolveSchemaRegion,
  type DetectedSchema,
  type SchemaColumn,
  type SchemaOverrides,
  type SchemaRegionModel,
  type SchemaView,
} from './schema'
import type { ExportRelationRange } from './export-relation'
import {
  guardReadOnlySql,
  resolveSqlAst,
  SqlQueryError,
  wrapBoundedSql,
  type GuardedSql,
} from './sql-query'
import { formatAddress } from '@genoffice/xlsx-gateway/domain/cell-address'
import { cellLocator } from '../../shared/search-location'
import {
  Xrb1FormulaFlags,
  Xrb1MixedKind,
  Xrb1SideKind,
  type Xrb1ColumnBuffer,
  type Xrb1ColumnarBatch,
  type Xrb1SchemaColumn,
  type Xrb1SideRecord,
  type Xrb1ColumnTypeName,
} from './xrb1'

// ─── 全局 DuckDB 实例 + 串行队列 ───────────────────────────────────────

let duckPromise: Promise<DuckDbEngine> | null = null
let queue: Promise<unknown> = Promise.resolve()
const MAX_CACHED_RELATIONS = 2
const cachedRelations = new Map<string, Relation>()
let cachedOwnedRawCacheMaxBytes = DEFAULT_OWNED_RAW_CACHE_MAX_BYTES

function getCachedRelation(key: string): Relation | null {
  const hit = cachedRelations.get(key)
  if (!hit) return null
  cachedRelations.delete(key)
  cachedRelations.set(key, hit)
  return hit
}

function cachedOwnedRawBytesNow(): number {
  let total = 0
  for (const relation of cachedRelations.values()) {
    total += relation.ownedRawBytes ?? 0
  }
  return total
}

function positiveSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined
}

function configuredOwnedRawCacheMaxBytes(): number {
  return (
    positiveSafeInteger(limits().analysisOwnedRawCacheMaxBytes) ??
    DEFAULT_OWNED_RAW_CACHE_MAX_BYTES
  )
}

function setCachedRelation(key: string, relation: Relation, maxOwnedBytes?: number): void {
  cachedOwnedRawCacheMaxBytes =
    positiveSafeInteger(maxOwnedBytes) ?? configuredOwnedRawCacheMaxBytes()
  cachedRelations.delete(key)
  cachedRelations.set(key, relation)
  while (
    cachedRelations.size > MAX_CACHED_RELATIONS ||
    cachedOwnedRawBytesNow() > cachedOwnedRawCacheMaxBytes
  ) {
    const oldest = cachedRelations.keys().next().value
    if (oldest === undefined) break
    // 单个 Owned Relation 本身超 cache budget 时保留最新项，避免缓存自淘汰。
    if (oldest === key && cachedRelations.size === 1) break
    const evicted = cachedRelations.get(oldest)
    cachedRelations.delete(oldest)
    if (evicted) analysisServiceTestHooks?.onRelationEvicted?.(evicted)
  }
  analysisServiceTestHooks?.onRelationCached?.(relation, key)
}

export interface AnalysisRelationCacheStats {
  entries: number
  maxEntries: number
  cachedOwnedRawBytes: number
  cacheRetentionBudgetBytes: number
  pendingOwnedRawBytes: number
  peakPendingOwnedRawBytes: number
  /** 精确 live 集合需要强引用生命周期跟踪，C1/C2 首版不引入；显式 unavailable。 */
  liveOwnedRawBytes: null
  peakOwnedRawBytes: null
  liveOwnedRawBytesReason: string
}

/**
 * P3 测试/诊断注入点（__xlsxTest 专用；默认 null，不改变生产路径行为）。
 * 用于确定性暂停查询执行/观察缓存淘汰与强引用生命周期，不引入新的 Owner/Lease。
 */
export interface AnalysisServiceTestHooks {
  beforeQueryExecute?: (relations: readonly Relation[], sql: string) => void | Promise<void>
  onRelationCached?: (relation: Relation, key: string) => void
  onRelationEvicted?: (relation: Relation) => void
}

let analysisServiceTestHooks: AnalysisServiceTestHooks | null = null

export function setAnalysisServiceTestHooks(
  hooks: AnalysisServiceTestHooks | null,
): void {
  analysisServiceTestHooks = hooks
}

/** C2-B 内部诊断：内存 LRU Owned 字节预算与 pending 峰值观测（不进入统一结果协议）。 */
export function analysisRelationCacheStats(): AnalysisRelationCacheStats {
  const pending = ownedRawPendingMetrics()
  return {
    entries: cachedRelations.size,
    maxEntries: MAX_CACHED_RELATIONS,
    cachedOwnedRawBytes: cachedOwnedRawBytesNow(),
    cacheRetentionBudgetBytes: cachedOwnedRawCacheMaxBytes,
    pendingOwnedRawBytes: pending.pendingOwnedRawBytes,
    peakPendingOwnedRawBytes: pending.peakPendingOwnedRawBytes,
    liveOwnedRawBytes: null,
    peakOwnedRawBytes: null,
    liveOwnedRawBytesReason:
      'C2 首版不引入全局强引用计数；live/peak 由 RSS/external/arrayBuffers 采样观测，不伪造数值',
  }
}

function timeoutMs(): number {
  return limits().timeouts.analysis
}

async function createDuck(): Promise<DuckDbEngine> {
  const limitsNow = limits()
  return DuckDbEngine.create({
    timeoutMs: timeoutMs(),
    maxResultRows: limitsNow.analysisMaxResultRows,
    maxResultBytes: limitsNow.analysisMaxResultBytes,
    memoryLimitMb: limitsNow.analysisMemoryLimitMb,
  })
}

async function withDuckDb<T>(fn: (engine: DuckDbEngine) => Promise<T>): Promise<T> {
  const attempt = async (allowRetry: boolean): Promise<T> => {
    if (!duckPromise) duckPromise = createDuck()
    let engine: DuckDbEngine
    try {
      engine = await duckPromise
    } catch (error) {
      duckPromise = null
      throw error
    }
    if (!engine.alive) {
      duckPromise = null
      engine = await createDuck()
      duckPromise = Promise.resolve(engine)
    }
    try {
      return await fn(engine)
    } catch (error) {
      const wasAlive = engine.alive
      if (!wasAlive) {
        duckPromise = null
        void engine.close().catch(() => undefined)
      }
      const code = (error as { code?: unknown } | null)?.code
      if (allowRetry && !wasAlive && code === 'engine.duckdb-crashed')
        return attempt(false)
      throw error
    }
  }
  const run = queue.then(() => attempt(true))
  queue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

export async function timeoutAnalysisDuckDbForTest(): Promise<boolean> {
  const pending = duckPromise
  if (!pending) return false
  const engine = await pending.catch(() => null)
  if (!engine) return false
  try {
    await engine.query('SELECT SUM(range) FROM range(500000000)', { timeoutMs: 1 })
  } catch {
    /* 预期 engine.timeout */
  }
  if (engine.alive) await engine.close()
  return true
}

export async function killAnalysisDuckDbForTest(): Promise<boolean> {
  const pending = duckPromise
  if (!pending) return false
  const engine = await pending.catch(() => null)
  if (!engine) return false
  await engine.crashWorkerForTest()
  return true
}

export async function resetAnalysisService(): Promise<void> {
  cachedRelations.clear()
  cachedOwnedRawCacheMaxBytes = configuredOwnedRawCacheMaxBytes()
  analysisServiceTestHooks = null
  resetOwnedRawPendingMetrics()
  overrideSessions.clear()
  const run = queue.then(async () => {
    const promise = duckPromise
    duckPromise = null
    if (!promise) return
    const engine = await promise.catch(() => null)
    if (engine) await engine.close().catch(() => undefined)
  })
  queue = run.then(
    () => undefined,
    () => undefined,
  )
  await run.catch(() => undefined)
}

function cacheDir(): string {
  try {
    const scope = getScope() as unknown as { dataDir?: string; tempDir?: string }
    const base = scope.dataDir ?? scope.tempDir ?? tmpdir()
    return join(base, 'analysis-cache')
  } catch {
    return join(tmpdir(), 'xlsx-analysis-cache')
  }
}

function cacheOf(): AnalysisCache {
  const limitsNow = limits()
  return new AnalysisCache({
    dir: cacheDir(),
    maxBytes: limitsNow.analysisCacheMaxBytes,
    maxEntries: limitsNow.analysisCacheMaxEntries,
    ttlMs: limitsNow.analysisCacheTtlMs,
  })
}

export async function analysisCacheStats(): Promise<{
  dir: string
  entries: number
  bytes: number
  maxBytes: number
  maxEntries: number
  ttlMs: number
  byKind: Record<string, { entries: number; bytes: number }>
}> {
  const cache = cacheOf()
  const stats = await cache.statsByKind()
  return {
    dir: cache.dir,
    maxBytes: cache.maxBytes,
    maxEntries: cache.maxEntries,
    ttlMs: cache.ttlMs,
    ...stats,
  }
}

export async function clearAnalysisCache(): Promise<void> {
  await cacheOf().clear()
  await clearCsvBaselineCache()
}

export async function invalidateAnalysisCache(contentHash: string): Promise<number> {
  const removed = await cacheOf().invalidateContentHash(contentHash)
  let cleared = 0
  for (const key of [...overrideSessions.keys()]) {
    if (key.endsWith(`\u0000${contentHash}`)) {
      overrideSessions.delete(key)
      cleared += 1
    }
  }
  void cleared
  return removed
}

// ─── spec/参数解析 ─────────────────────────────────────────────────────

type AnyRecord = Record<string, unknown>

function isRecord(value: unknown): value is AnyRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function parseSpec(input: AnyRecord): AnyRecord {
  const raw = input['spec']
  let spec: AnyRecord
  if (raw === undefined || raw === null || raw === '') {
    spec = {}
    const passthrough = [
      'from',
      'joins',
      'sources',
      'where',
      'groupBy',
      'measures',
      'orderBy',
      'offset',
      'sheet',
      'range',
      'table',
      'region',
      'cursor',
      'overrides',
      'headerRows',
      'summaryRows',
      'includeSummaryRows',
      'cols',
      'columns',
      'sample',
      'exact',
      'maxColumns',
      'cache',
      'view',
      'resetOverrides',
      'layout',
    ]
    for (const key of passthrough) {
      if (input[key] !== undefined) spec[key] = input[key]
    }
  } else if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!isRecord(parsed)) invalid('spec 必须是 JSON 对象')
      spec = parsed
    } catch (error) {
      if (error instanceof CommandError) throw error
      invalid(`spec 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
    }
  } else if (isRecord(raw)) {
    spec = raw
  } else {
    invalid('spec 必须是对象或 JSON 字符串')
  }
  // 顶层 limit / range / sheet 作为缺省补充（spec 显式值优先）
  if (spec['limit'] === undefined && input['limit'] !== undefined)
    spec['limit'] = input['limit']
  if (spec['range'] === undefined && input['range'] !== undefined) spec['range'] = input['range']
  if (spec['sheet'] === undefined && input['sheet'] !== undefined) spec['sheet'] = input['sheet']
  if (spec['cursor'] === undefined && input['cursor'] !== undefined) spec['cursor'] = input['cursor']
  return spec
}

interface OverrideSession {
  overrides: SchemaOverrides
  updatedAt: number
}

const OVERRIDE_SESSION_TTL_MS = 30 * 60_000
const OVERRIDE_SESSION_MAX = 32
const overrideSessions = new Map<string, OverrideSession>()

function overrideSessionKey(ref: string, hash: string): string {
  return `${ref}\u0000${hash}`
}

function pruneOverrideSessions(now = Date.now()): void {
  for (const [key, entry] of overrideSessions) {
    if (now - entry.updatedAt > OVERRIDE_SESSION_TTL_MS) overrideSessions.delete(key)
  }
  while (overrideSessions.size > OVERRIDE_SESSION_MAX) {
    const oldest = [...overrideSessions.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)[0]
    if (!oldest) break
    overrideSessions.delete(oldest[0])
  }
}

function mergeSchemaOverrides(
  base: SchemaOverrides | undefined,
  update: SchemaOverrides | undefined,
): SchemaOverrides | undefined {
  if (!base && !update) return undefined
  const merged: SchemaOverrides = {}
  const headerRows = update?.headerRows ?? base?.headerRows
  if (headerRows !== undefined) merged.headerRows = [...headerRows]
  const summaryRows = update?.summaryRows ?? base?.summaryRows
  if (summaryRows !== undefined) merged.summaryRows = [...summaryRows]
  if (base?.columns || update?.columns) {
    const columns: NonNullable<SchemaOverrides['columns']> = {}
    for (const [key, value] of Object.entries(base?.columns ?? {})) columns[key] = { ...value }
    for (const [key, value] of Object.entries(update?.columns ?? {})) {
      columns[key] = { ...(columns[key] ?? {}), ...value }
    }
    merged.columns = columns
  }
  return merged
}

function overridesToSpec(overrides: SchemaOverrides): AnyRecord {
  return {
    ...(overrides.headerRows !== undefined ? { headerRows: overrides.headerRows } : {}),
    ...(overrides.summaryRows !== undefined ? { summaryRows: overrides.summaryRows } : {}),
    ...(overrides.columns !== undefined ? { columns: overrides.columns } : {}),
  }
}

export function resetOverrideSessions(): void {
  overrideSessions.clear()
}

function applySessionOverrides(ref: string, hash: string, spec: AnyRecord): AnyRecord {
  const reset = spec['resetOverrides'] === true || spec['overrides'] === null
  const key = overrideSessionKey(ref, hash || 'unknown')
  pruneOverrideSessions()
  if (reset) overrideSessions.delete(key)
  const requestOverrides = reset ? undefined : schemaOverridesFromSpec(spec)
  let effective: SchemaOverrides | undefined
  if (requestOverrides) {
    const existing = overrideSessions.get(key)?.overrides
    effective = mergeSchemaOverrides(existing, requestOverrides)
    overrideSessions.set(key, { overrides: effective!, updatedAt: Date.now() })
    pruneOverrideSessions()
  } else if (!reset) {
    const existing = overrideSessions.get(key)
    if (existing) {
      existing.updatedAt = Date.now()
      effective = existing.overrides
    }
  }
  const next: AnyRecord = { ...spec }
  delete next['headerRows']
  delete next['summaryRows']
  delete next['columns']
  delete next['overrides']
  if (reset) delete next['resetOverrides']
  if (effective) next['overrides'] = overridesToSpec(effective)
  return next
}

function stampSchemaEcho<T extends { planVersion?: string; appliedOverrides?: string[] }>(
  envelope: AnalysisEnvelope<T>,
  schema: DetectedSchema,
): void {
  const data = envelope.data as T
  data.planVersion = schema.planVersion
  data.appliedOverrides = schema.appliedOverrides
}

function stableStringify(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const record = value as AnyRecord
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`
}

function columnIndexFromLetters(letters: string): number {
  let value = 0
  for (const char of letters.toUpperCase()) {
    const code = char.charCodeAt(0)
    if (code < 65 || code > 90) return -1
    value = value * 26 + (code - 64)
  }
  return value - 1
}

function expandColumnSelection(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  const tokens: Array<string | number> = []
  if (typeof raw === 'string') tokens.push(...raw.split(',').map((part) => part.trim()))
  else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' || typeof item === 'number') tokens.push(item)
      else invalid('cols 数组元素必须是列字母/列名/内部 id')
    }
  } else invalid('cols 必须是字符串或列数组')
  const out: string[] = []
  const addUnique = (token: string): void => {
    if (token && !out.includes(token)) out.push(token)
  }
  for (const item of tokens) {
    const token = String(item).trim()
    if (!token) continue
    const rangeMatch = /^([A-Za-z]+):([A-Za-z]+)$/.exec(token)
    if (rangeMatch) {
      const start = columnIndexFromLetters(rangeMatch[1]!)
      const end = columnIndexFromLetters(rangeMatch[2]!)
      if (start < 0 || end < 0 || end < start)
        invalid(`cols 区间非法：${token}`)
      for (let index = start; index <= end; index += 1) addUnique(`c${index}`)
      continue
    }
    if (/^[A-Za-z]+$/.test(token)) {
      const index = columnIndexFromLetters(token)
      if (index >= 0) {
        addUnique(`c${index}`)
        continue
      }
    }
    if (/^\d+$/.test(token)) {
      addUnique(`c${Number(token)}`)
      continue
    }
    addUnique(token)
  }
  return out
}

function normalizeColumnOverrides(
  raw: unknown,
): SchemaOverrides['columns'] | undefined {
  if (!isRecord(raw)) return undefined
  const out: NonNullable<SchemaOverrides['columns']> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue
    let normalizedKey = key
    if (/^[A-Za-z]+$/.test(key)) {
      const index = columnIndexFromLetters(key)
      if (index >= 0) normalizedKey = String(index)
    }
    const entry: NonNullable<SchemaOverrides['columns']>[string] = {}
    if (typeof value['name'] === 'string') entry.name = value['name']
    if (typeof value['role'] === 'string') entry.role = value['role'] as never
    if (typeof value['type'] === 'string') entry.type = value['type'] as never
    if (typeof value['unit'] === 'string') entry.unit = value['unit']
    if (typeof value['aggregatable'] === 'boolean') entry.aggregatable = value['aggregatable']
    out[normalizedKey] = entry
  }
  return out
}

function schemaOverridesFromSpec(spec: AnyRecord): SchemaOverrides | undefined {
  const nested = isRecord(spec['overrides']) ? spec['overrides'] : {}
  const overrides: SchemaOverrides = {}
  const headerRows = spec['headerRows'] ?? nested['headerRows']
  if (Array.isArray(headerRows))
    overrides.headerRows = headerRows.map((row) => Number(row)).filter((row) => Number.isInteger(row))
  const summaryRows = spec['summaryRows'] ?? nested['summaryRows']
  if (summaryRows === 'none') overrides.summaryRows = []
  else if (Array.isArray(summaryRows))
    overrides.summaryRows = summaryRows
      .map((row) => Number(row))
      .filter((row) => Number.isInteger(row))
  const columns = normalizeColumnOverrides(nested['columns'] ?? spec['columns'])
  if (columns) overrides.columns = columns
  return Object.keys(overrides).length > 0 ? overrides : undefined
}

function parseRangeBounds(raw: unknown): ExportRelationRange {
  if (isRecord(raw)) {
    const bounds = {
      startRow: Number(raw['startRow'] ?? 0),
      endRow: Number(raw['endRow'] ?? 0),
      startColumn: Number(raw['startColumn'] ?? 0),
      endColumn: Number(raw['endColumn'] ?? 0),
    }
    const values = [bounds.startRow, bounds.endRow, bounds.startColumn, bounds.endColumn]
    if (values.some((value) => !Number.isInteger(value) || value < 0))
      invalid('range 边界非法')
    if (bounds.startRow > bounds.endRow || bounds.startColumn > bounds.endColumn)
      invalid('range 边界顺序颠倒')
    return bounds
  }
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) invalid('range 不能为空')
  const match = /^([A-Za-z]+)(\d+)(?::([A-Za-z]+)(\d+))?$/.exec(text)
  if (!match) invalid(`range 非法：${text}`)
  const startColumn = columnIndexFromLetters(match[1]!)
  const startRow = Number(match[2]) - 1
  const endColumn = match[3] ? columnIndexFromLetters(match[3]!) : startColumn
  const endRow = match[4] ? Number(match[4]) - 1 : startRow
  if (startColumn < 0 || endColumn < 0 || startRow < 0 || endRow < 0)
    invalid(`range 非法：${text}`)
  if (startColumn > endColumn || startRow > endRow) invalid(`range 边界顺序颠倒：${text}`)
  return { startRow, endRow, startColumn, endColumn }
}

function resolveSheet(meta: WasmWorkbookMeta, wanted: string): WasmSheetMeta | null {
  const sheets = meta.sheets ?? []
  if (!wanted) {
    const active = typeof meta.activeTab === 'number' ? meta.activeTab : -1
    return sheets[active] ?? sheets[0] ?? null
  }
  const byId = sheets.find((sheet) => sheet.id === wanted)
  if (byId) return byId
  const byName = sheets.find((sheet) => sheet.name === wanted)
  if (byName) return byName
  const lower = wanted.toLowerCase()
  return sheets.find((sheet) => sheet.name.toLowerCase() === lower) ?? null
}

function usedRangeOf(sheet: WasmSheetMeta): ExportRelationRange | null {
  const rows =
    sheet.valueRowCount !== undefined ? sheet.valueRowCount : (sheet.rowCount ?? 0)
  const columns =
    sheet.valueColumnCount !== undefined ? sheet.valueColumnCount : (sheet.columnCount ?? 0)
  if (!Number.isFinite(rows) || !Number.isFinite(columns) || rows <= 0 || columns <= 0)
    return null
  return {
    startRow: 0,
    endRow: Math.min(rows - 1, limits().maxRows - 1),
    startColumn: 0,
    endColumn: Math.min(columns - 1, limits().maxColumns - 1),
  }
}

interface SourceContext {
  engine: EngineTransport
  source: AnalysisSource
  sheet: WasmSheetMeta
  warnings: string[]
}

async function buildSourceForSheet(
  file: XlsxFile,
  hash: string,
  battery: NonNullable<Awaited<ReturnType<typeof wasmSession>>>,
  sheet: WasmSheetMeta,
  rangeRawInput: unknown,
  extraWarnings: string[],
  maxColumnsInput?: unknown,
): Promise<SourceContext> {
  const rangeRaw = rangeRawInput
  let range: ExportRelationRange
  if (rangeRaw !== undefined) {
    range = parseRangeBounds(rangeRaw)
  } else {
    const used = usedRangeOf(sheet)
    if (!used)
      throw new CommandError('command.invalid', `工作表 ${sheet.name} 为空，无法分析`)
    range = used
  }
  const maxColumnsRaw = Number(maxColumnsInput ?? 200)
  const maxColumns =
    Number.isInteger(maxColumnsRaw) && maxColumnsRaw > 0 ? maxColumnsRaw : 200
  if (rangeRaw === undefined && range.endColumn - range.startColumn + 1 > maxColumns) {
    const original = range.endColumn - range.startColumn + 1
    range = { ...range, endColumn: range.startColumn + maxColumns - 1 }
    extraWarnings.push(`schema.columns-truncated:${original}>${maxColumns}`)
  }
  const styles = battery.meta.styles ?? []
  const styleNumberFormats = styles.map((style) => style.numberFormat)
  const source: AnalysisSource = {
    ref: file.ref,
    contentHash: hash,
    sessionId: battery.session.sessionId,
    sheetId: sheet.id,
    sheetName: sheet.name,
    range,
    styleNumberFormats,
  }
  return { engine: battery.engine, source, sheet, warnings: extraWarnings }
}

async function buildSource(
  file: XlsxFile,
  hash: string,
  input: AnyRecord,
  spec: AnyRecord,
  extraWarnings: string[],
): Promise<SourceContext> {
  const battery = await wasmSession(file, hash)
  if (!battery)
    throw new CommandError(
      'engine.unavailable',
      '分析引擎需要 wasm 引擎（当前不可用），无法读取工作簿数据',
    )
  const requestedSheet =
    typeof spec['sheet'] === 'string'
      ? spec['sheet']
      : typeof input['sheet'] === 'string'
        ? input['sheet']
        : ''
  const sheet = resolveSheet(battery.meta, requestedSheet)
  if (!sheet)
    throw new CommandError(
      'command.not-found',
      requestedSheet
        ? `工作表不存在：${requestedSheet}（可用：${(battery.meta.sheets ?? [])
            .map((entry) => entry.name)
            .join(' / ')}）`
        : '工作簿没有可分析的工作表',
    )
  const rangeRaw =
    spec['range'] !== undefined
      ? spec['range']
      : spec['region'] !== undefined && typeof spec['region'] === 'string' && /^[A-Za-z]+\d+/.test(spec['region'])
        ? spec['region']
        : input['range'] !== undefined
          ? input['range']
          : undefined
  return buildSourceForSheet(file, hash, battery, sheet, rangeRaw, extraWarnings, spec['maxColumns'])
}

function schemaFingerprint(
  source: AnalysisSource,
  schema: DetectedSchema,
  includeSummaryRows: boolean,
): string {
  return [
    source.contentHash ?? source.ref,
    source.sheetId,
    `${schema.range.startRow}:${schema.range.endRow}:${schema.range.startColumn}:${schema.range.endColumn}`,
    schema.columns
      .map((column) => `${column.id}:${column.name}:${column.type}:${column.role}:${column.unit ?? ''}`)
      .join(','),
    `excluded=${(includeSummaryRows ? schema.headerRows : schema.excludedRows).join(',')}`,
  ].join('|')
}

// ─── 聚合列裁剪：只导出 spec 实际引用的列 ──────────────────────────────

function collectAggregateColumnTokens(spec: AnalysisSpec): string[] {
  const tokens: string[] = []
  for (const measure of spec.measures ?? []) {
    if (measure.column && measure.column !== '*') tokens.push(measure.column)
    for (const condition of measure.caseWhen ?? []) tokens.push(condition.column)
  }
  for (const group of spec.groupBy ?? []) {
    if (typeof group === 'string') tokens.push(group)
    else if (group?.column) tokens.push(group.column)
  }
  for (const filter of [...(spec.where ?? []), ...(spec.having ?? [])]) {
    if (filter?.column) tokens.push(filter.column)
  }
  for (const order of spec.orderBy ?? []) {
    if (order?.column) tokens.push(order.column)
  }
  for (const join of spec.joins ?? []) {
    for (const pair of join?.on ?? []) {
      if (pair?.left) tokens.push(pair.left)
      if (pair?.right) tokens.push(pair.right)
    }
  }
  if (spec.pivot) {
    for (const row of spec.pivot.rows ?? []) tokens.push(row)
    for (const col of spec.pivot.cols ?? []) {
      if (typeof col === 'string') tokens.push(col)
      else if (col?.column) tokens.push(col.column)
    }
  }
  return [...new Set(tokens.filter((token) => typeof token === 'string' && token.trim()))]
}

/** 给某个关系挑出被引用的源列；解析不到任何引用时回落完整导出（保持错误语义）。 */
function selectSourceColumnsForRelation(
  schema: DetectedSchema,
  relationName: string,
  tokens: readonly string[],
): number[] | undefined {
  // 小表直接完整导出，保留所有列的语义 warnings（value.* 等）与调试信息；
  // 只对可能带来明显导出成本的大表做列裁剪（如 50 万行事实表）。
  const totalCells =
    (schema.range.endRow - schema.range.startRow + 1) * schema.columns.length
  if (totalCells < 10_000) return undefined
  const selected = new Set<number>()
  for (const token of tokens) {
    const dot = token.indexOf('.')
    let columnToken = token
    if (dot >= 0) {
      const prefix = token.slice(0, dot)
      if (prefix !== relationName) continue
      columnToken = token.slice(dot + 1)
    }
    if (!columnToken || columnToken === '*') continue
    const column = schemaColumnForToken(schema, columnToken)
    if (column) selected.add(column.sourceColumn)
  }
  if (selected.size === 0 || selected.size >= schema.columns.length) return undefined
  return [...selected].sort((a, b) => a - b)
}

interface RelationCacheOptions {
  relationStorageMode?: RelationStorageMode
  ownedRawMaxBytesPerRelation?: number
  ownedRawCacheMaxBytes?: number
}

function ownedRelationOptions(
  options: AnalysisCommandOptions,
): RelationCacheOptions | undefined {
  const limitsNow = limits()
  const mode = options.relationStorageMode ?? limitsNow.analysisRelationStorageMode
  if (mode === undefined || mode === 'materialized') return undefined
  if (mode !== 'owned-raw-utf8')
    throw new CommandError(
      'relation.invalid-storage-mode',
      `relationStorageMode 非法：${String(mode)}`,
    )
  return {
    relationStorageMode: 'owned-raw-utf8',
    ownedRawMaxBytesPerRelation:
      positiveSafeInteger(options.ownedRawMaxBytesPerRelation) ??
      limitsNow.analysisOwnedRawMaxBytesPerRelation,
    ownedRawCacheMaxBytes:
      positiveSafeInteger(options.ownedRawCacheMaxBytes) ??
      limitsNow.analysisOwnedRawCacheMaxBytes,
  }
}

async function relationFor(
  context: SourceContext,
  schema: DetectedSchema,
  relationName: string,
  includeSummaryRows: boolean,
  cache?: AnalysisCache,
  selectSourceColumns?: readonly number[],
  rawRegistrationPayload = false,
  relationOptions?: RelationCacheOptions,
): Promise<{
  relation: Relation
  fingerprint: string
  registrationPayload?: RelationRegistrationPayload
}> {
  const fingerprint = schemaFingerprint(context.source, schema, includeSummaryRows)
  const selectedKey = selectSourceColumns
    ? [...selectSourceColumns].sort((a, b) => a - b).join(',')
    : '*'
  const ownedRequested = relationOptions?.relationStorageMode === 'owned-raw-utf8'
  const cacheKey = `${fingerprint}|name=${relationName}|cols=${selectedKey}${ownedRequested ? '|storage=owned-raw-utf8' : ''}`
  const memoryHit = getCachedRelation(cacheKey)
  // B3/B0：内存 LRU 命中复用已缓存 Relation（owned key 下只能命中 owned/fallback 结果）。
  if (memoryHit) {
    return { relation: memoryHit, fingerprint }
  }
  const baseOptions = {
    engine: context.engine,
    source: context.source,
    schema,
    relationName,
    includeSummaryRows,
    ...(selectSourceColumns ? { selectSourceColumns } : {}),
    ...(cache ? { cache } : {}),
    ...(ownedRequested && relationOptions
      ? {
          relationStorageMode: 'owned-raw-utf8' as const,
          ...(relationOptions.ownedRawMaxBytesPerRelation !== undefined
            ? { ownedRawMaxBytesPerRelation: relationOptions.ownedRawMaxBytesPerRelation }
            : {}),
        }
      : {}),
  }
  if (rawRegistrationPayload && !ownedRequested) {
    const handle = await materializeRelation({
      ...baseOptions,
      rawRegistrationPayload: true,
      registrationFingerprint: fingerprint,
    })
    setCachedRelation(cacheKey, handle.relation, relationOptions?.ownedRawCacheMaxBytes)
    return {
      relation: handle.relation,
      fingerprint,
      ...(handle.registrationPayload
        ? { registrationPayload: handle.registrationPayload }
        : {}),
    }
  }
  const relation = await materializeRelation(baseOptions)
  setCachedRelation(cacheKey, relation, relationOptions?.ownedRawCacheMaxBytes)
  return { relation, fingerprint }
}

function appendWarnings(
  envelope: AnalysisEnvelope<unknown>,
  extra: string[],
  liveFallback: boolean,
): AnalysisEnvelope<unknown> {
  const warnings = [...new Set([...envelope.warnings, ...extra])]
  if (liveFallback) warnings.push('live-edits-not-included')
  const unique = [...new Set(warnings)]
  let text = envelope.text
  if (unique.length > 0) {
    text = `${text}\nwarnings:\n${unique.map((warning) => `- ${warning}`).join('\n')}`
  }
  return {
    ...envelope,
    text,
    warnings: unique,
    ...(liveFallback ? { lineage: { ...(isRecord(envelope.lineage) ? envelope.lineage : {}), live: 'disk-fallback' } } : {}),
  }
}

function wrapError(error: unknown): never {
  if (error instanceof CommandError) throw error
  const coded = error as { code?: unknown; message?: unknown } | null
  if (coded && typeof coded.code === 'string' && coded.code && typeof coded.message === 'string') {
    throw new CommandError(coded.code, coded.message)
  }
  throw new CommandError(
    'command.invalid',
    error instanceof Error ? error.message : String(error),
  )
}

export interface AnalysisCommandOptions {
  liveFallback?: boolean
  /** T7：结果来自页面 live 快照（统一 Relation → QueryService/ResultProcessor） */
  pageLive?: boolean
  cache?: boolean
  /** 批量子查询运行时错误按条隔离（请求级 SQL 安全/预算校验仍整体拒绝） */
  isolateFailures?: boolean
  /** 批量共享字节预算（由 analyzeQuery 创建并在执行期间扣减） */
  batchBudget?: { initialBytes: number; remainingBytes: number }
  /** C2-B PoC opt-in：默认 materialized；显式 'owned-raw-utf8' 才走 Owned Relation 路径 */
  relationStorageMode?: RelationStorageMode
  /** C2-B PoC：单 Relation Owned 字节预算（默认 256 MiB） */
  ownedRawMaxBytesPerRelation?: number
  /** C2-B PoC：内存 LRU Owned retention budget（默认 512 MiB；非进程硬上限） */
  ownedRawCacheMaxBytes?: number
}

export interface AnalysisCommandResult {
  envelope: AnalysisEnvelope<DetectedSchema | ProfileData | AggregateData>
}

// ─── schema ────────────────────────────────────────────────────────────

export async function analyzeSchema(
  file: XlsxFile,
  hash: string,
  input: AnyRecord,
  options: AnalysisCommandOptions = {},
): Promise<AnalysisCommandResult> {
  try {
    const spec = applySessionOverrides(file.ref, hash, parseSpec(input))
    const extraWarnings: string[] = []
    if (isCsvFlatFastPath(file, input, spec)) {
      const csv = await csvTextSource(file, hash, 100)
      if (!csv) throw new CommandError('command.invalid', `不是 CSV 文件：${file.ref}`)
      const requestedSheet =
        typeof spec['sheet'] === 'string'
          ? spec['sheet']
          : typeof input['sheet'] === 'string'
            ? input['sheet']
            : ''
      validateCsvSheetName(csv, requestedSheet)
      const schema = detectCsvAnalysisSchema(csv, spec, extraWarnings)
      const envelope = schemaEnvelope(schema, { cached: false, warnings: extraWarnings })
      return {
        envelope: appendWarnings(
          envelope,
          [],
          options.liveFallback === true,
        ) as AnalysisEnvelope<DetectedSchema>,
      }
    }
    const context = await buildSource(file, hash, input, spec, extraWarnings)
    const cache = options.cache === false ? undefined : cacheOf()
    const detected = await detectAnalysisSchema({
      engine: context.engine,
      source: context.source,
      overrides: schemaOverridesFromSpec(spec),
      ...(cache ? { cache } : {}),
    })
    const envelope = schemaEnvelope(detected.schema, {
      cached: detected.cached,
      warnings: extraWarnings,
    })
    return {
      envelope: appendWarnings(envelope, [], options.liveFallback === true) as AnalysisEnvelope<DetectedSchema>,
    }
  } catch (error) {
    wrapError(error)
  }
}

// ─── 多区域 / 非平表视图编排 ────────────────────────────────────────────

function clipLiveSnapshot(snapshot: LiveSnapshot, range: ExportRelationRange): LiveSnapshot {
  const cells = snapshot.cells.filter(
    (cell) =>
      cell.row >= range.startRow &&
      cell.row <= range.endRow &&
      cell.column >= range.startColumn &&
      cell.column <= range.endColumn,
  )
  return {
    sheetId: snapshot.sheetId,
    sheetName: snapshot.sheetName,
    range,
    cells,
  }
}

function snapshotFromRelation(relation: Relation): LiveSnapshot {
  const range = relation.source.range
  const formulaByCell = new Map<string, string>()
  for (const record of relation.sideRecords) {
    if (record.kind !== Xrb1SideKind.Formula || !record.aux) continue
    const column = relation.columns.find((item) => item.ordinal === record.columnOrdinal)
    if (!column) continue
    formulaByCell.set(`${record.absoluteRow}:${column.sourceColumn}`, record.aux)
  }
  const cells: LiveCell[] = []
  for (const column of relation.columns) {
    const values = relationColumnValues(relation, column.id)
    values.forEach((value, index) => {
      const row = range.startRow + index
      const formula = formulaByCell.get(`${row}:${column.sourceColumn}`)
      if (
        (value === null || value === undefined || value === '') &&
        !formula
      )
        return
      cells.push({
        row,
        column: column.sourceColumn,
        value: value ?? null,
        ...(formula ? { formula } : {}),
      })
    })
  }
  return {
    sheetId: relation.source.sheetId,
    sheetName: relation.source.sheetName,
    range,
    cells,
  }
}

function liveText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  return String(value).trim()
}

function snapshotFromRows(
  base: LiveSnapshot,
  headers: string[],
  data: unknown[][],
): LiveSnapshot {
  const rowCount = data.length + 1
  const colCount = headers.length
  const cells: LiveCell[] = []
  headers.forEach((value, column) => {
    if (value !== '') cells.push({ row: 0, column, value })
  })
  data.forEach((row, rowIndex) => {
    row.forEach((value, column) => {
      if (value === null || value === undefined || value === '') return
      cells.push({ row: rowIndex + 1, column, value })
    })
  })
  return {
    sheetId: base.sheetId,
    sheetName: base.sheetName,
    range: {
      startRow: 0,
      endRow: Math.max(0, rowCount - 1),
      startColumn: 0,
      endColumn: Math.max(0, colCount - 1),
    },
    cells,
  }
}

function transformRegionSnapshot(
  snapshot: LiveSnapshot,
  model: SchemaRegionModel,
  view: SchemaView,
): LiveSnapshot {
  const clipped = clipLiveSnapshot(snapshot, model.range)
  if (model.kind === 'flat' && view.kind === 'flat') return clipped
  const width = model.range.endColumn - model.range.startColumn + 1
  const height = model.range.endRow - model.range.startRow + 1
  const map = new Map<string, LiveCell>()
  for (const cell of clipped.cells) map.set(`${cell.row}:${cell.column}`, cell)
  const cellAt = (r: number, c: number): LiveCell | undefined =>
    map.get(`${model.range.startRow + r}:${model.range.startColumn + c}`)

  if (model.kind === 'matrix' || view.kind === 'melted' || view.id === 'melted') {
    const corner = liveText(cellAt(0, 0)?.value) || '值'
    const colHeaders: string[] = []
    for (let c = 1; c < width; c += 1) {
      const header = liveText(cellAt(0, c)?.value)
      if (header) colHeaders.push(header)
    }
    const data: unknown[][] = []
    for (let r = 1; r < height; r += 1) {
      const rowLabel = liveText(cellAt(r, 0)?.value)
      if (!rowLabel) continue
      for (let ci = 0; ci < colHeaders.length; ci += 1) {
        const cell = cellAt(r, ci + 1)
        const value = cell?.value
        if (value === null || value === undefined || value === '') continue
        data.push([rowLabel, colHeaders[ci], value])
      }
    }
    return snapshotFromRows(clipped, ['行维度', '列维度', corner], data)
  }
  if (model.kind === 'key-value' || view.kind === 'fields' || view.id === 'fields') {
    const data: unknown[][] = []
    for (let r = 0; r < height; r += 1) {
      const nonEmpty: Array<{ value: unknown; text: string }> = []
      for (let c = 0; c < width; c += 1) {
        const cell = cellAt(r, c)
        const text = liveText(cell?.value)
        if (!text) continue
        nonEmpty.push({ value: cell?.value, text })
      }
      if (nonEmpty.length === 0) continue
      const first = nonEmpty[0]!
      const colon = /^([^:：]+)[:：]\s*(.*)$/.exec(first.text)
      if (colon) {
        const nextValue =
          colon[2]?.trim() ? colon[2].trim() : nonEmpty[1]?.value ?? null
        data.push([colon[1]!.trim(), nextValue])
      } else if (nonEmpty.length >= 2) {
        data.push([first.text, nonEmpty[1]!.value ?? null])
      }
    }
    return snapshotFromRows(clipped, ['字段', '值'], data)
  }
  if (
    model.kind === 'repeated-cards' ||
    view.kind === 'records' ||
    view.id === 'records'
  ) {
    const data: unknown[][] = []
    let block = 1
    let hasContent = false
    for (let r = 0; r < height; r += 1) {
      const parts: string[] = []
      for (let c = 0; c < width; c += 1) {
        const text = liveText(cellAt(r, c)?.value)
        if (text) parts.push(text)
      }
      if (parts.length === 0) {
        if (hasContent) {
          block += 1
          hasContent = false
        }
        continue
      }
      hasContent = true
      data.push([block, parts.join(' ')])
    }
    return snapshotFromRows(clipped, ['块', '内容'], data)
  }
  if (
    model.kind === 'outline-list' ||
    view.kind === 'outline' ||
    view.id === 'outline'
  ) {
    const data: unknown[][] = []
    for (let r = 0; r < height; r += 1) {
      for (let c = 0; c < width; c += 1) {
        const raw = cellAt(r, c)?.value
        const text = typeof raw === 'string' ? raw : liveText(raw)
        if (!text.trim()) continue
        const indent = /^[\s\u3000]*/.exec(text)?.[0].length ?? 0
        data.push([Math.floor(indent / 2) + 1, text.trim()])
        break
      }
    }
    return snapshotFromRows(clipped, ['层级', '内容'], data)
  }
  if (model.kind === 'text' || model.kind === 'summary-only' || view.kind === 'text') {
    const data: unknown[][] = []
    for (let r = 0; r < height; r += 1) {
      const parts: string[] = []
      for (let c = 0; c < width; c += 1) {
        const text = liveText(cellAt(r, c)?.value)
        if (text) parts.push(text)
      }
      if (parts.length > 0) data.push([parts.join(' ')])
    }
    return snapshotFromRows(clipped, ['内容'], data)
  }
  return clipped
}

function autoOverrideForRegion(
  model: SchemaRegionModel,
  view: SchemaView,
): { id: string; aggregatable: boolean } | undefined {
  if (model.kind === 'matrix' || view.kind === 'melted' || view.id === 'melted')
    return { id: 'c2', aggregatable: true }
  if (model.kind === 'key-value' || view.kind === 'fields' || view.id === 'fields')
    return { id: 'c1', aggregatable: true }
  return undefined
}

function withAutoOverrides(
  input: AnyRecord,
  spec: AnyRecord,
  auto?: { id: string; aggregatable?: boolean },
): AnyRecord {
  const user = isRecord(spec['overrides']) ? spec['overrides'] : {}
  const userCols = isRecord(user['columns']) ? user['columns'] : {}
  const columns: AnyRecord = { ...userCols }
  if (auto) {
    const rawExisting = columns[auto.id]
    const existing: AnyRecord = isRecord(rawExisting) ? rawExisting : {}
    columns[auto.id] = {
      ...(auto.aggregatable === undefined ? {} : { aggregatable: auto.aggregatable }),
      ...existing,
    }
  }
  const { region: _region, view: _view, ...restSpec } = spec
  const mergedSpec: AnyRecord = {
    ...restSpec,
    overrides: {
      ...user,
      // 规范化视图第一行恒为表头
      headerRows: [0],
      ...(Object.keys(columns).length > 0 ? { columns } : {}),
    },
  }
  return { ...input, region: undefined, spec: mergedSpec }
}

async function analyzeNonFlatDisk(
  what: 'profile' | 'aggregate',
  input: AnyRecord,
  context: SourceContext,
  detected: DetectedSchema,
  model: SchemaRegionModel,
  view: SchemaView,
): Promise<AnalysisCommandResult> {
  const inputSpec = parseSpec(input)
  if (Array.isArray(inputSpec['joins']) && inputSpec['joins'].length > 0)
    throw new CommandError(
      'analysis.joins-require-flat-source',
      '跨 Sheet JOIN 需要 flat 主区域；请对平表区域执行或先用 region 指定主区域',
    )
  const rawSchema: DetectedSchema = {
    ...focusedSchema(detected, model),
    range: model.range,
    headerRows: [],
    summaryRows: [],
    excludedRows: [],
    columns: model.rawColumns,
    warnings: [],
    questions: [],
    confirmations: [],
    appliedOverrides: [],
  }
  const rawRelation = await materializeRelation({
    engine: context.engine,
    source: context.source,
    schema: rawSchema,
    relationName: '__raw_region',
    includeSummaryRows: true,
  })
  const rawSnapshot = snapshotFromRelation(rawRelation)
  const transformed = transformRegionSnapshot(rawSnapshot, model, view)
  const spec = parseSpec(input)
  const effectiveInput = withAutoOverrides(input, spec, autoOverrideForRegion(model, view))
  return analyzeLiveSnapshot(transformed, context.source.ref, what, effectiveInput, {
    allowTransform: false,
    contentHash: context.source.contentHash,
    skipSession: true,
  })
}

interface SourceDef {
  name: string
  /** 多文件分析源：工作区内的另一个 xlsx/csv 文件（只读）；缺省沿用主 ref。 */
  ref?: string
  sheet?: string
  range?: string
  region?: string
  view?: string
  overrides?: AnyRecord
  includeSummaryRows?: boolean
}

function parseSourcesSpec(spec: AnyRecord): Map<string, SourceDef> {
  const result = new Map<string, SourceDef>()
  let raw = spec['sources']
  if (typeof raw === 'string' && raw.trim()) {
    try {
      raw = JSON.parse(raw)
    } catch {
      invalid('spec.sources 不是合法 JSON')
    }
  }
  if (raw === undefined || raw === null) return result
  const add = (name: string, entry: unknown): void => {
    if (!name) invalid('spec.sources 的关系名不能为空')
    if (typeof entry === 'string') {
      result.set(name, { name, sheet: entry })
      return
    }
    if (!isRecord(entry)) invalid(`spec.sources.${name} 必须是对象或 sheet 字符串`)
    const sourceRef =
      typeof entry['ref'] === 'string' && entry['ref'].trim()
        ? entry['ref'].trim()
        : typeof entry['file'] === 'string' && entry['file'].trim()
          ? entry['file'].trim()
          : ''
    result.set(name, {
      name,
      ...(sourceRef ? { ref: sourceRef } : {}),
      ...(typeof entry['sheet'] === 'string' && entry['sheet']
        ? { sheet: entry['sheet'] }
        : {}),
      ...(typeof entry['range'] === 'string' && entry['range']
        ? { range: entry['range'] }
        : {}),
      ...(typeof entry['region'] === 'string' && entry['region']
        ? { region: entry['region'] }
        : {}),
      ...(typeof entry['view'] === 'string' && entry['view']
        ? { view: entry['view'] }
        : {}),
      ...(isRecord(entry['overrides']) ? { overrides: entry['overrides'] } : {}),
      ...(entry['includeSummaryRows'] === true ? { includeSummaryRows: true } : {}),
    })
  }
  if (Array.isArray(raw)) {
    raw.forEach((entry, index) => {
      if (!isRecord(entry)) invalid(`spec.sources[${index}] 必须是对象`)
      const nameRaw = entry['name'] ?? entry['alias'] ?? entry['sheet']
      if (typeof nameRaw !== 'string' || !nameRaw)
        invalid(`spec.sources[${index}] 需要 name/alias/sheet`)
      add(nameRaw, entry)
    })
  } else if (isRecord(raw)) {
    for (const [name, entry] of Object.entries(raw)) add(name, entry)
  } else {
    invalid('spec.sources 必须是数组或对象')
  }
  return result
}

/** 解析多文件分析源的 ref：支持 file://、绝对路径或相对主文件目录的文件名。 */
function resolveSourceRef(primary: XlsxFile, raw: string): string {
  // file:// 统一规范化为百分号编码形式，保证同一文件与主 ref/缓存密钥一致。
  if (/^file:\/\//i.test(raw)) return pathToFileURL(pathOf(raw)).href
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw))
    invalid(`分析源只支持工作区本地文件（file://）：${raw}`)
  const absolute = isAbsolute(raw) ? raw : resolve(dirname(primary.path), raw)
  return pathToFileURL(absolute).href
}

async function sourceIdentity(
  primary: XlsxFile,
  primaryHash: string,
  def: SourceDef | undefined,
): Promise<{ file: XlsxFile; hash: string }> {
  if (!def?.ref) return { file: primary, hash: primaryHash }
  const ref = resolveSourceRef(primary, def.ref)
  if (ref === primary.ref) return { file: primary, hash: primaryHash }
  const file = await assertXlsxFile(ref)
  const hash = await hashOfFile(file)
  return { file, hash }
}

function mergeOverrideSpecs(
  first: AnyRecord | undefined,
  second: AnyRecord | undefined,
): AnyRecord | undefined {
  if (!first && !second) return undefined
  const a = isRecord(first) ? first : {}
  const b = isRecord(second) ? second : {}
  const aCols = isRecord(a['columns']) ? a['columns'] : {}
  const bCols = isRecord(b['columns']) ? b['columns'] : {}
  return {
    ...a,
    ...b,
    ...(Object.keys(aCols).length > 0 || Object.keys(bCols).length > 0
      ? { columns: { ...aCols, ...bCols } }
      : {}),
  }
}

function parseProfileSampling(
  spec: AnyRecord,
  input: AnyRecord,
): { sample?: number | 'auto'; exact?: boolean } {
  const raw = spec['sample'] ?? input['sample']
  let sample: number | 'auto' | undefined
  if (raw !== undefined && raw !== null && raw !== '') {
    if (raw === 'auto') sample = 'auto'
    else {
      const value = Number(raw)
      if (!Number.isInteger(value) || value <= 0)
        invalid(`sample 必须是正整数或 auto：${String(raw)}`)
      sample = value
    }
  }
  const exact = spec['exact'] === true || input['exact'] === true
  if (sample !== undefined && exact) invalid('sample 与 exact 不能同时指定')
  return {
    ...(sample === undefined ? {} : { sample }),
    ...(exact ? { exact: true } : {}),
  }
}

// ─── profile ───────────────────────────────────────────────────────────

async function profileRelationEnvelope(
  relation: Relation,
  focused: DetectedSchema,
  relationName: string,
  fingerprint: string,
  modelId: string,
  viewId: string,
  spec: AnyRecord,
  input: AnyRecord,
  sampling: { sample?: number | 'auto'; exact?: boolean },
  cache: AnalysisCache | undefined,
  extraWarnings: string[],
  options: AnalysisCommandOptions,
  registrationPayload?: RelationRegistrationPayload,
): Promise<{ envelope: AnalysisEnvelope<ProfileData> }> {
  let payloadReleased = false
  const releasePayload = (): void => {
    if (payloadReleased) return
    payloadReleased = true
    registrationPayload?.release()
  }
  const body = async (): Promise<AnalysisEnvelope<ProfileData>> => {
      const rawCols = spec['cols'] ?? input['cols']
      const selection = expandColumnSelection(rawCols)
      let identifiers: string[] | undefined
      if (selection) {
        identifiers = selection.map((token) => {
          const column =
            findRelationColumn(relation, token) ??
            relation.columns.find((item) => `c${item.sourceColumn}` === token) ??
            relation.columns.find((item) => String(item.sourceColumn) === token)
          if (!column)
            throw new CommandError(
              'relation.unknown-column',
              `Relation ${relation.name} 中找不到列：${token}`,
            )
          return column.id
        })
      }
      const normalizedSpec = stableStringify({
        op: 'profile',
        relation: relationName,
        columns: identifiers ?? null,
        region: modelId,
        view: viewId,
        sample: sampling.sample ?? null,
        exact: sampling.exact === true,
      })
      const queryKey = queryCacheKey({
        relationHash: `${fingerprint}|${relationName}`,
        normalizedSpec,
        engineVersion: ANALYSIS_CACHE_VERSIONS.engineVersion,
      })
      if (cache && options.cache !== false) {
        const cached = await cache.getJson<AnalysisEnvelope<ProfileData>>(queryKey)
        if (cached && cached.what === 'profile') {
          const withWarnings = appendWarnings(
            { ...cached, cached: true },
            extraWarnings,
            options.liveFallback === true,
          ) as AnalysisEnvelope<ProfileData>
          stampSchemaEcho(withWarnings, focused)
          return withWarnings
        }
      }
      const envelope = await withDuckDb(async (duck) => {
        try {
          await duck.registerRelation(relation, registrationPayload)
        } finally {
          releasePayload()
        }
        const limitsNow = limits()
        return runProfile(duck, relation, identifiers, {
          timeoutMs: timeoutMs(),
          ...sampling,
          exactMaxRows: limitsNow.analysisProfileExactMaxRows,
          sampleThreshold: limitsNow.analysisProfileSampleThreshold,
          autoSampleRows: limitsNow.analysisProfileAutoSampleRows,
        })
      })
      stampSchemaEcho(envelope, focused)
      const finalEnvelope = appendWarnings(
        envelope as AnalysisEnvelope<unknown>,
        extraWarnings,
        options.liveFallback === true,
      ) as AnalysisEnvelope<ProfileData>
      stampSchemaEcho(finalEnvelope, focused)
      if (cache && options.cache !== false) await cache.putJson(queryKey, envelope)
      return finalEnvelope
  }
  try {
    return { envelope: await body() }
  } finally {
    releasePayload()
  }
}

async function profileCsvFile(
  file: XlsxFile,
  hash: string,
  input: AnyRecord,
  spec: AnyRecord,
  sampling: { sample?: number | 'auto'; exact?: boolean },
  extraWarnings: string[],
  options: AnalysisCommandOptions,
): Promise<{ envelope: AnalysisEnvelope<ProfileData> }> {
  const csv = await csvTextSource(file, hash, 100)
  if (!csv) throw new CommandError('command.invalid', `不是 CSV 文件：${file.ref}`)
  const requestedSheet =
    typeof spec['sheet'] === 'string'
      ? spec['sheet']
      : typeof input['sheet'] === 'string'
        ? input['sheet']
        : ''
  validateCsvSheetName(csv, requestedSheet)
  const schema = detectCsvAnalysisSchema(csv, spec, extraWarnings)
  const { model, view } = resolveSchemaRegion(
    schema,
    spec['region'] ?? input['region'],
    spec['view'],
  )
  if (model.kind !== 'flat' || view.kind !== 'flat')
    throw new CommandError(
      'command.unsupported',
      `CSV 分析暂不支持非 flat 区域（${model.kind}/${view.kind}）`,
    )
  const focused = focusedSchema(schema, model)
  const relationName =
    typeof spec['from'] === 'string' && spec['from'] ? spec['from'] : csv.sheetName
  const cache = options.cache === false ? undefined : cacheOf()
  const { relation, fingerprint } = csvRelationFor(
    file,
    hash,
    csv,
    focused,
    relationName,
    spec['includeSummaryRows'] === true,
  )
  return profileRelationEnvelope(
    relation,
    focused,
    relationName,
    fingerprint,
    model.id,
    view.id,
    spec,
    input,
    sampling,
    cache,
    extraWarnings,
    options,
  )
}

export async function analyzeProfile(
  file: XlsxFile,
  hash: string,
  input: AnyRecord,
  options: AnalysisCommandOptions = {},
): Promise<AnalysisCommandResult> {
  try {
    const storageOptions = ownedRelationOptions(options)
    const spec = applySessionOverrides(file.ref, hash, parseSpec(input))
    const sampling = parseProfileSampling(spec, input)
    const extraWarnings: string[] = []
    if (isCsvFlatFastPath(file, input, spec))
      return await profileCsvFile(file, hash, input, spec, sampling, extraWarnings, options)
    const context = await buildSource(file, hash, input, spec, extraWarnings)
    const cache = options.cache === false ? undefined : cacheOf()
    const detected = await detectAnalysisSchema({
      engine: context.engine,
      source: context.source,
      overrides: schemaOverridesFromSpec(spec),
      ...(cache ? { cache } : {}),
    })
    const { model, view } = resolveSchemaRegion(
      detected.schema,
      spec['region'] ?? input['region'],
      spec['view'],
    )
    if (model.kind !== 'flat' || view.kind !== 'flat')
      return await analyzeNonFlatDisk('profile', { ...input, spec }, context, detected.schema, model, view)
    const focused = focusedSchema(detected.schema, model)
    const relationName =
      typeof spec['from'] === 'string' && spec['from']
        ? spec['from']
        : context.sheet.name
    const { relation, fingerprint, registrationPayload } = await relationFor(
      context,
      focused,
      relationName,
      spec['includeSummaryRows'] === true,
      cache,
      undefined,
      storageOptions === undefined,
      storageOptions,
    )
    return await profileRelationEnvelope(
      relation,
      focused,
      relationName,
      fingerprint,
      model.id,
      view.id,
      spec,
      input,
      sampling,
      cache,
      extraWarnings,
      options,
      registrationPayload,
    )

  } catch (error) {
    wrapError(error)
  }
}

// ─── aggregate ─────────────────────────────────────────────────────────

const FILTER_OP_ALIAS: Record<string, FilterOp> = {
  eq: 'eq',
  ne: 'ne',
  gt: 'gt',
  gte: 'gte',
  lt: 'lt',
  lte: 'lte',
  in: 'in',
  nin: 'notIn',
  notIn: 'notIn',
  isNull: 'isNull',
  blank: 'isNull',
  isNotNull: 'isNotNull',
  notBlank: 'isNotNull',
  contains: 'contains',
  startsWith: 'startsWith',
}

const MEASURE_OP_SET = new Set<MeasureOp>([
  'sum',
  'avg',
  'median',
  'min',
  'max',
  'count',
  'countDistinct',
])

const DATE_BUCKET_SET = new Set<DateBucket>(['year', 'quarter', 'month', 'week', 'day'])

function normalizeFilters(raw: unknown, label: string): AnalysisFilter[] {
  if (!Array.isArray(raw)) invalid(`spec.${label} 必须是数组`)
  const out: AnalysisFilter[] = []
  raw.forEach((entry, index) => {
    if (!isRecord(entry)) invalid(`spec.${label}[${index}] 必须是对象`)
    const column = entry['column'] ?? entry['col']
    if (typeof column !== 'string' || !column)
      invalid(`spec.${label}[${index}].column 必须是字符串`)
    const opRaw = String(entry['op'] ?? '')
    if (opRaw === 'between') {
      const values = entry['values'] ?? entry['value']
      if (!Array.isArray(values) || values.length !== 2)
        invalid(`spec.${label}[${index}].between 需要 [min, max]`)
      out.push({ column, op: 'gte', value: values[0] })
      out.push({ column, op: 'lte', value: values[1] })
      return
    }
    if (opRaw === 'endsWith')
      throw new CommandError('command.unsupported', '过滤操作 endsWith 尚未支持')
    const op = FILTER_OP_ALIAS[opRaw]
    if (!op) invalid(`spec.${label}[${index}].op 不支持：${opRaw}`)
    const filter: AnalysisFilter = { column, op }
    if (Array.isArray(entry['values'])) filter.values = entry['values']
    else if (Array.isArray(entry['value']) && (op === 'in' || op === 'notIn'))
      filter.values = entry['value']
    if (entry['value'] !== undefined) filter.value = entry['value']
    out.push(filter)
  })
  return out
}

function normalizeTokenList(raw: unknown, label: string): string[] {
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]
  const out: string[] = []
  for (const [index, entry] of list.entries()) {
    if (typeof entry === 'string' && entry.trim()) {
      out.push(entry.trim())
      continue
    }
    if (isRecord(entry)) {
      const column = entry['column'] ?? entry['col']
      if (typeof column === 'string' && column.trim()) {
        out.push(column.trim())
        continue
      }
    }
    invalid(`spec.${label}[${index}] 必须是列名或 { col }`)
  }
  return out
}

function normalizePivotColumns(raw: unknown): Array<string | AnalysisGroupBy> {
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]
  const out: Array<string | AnalysisGroupBy> = []
  for (const [index, entry] of list.entries()) {
    if (typeof entry === 'string' && entry.trim()) {
      out.push(entry.trim())
      continue
    }
    if (isRecord(entry)) {
      const column = entry['column'] ?? entry['col']
      if (typeof column !== 'string' || !column.trim())
        invalid(`spec.pivot.cols[${index}] 需要列名`)
      const bucketRaw = entry['bucket']
      if (
        bucketRaw !== undefined &&
        (typeof bucketRaw !== 'string' || !DATE_BUCKET_SET.has(bucketRaw as DateBucket))
      )
        invalid(`spec.pivot.cols[${index}].bucket 不支持：${String(bucketRaw)}`)
      const aliasRaw = entry['alias'] ?? entry['as']
      out.push({
        column: column.trim(),
        ...(bucketRaw === undefined ? {} : { bucket: bucketRaw as DateBucket }),
        ...(typeof aliasRaw === 'string' && aliasRaw.trim() ? { alias: aliasRaw.trim() } : {}),
      })
      continue
    }
    invalid(`spec.pivot.cols[${index}] 必须是列名或 { col, bucket? }`)
  }
  return out
}

function normalizePivot(raw: unknown): AnalysisPivot | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isRecord(raw)) invalid('spec.pivot 必须是对象')
  const rows = normalizeTokenList(raw['rows'] ?? raw['row'], 'pivot.rows')
  const cols = normalizePivotColumns(raw['cols'] ?? raw['col'])
  if (rows.length === 0) invalid('spec.pivot.rows 至少需要一列')
  if (cols.length === 0) invalid('spec.pivot.cols 至少需要一列')
  const measureRaw = raw['measure']
  let measure: string | string[]
  if (typeof measureRaw === 'string' && measureRaw.trim()) {
    measure = measureRaw.trim()
  } else if (
    Array.isArray(measureRaw) &&
    measureRaw.length > 0 &&
    measureRaw.every((item) => typeof item === 'string' && item.trim())
  ) {
    measure = measureRaw.map((item) => String(item).trim())
  } else {
    invalid('spec.pivot.measure 必须是 measures 中的 alias 或 alias 数组')
  }
  const maxColumnsRaw = raw['maxColumns'] ?? raw['max_columns']
  let maxColumns: number | undefined
  if (maxColumnsRaw !== undefined) {
    const parsed = Number(maxColumnsRaw)
    const configuredMax = limits().analysisPivotMaxColumns
    if (!Number.isInteger(parsed) || parsed <= 0 || parsed > configuredMax)
      invalid(`spec.pivot.maxColumns 必须是 1..${configuredMax} 的整数`)
    maxColumns = parsed
  }
  return {
    rows,
    cols,
    measure,
    ...(maxColumns === undefined ? {} : { maxColumns }),
  }
}

function normalizeAggregateSpec(spec: AnyRecord, defaultFrom: string): AnalysisSpec {
  const fromRaw = spec['from'] ?? spec['table']
  const from = typeof fromRaw === 'string' && fromRaw.trim() ? fromRaw.trim() : defaultFrom
  const rawMeasures = spec['measures'] ?? []
  if (!Array.isArray(rawMeasures)) invalid('spec.measures 必须是数组')
  const measures: AnalysisMeasure[] = rawMeasures.map((entry, index) => {
    if (!isRecord(entry)) invalid(`spec.measures[${index}] 必须是对象`)
    const column = entry['column'] ?? entry['col']
    if (typeof column !== 'string' || !column)
      invalid(`spec.measures[${index}].column 必须是字符串`)
    const opRaw = entry['op'] ?? entry['agg']
    if (typeof opRaw !== 'string' || !MEASURE_OP_SET.has(opRaw as MeasureOp))
      invalid(`spec.measures[${index}].op 不支持：${String(opRaw)}`)
    const aliasRaw = entry['alias'] ?? entry['as']
    const rawCaseWhen = entry['caseWhen'] ?? entry['case_when']
    let caseWhen: AnalysisMeasure['caseWhen']
    if (rawCaseWhen !== undefined && rawCaseWhen !== null) {
      if (!Array.isArray(rawCaseWhen))
        invalid(`spec.measures[${index}].caseWhen 必须是数组`)
      caseWhen = rawCaseWhen.map((item, conditionIndex) => {
        if (!isRecord(item))
          invalid(`spec.measures[${index}].caseWhen[${conditionIndex}] 必须是对象`)
        const conditionColumn = item['column'] ?? item['col']
        if (typeof conditionColumn !== 'string' || !conditionColumn)
          invalid(`spec.measures[${index}].caseWhen[${conditionIndex}].column 必须是字符串`)
        const bucketRaw = item['bucket']
        if (
          bucketRaw !== undefined &&
          (typeof bucketRaw !== 'string' || !DATE_BUCKET_SET.has(bucketRaw as DateBucket))
        )
          invalid(
            `spec.measures[${index}].caseWhen[${conditionIndex}].bucket 不支持：${String(bucketRaw)}`,
          )
        return {
          column: conditionColumn,
          value: item['value'],
          ...(bucketRaw === undefined ? {} : { bucket: bucketRaw as DateBucket }),
        }
      })
      if (caseWhen.length === 0) caseWhen = undefined
    }
    return {
      column,
      op: opRaw as MeasureOp,
      ...(typeof aliasRaw === 'string' && aliasRaw.trim() ? { alias: aliasRaw.trim() } : {}),
      ...(caseWhen ? { caseWhen } : {}),
    }
  })

  const rawGroupBy = spec['groupBy'] ?? []
  if (!Array.isArray(rawGroupBy)) invalid('spec.groupBy 必须是数组')
  const groupBy: Array<string | AnalysisGroupBy> = rawGroupBy.map((entry, index) => {
    if (typeof entry === 'string') return entry
    if (isRecord(entry)) {
      const column = entry['column'] ?? entry['col']
      if (typeof column !== 'string' || !column)
        return invalid(`spec.groupBy[${index}] 必须是列名或 { col }`)
      const bucketRaw = entry['bucket']
      if (
        bucketRaw !== undefined &&
        (typeof bucketRaw !== 'string' || !DATE_BUCKET_SET.has(bucketRaw as DateBucket))
      )
        invalid(`spec.groupBy[${index}].bucket 不支持：${String(bucketRaw)}（可用：year/quarter/month/week/day）`)
      const aliasRaw = entry['alias'] ?? entry['as']
      return {
        column,
        ...(bucketRaw === undefined ? {} : { bucket: bucketRaw as DateBucket }),
        ...(typeof aliasRaw === 'string' && aliasRaw.trim() ? { alias: aliasRaw.trim() } : {}),
      }
    }
    return invalid(`spec.groupBy[${index}] 必须是列名或 { col }`)
  })

  const where = normalizeFilters(spec['where'] ?? [], 'where')
  const having = normalizeFilters(spec['having'] ?? [], 'having')

  const rawOrderBy = spec['orderBy'] ?? []
  if (!Array.isArray(rawOrderBy)) invalid('spec.orderBy 必须是数组')
  const orderBy: AnalysisOrderBy[] = rawOrderBy.map((entry, index) => {
    if (typeof entry === 'string') return { column: entry }
    if (!isRecord(entry)) return invalid(`spec.orderBy[${index}] 必须是对象或字符串`)
    const column = entry['column'] ?? entry['col']
    if (typeof column !== 'string' || !column)
      invalid(`spec.orderBy[${index}].column 必须是字符串`)
    const directionRaw = entry['direction'] ?? entry['dir'] ?? 'asc'
    if (directionRaw !== 'asc' && directionRaw !== 'desc')
      invalid(`spec.orderBy[${index}].dir 只能是 asc/desc`)
    return { column, direction: directionRaw }
  })

  const rawJoins = spec['joins'] ?? []
  if (!Array.isArray(rawJoins)) invalid('spec.joins 必须是数组')
  const joins = rawJoins as AnalysisJoin[]
  const pivot = normalizePivot(spec['pivot'])

  const normalized: AnalysisSpec = {
    from,
    ...(joins.length > 0 ? { joins } : {}),
    ...(where.length > 0 ? { where } : {}),
    ...(having.length > 0 ? { having } : {}),
    ...(groupBy.length > 0 ? { groupBy } : {}),
    ...(measures.length > 0 ? { measures } : {}),
    ...(orderBy.length > 0 ? { orderBy } : {}),
    ...(pivot === undefined ? {} : { pivot }),
    ...(spec['limit'] !== undefined ? { limit: Number(spec['limit']) } : {}),
    ...(spec['offset'] !== undefined ? { offset: Number(spec['offset']) } : {}),
  }
  if (normalized.measures === undefined && normalized.groupBy === undefined)
    invalid('spec 需要 measures 或 groupBy')
  if (pivot && (!normalized.measures || normalized.measures.length === 0))
    invalid('spec.pivot 需要 spec.measures')
  return normalized
}

function pivotSafePart(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  const clean = String(value).replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '')
  return clean.slice(0, 32) || 'value'
}

function groupByTokenOf(entry: string | AnalysisGroupBy): string {
  return typeof entry === 'string' ? entry : entry.column
}

interface PivotMeta {
  rows: string[]
  cols: Array<string | AnalysisGroupBy>
  measure: string | string[]
  generatedColumns: string[]
  truncatedColumns: boolean
}

function schemaColumnForToken(
  schema: DetectedSchema,
  token: string,
): DetectedSchema['columns'][number] | undefined {
  const bare = token.includes('.') ? token.slice(token.lastIndexOf('.') + 1) : token
  return (
    schema.columns.find((column) => column.id === bare) ??
    schema.columns.find((column) => `c${column.sourceColumn}` === bare) ??
    schema.columns.find((column) => column.name === bare) ??
    schema.columns.find((column) => String(column.sourceColumn) === bare)
  )
}

function schemaColumnForTokenMulti(
  schemas: Map<string, DetectedSchema>,
  token: string,
): DetectedSchema['columns'][number] | undefined {
  if (token.includes('.')) {
    const dot = token.indexOf('.')
    const relationName = token.slice(0, dot)
    const schema = schemas.get(relationName)
    if (schema) return schemaColumnForToken(schema, token.slice(dot + 1))
  }
  const matches: Array<DetectedSchema['columns'][number]> = []
  for (const schema of schemas.values()) {
    const column = schemaColumnForToken(schema, token)
    if (column) matches.push(column)
  }
  return matches.length === 1 ? matches[0] : undefined
}

function throwSemanticIssue(
  column: Parameters<typeof validateAggregateColumn>[0],
  op: string,
): void {
  const issue = validateAggregateColumn(column, op)
  if (issue) throw new CommandError(issue.code, issue.message)
}

function validateAggregateSemanticsMulti(
  spec: AnalysisSpec,
  schemas: Map<string, DetectedSchema>,
): void {
  for (const measure of spec.measures ?? []) {
    if (measure.column === '*' || measure.caseWhen) continue
    const column = schemaColumnForTokenMulti(schemas, measure.column)
    if (!column) continue
    throwSemanticIssue(
      {
        id: column.id,
        name: column.name,
        type: column.type,
        role: column.role,
        unitUnknown: column.unitUnknown,
        aggregatable: column.aggregatable,
      },
      measure.op,
    )
  }
}

function validateAggregateSemantics(spec: AnalysisSpec, schema: DetectedSchema): void {
  for (const measure of spec.measures ?? []) {
    if (measure.column === '*' || measure.caseWhen) continue
    const column = schemaColumnForToken(schema, measure.column)
    if (!column) continue
    throwSemanticIssue(
      {
        id: column.id,
        name: column.name,
        type: column.type,
        role: column.role,
        unitUnknown: column.unitUnknown,
        aggregatable: column.aggregatable,
      },
      measure.op,
    )
  }
}

async function executeAggregateWithDuck(
  duck: DuckDbEngine,
  relationInput: Relation | readonly Relation[],
  normalizedSpec: AnalysisSpec,
  appliedOverrides: readonly string[] = [],
  registrationPayloads?: readonly (RelationRegistrationPayload | undefined)[],
): Promise<AnalysisEnvelope<AggregateData>> {
  const relationList = Array.isArray(relationInput)
    ? [...(relationInput as readonly Relation[])]
    : [relationInput as Relation]
  const relations = new RelationSet()
  for (const relation of relationList) relations.add(relation)
  const queryService = new QueryService(duck)
  try {
    await queryService.registerRelations(relationList, registrationPayloads)
  } finally {
    releaseRegistrationPayloads(registrationPayloads)
  }
  let finalSpec: AnalysisSpec = normalizedSpec
      let pivotMeta: PivotMeta | undefined
      const pivotWarnings: string[] = []
      if (normalizedSpec.pivot) {
        const pivot = normalizedSpec.pivot
        const measureNames = Array.isArray(pivot.measure) ? pivot.measure : [pivot.measure]
        const singleMeasure =
          normalizedSpec.measures?.length === 1 ? normalizedSpec.measures[0] : undefined
        const baseMeasures = measureNames.map((name) => {
          const found = normalizedSpec.measures?.find((measure) => measure.alias === name)
          if (found) return found
          if (measureNames.length === 1 && singleMeasure && !singleMeasure.alias)
            return singleMeasure
          return undefined
        })
        if (baseMeasures.some((measure) => measure === undefined))
          throw new CommandError(
            'analysis.invalid-pivot',
            `pivot.measure 必须引用 measures 中的 alias：${measureNames.join(', ')}`,
          )
        const resolvedBaseMeasures = baseMeasures as AnalysisMeasure[]
        const baseMeasureSet = new Set(resolvedBaseMeasures)
        if (normalizedSpec.having?.some((filter) => measureNames.includes(filter.column)))
          throw new CommandError(
            'analysis.invalid-pivot',
            'pivot 暂不支持对基础度量 alias 使用 having；请用 where 或对行维度 having',
          )
        const configuredPivotMax = limits().analysisPivotMaxColumns
        if (pivot.maxColumns !== undefined && pivot.maxColumns > configuredPivotMax)
          throw new CommandError(
            'analysis.pivot-max-columns',
            `pivot.maxColumns=${pivot.maxColumns} 超过上限 ${configuredPivotMax}`,
          )
        const maxColumns = pivot.maxColumns ?? configuredPivotMax
        const pivotColSpecs = pivot.cols.map((entry) =>
          typeof entry === 'string'
            ? { column: entry }
            : {
                column: entry.column,
                ...(entry.bucket ? { bucket: entry.bucket } : {}),
              },
        )
        const preflightSpec: AnalysisSpec = {
          from: normalizedSpec.from,
          ...(normalizedSpec.joins ? { joins: normalizedSpec.joins } : {}),
          ...(normalizedSpec.where ? { where: normalizedSpec.where } : {}),
          groupBy: [...pivot.cols],
          limit: maxColumns + 1,
          offset: 0,
        }
        const compiledPreflight = compileAnalysisSpec(preflightSpec, relations, {
          defaultLimit: maxColumns + 1,
          maxLimit: 10_000,
        })
        const preview = await queryService.execute(compiledPreflight.sql, {
          timeoutMs: timeoutMs(),
          maxRows: maxColumns + 1,
          maxBytes: 4 * 1024 * 1024,
        })
        let combos = preview.rows.map((row) =>
          compiledPreflight.select.map((selected) => row[selected.alias] ?? null),
        )
        combos.sort((a, b) =>
          a.map(pivotSafePart).join('\u0000').localeCompare(b.map(pivotSafePart).join('\u0000')),
        )
        let truncatedColumns = false
        if (combos.length > maxColumns) {
          truncatedColumns = true
          combos = combos.slice(0, maxColumns)
        }
        if (combos.length === 0)
          throw new CommandError('analysis.empty-pivot', 'pivot 没有可展开的列值')
        const usedAliases = new Set<string>(
          (normalizedSpec.measures ?? [])
            .filter((measure) => !baseMeasureSet.has(measure) && measure.alias)
            .map((measure) => measure.alias!),
        )
        const generatedByMeasure = new Map<
          AnalysisMeasure,
          Array<{ values: unknown[]; alias: string }>
        >()
        const generatedColumns: string[] = []
        for (const baseMeasure of resolvedBaseMeasures) {
          const baseAlias =
            baseMeasure.alias?.trim() ||
            `${baseMeasure.op}_${baseMeasure.column.replace(/[^A-Za-z0-9_]+/g, '_')}`
          const generated = combos.map((values) => {
            const base = `${baseAlias}_${values.map(pivotSafePart).join('_')}`
            let alias = base
            let suffix = 2
            while (usedAliases.has(alias)) alias = `${base}_${suffix++}`
            usedAliases.add(alias)
            generatedColumns.push(alias)
            return { values, alias }
          })
          generatedByMeasure.set(baseMeasure, generated)
        }
        const finalMeasures: AnalysisMeasure[] = []
        for (const measure of normalizedSpec.measures ?? []) {
          const generated = generatedByMeasure.get(measure)
          if (!generated) {
            finalMeasures.push(measure)
            continue
          }
          for (const item of generated) {
            finalMeasures.push({
              ...measure,
              alias: item.alias,
              caseWhen: pivotColSpecs.map((colSpec, index) => ({
                column: colSpec.column,
                value: item.values[index] ?? null,
                ...(colSpec.bucket ? { bucket: colSpec.bucket } : {}),
              })),
            })
          }
        }
        const rowGroupEntries = pivot.rows.map((token) => {
          const matched = normalizedSpec.groupBy?.find((entry) => groupByTokenOf(entry) === token)
          return matched ?? token
        })
        const filteredOrder = normalizedSpec.orderBy?.filter(
          (order) => !measureNames.includes(order.column),
        )
        if (
          normalizedSpec.orderBy &&
          filteredOrder &&
          filteredOrder.length !== normalizedSpec.orderBy.length
        )
          pivotWarnings.push('aggregate.pivot-orderby-dropped')
        const { pivot: _pivot, ...rest } = normalizedSpec
        finalSpec = {
          ...rest,
          groupBy: rowGroupEntries,
          measures: finalMeasures,
          ...(filteredOrder && filteredOrder.length > 0
            ? { orderBy: filteredOrder }
            : { orderBy: undefined }),
        }
        if (finalSpec.orderBy === undefined) delete finalSpec.orderBy
        if (truncatedColumns)
          pivotWarnings.push(`aggregate.pivot-columns-truncated:${preview.rows.length}>${maxColumns}`)
        pivotMeta = {
          rows: pivot.rows,
          cols: pivot.cols,
          measure: pivot.measure,
          generatedColumns,
          truncatedColumns,
        }
      }
      const limitsNow = limits()
      const result = await runAggregate(duck, relations, finalSpec, {
        timeoutMs: timeoutMs(),
        defaultLimit: 1000,
        maxLimit: 10_000,
        maxRows: limitsNow.analysisMaxResultRows,
        maxBytes: limitsNow.analysisMaxResultBytes,
        queryService,
        appliedOverrides: [...appliedOverrides],
      })
      if (pivotMeta) {
        result.data.pivot = pivotMeta
        result.data.spec = normalizedSpec
        result.warnings = [...new Set([...result.warnings, ...pivotWarnings])]
        result.lineage = {
          ...(isRecord(result.lineage) ? result.lineage : {}),
          spec: normalizedSpec,
          pivot: pivotMeta,
        }
      }
      return result
  return result
}

interface AggregateCursorPayload {
  v: 1
  offset: number
  limit: number
  hash: string
}

const AGG_DEFAULT_LIMIT = 1000
const AGG_MAX_LIMIT = 10_000

function encodeAggregateCursor(payload: AggregateCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

function decodeAggregateCursor(token: string): AggregateCursorPayload {
  if (!token) throw new CommandError('command.invalid', 'cursor 不能为空')
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
  } catch {
    throw new CommandError('command.invalid', 'cursor 非法（不是有效的不透明游标）')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new CommandError('command.invalid', 'cursor 非法')
  const record = parsed as Record<string, unknown>
  if (record['v'] !== 1) throw new CommandError('command.invalid', 'cursor 版本不支持')
  if (!Number.isInteger(record['offset']) || Number(record['offset']) < 0)
    throw new CommandError('command.invalid', 'cursor.offset 非法')
  if (!Number.isInteger(record['limit']) || Number(record['limit']) <= 0)
    throw new CommandError('command.invalid', 'cursor.limit 非法')
  if (typeof record['hash'] !== 'string' || !record['hash'])
    throw new CommandError('command.invalid', 'cursor.hash 非法')
  return {
    v: 1,
    offset: Number(record['offset']),
    limit: Number(record['limit']),
    hash: record['hash'],
  }
}

function aggregateCursorHash(relationHash: string, spec: AnalysisSpec): string {
  const { offset: _offset, ...rest } = spec
  return createHash('sha256')
    .update(`${relationHash}\n${stableStringify({ ...rest, offset: 0 })}`)
    .digest('hex')
    .slice(0, 32)
}

function resolveAggregatePaging(
  normalizedSpec: AnalysisSpec,
  spec: AnyRecord,
  input: AnyRecord,
  relationHash: string,
): {
  pagedSpec: AnalysisSpec
  fetchSpec: AnalysisSpec
  limit: number
  offset: number
  cursorHash: string
} {
  const rawCursor = spec['cursor'] ?? input['cursor']
  const cursor =
    rawCursor !== undefined && rawCursor !== null && rawCursor !== ''
      ? decodeAggregateCursor(String(rawCursor))
      : null
  let limit =
    normalizedSpec.limit === undefined ? AGG_DEFAULT_LIMIT : Number(normalizedSpec.limit)
  let offset = normalizedSpec.offset === undefined ? 0 : Number(normalizedSpec.offset)
  if (cursor) {
    if (normalizedSpec.limit !== undefined && limit !== cursor.limit)
      throw new CommandError(
        'command.invalid',
        'cursor 与 limit 冲突：续读必须保持相同 limit',
      )
    limit = cursor.limit
    offset = cursor.offset
  }
  if (!Number.isInteger(limit) || limit <= 0)
    throw new CommandError('analysis.invalid-limit', `limit 必须是正整数：${String(limit)}`)
  if (limit > AGG_MAX_LIMIT)
    throw new CommandError(
      'analysis.limit-too-large',
      `limit=${limit} 超过上限 ${AGG_MAX_LIMIT}`,
    )
  if (!Number.isInteger(offset) || offset < 0)
    throw new CommandError('analysis.invalid-offset', `offset 必须是非负整数：${String(offset)}`)
  const pagedSpec: AnalysisSpec = { ...normalizedSpec, limit, offset }
  const cursorHash = aggregateCursorHash(relationHash, pagedSpec)
  if (cursor && cursor.hash !== cursorHash)
    throw new CommandError('command.invalid', 'cursor 与当前查询 spec 不匹配，请重新查询')
  const fetchLimit = limit < AGG_MAX_LIMIT ? limit + 1 : limit
  return {
    pagedSpec,
    fetchSpec: { ...pagedSpec, limit: fetchLimit },
    limit,
    offset,
    cursorHash,
  }
}

function finalizeAggregateEnvelope(
  envelope: AnalysisEnvelope<AggregateData>,
  pagedSpec: AnalysisSpec,
  limit: number,
  offset: number,
  cursorHash: string,
): void {
  const data = envelope.data
  const fetchedRows = data.rows
  const hasMore = fetchedRows.length > limit
  data.rows = hasMore ? fetchedRows.slice(0, limit) : fetchedRows
  data.rowCount = data.rows.length
  data.totalRows = data.rows.length
  data.spec = pagedSpec
  data.sql = data.sql.replace(/LIMIT \d+(?=\s+OFFSET|$)/, `LIMIT ${limit}`)
  data.truncated = hasMore
  envelope.truncated = hasMore
  const unifiedData = data as unknown as Record<string, unknown>
  refreshUnifiedResultPaging(unifiedData, hasMore)
  const execution = unifiedData['execution']
  if (execution && typeof execution === 'object' && !Array.isArray(execution)) {
    ;(execution as Record<string, unknown>)['limit'] = limit
  }
  if (hasMore) {
    const nextCursor = encodeAggregateCursor({
      v: 1,
      offset: offset + limit,
      limit,
      hash: cursorHash,
    })
    data.nextCursor = nextCursor
    if (!envelope.text.includes('nextCursor=')) envelope.text += `\nnextCursor=${nextCursor}`
  } else {
    delete data.nextCursor
  }
  if (
    pagedSpec.groupBy &&
    pagedSpec.groupBy.length > 0 &&
    (data.rows.length >= 500 || hasMore)
  ) {
    const warning = `aggregate.high-cardinality-group:${data.rows.length}${hasMore ? '+' : ''}`
    envelope.warnings = [...new Set([...envelope.warnings, warning])]
  }
}

export async function analyzeAggregate(
  file: XlsxFile,
  hash: string,
  input: AnyRecord,
  options: AnalysisCommandOptions = {},
): Promise<AnalysisCommandResult> {
  const pendingRegistrationPayloads: RelationRegistrationPayload[] = []
  try {
    const storageOptions = ownedRelationOptions(options)
    const spec = applySessionOverrides(file.ref, hash, parseSpec(input))
    const extraWarnings: string[] = []
    const sourceDefs = parseSourcesSpec(spec)
    const specFrom =
      typeof spec['from'] === 'string' && spec['from'] ? spec['from'] : ''
    const baseDef = specFrom ? sourceDefs.get(specFrom) : undefined
    const baseIdentity = await sourceIdentity(file, hash, baseDef)
    const baseForeign = baseIdentity.file.ref !== file.ref
    const buildSpec: AnyRecord = baseDef
      ? {
          ...spec,
          ...(baseForeign ? { sheet: undefined, range: undefined, region: undefined, view: undefined } : {}),
          ...(baseDef.sheet ? { sheet: baseDef.sheet } : {}),
          ...(baseDef.range ? { range: baseDef.range } : {}),
          ...(baseDef.region ? { region: baseDef.region } : {}),
          ...(baseDef.view ? { view: baseDef.view } : {}),
          ...(baseDef.overrides || isRecord(spec['overrides'])
            ? { overrides: mergeOverrideSpecs(baseDef.overrides, isRecord(spec['overrides']) ? spec['overrides'] : undefined) }
            : {}),
        }
      : spec
    for (const key of ['sheet', 'range', 'region', 'view']) {
      if (buildSpec[key] === undefined) delete buildSpec[key]
    }
    const includeSummaryRows =
      spec['includeSummaryRows'] === true || baseDef?.includeSummaryRows === true
    if (includeSummaryRows) extraWarnings.push('aggregate.summary-rows-included')
    const cache = options.cache === false ? undefined : cacheOf()
    const baseCsvFast =
      isCsvPath(baseIdentity.file.path) &&
      buildSpec['range'] === undefined &&
      buildSpec['region'] === undefined &&
      (buildSpec['view'] === undefined || buildSpec['view'] === 'flat')
    let context: SourceContext | null = null
    let baseCsv: CsvTextSource | null = null
    let focused: DetectedSchema
    let baseSheetName: string
    if (baseCsvFast) {
      const csv = await csvTextSource(baseIdentity.file, baseIdentity.hash, 100)
      if (!csv) throw new CommandError('command.invalid', `不是 CSV 文件：${baseIdentity.file.ref}`)
      validateCsvSheetName(csv, typeof buildSpec['sheet'] === 'string' ? buildSpec['sheet'] : '')
      const schema = detectCsvAnalysisSchema(csv, buildSpec, extraWarnings)
      const resolved = resolveSchemaRegion(
        schema,
        baseDef?.region ?? (baseForeign ? undefined : spec['region'] ?? input['region']),
        baseDef?.view ?? (baseForeign ? undefined : spec['view']),
      )
      if (resolved.model.kind !== 'flat' || resolved.view.kind !== 'flat')
        throw new CommandError(
          'command.unsupported',
          `CSV 分析暂不支持非 flat 区域（${resolved.model.kind}/${resolved.view.kind}）`,
        )
      baseCsv = csv
      focused = focusedSchema(schema, resolved.model)
      baseSheetName = csv.sheetName
    } else {
      context = await buildSource(
        baseIdentity.file,
        baseIdentity.hash,
        baseForeign ? {} : input,
        buildSpec,
        extraWarnings,
      )
      const detected = await detectAnalysisSchema({
        engine: context.engine,
        source: context.source,
        overrides: schemaOverridesFromSpec(buildSpec),
        ...(cache ? { cache } : {}),
      })
      const { model, view } = resolveSchemaRegion(
        detected.schema,
        baseDef?.region ?? (baseForeign ? undefined : spec['region'] ?? input['region']),
        baseDef?.view ?? (baseForeign ? undefined : spec['view']),
      )
      if (model.kind !== 'flat' || view.kind !== 'flat')
        return await analyzeNonFlatDisk('aggregate', { ...input, spec }, context, detected.schema, model, view)
      focused = focusedSchema(detected.schema, model)
      baseSheetName = context.sheet.name
    }
    const normalizedSpec = normalizeAggregateSpec(spec, baseSheetName)
    const referencedTokens = collectAggregateColumnTokens(normalizedSpec)
    const baseSelectColumns = selectSourceColumnsForRelation(
      focused,
      normalizedSpec.from,
      referencedTokens,
    )
    let relation: Relation
    let fingerprint: string
    const registrationPayloads: Array<RelationRegistrationPayload | undefined> = []
    if (baseCsv) {
      const builtCsv = csvRelationFor(
        baseIdentity.file,
        baseIdentity.hash,
        baseCsv,
        focused,
        normalizedSpec.from,
        includeSummaryRows,
        baseSelectColumns,
      )
      relation = builtCsv.relation
      fingerprint = builtCsv.fingerprint
      registrationPayloads.push(undefined)
    } else {
      const builtRelation = await relationFor(
        context!,
        focused,
        normalizedSpec.from,
        includeSummaryRows,
        cache,
        baseSelectColumns,
        storageOptions === undefined,
        storageOptions,
      )
      relation = builtRelation.relation
      fingerprint = builtRelation.fingerprint
      registrationPayloads.push(builtRelation.registrationPayload)
      if (builtRelation.registrationPayload)
        pendingRegistrationPayloads.push(builtRelation.registrationPayload)
    }
    const schemas = new Map<string, DetectedSchema>([[normalizedSpec.from, focused]])
    const appliedOverrides = new Set<string>(focused.appliedOverrides)
    const joinedRelations: Relation[] = []
    const joinFingerprints: string[] = []
    for (const join of normalizedSpec.joins ?? []) {
      if (!join || typeof join !== 'object' || typeof join.relation !== 'string') continue
      if (join.relation === normalizedSpec.from) continue
      const def = sourceDefs.get(join.relation)
      const joinIdentity = await sourceIdentity(file, hash, def)
      const joinForeign = joinIdentity.file.ref !== file.ref
      const joinSpec: AnyRecord = {
        ...(def?.sheet
          ? { sheet: def.sheet }
          : joinForeign
            ? {}
            : { sheet: join.relation }),
        ...(def?.range ? { range: def.range } : {}),
        ...(def?.region ? { region: def.region } : {}),
        ...(def?.view ? { view: def.view } : {}),
        ...(def?.overrides ? { overrides: def.overrides } : {}),
      }
      const joinCsvFast =
        isCsvPath(joinIdentity.file.path) &&
        joinSpec['range'] === undefined &&
        joinSpec['region'] === undefined &&
        (joinSpec['view'] === undefined || joinSpec['view'] === 'flat')
      let joined: {
        relation: Relation
        fingerprint: string
        registrationPayload?: RelationRegistrationPayload
      }
      let joinFocused: DetectedSchema
      if (joinCsvFast) {
        const joinCsv = await csvTextSource(joinIdentity.file, joinIdentity.hash, 100)
        if (!joinCsv)
          throw new CommandError('command.invalid', `不是 CSV 文件：${joinIdentity.file.ref}`)
        validateCsvSheetName(joinCsv, typeof joinSpec['sheet'] === 'string' ? joinSpec['sheet'] : '')
        const joinSchema = detectCsvAnalysisSchema(joinCsv, joinSpec, extraWarnings)
        const joinRegion = resolveSchemaRegion(joinSchema, def?.region, def?.view)
        if (joinRegion.model.kind !== 'flat' || joinRegion.view.kind !== 'flat')
          throw new CommandError(
            'analysis.joins-require-flat-source',
            `JOIN 关系 ${join.relation} 需要 flat 区域`,
          )
        joinFocused = focusedSchema(joinSchema, joinRegion.model)
        const joinIncludeSummary = def?.includeSummaryRows === true
        const joinSelectColumns = selectSourceColumnsForRelation(
          joinFocused,
          join.relation,
          referencedTokens,
        )
        joined = csvRelationFor(
          joinIdentity.file,
          joinIdentity.hash,
          joinCsv,
          joinFocused,
          join.relation,
          joinIncludeSummary,
          joinSelectColumns,
        )
      } else {
        const joinContext = await buildSource(
          joinIdentity.file,
          joinIdentity.hash,
          {},
          joinSpec,
          extraWarnings,
        )
        const joinDetected = await detectAnalysisSchema({
          engine: joinContext.engine,
          source: joinContext.source,
          overrides: schemaOverridesFromSpec(joinSpec),
          ...(cache ? { cache } : {}),
        })
        const joinRegion = resolveSchemaRegion(
          joinDetected.schema,
          def?.region,
          def?.view,
        )
        if (joinRegion.model.kind !== 'flat' || joinRegion.view.kind !== 'flat')
          throw new CommandError(
            'analysis.joins-require-flat-source',
            `JOIN 关系 ${join.relation} 需要 flat 区域`,
          )
        joinFocused = focusedSchema(joinDetected.schema, joinRegion.model)
        const joinIncludeSummary = def?.includeSummaryRows === true
        const joinSelectColumns = selectSourceColumnsForRelation(
          joinFocused,
          join.relation,
          referencedTokens,
        )
        const joinFingerprint = schemaFingerprint(
          joinContext.source,
          joinFocused,
          joinIncludeSummary,
        )
        if (storageOptions) {
          const joinOwned = await materializeRelation({
            engine: joinContext.engine,
            source: joinContext.source,
            schema: joinFocused,
            relationName: join.relation,
            includeSummaryRows: joinIncludeSummary,
            ...(joinSelectColumns ? { selectSourceColumns: joinSelectColumns } : {}),
            ...(cache ? { cache } : {}),
            relationStorageMode: 'owned-raw-utf8',
            ...(storageOptions.ownedRawMaxBytesPerRelation !== undefined
              ? {
                  ownedRawMaxBytesPerRelation:
                    storageOptions.ownedRawMaxBytesPerRelation,
                }
              : {}),
          })
          joined = {
            relation: joinOwned,
            fingerprint: joinFingerprint,
          }
        } else {
          const joinHandle = await materializeRelation({
            engine: joinContext.engine,
            source: joinContext.source,
            schema: joinFocused,
            relationName: join.relation,
            includeSummaryRows: joinIncludeSummary,
            ...(joinSelectColumns ? { selectSourceColumns: joinSelectColumns } : {}),
            ...(cache ? { cache } : {}),
            rawRegistrationPayload: true,
            registrationFingerprint: joinFingerprint,
          })
          joined = {
            relation: joinHandle.relation,
            fingerprint: joinFingerprint,
            ...(joinHandle.registrationPayload
              ? { registrationPayload: joinHandle.registrationPayload }
              : {}),
          }
        }
      }
      const joinRelation = joined.relation
      joinedRelations.push(joinRelation)
      registrationPayloads.push(joined.registrationPayload)
      if (joined.registrationPayload)
        pendingRegistrationPayloads.push(joined.registrationPayload)
      schemas.set(join.relation, joinFocused)
      for (const item of joinFocused.appliedOverrides) appliedOverrides.add(item)
      joinFingerprints.push(`${join.relation}:${joined.fingerprint}`)
    }
    validateAggregateSemanticsMulti(normalizedSpec, schemas)
    const relationHash = `${fingerprint}|${relation.name}|joins=${joinFingerprints.join(';')}`
    const paging = resolveAggregatePaging(normalizedSpec, spec, input, relationHash)
    const queryKey = queryCacheKey({
      relationHash,
      normalizedSpec: stableStringify(paging.pagedSpec),
      engineVersion: ANALYSIS_CACHE_VERSIONS.engineVersion,
    })
    if (cache && options.cache !== false) {
      const cached = await cache.getJson<AnalysisEnvelope<AggregateData>>(queryKey)
      if (cached && cached.what === 'aggregate') {
        const withWarnings = appendWarnings(
          { ...cached, cached: true },
          extraWarnings,
          options.liveFallback === true,
        ) as AnalysisEnvelope<AggregateData>
        stampSchemaEcho(withWarnings, focused)
        return { envelope: withWarnings }
      }
    }
    const envelope = await withDuckDb((duck) =>
      executeAggregateWithDuck(
        duck,
        [relation, ...joinedRelations],
        paging.fetchSpec,
        [...appliedOverrides],
        registrationPayloads,
      ),
    )
    finalizeAggregateEnvelope(
      envelope,
      paging.pagedSpec,
      paging.limit,
      paging.offset,
      paging.cursorHash,
    )
    const finalEnvelope = appendWarnings(
      envelope as AnalysisEnvelope<unknown>,
      extraWarnings,
      options.liveFallback === true,
    ) as AnalysisEnvelope<AggregateData>
    stampSchemaEcho(finalEnvelope, focused)
    envelope.data.planVersion = focused.planVersion
    envelope.data.appliedOverrides = focused.appliedOverrides
    if (cache && options.cache !== false) await cache.putJson(queryKey, envelope)
    return { envelope: finalEnvelope }
  } catch (error) {
    wrapError(error)
  } finally {
    releaseRegistrationPayloads(pendingRegistrationPayloads)
  }
}

// ─── 轻量 inspect / 只读 SQL query / 按需 diagnose ──────────────────────
//
// 三层职责边界：
//   inspect  —— 一次返回全部 Sheet/关系/列语义/预览质量（不 profile 整表）；
//   query    —— DuckDB 执行只读 SELECT/WITH；质量提示按 EXPLAIN 计划依赖的
//               relation/column 划分 affected/unrelated，不再无差别返回 warning；
//   diagnose —— 仅在被 query 标记为相关或用户明确要求时定位异常单元格。

function parseJsonArg(raw: unknown, label: string): unknown {
  if (typeof raw === 'string' && raw.trim()) {
    try {
      return JSON.parse(raw)
    } catch {
      invalid(`${label} 不是合法 JSON`)
    }
  }
  return raw
}

function rangeRawFromSpec(input: AnyRecord, spec: AnyRecord): unknown {
  if (spec['range'] !== undefined) return spec['range']
  if (
    spec['region'] !== undefined &&
    typeof spec['region'] === 'string' &&
    /^[A-Za-z]+\d+/.test(spec['region'])
  )
    return spec['region']
  if (input['range'] !== undefined) return input['range']
  return undefined
}

function inspectSheetFromSchema(
  sheet: WasmSheetMeta,
  relationName: string,
  schema: DetectedSchema,
  extraWarnings: string[],
): AnyRecord {
  const region =
    schema.regions.find((item) => item.id === schema.primaryRegionId) ?? schema.regions[0]
  const preview = schema.preview
  const columns = schema.columns.map((column) => {
    const regionColumn = region?.columns.find((item) => item.id === column.id)
    const quality = preview?.quality[column.id]
    return {
      id: column.id,
      col: regionColumn?.col ?? formatAddress(0, column.sourceColumn).replace(/\d+$/, ''),
      name: column.name,
      header: column.name,
      type: regionColumn?.type ?? column.type,
      relationType: column.type,
      role: column.role,
      ...(column.unit ? { unit: column.unit } : {}),
      aggregatable: column.aggregatable,
      ...(column.unitUnknown ? { unitUnknown: true } : {}),
      ...(column.role === 'id' ? { key: true } : {}),
      nullable: column.nullable === true,
      typeMismatchCount: quality?.typeMismatchCount ?? 0,
      errorCount: quality?.errorCount ?? 0,
      formulaCount: quality?.formulaCount ?? 0,
      ...(preview && preview.complete === false ? { countsPreviewOnly: true } : {}),
    }
  })
  const rangeCanonical = (() => {
    const first = formatAddress(schema.range.startRow, schema.range.startColumn)
    const last = formatAddress(schema.range.endRow, schema.range.endColumn)
    return first === last ? first : `${first}:${last}`
  })()
  const warnings = [...new Set([...schema.warnings, ...extraWarnings])]
  return {
    name: sheet.name,
    id: sheet.id,
    sheetId: sheet.id,
    sheetName: sheet.name,
    relation: relationName,
    range: region?.range ?? rangeCanonical,
    headerRows: region?.headerRows ?? schema.headerRows.map((row) => row + 1),
    summaryRows: schema.summaryRows.map((row) => row + 1),
    ...(region?.dataRange ? { dataRange: region.dataRange } : {}),
    rowCount:
      region?.dataRowCount ??
      Math.max(0, schema.range.endRow - schema.range.startRow + 1 - schema.excludedRows.length),
    dataColumnCount: columns.length,
    columns,
    primaryRegionId: schema.primaryRegionId,
    regions: schema.regions.map((item) => ({
      id: item.id,
      kind: item.kind,
      range: item.range,
      ...(item.dataRange ? { dataRange: item.dataRange } : {}),
      dataRowCount: item.dataRowCount,
      dataColumnCount: item.dataColumnCount,
      needsConfirmation: item.needsConfirmation,
    })),
    views: region?.views ?? [],
    confidence: schema.confidence,
    evidence: schema.evidence,
    warnings,
    questions: schema.questions,
    confirmations: schema.confirmations,
    needsConfirmation: schema.confirmations.length > 0,
    coverage: { kind: 'exact', complete: true },
    preview: {
      rows: preview?.rows ?? 0,
      complete: preview?.complete ?? true,
      basis: preview?.complete === false ? 'preview' : 'full',
    },
    planVersion: schema.planVersion,
    appliedOverrides: schema.appliedOverrides,
    ...(region?.matrix ? { matrix: region.matrix } : {}),
  }
}

const INSPECT_PREVIEW_ROWS = 100

function expandPreviewSchemaToRows(
  schema: DetectedSchema,
  sheetName: string,
  totalRows: number,
): DetectedSchema {
  if (totalRows <= schema.range.endRow + 1) return schema
  const primaryModel = schema.regionModels.find((model) => model.id === schema.primaryRegionId)
  if (
    !primaryModel ||
    primaryModel.kind !== 'flat' ||
    primaryModel.range.endRow !== schema.range.endRow
  )
    return schema
  const fullRange: ExportRelationRange = {
    ...primaryModel.range,
    endRow: totalRows - 1,
  }
  const canonicalRange = (() => {
    const first = formatAddress(fullRange.startRow, fullRange.startColumn)
    const last = formatAddress(fullRange.endRow, fullRange.endColumn)
    return first === last ? first : `${first}:${last}`
  })()
  const oldId = primaryModel.id
  const newId = `${sheetName}!${canonicalRange}`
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
  return schema
}

async function inspectCsvSheetData(
  file: XlsxFile,
  hash: string,
  relationNameInput: string,
  requestedSheet: string,
  spec: AnyRecord,
  localWarnings: string[],
  cache: AnalysisCache | undefined,
): Promise<AnyRecord> {
  const preview = await csvInspectPreview(file, hash, INSPECT_PREVIEW_ROWS)
  if (!preview) throw new CommandError('command.invalid', `不是 CSV 文件：${file.ref}`)
  const relationName = relationNameInput || preview.sheetName
  if (preview.rowCount <= 0 || preview.columnCount <= 0)
    throw new CommandError('command.invalid', `工作表 ${preview.sheetName} 为空，无法分析`)
  if (
    requestedSheet &&
    requestedSheet !== preview.sheetName &&
    requestedSheet.toLowerCase() !== preview.sheetName.toLowerCase() &&
    requestedSheet !== 'sheet-1'
  )
    throw new CommandError('command.not-found', `工作表不存在：${requestedSheet}（可用：${preview.sheetName}）`)
  const overrides = schemaOverridesFromSpec(spec)
  const cacheKey = cache
    ? structureCacheKey(
        `${hash}|csv-inspect|${preview.sheetName}|preview=${INSPECT_PREVIEW_ROWS}|overrides=${stableStringify(overrides)}`,
        ANALYSIS_CACHE_VERSIONS.structure,
      )
    : null
  let schema: DetectedSchema | null = null
  if (cache && cacheKey) {
    const cached = await cache.getJson<DetectedSchema>(cacheKey)
    if (
      cached &&
      cached.schemaVersion === 1 &&
      Array.isArray(cached.regionModels) &&
      cached.sheetName === preview.sheetName
    )
      schema = cached
  }
  if (!schema) {
    const maxColumnsRaw = Number(spec['maxColumns'] ?? 200)
    const maxColumns = Number.isInteger(maxColumnsRaw) && maxColumnsRaw > 0 ? maxColumnsRaw : 200
    let columnCount = preview.columnCount
    if (columnCount > maxColumns) {
      localWarnings.push(`schema.columns-truncated:${columnCount}>${maxColumns}`)
      columnCount = maxColumns
    }
    const cells: LiveCell[] = []
    for (let rowIndex = 0; rowIndex < preview.preview.length; rowIndex += 1) {
      const row = preview.preview[rowIndex] ?? []
      for (let column = 0; column < Math.min(columnCount, row.length); column += 1) {
        const text = row[column] ?? ''
        if (text === '') continue
        cells.push({
          row: rowIndex,
          column,
          value: isNumericCell(text) ? Number(text) : text,
        })
      }
    }
    const snapshot: LiveSnapshot = {
      sheetId: 'sheet-1',
      sheetName: preview.sheetName,
      range: {
        startRow: 0,
        endRow: Math.max(0, preview.preview.length - 1),
        startColumn: 0,
        endColumn: columnCount - 1,
      },
      cells,
    }
    const built = buildLivePreview(snapshot)
    schema = detectSchema({
      descriptor: { ...built.descriptor, totalRows: preview.rowCount },
      batches: built.batches,
      ...(overrides ? { overrides } : {}),
    })
    schema = expandPreviewSchemaToRows(schema, preview.sheetName, preview.rowCount)
    const quality: NonNullable<DetectedSchema['preview']>['quality'] = {}
    for (const column of schema.columns) {
      quality[column.id] = {
        typeMismatchCount: 0,
        errorCount: 0,
        formulaCount: 0,
        cachedFormulaExported: 0,
      }
    }
    schema.preview = {
      rows: preview.preview.length,
      complete: preview.rowCount <= preview.preview.length,
      quality,
    }
    if (cache && cacheKey) await cache.putJson(cacheKey, schema)
  }
  const sheetMeta: WasmSheetMeta = {
    id: 'sheet-1',
    name: preview.sheetName,
    rowCount: preview.rowCount,
    columnCount: preview.columnCount,
    columnWidths: [],
    defaultRowHeight: null,
    defaultColumnWidth: null,
    valueRowCount: preview.rowCount,
    valueColumnCount: preview.columnCount,
  }
  return {
    ...inspectSheetFromSchema(sheetMeta, relationName, schema, localWarnings),
    source: file.ref,
    sourceName: relationName,
  }
}

function isCsvFlatFastPath(file: XlsxFile, input: AnyRecord, spec: AnyRecord): boolean {
  return (
    isCsvPath(file.path) &&
    rangeRawFromSpec(input, spec) === undefined &&
    spec['region'] === undefined &&
    (spec['view'] === undefined || spec['view'] === 'flat')
  )
}

function detectCsvAnalysisSchema(
  csv: CsvTextSource,
  spec: AnyRecord,
  extraWarnings: string[],
): DetectedSchema {
  if (csv.rowCount <= 0 || csv.columnCount <= 0)
    throw new CommandError('command.invalid', `工作表 ${csv.sheetName} 为空，无法分析`)
  const maxColumnsRaw = Number(spec['maxColumns'] ?? 200)
  const maxColumns =
    Number.isInteger(maxColumnsRaw) && maxColumnsRaw > 0 ? maxColumnsRaw : 200
  let columnCount = csv.columnCount
  if (columnCount > maxColumns) {
    extraWarnings.push(`schema.columns-truncated:${columnCount}>${maxColumns}`)
    columnCount = maxColumns
  }
  const cells: LiveCell[] = []
  for (let rowIndex = 0; rowIndex < csv.preview.length; rowIndex += 1) {
    const row = csv.preview[rowIndex] ?? []
    for (let column = 0; column < Math.min(columnCount, row.length); column += 1) {
      const text = row[column] ?? ''
      if (text === '') continue
      cells.push({
        row: rowIndex,
        column,
        value: isNumericCell(text) ? Number(text) : text,
      })
    }
  }
  const snapshot: LiveSnapshot = {
    sheetId: 'sheet-1',
    sheetName: csv.sheetName,
    range: {
      startRow: 0,
      endRow: Math.max(0, csv.preview.length - 1),
      startColumn: 0,
      endColumn: columnCount - 1,
    },
    cells,
  }
  const built = buildLivePreview(snapshot)
  const overrides = schemaOverridesFromSpec(spec)
  let schema = detectSchema({
    descriptor: { ...built.descriptor, totalRows: csv.rowCount },
    batches: built.batches,
    ...(overrides ? { overrides } : {}),
  })
  schema = expandPreviewSchemaToRows(schema, csv.sheetName, csv.rowCount)
  const quality: NonNullable<DetectedSchema['preview']>['quality'] = {}
  for (const column of schema.columns) {
    quality[column.id] = {
      typeMismatchCount: 0,
      errorCount: 0,
      formulaCount: 0,
      cachedFormulaExported: 0,
    }
  }
  schema.preview = {
    rows: csv.preview.length,
    complete: csv.rowCount <= csv.preview.length,
    quality,
  }
  return schema
}

function validateCsvSheetName(csv: CsvTextSource, requested: string): void {
  if (
    requested &&
    requested !== csv.sheetName &&
    requested.toLowerCase() !== csv.sheetName.toLowerCase() &&
    requested !== 'sheet-1'
  )
    throw new CommandError(
      'command.not-found',
      `工作表不存在：${requested}（可用：${csv.sheetName}）`,
    )
}

function buildCsvRelation(
  file: XlsxFile,
  hash: string,
  csv: CsvTextSource,
  schema: DetectedSchema,
  relationName: string,
  includeSummaryRows: boolean,
  selectSourceColumns?: readonly number[],
): Relation {
  const requestedColumns = selectSourceColumns ? new Set(selectSourceColumns) : null
  let selectedSchemaColumns = requestedColumns
    ? schema.columns.filter((column) => requestedColumns.has(column.sourceColumn))
    : schema.columns
  if (selectedSchemaColumns.length === 0) selectedSchemaColumns = schema.columns
  const ordered = selectedSchemaColumns
    .slice()
    .sort((a, b) => a.sourceColumn - b.sourceColumn)
  const descriptorColumns: Xrb1SchemaColumn[] = ordered.map((column, ordinal) => ({
    ordinal,
    sourceColumn: column.sourceColumn,
    name: column.name,
    type: exportColumnTypeForSchema(column.type),
  }))
  const overrides: Record<string, RelationColumnOverride> = {}
  const columnNames: Record<string, string> = {}
  for (const column of ordered) {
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
  const rowRange: ExportRelationRange = {
    startRow: 0,
    endRow: Math.max(0, csv.rowCount - 1),
    startColumn: 0,
    endColumn: Math.max(0, schema.range.endColumn),
  }
  const buildBatch = (
    rows: string[][],
    startRow: number,
    sequence: number,
    done: boolean,
  ): Xrb1ColumnarBatch => {
    const rowCount = rows.length
    const columns: Xrb1ColumnBuffer[] = []
    const sideRecords: Xrb1SideRecord[] = []
    for (let ordinal = 0; ordinal < ordered.length; ordinal += 1) {
      const schemaColumn = ordered[ordinal]!
      const sourceColumn = schemaColumn.sourceColumn
      const type = schemaColumn.type
      if (type === 'null') {
        columns.push({
          ordinal,
          type: 'null',
          rowCount,
          hasNulls: true,
          validity: null,
        })
        continue
      }
      if (type === 'unknown') {
        const kinds = new Uint8Array(rowCount)
        const values: Array<number | bigint | boolean | string | null> = new Array(rowCount).fill(null)
        let hasNulls = false
        for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
          const text = rows[rowIndex]?.[sourceColumn] ?? ''
          if (text === '') {
            hasNulls = true
            continue
          }
          if (isNumericCell(text)) {
            kinds[rowIndex] = Xrb1MixedKind.Float64
            values[rowIndex] = Number(text)
          } else {
            kinds[rowIndex] = Xrb1MixedKind.Utf8
            values[rowIndex] = text
          }
        }
        columns.push({
          ordinal,
          type: 'mixed',
          rowCount,
          hasNulls,
          kinds,
          values,
          validity: null,
        } as Xrb1ColumnBuffer)
        continue
      }
      const validity = new Uint8Array(Math.ceil(rowCount / 8))
      let hasNulls = false
      if (type === 'number') {
        const typed = new Float64Array(rowCount)
        for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
          const text = rows[rowIndex]?.[sourceColumn] ?? ''
          if (text === '') {
            hasNulls = true
            continue
          }
          if (isNumericCell(text)) {
            const value = Number(text)
            if (Number.isFinite(value)) {
              typed[rowIndex] = value
              validity[rowIndex >> 3]! |= 1 << (rowIndex & 7)
              continue
            }
          }
          hasNulls = true
          sideRecords.push({
            kind: Xrb1SideKind.TypeMismatch,
            flags: 1,
            columnOrdinal: ordinal,
            rowOffset: rowIndex,
            aux: text,
          })
        }
        columns.push({
          ordinal,
          type: 'float64',
          rowCount,
          hasNulls,
          values: typed,
          validity,
        } as Xrb1ColumnBuffer)
      } else if (type === 'int64') {
        const typed = new BigInt64Array(rowCount)
        for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
          const text = rows[rowIndex]?.[sourceColumn] ?? ''
          if (text === '') {
            hasNulls = true
            continue
          }
          if (isNumericCell(text)) {
            const value = Number(text)
            if (Number.isFinite(value)) {
              typed[rowIndex] = BigInt(Math.trunc(value))
              validity[rowIndex >> 3]! |= 1 << (rowIndex & 7)
              continue
            }
          }
          hasNulls = true
          sideRecords.push({
            kind: Xrb1SideKind.TypeMismatch,
            flags: 1,
            columnOrdinal: ordinal,
            rowOffset: rowIndex,
            aux: text,
          })
        }
        columns.push({
          ordinal,
          type: 'int64',
          rowCount,
          hasNulls,
          values: typed,
          validity,
        } as Xrb1ColumnBuffer)
      } else if (type === 'boolean') {
        const typed = new Uint8Array(rowCount)
        for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
          const text = rows[rowIndex]?.[sourceColumn] ?? ''
          if (text === '') {
            hasNulls = true
            continue
          }
          // CSV 基线把 true/false 写成 inlineStr 文本，严格 bool 列按类型不匹配处理。
          hasNulls = true
          sideRecords.push({
            kind: Xrb1SideKind.TypeMismatch,
            flags: 1,
            columnOrdinal: ordinal,
            rowOffset: rowIndex,
            aux: text,
          })
        }
        columns.push({
          ordinal,
          type: 'bool',
          rowCount,
          hasNulls,
          values: typed,
          validity,
        } as Xrb1ColumnBuffer)
      } else {
        const strings: Array<string | null> = new Array(rowCount).fill(null)
        for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
          const text = rows[rowIndex]?.[sourceColumn] ?? ''
          if (text === '') {
            hasNulls = true
            continue
          }
          strings[rowIndex] = text
          validity[rowIndex >> 3]! |= 1 << (rowIndex & 7)
        }
        columns.push({
          ordinal,
          type: 'utf8',
          rowCount,
          hasNulls,
          values: strings,
          validity,
        } as Xrb1ColumnBuffer)
      }
    }
    return {
      sequence,
      rowOffset: startRow,
      sourceStartRow: 0,
      rowCount,
      done,
      status: 'ok',
      schemaHash: 0,
      columns,
      sideRecords,
    }
  }
  const batches: Xrb1ColumnarBatch[] = []
  const batchSize = 4096
  let pending: string[][] = []
  let rowBase = 0
  let sequence = 0
  for (const row of csvRows(csv.text, csv.dialect.delimiter)) {
    pending.push(row)
    if (pending.length >= batchSize) {
      batches.push(buildBatch(pending, rowBase, sequence, false))
      rowBase += pending.length
      sequence += 1
      pending = []
    }
  }
  if (pending.length > 0) {
    batches.push(buildBatch(pending, rowBase, sequence, true))
  } else if (batches.length > 0) {
    batches[batches.length - 1]!.done = true
  }
  const limitsNow = limits()
  return buildRelation({
    id: relationName,
    name: relationName,
    ref: file.ref,
    contentHash: hash,
    descriptor: {
      sheetId: 'sheet-1',
      sheetName: csv.sheetName,
      range: rowRange,
      date1904: false,
      columns: descriptorColumns,
      totalRows: csv.rowCount,
    },
    batches,
    columnNames,
    overrides,
    excludedRows,
    warnings: schema.warnings,
    anomalyBudget: {
      maxItems: limitsNow.analysisAnomalyIndexMaxItems,
      maxBytes: limitsNow.analysisAnomalyIndexMaxBytes,
      rawValueMaxChars: limitsNow.analysisAnomalyRawValueMaxChars,
    },
  })
}

function csvRelationFor(
  file: XlsxFile,
  hash: string,
  csv: CsvTextSource,
  schema: DetectedSchema,
  relationName: string,
  includeSummaryRows: boolean,
  selectSourceColumns?: readonly number[],
): { relation: Relation; fingerprint: string } {
  const sourceForFingerprint: AnalysisSource = {
    ref: file.ref,
    contentHash: hash,
    sessionId: 'csv',
    sheetId: 'sheet-1',
    sheetName: csv.sheetName,
    range: schema.range,
  }
  const fingerprint = schemaFingerprint(sourceForFingerprint, schema, includeSummaryRows)
  const selectedKey = selectSourceColumns
    ? [...selectSourceColumns].sort((a, b) => a - b).join(',')
    : '*'
  const cacheKey = `${fingerprint}|name=${relationName}|cols=${selectedKey}`
  const memoryHit = getCachedRelation(cacheKey)
  if (memoryHit) {
    return { relation: memoryHit, fingerprint }
  }
  const relation = buildCsvRelation(
    file,
    hash,
    csv,
    schema,
    relationName,
    includeSummaryRows,
    selectSourceColumns,
  )
  setCachedRelation(cacheKey, relation)
  return { relation, fingerprint }
}

export async function analyzeInspect(
  file: XlsxFile,
  hash: string,
  input: AnyRecord,
  options: AnalysisCommandOptions = {},
): Promise<{ envelope: AnalysisEnvelope<Record<string, unknown>> }> {
  try {
    const spec = applySessionOverrides(file.ref, hash, parseSpec(input))
    const cache = options.cache === false ? undefined : cacheOf()
    const sourceDefs = parseSourcesSpec(spec)
    const extraWarnings: string[] = []
    const sheets: AnyRecord[] = []
    if (sourceDefs.size > 0) {
      for (const def of sourceDefs.values()) {
        const identity = await sourceIdentity(file, hash, def)
        const localWarnings: string[] = []
        const mainOverrides =
          !def.ref && isRecord(spec['overrides']) ? spec['overrides'] : undefined
        const mergedOverrides = mergeOverrideSpecs(def.overrides, mainOverrides)
        const buildSpec: AnyRecord = {
          ...(def.sheet ? { sheet: def.sheet } : {}),
          ...(def.range ? { range: def.range } : {}),
          ...(def.region ? { region: def.region } : {}),
          ...(def.view ? { view: def.view } : {}),
          ...(mergedOverrides ? { overrides: mergedOverrides } : {}),
          ...(spec['maxColumns'] !== undefined ? { maxColumns: spec['maxColumns'] } : {}),
        }
        const requestedSheet =
          typeof buildSpec['sheet'] === 'string' ? String(buildSpec['sheet']) : ''
        if (
          isCsvPath(identity.file.path) &&
          buildSpec['range'] === undefined &&
          buildSpec['region'] === undefined &&
          (buildSpec['view'] === undefined || buildSpec['view'] === 'flat')
        ) {
          const sheet = await inspectCsvSheetData(
            identity.file,
            identity.hash,
            def.name,
            requestedSheet,
            buildSpec,
            localWarnings,
            cache,
          )
          extraWarnings.push(...localWarnings)
          sheets.push({
            ...sheet,
            sourceName: def.name,
            includeSummaryRows: def.includeSummaryRows === true,
          })
          continue
        }
        const context = await buildSource(
          identity.file,
          identity.hash,
          def.ref ? {} : input,
          buildSpec,
          localWarnings,
        )
        const detected = await detectAnalysisSchema({
          engine: context.engine,
          source: context.source,
          overrides: schemaOverridesFromSpec(buildSpec),
          ...(cache ? { cache } : {}),
        })
        extraWarnings.push(...localWarnings)
        sheets.push({
          ...inspectSheetFromSchema(context.sheet, def.name, detected.schema, localWarnings),
          source: identity.file.ref,
          sourceName: def.name,
          includeSummaryRows: def.includeSummaryRows === true,
        })
      }
    } else {
      const mainSheetRequested =
        typeof spec['sheet'] === 'string' ? spec['sheet'] : ''
      const mainRangeRaw = rangeRawFromSpec(input, spec)
      if (
        isCsvPath(file.path) &&
        mainRangeRaw === undefined &&
        spec['region'] === undefined &&
        (spec['view'] === undefined || spec['view'] === 'flat')
      ) {
        const localWarnings: string[] = []
        const sheet = await inspectCsvSheetData(
          file,
          hash,
          '',
          mainSheetRequested,
          spec,
          localWarnings,
          cache,
        )
        extraWarnings.push(...localWarnings)
        sheets.push({ ...sheet, sourceName: sheet['name'] })
      }
      if (sheets.length === 0) {
      const battery = await wasmSession(file, hash)
      if (!battery)
        throw new CommandError(
          'engine.unavailable',
          '分析引擎需要 wasm 引擎（当前不可用），无法读取工作簿数据',
        )
      const requestedSheet = typeof spec['sheet'] === 'string' ? spec['sheet'] : ''
      const allSheets = battery.meta.sheets ?? []
      let target: WasmSheetMeta[]
      if (requestedSheet) {
        const resolved = resolveSheet(battery.meta, requestedSheet)
        if (!resolved)
          throw new CommandError(
            'command.not-found',
            `工作表不存在：${requestedSheet}（可用：${allSheets.map((item) => item.name).join(' / ')}）`,
          )
        target = [resolved]
      } else {
        target = allSheets
      }
      if (target.length === 0) invalid('工作簿没有可分析的工作表')
      const rangeRaw = rangeRawFromSpec(input, spec)
      for (const sheet of target) {
        const localWarnings: string[] = []
        const context = await buildSourceForSheet(
          file,
          hash,
          battery,
          sheet,
          rangeRaw,
          localWarnings,
          spec['maxColumns'],
        )
        const detected = await detectAnalysisSchema({
          engine: context.engine,
          source: context.source,
          overrides: schemaOverridesFromSpec(spec),
          ...(cache ? { cache } : {}),
        })
        extraWarnings.push(...localWarnings)
        sheets.push({
          ...inspectSheetFromSchema(sheet, sheet.name, detected.schema, localWarnings),
          source: file.ref,
          sourceName: sheet.name,
        })
      }
      }
    }
    return { envelope: buildInspectEnvelope(sheets, extraWarnings, options) }
  } catch (error) {
    wrapError(error)
  }
}

function buildInspectEnvelope(
  sheets: AnyRecord[],
  extraWarnings: string[],
  options: AnalysisCommandOptions = {},
): AnalysisEnvelope<Record<string, unknown>> {
    const relations = sheets.map((sheet) => ({
      name: sheet['relation'],
      source: sheet['source'],
      sheet: sheet['name'],
      range: sheet['range'],
      rowCount: sheet['rowCount'],
    }))
    const allWarnings = [
      ...new Set([...sheets.flatMap((sheet) => sheet['warnings'] as string[]), ...extraWarnings]),
    ]
    const previewComplete = sheets.every(
      (sheet) => (sheet['preview'] as { complete?: boolean } | undefined)?.complete !== false,
    )
    const lines: string[] = []
    for (const sheet of sheets) {
      const cols = sheet['columns'] as AnyRecord[]
      lines.push(
        `sheet=${String(sheet['name'])} relation=${String(sheet['relation'])} range=${String(sheet['range'])} rows=${String(sheet['rowCount'])} cols=${cols.length} confidence=${String(sheet['confidence'])} preview=${(sheet['preview'] as { rows?: number }).rows ?? 0}`,
      )
      for (const column of cols) {
        const counts: string[] = []
        if (Number(column['typeMismatchCount'] ?? 0) > 0)
          counts.push(`typeMismatch=${String(column['typeMismatchCount'])}`)
        if (Number(column['errorCount'] ?? 0) > 0)
          counts.push(`errors=${String(column['errorCount'])}`)
        if (Number(column['formulaCount'] ?? 0) > 0)
          counts.push(`formulas=${String(column['formulaCount'])}`)
        lines.push(
          `  ${String(column['id'])}\t${String(column['col'])}\t${String(column['name'])}\ttype=${String(column['relationType'])} role=${String(column['role'])}` +
            `${column['unit'] ? ` unit=${String(column['unit'])}` : ''}` +
            `${column['unitUnknown'] ? ' unitUnknown=true' : ''}` +
            `${column['aggregatable'] ? ' aggregatable=true' : ''}` +
            `${counts.length > 0 ? ` ${counts.join(' ')}` : ''}`,
        )
      }
      if (sheet['needsConfirmation'] === true) lines.push('  needsConfirmation=true')
    }
    const data: Record<string, unknown> = {
      sheets,
      relations,
      coverage: {
        kind: 'exact',
        complete: true,
        structureComplete: true,
        previewComplete,
      },
      warnings: allWarnings,
    }
    const envelope: AnalysisEnvelope<Record<string, unknown>> = {
      what: 'inspect',
      text: lines.join('\n'),
      data,
      warnings: allWarnings,
      coverage: { kind: 'exact', complete: true },
      lineage: {
        relations,
        previewComplete,
      },
    }
  return appendWarnings(
    envelope as AnalysisEnvelope<unknown>,
    [],
    options.liveFallback === true,
  ) as AnalysisEnvelope<Record<string, unknown>>
}

function selectSourceColumnsForSql(
  schema: DetectedSchema,
  tokens: readonly string[],
  hasStar: boolean,
): number[] | undefined {
  const totalCells =
    (schema.range.endRow - schema.range.startRow + 1) * schema.columns.length
  if (hasStar || totalCells < 10_000) return undefined
  const tokenSet = new Set(tokens)
  const selected = new Set<number>()
  for (const column of schema.columns) {
    if (tokenSet.has(column.id.toLowerCase()) || tokenSet.has(column.name.toLowerCase()))
      selected.add(column.sourceColumn)
  }
  if (selected.size === 0 || selected.size >= schema.columns.length) return undefined
  return [...selected].sort((a, b) => a - b)
}

interface BuiltQueryRelation {
  relation: Relation
  fingerprint: string
  appliedOverrides: string[]
  registrationPayload?: RelationRegistrationPayload
}

async function buildQueryRelations(
  file: XlsxFile,
  hash: string,
  input: AnyRecord,
  spec: AnyRecord,
  tokens: readonly string[],
  hasStar: boolean,
  extraWarnings: string[],
  cache: AnalysisCache | undefined,
  relationOptions?: RelationCacheOptions,
): Promise<BuiltQueryRelation[]> {
  const sourceDefs = parseSourcesSpec(spec)
  const built: BuiltQueryRelation[] = []
  try {
  const names = new Set<string>()
  const addRelation = async (
    context: SourceContext,
    schema: DetectedSchema,
    relationName: string,
    includeSummaryRows: boolean,
  ): Promise<void> => {
    if (names.has(relationName)) invalid(`查询关系名重复：${relationName}`)
    names.add(relationName)
    const selection = selectSourceColumnsForSql(schema, tokens, hasStar)
    const { relation, fingerprint, registrationPayload } = await relationFor(
      context,
      schema,
      relationName,
      includeSummaryRows,
      cache,
      selection,
      relationOptions === undefined,
      relationOptions,
    )
    built.push({
      relation,
      fingerprint,
      appliedOverrides: schema.appliedOverrides,
      ...(registrationPayload ? { registrationPayload } : {}),
    })
  }
  if (sourceDefs.size > 0) {
    const tokenSet = new Set(tokens.map((token) => token.toLowerCase()))
    const selectedDefs = [...sourceDefs.values()].filter(
      (def) => sourceDefs.size === 1 || tokenSet.has(def.name.toLowerCase()),
    )
    for (const def of selectedDefs) {
      const identity = await sourceIdentity(file, hash, def)
      const localWarnings: string[] = []
      const mainOverrides =
        !def.ref && isRecord(spec['overrides']) ? spec['overrides'] : undefined
      const mergedOverrides = mergeOverrideSpecs(def.overrides, mainOverrides)
      const buildSpec: AnyRecord = {
        ...(def.sheet ? { sheet: def.sheet } : {}),
        ...(def.range ? { range: def.range } : {}),
        ...(def.region ? { region: def.region } : {}),
        ...(def.view ? { view: def.view } : {}),
        ...(mergedOverrides ? { overrides: mergedOverrides } : {}),
        ...(spec['maxColumns'] !== undefined ? { maxColumns: spec['maxColumns'] } : {}),
      }
      const csvFast =
        isCsvPath(identity.file.path) &&
        buildSpec['range'] === undefined &&
        buildSpec['region'] === undefined &&
        (buildSpec['view'] === undefined || buildSpec['view'] === 'flat')
      if (csvFast) {
        const csv = await csvTextSource(identity.file, identity.hash, 100)
        if (!csv) throw new CommandError('command.invalid', `不是 CSV 文件：${identity.file.ref}`)
        validateCsvSheetName(csv, typeof buildSpec['sheet'] === 'string' ? buildSpec['sheet'] : '')
        const schema = detectCsvAnalysisSchema(csv, buildSpec, localWarnings)
        const { model, view } = resolveSchemaRegion(
          schema,
          def.region ?? buildSpec['region'],
          def.view ?? buildSpec['view'],
        )
        if (model.kind !== 'flat' || view.kind !== 'flat')
          throw new CommandError(
            'analysis.query-requires-flat-source',
            `查询数据源 ${def.name} 需要 flat 区域（当前 ${model.kind}/${view.kind}）`,
          )
        const focused = focusedSchema(schema, model)
        const includeSummaryRows =
          def.includeSummaryRows === true || spec['includeSummaryRows'] === true
        if (includeSummaryRows && !def.ref) localWarnings.push('aggregate.summary-rows-included')
        extraWarnings.push(...localWarnings)
        const selection = selectSourceColumnsForSql(focused, tokens, hasStar)
        const csvBuilt = csvRelationFor(
          identity.file,
          identity.hash,
          csv,
          focused,
          def.name,
          includeSummaryRows,
          selection,
        )
        built.push({
          relation: csvBuilt.relation,
          fingerprint: csvBuilt.fingerprint,
          appliedOverrides: focused.appliedOverrides,
        })
        continue
      }
      const context = await buildSource(
        identity.file,
        identity.hash,
        def.ref ? {} : input,
        buildSpec,
        localWarnings,
      )
      const detected = await detectAnalysisSchema({
        engine: context.engine,
        source: context.source,
        overrides: schemaOverridesFromSpec(buildSpec),
        ...(cache ? { cache } : {}),
      })
      const { model, view } = resolveSchemaRegion(
        detected.schema,
        def.region ?? buildSpec['region'],
        def.view ?? buildSpec['view'],
      )
      if (model.kind !== 'flat' || view.kind !== 'flat')
        throw new CommandError(
          'analysis.query-requires-flat-source',
          `查询数据源 ${def.name} 需要 flat 区域（当前 ${model.kind}/${view.kind}）`,
        )
      const focused = focusedSchema(detected.schema, model)
      const includeSummaryRows =
        def.includeSummaryRows === true || spec['includeSummaryRows'] === true
      if (includeSummaryRows && !def.ref) localWarnings.push('aggregate.summary-rows-included')
      extraWarnings.push(...localWarnings)
      await addRelation(context, focused, def.name, includeSummaryRows)
    }
  } else {
    if (isCsvFlatFastPath(file, input, spec)) {
      const csv = await csvTextSource(file, hash, 100)
      if (!csv) throw new CommandError('command.invalid', `不是 CSV 文件：${file.ref}`)
      const requestedSheet =
        typeof spec['sheet'] === 'string'
          ? spec['sheet']
          : typeof input['sheet'] === 'string'
            ? input['sheet']
            : ''
      validateCsvSheetName(csv, requestedSheet)
      const schema = detectCsvAnalysisSchema(csv, spec, extraWarnings)
      const { model, view } = resolveSchemaRegion(schema, spec['region'], spec['view'])
      if (model.kind !== 'flat' || view.kind !== 'flat')
        throw new CommandError(
          'analysis.query-requires-flat-source',
          `查询工作表 ${csv.sheetName} 需要 flat 区域（当前 ${model.kind}/${view.kind}）`,
        )
      const focused = focusedSchema(schema, model)
      const includeSummaryRows = spec['includeSummaryRows'] === true
      if (includeSummaryRows) extraWarnings.push('aggregate.summary-rows-included')
      const selection = selectSourceColumnsForSql(focused, tokens, hasStar)
      const csvBuilt = csvRelationFor(
        file,
        hash,
        csv,
        focused,
        csv.sheetName,
        includeSummaryRows,
        selection,
      )
      built.push({
        relation: csvBuilt.relation,
        fingerprint: csvBuilt.fingerprint,
        appliedOverrides: focused.appliedOverrides,
      })
      return built
    }
    const battery = await wasmSession(file, hash)
    if (!battery)
      throw new CommandError(
        'engine.unavailable',
        '分析引擎需要 wasm 引擎（当前不可用），无法读取工作簿数据',
      )
    const allSheets = battery.meta.sheets ?? []
    const requestedSheet = typeof spec['sheet'] === 'string' ? spec['sheet'] : ''
    let target: WasmSheetMeta[]
    if (requestedSheet) {
      const resolved = resolveSheet(battery.meta, requestedSheet)
      if (!resolved)
        throw new CommandError(
          'command.not-found',
          `工作表不存在：${requestedSheet}（可用：${allSheets.map((item) => item.name).join(' / ')}）`,
        )
      target = [resolved]
    } else {
      const tokenSet = new Set(tokens)
      const matched = allSheets.filter(
        (sheet) =>
          tokenSet.has(sheet.name.toLowerCase()) || tokenSet.has(sheet.id.toLowerCase()),
      )
      target = matched.length > 0 ? matched : allSheets.length === 1 ? [allSheets[0]!] : []
    }
    const rangeRaw = rangeRawFromSpec(input, spec)
    for (const sheet of target) {
      const localWarnings: string[] = []
      const context = await buildSourceForSheet(
        file,
        hash,
        battery,
        sheet,
        rangeRaw,
        localWarnings,
        spec['maxColumns'],
      )
      const detected = await detectAnalysisSchema({
        engine: context.engine,
        source: context.source,
        overrides: schemaOverridesFromSpec(spec),
        ...(cache ? { cache } : {}),
      })
      const { model, view } = resolveSchemaRegion(detected.schema, spec['region'], spec['view'])
      if (model.kind !== 'flat' || view.kind !== 'flat')
        throw new CommandError(
          'analysis.query-requires-flat-source',
          `查询工作表 ${sheet.name} 需要 flat 区域（当前 ${model.kind}/${view.kind}）`,
        )
      const focused = focusedSchema(detected.schema, model)
      const includeSummaryRows = spec['includeSummaryRows'] === true
      if (includeSummaryRows) localWarnings.push('aggregate.summary-rows-included')
      extraWarnings.push(...localWarnings)
      await addRelation(context, focused, sheet.name, includeSummaryRows)
    }
  }
  return built
  } catch (error) {
    releaseRegistrationPayloads(built.map((item) => item.registrationPayload))
    throw error
  }
}

interface QueryItem {
  name?: string
  guarded: GuardedSql
  limit: number
}

function resolveQueryLimit(raw: unknown, maxLimit: number, fallback: number): number {
  const value = raw === undefined || raw === null || raw === '' ? fallback : Number(raw)
  if (!Number.isInteger(value) || value <= 0)
    throw new CommandError('analysis.invalid-limit', `limit 必须是正整数：${String(raw)}`)
  if (value > maxLimit)
    throw new CommandError(
      'analysis.limit-too-large',
      `limit=${value} 超过上限 ${maxLimit}`,
    )
  return value
}

function stripCodePrefix(code: string, message: string): string {
  return message.startsWith(`${code}: `) ? message.slice(code.length + 2) : message
}

function queryFailureInfo(error: unknown): { code: string; message: string } {
  if (error instanceof CommandError)
    return { code: error.code, message: stripCodePrefix(error.code, error.message) }
  if (error instanceof SqlQueryError)
    return { code: error.code, message: stripCodePrefix(error.code, error.message) }
  const coded = error as { code?: unknown; message?: unknown } | null
  if (
    coded &&
    coded.code === 'engine.duckdb-query-failed' &&
    typeof coded.message === 'string'
  ) {
    return {
      code: 'analysis.query-failed',
      message: coded.message.replace(/^DuckDB 查询失败：/, ''),
    }
  }
  if (coded && typeof coded.code === 'string' && typeof coded.message === 'string')
    return { code: coded.code, message: stripCodePrefix(coded.code, coded.message) }
  return {
    code: 'analysis.query-failed',
    message: error instanceof Error ? error.message : String(error),
  }
}

function mapQueryFailure(error: unknown): never {
  const info = queryFailureInfo(error)
  throw new CommandError(info.code, info.message)
}

interface ExecutedQuery {
  result: Record<string, unknown>
  envelope: AnalysisEnvelope<Record<string, unknown>>
}

async function executeReadOnlyQueries(
  duck: DuckDbEngine,
  built: readonly BuiltQueryRelation[],
  items: readonly QueryItem[],
  extraWarnings: string[],
  options: AnalysisCommandOptions,
): Promise<{ results: ExecutedQuery[] }> {
  const relations = built.map((item) => item.relation)
  const registrationPayloads = built.map((item) => item.registrationPayload)
  const limitsNow = limits()
  const queryService = new QueryService(duck)
  try {
    await queryService.registerRelations(relations, registrationPayloads)
  } finally {
    releaseRegistrationPayloads(registrationPayloads)
  }
  const outputs: ExecutedQuery[] = []
  for (const item of items) {
    try {
    if (analysisServiceTestHooks?.beforeQueryExecute)
      await analysisServiceTestHooks.beforeQueryExecute(relations, item.guarded.sql)
    const explainSql = `EXPLAIN (FORMAT json) ${item.guarded.sql}`
    const relationSpecs = relations.map((relation) => ({
      name: relation.name,
      columns: relation.columns.map((column) => ({
        id: column.id,
        name: column.name,
      })),
    }))
    const resolution = resolveSqlAst(item.guarded.ast, relationSpecs)
    if (resolution.unresolvedRelations.length > 0) {
      throw new CommandError(
        'analysis.query-failed',
        `查询引用了未注册关系：${resolution.unresolvedRelations.join(' / ')}`,
      )
    }
    const dependencyAnalysis = analyzeSqlDependencies(item.guarded.ast, relationSpecs)
    const dependencies = dependencyMapOf(dependencyAnalysis)
    const appliedOverrides = [
      ...new Set(built.flatMap((entry) => entry.appliedOverrides)),
    ]
    // T4：语义门禁先于 SQL 执行/绑定预检，避免 DuckDB 类型错误先于统一语义错误码返回。
    const semanticsResult = validateQuerySemantics({
      dependencies: dependencyAnalysis,
      relations,
      appliedOverrides,
    })
    if (semanticsResult.blocking) {
      const issue = semanticsResult.issues.find((entry) => entry.severity === 'blocking')
      if (issue) throw new CommandError(issue.code, issue.message)
    }
    try {
      await queryService.execute(explainSql, {
        timeoutMs: timeoutMs(),
        maxRows: 8,
        maxBytes: 2 * 1024 * 1024,
      })
    } catch (error) {
      mapQueryFailure(error)
    }
    const wrapped = wrapBoundedSql(item.guarded.sql, item.limit + 1)
    const batchBudget = options.batchBudget
    if (batchBudget && batchBudget.remainingBytes <= 0)
      throw new CommandError(
        'analysis.batch-budget-exceeded',
        `批量结果总字节预算已耗尽（上限 ${batchBudget.initialBytes} 字节）`,
      )
    const effectiveMaxBytes = batchBudget
      ? Math.min(limitsNow.analysisMaxResultBytes, Math.max(1, batchBudget.remainingBytes))
      : limitsNow.analysisMaxResultBytes
    let raw
    try {
      raw = await queryService.execute(wrapped, {
        timeoutMs: timeoutMs(),
        maxRows: item.limit + 1,
        maxBytes: effectiveMaxBytes,
      })
    } catch (error) {
      mapQueryFailure(error)
    }
    if (batchBudget) batchBudget.remainingBytes = Math.max(0, batchBudget.remainingBytes - raw.bytes)
    const truncated = raw.rows.length > item.limit || raw.truncated
    const rows = truncated ? raw.rows.slice(0, item.limit) : raw.rows
    const quality = buildQueryQuality(relations, dependencies, {
      dependenciesComplete: dependencyAnalysis.complete,
      ...(dependencyAnalysis.reasons.length > 0
        ? { reason: dependencyAnalysis.reasons.join('; ') }
        : {}),
    })
    const referencedRelations = relations.filter((relation) =>
      dependencies.has(relation.name),
    )
    const scannedRows = referencedRelations.reduce(
      (sum, relation) => sum + relation.coverage.scannedRows,
      0,
    )
    const totalRows = referencedRelations.reduce(
      (sum, relation) => sum + relation.coverage.totalRows,
      0,
    )
    const coverageComplete = referencedRelations.every(
      (relation) => relation.coverage.complete,
    )
    const coverage: AnalysisCoverage = {
      kind: referencedRelations.some((relation) => relation.coverage.kind !== 'exact')
        ? 'partial'
        : 'exact',
      scannedRows,
      totalRows,
      complete: coverageComplete,
    }
    const warnings = [
      ...new Set([
        ...quality.affectedWarnings,
        ...quality.globalWarnings,
        ...raw.engineWarnings,
      ]),
    ]
    const referencedColumns = dependencyAnalysis.byRelation
    const execution = {
      engine: 'duckdb',
      engineVersion: raw.engineVersion,
      durationMs: raw.elapsedMs,
      limit: item.limit,
      truncated,
      resultBytes: raw.bytes,
      relations: relations.map((relation) => ({
        name: relation.name,
        ref: relation.source.ref,
        sheet: relation.source.sheetName,
        rowCount: relation.rowCount,
        scannedRows: relation.coverage.scannedRows,
        totalRows: relation.coverage.totalRows,
        complete: relation.coverage.complete,
        referenced: dependencies.has(relation.name),
      })),
      referencedRelations: [...dependencies.keys()],
      referencedColumns,
    }
    const lineage = {
      relations: relations.map((relation) => ({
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
      referencedRelations: [...dependencies.keys()],
      referencedColumns,
      sql: item.guarded.sql,
      executedSql: wrapped,
    }
    const data = buildUnifiedResult({
      what: 'query',
      rows,
      columns: raw.columns,
      rowCount: rows.length,
      totalRows: rows.length,
      truncated,
      sql: item.guarded.sql,
      executedSql: wrapped,
      coverage: {
        ...coverage,
        excludedRows: referencedRelations.reduce(
          (sum, relation) => sum + relation.excludedRows.length,
          0,
        ),
      },
      execution,
      dependencies: {
        status: dependencyAnalysis.status,
        complete: dependencyAnalysis.complete,
        byRelation: dependencyAnalysis.byRelation,
        byRole: dependencyAnalysis.byRole,
        ...(dependencyAnalysis.reasons.length > 0
          ? { reason: dependencyAnalysis.reasons.join('; ') }
          : {}),
      },
      semantics: semanticsResult,
      quality,
      warnings,
      lineage: {
        ...lineage,
        ...(options.pageLive === true ? { live: 'page' } : {}),
      },
      elapsedMs: raw.elapsedMs,
      extras: {
        ...(options.pageLive === true ? { source: 'page', live: 'page' } : {}),
        ...(options.liveFallback === true ? { live: 'disk-fallback' } : {}),
      },
    })
    const lines = [
      renderTableText(raw.columns, rows),
      `quality: skippedRows=${quality.skippedRows} skippedCells=${quality.skippedCells} affectedWarnings=${quality.affectedWarnings.length} unrelatedWarnings=${quality.unrelatedWarnings.length} needsDiagnose=${quality.needsDiagnose}`,
    ]
    const text = lines.join('\n')
    const envelope: AnalysisEnvelope<Record<string, unknown>> = {
      what: 'query',
      text,
      data,
      warnings,
      coverage,
      lineage,
      truncated,
      elapsedMs: raw.elapsedMs,
    }
    const finalEnvelope = appendWarnings(
      envelope as AnalysisEnvelope<unknown>,
      extraWarnings,
      options.liveFallback === true,
    ) as AnalysisEnvelope<Record<string, unknown>>
    const finalData = finalEnvelope.data
    finalData['warnings'] = finalEnvelope.warnings
    finalData['quality'] = {
      ...(finalData['quality'] as QueryQuality),
      globalWarnings: [
        ...new Set([
          ...((finalData['quality'] as QueryQuality).globalWarnings ?? []),
          ...extraWarnings,
          ...(options.liveFallback === true ? ['live-edits-not-included'] : []),
        ]),
      ],
    }
    outputs.push({
      result: { ...finalData, name: item.name ?? null },
      envelope: finalEnvelope,
    })
    } catch (error) {
      if (options.isolateFailures !== true) throw error
      const failure = queryFailureInfo(error)
      const name = item.name ?? `q${outputs.length + 1}`
      const failureWarnings = [
        ...new Set([
          `analysis.batch-query-failed:${name}:${failure.code}`,
          ...extraWarnings,
          ...(options.pageLive === true ? [] : options.liveFallback === true ? ['live-edits-not-included'] : []),
        ]),
      ]
      const failureData = buildUnifiedFailureResult({
        what: 'query',
        sql: item.guarded.sql,
        code: failure.code,
        message: failure.message,
        warnings: failureWarnings,
        extras: {
          name,
          ...(options.pageLive === true ? { source: 'page', live: 'page' } : {}),
          ...(options.pageLive !== true && options.liveFallback === true ? { live: 'disk-fallback' } : {}),
        },
      })
      const failureEnvelope: AnalysisEnvelope<Record<string, unknown>> = {
        what: 'query',
        text: `-- ${name} --\n[失败 ${failure.code}] ${failure.message}`,
        data: failureData,
        warnings: failureWarnings,
        coverage: { kind: 'partial', complete: false },
        truncated: false,
        ...(options.pageLive === true
          ? { lineage: { live: 'page' } }
          : options.liveFallback === true
            ? { lineage: { live: 'disk-fallback' } }
            : {}),
      }
      outputs.push({ result: failureData, envelope: failureEnvelope })
    }
  }
  return { results: outputs }
}

function assembleBatchEnvelope(
  outputs: ExecutedQuery[],
  items: readonly QueryItem[],
  limitsNow: ReturnType<typeof limits>,
  cachedCount: number,
): AnalysisEnvelope<Record<string, unknown>> {
    const results = outputs.map((entry) => entry.result)
    const succeeded = results.filter((result) => result['success'] === true).length
    const failed = results.length - succeeded
    const allComplete =
      failed === 0 && results.every((result) => result['complete'] === true)
    const truncatedCount = results.filter((result) => result['truncated'] === true).length
    const consumedRows = results.reduce(
      (sum, result) =>
        sum + (typeof result['rowCount'] === 'number' ? result['rowCount'] : 0),
      0,
    )
    const consumedBytes = results.reduce((sum, result) => {
      const execution = result['execution']
      return sum +
        (isRecord(execution) && typeof execution['resultBytes'] === 'number'
          ? execution['resultBytes']
          : 0)
    }, 0)
    const budget = {
      maxQueries: limitsNow.analysisBatchMaxQueries,
      maxTotalRows: limitsNow.analysisBatchMaxTotalRows,
      maxTotalBytes: limitsNow.analysisBatchMaxTotalBytes,
      requestedRows: items.reduce((sum, item) => sum + item.limit, 0),
      consumedRows,
      consumedBytes,
    }
    const summary = {
      total: results.length,
      succeeded,
      failed,
      cached: cachedCount,
      truncated: truncatedCount,
    }
    const totalWarnings = [
      ...new Set(outputs.flatMap((entry) => entry.envelope.warnings)),
    ]
    const allCoverageComplete =
      failed === 0 &&
      results.every((result) => {
        const coverage = result['coverage']
        return (
          isRecord(coverage) &&
          coverage['kind'] === 'exact' &&
          coverage['complete'] === true
        )
      })
    const batchCapabilities = {
      execution:
        failed > 0
          ? {
              status: 'partial',
              complete: false,
              reason: `批量查询 ${succeeded}/${results.length} 成功`,
            }
          : { status: 'available', complete: true },
      coverage: {
        status: allCoverageComplete ? 'available' : 'partial',
        complete: allCoverageComplete,
        ...(failed > 0
          ? { reason: `批量查询 ${failed}/${results.length} 失败，覆盖度不完整` }
          : {}),
      },
      dependencies: {
        status: 'partial',
        complete: failed === 0,
        reason: '批量顶层不汇总子查询依赖；详见 results[].dependencies',
      },
      semantics: {
        status: 'partial',
        complete: failed === 0,
        reason: '批量顶层不汇总子查询语义校验；详见 results[].semantics',
      },
      quality: {
        status: 'partial',
        complete: failed === 0,
        reason: '批量顶层不汇总子查询质量；详见 results[].quality',
      },
      scanRows: {
        status: 'unavailable',
        complete: false,
        reason:
          'DuckDB 实际扫描/处理行数未准确暴露，不返回伪数值；批量顶层不汇总 coverage.scannedRows',
      },
    }
    const data: Record<string, unknown> = {
      resultProtocol: UNIFIED_RESULT_PROTOCOL,
      success: succeeded === results.length,
      complete: allComplete,
      partial: failed > 0 && succeeded > 0,
      results,
      summary,
      budget,
      coverage: {
        kind: allCoverageComplete ? 'exact' : 'partial',
        complete: allCoverageComplete,
        status: allCoverageComplete ? 'available' : 'partial',
        ...(failed > 0
          ? { reason: `批量查询 ${failed}/${results.length} 失败` }
          : {}),
      },
      capabilities: batchCapabilities,
      warnings: totalWarnings,
    }
    const text =
      results
        .map((result) => {
          const name = typeof result['name'] === 'string' ? result['name'] : 'query'
          if (result['success'] !== true) {
            const error = isRecord(result['error']) ? result['error'] : {}
            return `-- ${name} --\n[失败 ${String(error['code'] ?? 'analysis.query-failed')}] ${String(error['message'] ?? '查询失败')}`
          }
          const cols = (result['columns'] as string[]) ?? []
          const rows = (result['rows'] as Record<string, unknown>[]) ?? []
          return `-- ${name} --\n${renderTableText(cols, rows)}`
        })
        .join('\n\n') +
      `\n\nbatch: total=${summary.total} succeeded=${summary.succeeded} failed=${summary.failed} cached=${summary.cached} complete=${allComplete}`
    const envelope: AnalysisEnvelope<Record<string, unknown>> = {
      what: 'query',
      text,
      data,
      warnings: totalWarnings,
      coverage: {
        kind: allCoverageComplete ? 'exact' : 'partial',
        complete: allCoverageComplete,
      },
      lineage: {
        results: results.map((result) => ({
          name: result['name'],
          sql: result['sql'],
          success: result['success'],
          cached: result['cached'] === true,
          execution: result['execution'],
          quality: result['quality'],
          ...(result['error'] === undefined ? {} : { error: result['error'] }),
        })),
        budget,
      },
      truncated: truncatedCount > 0 || failed > 0,
      ...(cachedCount > 0 ? { cached: cachedCount === items.length } : {}),
    }
  return envelope
}

function parseQueriesInput(
  input: AnyRecord,
  limitsNow: ReturnType<typeof limits>,
): QueryItem[] {
  const items: QueryItem[] = []
  const defaultLimit = limitsNow.analysisMaxResultRows
  const rawQueries =
    input['queries'] !== undefined ? parseJsonArg(input['queries'], 'queries') : undefined
  if (rawQueries !== undefined) {
    if (input['sql'] !== undefined && input['sql'] !== null && input['sql'] !== '')
      invalid('sql 与 queries 不能同时提供')
    if (!Array.isArray(rawQueries) || rawQueries.length === 0)
      invalid('queries 必须是非空数组')
    if (rawQueries.length > limitsNow.analysisBatchMaxQueries)
      throw new CommandError(
        'analysis.batch-too-many-queries',
        `queries 一次最多 ${limitsNow.analysisBatchMaxQueries} 条（当前 ${rawQueries.length}）`,
      )
    for (const [index, entry] of rawQueries.entries()) {
      if (typeof entry === 'string') {
        items.push({
          name: `q${index + 1}`,
          guarded: guardReadOnlySql(entry),
          limit: resolveQueryLimit(input['limit'], limitsNow.analysisMaxResultRows, defaultLimit),
        })
        continue
      }
      if (!isRecord(entry)) invalid(`queries[${index}] 必须是 SQL 字符串或 { name?, sql }`)
      items.push({
        ...(typeof entry['name'] === 'string' && entry['name']
          ? { name: entry['name'] }
          : { name: `q${index + 1}` }),
        guarded: guardReadOnlySql(entry['sql']),
        limit: resolveQueryLimit(
          entry['limit'] ?? input['limit'],
          limitsNow.analysisMaxResultRows,
          defaultLimit,
        ),
      })
    }
  } else {
    items.push({
      ...(typeof input['name'] === 'string' && input['name'] ? { name: input['name'] } : {}),
      guarded: guardReadOnlySql(input['sql']),
      limit: resolveQueryLimit(input['limit'], limitsNow.analysisMaxResultRows, defaultLimit),
    })
  }
  if (rawQueries !== undefined) {
    const requestedRows = items.reduce((sum, item) => sum + item.limit, 0)
    if (requestedRows > limitsNow.analysisBatchMaxTotalRows)
      throw new CommandError(
        'analysis.batch-budget-exceeded',
        `queries 总行预算 ${requestedRows} 超过上限 ${limitsNow.analysisBatchMaxTotalRows}`,
      )
  }
  return items
}

export async function analyzeQuery(
  file: XlsxFile,
  hash: string,
  input: AnyRecord,
  options: AnalysisCommandOptions = {},
): Promise<{ envelope: AnalysisEnvelope<Record<string, unknown>> }> {
  const pendingRegistrationPayloads: RelationRegistrationPayload[] = []
  try {
    const storageOptions = ownedRelationOptions(options)
    const spec = applySessionOverrides(file.ref, hash, parseSpec(input))
    const extraWarnings: string[] = []
    const limitsNow = limits()
    const items = parseQueriesInput(input, limitsNow)
    const allTokens = items.flatMap((item) => item.guarded.tokens)
    const hasStar = items.some((item) => item.guarded.hasStar)
    const cache = options.cache === false ? undefined : cacheOf()
    const built = await buildQueryRelations(
      file,
      hash,
      input,
      spec,
      allTokens,
      hasStar,
      extraWarnings,
      cache,
      storageOptions,
    )
    for (const item of built) {
      if (item.registrationPayload) pendingRegistrationPayloads.push(item.registrationPayload)
    }
    const relationHash = built
      .map((entry) => `${entry.relation.name}:${entry.fingerprint}`)
      .sort()
      .join('|')
    const cacheKeyFor = (item: QueryItem): string =>
      queryCacheKey({
        relationHash,
        normalizedSpec: stableStringify({
          kind: 'sql-query',
          sql: item.guarded.sql,
          limit: item.limit,
        }),
        engineVersion: ANALYSIS_CACHE_VERSIONS.engineVersion,
      })
    const single = items.length === 1
    if (single) {
      const singleCacheKey = cache ? cacheKeyFor(items[0]!) : null
      if (cache && singleCacheKey && options.cache !== false) {
        const cached = await cache.getJson<AnalysisEnvelope<Record<string, unknown>>>(
          singleCacheKey,
        )
        if (cached && cached.what === 'query') {
          const withWarnings = appendWarnings(
            { ...cached, cached: true },
            extraWarnings,
            options.liveFallback === true,
          ) as AnalysisEnvelope<Record<string, unknown>>
          const data = withWarnings.data
          data['warnings'] = withWarnings.warnings
          if (options.liveFallback === true) data['live'] = 'disk-fallback'
          return { envelope: withWarnings }
        }
      }
      const executed = await withDuckDb((duck) =>
        executeReadOnlyQueries(duck, built, items, extraWarnings, options),
      )
      const envelope = executed.results[0]!.envelope
      if (cache && singleCacheKey && options.cache !== false) {
        const baseEnvelope: AnalysisEnvelope<Record<string, unknown>> = {
          ...envelope,
          warnings: envelope.warnings.filter((warning) => warning !== 'live-edits-not-included'),
        }
        await cache.putJson(singleCacheKey, baseEnvelope).catch(() => undefined)
      }
      return { envelope }
    }

    // T6 批量 queries：按子查询复用 L3 缓存；未命中项共享同一次已注册关系执行；
    // 请求级 SQL 安全/预算校验失败整体拒绝，运行时子查询错误按条隔离。
    const itemCacheKeys = items.map(cacheKeyFor)
    const outputsByIndex: Array<ExecutedQuery | null> = new Array(items.length).fill(null)
    let cachedCount = 0
    if (cache && options.cache !== false) {
      for (let index = 0; index < items.length; index += 1) {
        const cached = await cache.getJson<AnalysisEnvelope<Record<string, unknown>>>(
          itemCacheKeys[index]!,
        )
        if (!cached || cached.what !== 'query') continue
        const item = items[index]!
        const withWarnings = appendWarnings(
          {
            ...cached,
            cached: true,
            data: { ...cached.data, name: item.name ?? null },
          },
          extraWarnings,
          options.liveFallback === true,
        ) as AnalysisEnvelope<Record<string, unknown>>
        const data = withWarnings.data
        data['warnings'] = withWarnings.warnings
        data['cached'] = true
        if (options.liveFallback === true) data['live'] = 'disk-fallback'
        outputsByIndex[index] = { result: data, envelope: withWarnings }
        cachedCount += 1
      }
    }
    const missIndices = items
      .map((_, index) => index)
      .filter((index) => outputsByIndex[index] === null)
    if (missIndices.length > 0) {
      const missingItems = missIndices.map((index) => items[index]!)
      const batchBudget = {
        initialBytes: limitsNow.analysisBatchMaxTotalBytes,
        remainingBytes: limitsNow.analysisBatchMaxTotalBytes,
      }
      const executed = await withDuckDb((duck) =>
        executeReadOnlyQueries(duck, built, missingItems, extraWarnings, {
          ...options,
          isolateFailures: true,
          batchBudget,
        }),
      )
      for (let position = 0; position < missIndices.length; position += 1) {
        const index = missIndices[position]!
        const output = executed.results[position]!
        outputsByIndex[index] = output
        const outputRows = Array.isArray(output.result['rows'])
          ? (output.result['rows'] as unknown[])
          : []
        // 共享字节预算导致的截断不是该 SQL 在自身 limit 下的确定结果，不能写入 L3 缓存。
        const budgetTruncated =
          output.result['truncated'] === true && outputRows.length < items[index]!.limit
        if (
          cache &&
          options.cache !== false &&
          output.result['success'] === true &&
          !budgetTruncated
        ) {
          const baseEnvelope: AnalysisEnvelope<Record<string, unknown>> = {
            ...output.envelope,
            warnings: output.envelope.warnings.filter(
              (warning) => warning !== 'live-edits-not-included',
            ),
          }
          await cache.putJson(itemCacheKeys[index]!, baseEnvelope).catch(() => undefined)
        }
      }
    }
    const outputs = outputsByIndex.map((entry) => entry!)
    return { envelope: assembleBatchEnvelope(outputs, items, limitsNow, cachedCount) }
  } catch (error) {
    wrapError(error)
  } finally {
    releaseRegistrationPayloads(pendingRegistrationPayloads)
  }
}

async function diagnoseCsvFile(
  file: XlsxFile,
  hash: string,
  input: AnyRecord,
  spec: AnyRecord,
  extraWarnings: string[],
  options: AnalysisCommandOptions,
): Promise<{ envelope: AnalysisEnvelope<Record<string, unknown>> }> {
  const csv = await csvTextSource(file, hash, 100)
  if (!csv) throw new CommandError('command.invalid', `不是 CSV 文件：${file.ref}`)
  const requestedSheet =
    typeof spec['sheet'] === 'string'
      ? spec['sheet']
      : typeof input['sheet'] === 'string'
        ? input['sheet']
        : ''
  validateCsvSheetName(csv, requestedSheet)
  const schema = detectCsvAnalysisSchema(csv, spec, extraWarnings)
  const { model, view } = resolveSchemaRegion(schema, spec['region'], spec['view'])
  if (model.kind !== 'flat' || view.kind !== 'flat')
    throw new CommandError(
      'command.unsupported',
      `diagnose 目前只支持 flat 区域（当前 ${model.kind}/${view.kind}）`,
    )
  const focused = focusedSchema(schema, model)
  const relationName =
    typeof spec['from'] === 'string' && spec['from'] ? spec['from'] : csv.sheetName
  const rawCols = input['cols'] ?? spec['cols']
  const selection = expandColumnSelection(rawCols)
  let sourceColumns: number[] | undefined
  let selectedSourceColumns: Set<number> | undefined
  if (selection) {
    selectedSourceColumns = new Set<number>()
    const cols: number[] = []
    for (const token of selection) {
      const column =
        schemaColumnForToken(focused, token) ??
        focused.columns.find((item) => item.id === token)
      if (!column)
        throw new CommandError(
          'relation.unknown-column',
          `Relation ${relationName} 中找不到列：${token}`,
        )
      selectedSourceColumns.add(column.sourceColumn)
      cols.push(column.sourceColumn)
    }
    sourceColumns = [...new Set(cols)].sort((a, b) => a - b)
  }
  const issue = String(input['issue'] ?? spec['issue'] ?? 'all')
  if (issue !== 'all' && issue !== 'typeMismatch' && issue !== 'error' && issue !== 'type-mismatch')
    invalid(`issue 只能是 all / typeMismatch / error：${issue}`)
  const limitRaw = input['limit'] ?? spec['limit']
  const limit =
    limitRaw === undefined || limitRaw === null || limitRaw === '' ? 100 : Number(limitRaw)
  if (!Number.isInteger(limit) || limit <= 0 || limit > 1000)
    invalid('diagnose limit 必须是 1..1000 的整数')
  const { relation } = csvRelationFor(
    file,
    hash,
    csv,
    focused,
    relationName,
    spec['includeSummaryRows'] === true,
    sourceColumns,
  )
  const selectedIds = selectedSourceColumns
    ? new Set(
        relation.columns
          .filter((column) => selectedSourceColumns.has(column.sourceColumn))
          .map((column) => column.id),
      )
    : undefined
  return buildDiagnoseEnvelope(relation, selectedIds, issue, limit, extraWarnings, options)
}

export async function analyzeDiagnose(
  file: XlsxFile,
  hash: string,
  input: AnyRecord,
  options: AnalysisCommandOptions = {},
): Promise<{ envelope: AnalysisEnvelope<Record<string, unknown>> }> {
  try {
    const spec = applySessionOverrides(file.ref, hash, parseSpec(input))
    const extraWarnings: string[] = []
    if (isCsvFlatFastPath(file, input, spec))
      return await diagnoseCsvFile(file, hash, input, spec, extraWarnings, options)
    const context = await buildSource(file, hash, input, spec, extraWarnings)
    const cache = options.cache === false ? undefined : cacheOf()
    const detected = await detectAnalysisSchema({
      engine: context.engine,
      source: context.source,
      overrides: schemaOverridesFromSpec(spec),
      ...(cache ? { cache } : {}),
    })
    const { model, view } = resolveSchemaRegion(detected.schema, spec['region'], spec['view'])
    if (model.kind !== 'flat' || view.kind !== 'flat')
      throw new CommandError(
        'command.unsupported',
        `diagnose 目前只支持 flat 区域（当前 ${model.kind}/${view.kind}）`,
      )
    const focused = focusedSchema(detected.schema, model)
    const relationName =
      typeof spec['from'] === 'string' && spec['from']
        ? spec['from']
        : context.sheet.name
    const rawCols = input['cols'] ?? spec['cols']
    const selection = expandColumnSelection(rawCols)
    let sourceColumns: number[] | undefined
    let selectedIds: Set<string> | undefined
    if (selection) {
      selectedIds = new Set<string>()
      const cols: number[] = []
      for (const token of selection) {
        const column =
          schemaColumnForToken(focused, token) ??
          focused.columns.find((item) => item.id === token)
        if (!column)
          throw new CommandError(
            'relation.unknown-column',
            `Relation ${relationName} 中找不到列：${token}`,
          )
        selectedIds.add(column.id)
        cols.push(column.sourceColumn)
      }
      sourceColumns = [...new Set(cols)].sort((a, b) => a - b)
    }
    const issue = String(input['issue'] ?? spec['issue'] ?? 'all')
    if (issue !== 'all' && issue !== 'typeMismatch' && issue !== 'error' && issue !== 'type-mismatch')
      invalid(`issue 只能是 all / typeMismatch / error：${issue}`)
    const limitRaw = input['limit'] ?? spec['limit']
    const limit =
      limitRaw === undefined || limitRaw === null || limitRaw === '' ? 100 : Number(limitRaw)
    if (!Number.isInteger(limit) || limit <= 0 || limit > 1000)
      invalid('diagnose limit 必须是 1..1000 的整数')
    const { relation } = await relationFor(
      context,
      focused,
      relationName,
      spec['includeSummaryRows'] === true,
      cache,
      sourceColumns,
    )
    return buildDiagnoseEnvelope(relation, selectedIds, issue, limit, extraWarnings, options)
  } catch (error) {
    wrapError(error)
  }
}

function buildDiagnoseEnvelope(
  relation: Relation,
  selectedIds: Set<string> | undefined,
  issue: string,
  limit: number,
  extraWarnings: string[],
  options: AnalysisCommandOptions = {},
): { envelope: AnalysisEnvelope<Record<string, unknown>> } {
    const anomalyIndex = relation.anomalyIndex
    const wantedIds = selectedIds
    const issues: AnyRecord[] = []
    const columns = relation.columns
      .filter((column) => !wantedIds || wantedIds.has(column.id))
      .map((column) => {
        const stats = anomalyIndex.countsByColumn[column.id] ?? {
          typeMismatchCount: 0,
          errorCount: 0,
        }
        return {
          id: column.id,
          name: column.name,
          type: column.type,
          role: column.role,
          typeMismatchCount: stats.typeMismatchCount,
          errorCount: stats.errorCount,
          formulaCount: column.provenance.formulaCount,
        }
      })
    const allowedIds = new Set(columns.map((column) => column.id))
    let totalMatched = 0
    for (const column of columns) {
      if (issue === 'error') totalMatched += column.errorCount
      else if (issue === 'typeMismatch' || issue === 'type-mismatch')
        totalMatched += column.typeMismatchCount
      else totalMatched += column.typeMismatchCount + column.errorCount
    }
    for (const item of anomalyIndex.items) {
      if (issues.length >= limit) break
      if (!allowedIds.has(item.columnId)) continue
      if (issue === 'error' && item.kind !== 'error') continue
      if (
        (issue === 'typeMismatch' || issue === 'type-mismatch') &&
        item.kind !== 'typeMismatch'
      )
        continue
      issues.push({
        type: item.kind,
        relation: item.relation,
        column: item.columnId,
        name: item.columnName,
        row: item.row,
        rowIndex: item.rowIndex,
        address: item.address,
        value: item.rawValue,
        rawValue: item.rawValue,
        rawValueTruncated: item.rawValueTruncated,
        expectedType: item.expectedType,
        actualType: item.actualType,
        normalizedValue: item.normalizedValue,
        coercible: item.coercible,
        disposition: item.disposition,
        locator: item.locator,
      })
    }
    const warnings: string[] = []
    for (const column of columns) {
      if (column.typeMismatchCount > 0)
        warnings.push(`relation.column-type-mismatch:${column.id}:${column.typeMismatchCount}`)
      if (column.errorCount > 0)
        warnings.push(`relation.column-errors:${column.id}:${column.errorCount}`)
    }
    if (anomalyIndex.truncated)
      warnings.push(
        `diagnose.anomaly-index-truncated:${anomalyIndex.storedCount}/${anomalyIndex.totalCount}`,
      )
    const diagnostics = {
      complete: anomalyIndex.diagnosticsComplete,
      truncated: anomalyIndex.truncated,
      storedCount: anomalyIndex.storedCount,
      totalCount: anomalyIndex.totalCount,
      omittedCount: anomalyIndex.omittedCount,
      memoryBytes: anomalyIndex.memoryBytes,
      budget: anomalyIndex.budget,
      ...(anomalyIndex.reason ? { reason: anomalyIndex.reason } : {}),
    }
    const data: Record<string, unknown> = {
      relation: relation.name,
      rowCount: relation.rowCount,
      scannedRows: relation.coverage.scannedRows,
      columns,
      issues,
      totalIssues: totalMatched,
      truncated: totalMatched > issues.length || anomalyIndex.truncated,
      diagnostics,
      warnings,
      coverage: relation.coverage,
      lineage: {
        relation: relation.name,
        id: relation.id,
        source: relation.source,
        excludedRows: relation.excludedRows,
        columns: relation.columns.map((column) => ({
          id: column.id,
          name: column.name,
          type: column.type,
          role: column.role,
          provenance: column.provenance,
        })),
      },
    }
    const lines = [
      `relation=${relation.name} rows=${relation.rowCount} columns=${columns.length} issues=${totalMatched}`,
      ...issues.map(
        (item) =>
          `${String(item['type'])}\t${String(item['column'])}\t${String(item['address'])}\t${String(item['name'])}\t${String(item['value'])}`,
      ),
      ...(totalMatched > issues.length ? [`…（仅显示前 ${issues.length}/${totalMatched} 条）`] : []),
    ]
    const envelope: AnalysisEnvelope<Record<string, unknown>> = {
      what: 'diagnose',
      text: lines.join('\n'),
      data,
      warnings: [...new Set(warnings)],
      coverage: {
        kind: relation.coverage.kind,
        scannedRows: relation.coverage.scannedRows,
        totalRows: relation.coverage.totalRows,
        complete: relation.coverage.complete,
      },
      lineage: data['lineage'],
      truncated: totalMatched > issues.length || relation.anomalyIndex.truncated,
    }
    const finalEnvelope = appendWarnings(
      envelope as AnalysisEnvelope<unknown>,
      extraWarnings,
      options.liveFallback === true,
    ) as AnalysisEnvelope<Record<string, unknown>>
  const finalData = finalEnvelope.data
  finalData['warnings'] = finalEnvelope.warnings
  return { envelope: finalEnvelope }
}

// ─── Phase 3 页面 live 快照分析 ──────────────────────────────────────────

export interface LiveCell {
  /** 工作表绝对坐标（0-based） */
  row: number
  column: number
  value: unknown
  formula?: string
}

export interface LiveSnapshot {
  sheetId: string
  sheetName: string
  range: ExportRelationRange
  cells: LiveCell[]
}

const LIVE_ERROR_RE =
  /^#(?:NULL!|DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A|SPILL!|CALC!|FIELD!|BLOCKED!|UNKNOWN!|CONNECT!|GETTING_DATA)$/i

function isLiveErrorText(value: unknown): boolean {
  return typeof value === 'string' && LIVE_ERROR_RE.test(value.trim())
}

function normalizeLiveFormula(formula: unknown): string | undefined {
  if (typeof formula !== 'string' || !formula.trim()) return undefined
  return formula.startsWith('=') ? formula : `=${formula}`
}

function validateLiveSnapshot(snapshot: LiveSnapshot): LiveSnapshot {
  if (!snapshot || typeof snapshot !== 'object') invalid('页面 live 快照非法')
  if (typeof snapshot.sheetId !== 'string' || typeof snapshot.sheetName !== 'string')
    invalid('页面 live 快照缺少工作表信息')
  const range = snapshot.range
  const bounds = [range?.startRow, range?.endRow, range?.startColumn, range?.endColumn]
  if (
    !range ||
    bounds.some((value) => !Number.isInteger(value) || Number(value) < 0) ||
    range.startRow > range.endRow ||
    range.startColumn > range.endColumn
  )
    invalid('页面 live 快照 range 非法')
  if (!Array.isArray(snapshot.cells)) invalid('页面 live 快照 cells 必须是数组')
  if (snapshot.cells.length > 100_000) invalid('页面 live 快照 cells 过多')
  return snapshot
}

function liveCellMap(snapshot: LiveSnapshot): Map<string, LiveCell> {
  const map = new Map<string, LiveCell>()
  for (const cell of snapshot.cells) {
    if (!cell || typeof cell !== 'object') continue
    if (
      !Number.isInteger(cell.row) ||
      !Number.isInteger(cell.column) ||
      cell.row < snapshot.range.startRow ||
      cell.row > snapshot.range.endRow ||
      cell.column < snapshot.range.startColumn ||
      cell.column > snapshot.range.endColumn
    )
      continue
    map.set(`${cell.row}:${cell.column}`, cell)
  }
  return map
}

function liveMixedValueKind(
  value: unknown,
): { kind: Xrb1MixedKind; value: number | boolean | string | null } {
  if (value === null || value === undefined) return { kind: Xrb1MixedKind.Null, value: null }
  if (isLiveErrorText(value)) return { kind: Xrb1MixedKind.Error, value: null }
  if (typeof value === 'number' && Number.isFinite(value))
    return { kind: Xrb1MixedKind.Float64, value }
  if (typeof value === 'boolean') return { kind: Xrb1MixedKind.Bool, value }
  if (typeof value === 'string') return { kind: Xrb1MixedKind.Utf8, value }
  return { kind: Xrb1MixedKind.Utf8, value: String(value) }
}

function buildLivePreview(snapshot: LiveSnapshot): {
  descriptor: {
    sheetId: string
    sheetName: string
    range: ExportRelationRange
    date1904: boolean
    columns: Xrb1SchemaColumn[]
    totalRows: number
  }
  batches: Xrb1ColumnarBatch[]
} {
  const range = snapshot.range
  const rowCount = range.endRow - range.startRow + 1
  const columnCount = range.endColumn - range.startColumn + 1
  const cells = liveCellMap(snapshot)
  const descriptorColumns: Xrb1SchemaColumn[] = []
  const buffers: Xrb1ColumnBuffer[] = []
  const sideRecords: Xrb1SideRecord[] = []
  for (let offset = 0; offset < columnCount; offset += 1) {
    const sourceColumn = range.startColumn + offset
    const ordinal = offset
    descriptorColumns.push({
      ordinal,
      sourceColumn,
      name: `c${sourceColumn}`,
      type: 'mixed',
    })
    const kinds = new Uint8Array(rowCount)
    const values: Array<number | bigint | boolean | string | null> = new Array(rowCount).fill(null)
    let hasNulls = false
    for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
      const row = range.startRow + rowIndex
      const cell = cells.get(`${row}:${sourceColumn}`)
      const formula = normalizeLiveFormula(cell?.formula)
      const rawValue = cell?.value ?? null
      if (formula) {
        const cached = rawValue !== null && rawValue !== undefined
        sideRecords.push({
          kind: Xrb1SideKind.Formula,
          flags:
            Xrb1FormulaFlags.AuxIsFormulaText |
            (cached
              ? Xrb1FormulaFlags.CachedValueExists | Xrb1FormulaFlags.CachedValueExported
              : 0),
          columnOrdinal: ordinal,
          rowOffset: rowIndex,
          aux: formula,
        })
      }
      const decoded = liveMixedValueKind(rawValue)
      if (decoded.kind === Xrb1MixedKind.Error) {
        sideRecords.push({
          kind: Xrb1SideKind.Error,
          flags: 1,
          columnOrdinal: ordinal,
          rowOffset: rowIndex,
          aux: String(rawValue),
        })
      }
      kinds[rowIndex] = decoded.kind
      values[rowIndex] = decoded.value
      if (decoded.kind === Xrb1MixedKind.Null || decoded.kind === Xrb1MixedKind.Error)
        hasNulls = true
    }
    buffers.push({
      ordinal,
      type: 'mixed',
      rowCount,
      hasNulls,
      kinds,
      values,
      validity: null,
    })
  }
  const batch: Xrb1ColumnarBatch = {
    sequence: 0,
    rowOffset: 0,
    sourceStartRow: range.startRow,
    rowCount,
    done: true,
    status: 'ok',
    schemaHash: 0,
    columns: buffers,
    sideRecords,
  }
  return {
    descriptor: {
      sheetId: snapshot.sheetId,
      sheetName: snapshot.sheetName,
      range,
      date1904: false,
      columns: descriptorColumns,
      totalRows: rowCount,
    },
    batches: [batch],
  }
}

function detectLiveSchema(snapshot: LiveSnapshot, spec: AnyRecord): DetectedSchema {
  const preview = buildLivePreview(snapshot)
  return detectSchema({
    descriptor: preview.descriptor,
    batches: preview.batches,
    overrides: schemaOverridesFromSpec(spec),
  })
}

function buildLiveRelation(
  snapshot: LiveSnapshot,
  schema: DetectedSchema,
  ref: string,
  relationName: string,
  includeSummaryRows: boolean,
): Relation {
  const range = snapshot.range
  const rowCount = range.endRow - range.startRow + 1
  const cells = liveCellMap(snapshot)
  const descriptorColumns: Xrb1SchemaColumn[] = []
  const buffers: Xrb1ColumnBuffer[] = []
  const sideRecords: Xrb1SideRecord[] = []
  const orderedColumns = schema.columns
    .slice()
    .sort((a, b) => a.sourceColumn - b.sourceColumn)
  for (let ordinal = 0; ordinal < orderedColumns.length; ordinal += 1) {
    const schemaColumn = orderedColumns[ordinal]!
    const sourceColumn = schemaColumn.sourceColumn
    descriptorColumns.push({
      ordinal,
      sourceColumn,
      name: schemaColumn.name,
      type: exportColumnTypeForSchema(schemaColumn.type),
    })
    const validity = new Uint8Array(Math.ceil(rowCount / 8))
    let hasNulls = false
    const values: Array<number | bigint | boolean | string | null> = new Array(rowCount).fill(null)
    const kinds = new Uint8Array(rowCount)
    let columnType = schemaColumn.type
    if (schemaColumn.type === 'null') {
      const column: Xrb1ColumnBuffer = {
        ordinal,
        type: 'null',
        rowCount,
        hasNulls: true,
        validity: null,
      }
      buffers.push(column)
      for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
        const row = range.startRow + rowIndex
        const cell = cells.get(`${row}:${sourceColumn}`)
        const formula = normalizeLiveFormula(cell?.formula)
        if (formula)
          sideRecords.push({
            kind: Xrb1SideKind.Formula,
            flags: Xrb1FormulaFlags.AuxIsFormulaText,
            columnOrdinal: ordinal,
            rowOffset: rowIndex,
            aux: formula,
          })
      }
      continue
    }
    for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
      const row = range.startRow + rowIndex
      const cell = cells.get(`${row}:${sourceColumn}`)
      const formula = normalizeLiveFormula(cell?.formula)
      const rawValue = cell?.value ?? null
      if (formula) {
        const cached = rawValue !== null && rawValue !== undefined
        sideRecords.push({
          kind: Xrb1SideKind.Formula,
          flags:
            Xrb1FormulaFlags.AuxIsFormulaText |
            (cached
              ? Xrb1FormulaFlags.CachedValueExists | Xrb1FormulaFlags.CachedValueExported
              : 0),
          columnOrdinal: ordinal,
          rowOffset: rowIndex,
          aux: formula,
        })
      }
      if (isLiveErrorText(rawValue)) {
        sideRecords.push({
          kind: Xrb1SideKind.Error,
          flags: 1,
          columnOrdinal: ordinal,
          rowOffset: rowIndex,
          aux: String(rawValue),
        })
        kinds[rowIndex] = Xrb1MixedKind.Error
        hasNulls = true
        continue
      }
      if (rawValue === null || rawValue === undefined) {
        kinds[rowIndex] = Xrb1MixedKind.Null
        hasNulls = true
        continue
      }
      let valid = false
      if (columnType === 'number') {
        if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
          values[rowIndex] = rawValue
          valid = true
        }
      } else if (columnType === 'int64') {
        if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
          values[rowIndex] = BigInt(Math.trunc(rawValue))
          valid = true
        }
      } else if (columnType === 'boolean') {
        if (typeof rawValue === 'boolean') {
          values[rowIndex] = rawValue
          valid = true
        }
      } else if (columnType === 'string') {
        if (typeof rawValue === 'string') {
          values[rowIndex] = rawValue
          valid = true
        } else  {
          values[rowIndex] = String(rawValue)
          valid = true
        }
      } else {
        const decoded = liveMixedValueKind(rawValue)
        kinds[rowIndex] = decoded.kind
        values[rowIndex] = decoded.value
        if (decoded.kind === Xrb1MixedKind.Float64) valid = true
        if (decoded.kind === Xrb1MixedKind.Null || decoded.kind === Xrb1MixedKind.Error) {
          hasNulls = true
          continue
        }
        valid = true
      }
      if (valid) {
        validity[rowIndex >> 3]! |= 1 << (rowIndex & 7)
      } else {
        hasNulls = true
        sideRecords.push({
          kind: Xrb1SideKind.TypeMismatch,
          flags: 1,
          columnOrdinal: ordinal,
          rowOffset: rowIndex,
          aux: String(rawValue),
        })
      }
    }
    if (columnType === 'unknown') {
      buffers.push({
        ordinal,
        type: 'mixed',
        rowCount,
        hasNulls,
        kinds,
        values,
        validity: null,
      })
      continue
    }
    if (columnType === 'null') {
      buffers.push({ ordinal, type: 'null', rowCount, hasNulls: true, validity: null })
      continue
    }
    if (columnType === 'number') {
      const typed = new Float64Array(rowCount)
      for (let index = 0; index < rowCount; index += 1) {
        const value = values[index]
        if (typeof value === 'number') typed[index] = value
      }
      buffers.push({
        ordinal,
        type: 'float64',
        rowCount,
        hasNulls,
        values: typed,
        validity,
      } as Xrb1ColumnBuffer)
    } else if (columnType === 'int64') {
      const typed = new BigInt64Array(rowCount)
      for (let index = 0; index < rowCount; index += 1)
        if (typeof values[index] === 'bigint') typed[index] = values[index] as bigint
      buffers.push({
        ordinal,
        type: 'int64',
        rowCount,
        hasNulls,
        values: typed,
        validity,
      } as Xrb1ColumnBuffer)
    } else if (columnType === 'boolean') {
      const typed = new Uint8Array(rowCount)
      for (let index = 0; index < rowCount; index += 1) typed[index] = values[index] === true ? 1 : 0
      buffers.push({
        ordinal,
        type: 'bool',
        rowCount,
        hasNulls,
        values: typed,
        validity,
      } as Xrb1ColumnBuffer)
    } else {
      const strings: Array<string | null> = new Array(rowCount).fill(null)
      for (let index = 0; index < rowCount; index += 1) {
        const value = values[index]
        strings[index] = value === null || value === undefined ? null : String(value)
      }
      buffers.push({
        ordinal,
        type: 'utf8',
        rowCount,
        hasNulls,
        values: strings,
        validity,
      } as Xrb1ColumnBuffer)
    }
  }
  const batch: Xrb1ColumnarBatch = {
    sequence: 0,
    rowOffset: 0,
    sourceStartRow: range.startRow,
    rowCount,
    done: true,
    status: 'ok',
    schemaHash: 0,
    columns: buffers,
    sideRecords,
  }
  const columnNames: Record<string, string> = {}
  const overrides: Record<string, RelationColumnOverride> = {}
  for (const column of schema.columns) {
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
  return buildRelation({
    id: relationName,
    name: relationName,
    ref,
    descriptor: {
      sheetId: snapshot.sheetId,
      sheetName: snapshot.sheetName,
      range,
      date1904: false,
      columns: descriptorColumns,
      totalRows: rowCount,
    },
    batches: [batch],
    columnNames,
    overrides,
    excludedRows: includeSummaryRows ? schema.headerRows : schema.excludedRows,
    warnings: schema.warnings,
  })
}

export async function analyzeLiveSnapshot(
  snapshotInput: LiveSnapshot,
  ref: string,
  what: 'schema' | 'profile' | 'aggregate',
  input: AnyRecord,
  internal: {
    allowTransform?: boolean
    contentHash?: string
    skipSession?: boolean
  } = {},
): Promise<AnalysisCommandResult> {
  try {
    const snapshot = validateLiveSnapshot(snapshotInput)
    const parsedInputSpec = parseSpec(input)
    const spec = internal.skipSession
      ? parsedInputSpec
      : applySessionOverrides(ref, internal.contentHash ?? ref, parsedInputSpec)
    const extraWarnings: string[] = []
    const includeSummaryRows = spec['includeSummaryRows'] === true
    const sampling = parseProfileSampling(spec, input)
    if (what === 'aggregate' && includeSummaryRows)
      extraWarnings.push('aggregate.summary-rows-included')
    const schema = detectLiveSchema(snapshot, spec)
    if (what === 'schema') {
      const envelope = schemaEnvelope(schema, { cached: false, warnings: extraWarnings })
      return {
        envelope: appendWarnings(
          envelope,
          [],
          false,
        ) as AnalysisEnvelope<DetectedSchema>,
      }
    }
    const { model, view } = resolveSchemaRegion(schema, spec['region'], spec['view'])
    if (
      internal.allowTransform !== false &&
      !(model.kind === 'flat' && view.kind === 'flat')
    ) {
      const clipped = clipLiveSnapshot(snapshot, model.range)
      const transformed = transformRegionSnapshot(clipped, model, view)
      const effectiveInput = withAutoOverrides(
        input,
        spec,
        autoOverrideForRegion(model, view),
      )
      return analyzeLiveSnapshot(transformed, ref, what, effectiveInput, {
        allowTransform: false,
        contentHash: internal.contentHash,
        skipSession: true,
      })
    }
    const focused = focusedSchema(schema, model)
    const activeSnapshot = clipLiveSnapshot(snapshot, model.range)
    if (what === 'profile') {
      const relationName =
        typeof spec['from'] === 'string' && spec['from'] ? spec['from'] : snapshot.sheetName
      const relation = buildLiveRelation(activeSnapshot, focused, ref, relationName, includeSummaryRows)
      const rawCols = spec['cols'] ?? input['cols']
      const selection = expandColumnSelection(rawCols)
      let identifiers: string[] | undefined
      if (selection) {
        identifiers = selection.map((token) => {
          const column =
            findRelationColumn(relation, token) ??
            relation.columns.find((item) => `c${item.sourceColumn}` === token) ??
            relation.columns.find((item) => String(item.sourceColumn) === token)
          if (!column)
            throw new CommandError(
              'relation.unknown-column',
              `Relation ${relation.name} 中找不到列：${token}`,
            )
          return column.id
        })
      }
      const envelope = await withDuckDb(async (duck) => {
        await duck.registerRelation(relation)
        const limitsNow = limits()
        return runProfile(duck, relation, identifiers, {
          timeoutMs: timeoutMs(),
          ...sampling,
          exactMaxRows: limitsNow.analysisProfileExactMaxRows,
          sampleThreshold: limitsNow.analysisProfileSampleThreshold,
          autoSampleRows: limitsNow.analysisProfileAutoSampleRows,
        })
      })
      stampSchemaEcho(envelope, focused)
      const finalEnvelope = appendWarnings(
        envelope as AnalysisEnvelope<unknown>,
        extraWarnings,
        false,
      ) as AnalysisEnvelope<ProfileData>
      stampSchemaEcho(finalEnvelope, focused)
      return { envelope: finalEnvelope }
    }
    const liveSourceDefs = parseSourcesSpec(spec)
    if ([...liveSourceDefs.values()].some((def) => def.ref))
      throw new CommandError(
        'command.unsupported',
        '页面 live 快照分析暂不支持跨文件 sources（请回退磁盘分析）',
      )
    const normalizedSpec = normalizeAggregateSpec(spec, snapshot.sheetName)
    if (Array.isArray(normalizedSpec.joins) && normalizedSpec.joins.length > 0)
      throw new CommandError(
        'command.unsupported',
        '页面 live 快照分析暂不支持跨 Sheet JOIN（请回退磁盘分析）',
      )
    validateAggregateSemantics(normalizedSpec, focused)
    const relation = buildLiveRelation(
      activeSnapshot,
      focused,
      ref,
      normalizedSpec.from,
      includeSummaryRows,
    )
    const snapshotHash = createHash('sha256')
      .update(stableStringify(snapshot))
      .digest('hex')
      .slice(0, 16)
    const relationHash = `${ref}|${snapshot.sheetId}|${model.id}|${view.id}|${snapshotHash}|${relation.name}`
    const paging = resolveAggregatePaging(normalizedSpec, spec, input, relationHash)
    const envelope = await withDuckDb((duck) =>
      executeAggregateWithDuck(duck, [relation], paging.fetchSpec, focused.appliedOverrides),
    )
    finalizeAggregateEnvelope(
      envelope,
      paging.pagedSpec,
      paging.limit,
      paging.offset,
      paging.cursorHash,
    )
    const finalEnvelope = appendWarnings(
      envelope as AnalysisEnvelope<unknown>,
      extraWarnings,
      false,
    ) as AnalysisEnvelope<AggregateData>
    stampSchemaEcho(finalEnvelope, focused)
    return { envelope: finalEnvelope }
  } catch (error) {
    wrapError(error)
  }
}


// ─── T7 页面 live 快照：inspect / query / diagnose 复用同一 Relation 与查询内核 ───────

export async function analyzeLiveInspectSnapshot(
  snapshotInput: LiveSnapshot,
  ref: string,
  input: AnyRecord,
  internal: { contentHash?: string } = {},
): Promise<{ envelope: AnalysisEnvelope<Record<string, unknown>> }> {
  try {
    const snapshot = validateLiveSnapshot(snapshotInput)
    const spec = applySessionOverrides(ref, internal.contentHash ?? ref, parseSpec(input))
    const extraWarnings: string[] = []
    if (parseSourcesSpec(spec).size > 0)
      throw new CommandError(
        'command.unsupported',
        '页面 live inspect 暂不支持多源 sources（请回退磁盘分析）',
      )
    const liveSchema = detectLiveSchema(snapshot, spec)
    const { model, view } = resolveSchemaRegion(liveSchema, spec['region'], spec['view'])
    if (model.kind !== 'flat' || view.kind !== 'flat')
      throw new CommandError(
        'command.unsupported',
        `页面 live inspect 暂不支持非 flat 区域（${model.kind}/${view.kind}，请回退磁盘分析）`,
      )
    const activeSnapshot = clipLiveSnapshot(snapshot, model.range)
    const focused = focusedSchema(liveSchema, model)
    const relationName =
      typeof spec['from'] === 'string' && spec['from'] ? spec['from'] : snapshot.sheetName
    const includeSummaryRows = spec['includeSummaryRows'] === true
    const relation = buildLiveRelation(activeSnapshot, focused, ref, relationName, includeSummaryRows)
    const previewRows = activeSnapshot.range.endRow - activeSnapshot.range.startRow + 1
    const quality: NonNullable<DetectedSchema['preview']>['quality'] = {}
    for (const column of focused.columns) {
      const relationColumn = relation.columns.find(
        (item) => item.sourceColumn === column.sourceColumn,
      )
      const stats = relationColumn
        ? relation.anomalyIndex.countsByColumn[relationColumn.id]
        : undefined
      quality[column.id] = {
        typeMismatchCount: stats?.typeMismatchCount ?? 0,
        errorCount: stats?.errorCount ?? 0,
        formulaCount: relationColumn?.provenance.formulaCount ?? 0,
        cachedFormulaExported: relationColumn?.provenance.cachedFormulaExported ?? 0,
      }
    }
    const schemaForInspect: DetectedSchema = {
      ...focused,
      preview: { rows: previewRows, complete: true, quality },
    }
    const sheetMeta: WasmSheetMeta = {
      id: snapshot.sheetId,
      name: snapshot.sheetName,
      rowCount: previewRows,
      columnCount: focused.columns.length,
      columnWidths: [],
      defaultRowHeight: null,
      defaultColumnWidth: null,
      valueRowCount: previewRows,
      valueColumnCount: focused.columns.length,
    }
    const sheet = {
      ...inspectSheetFromSchema(sheetMeta, relationName, schemaForInspect, extraWarnings),
      source: ref,
      sourceName: relationName,
      ...(includeSummaryRows ? { includeSummaryRows: true } : {}),
    }
    const envelope = buildInspectEnvelope([sheet], extraWarnings, { pageLive: true })
    return { envelope }
  } catch (error) {
    wrapError(error)
  }
}

export async function analyzeLiveQuerySnapshot(
  snapshotInput: LiveSnapshot,
  ref: string,
  input: AnyRecord,
  internal: { contentHash?: string } = {},
): Promise<{ envelope: AnalysisEnvelope<Record<string, unknown>> }> {
  try {
    const snapshot = validateLiveSnapshot(snapshotInput)
    const spec = applySessionOverrides(ref, internal.contentHash ?? ref, parseSpec(input))
    const extraWarnings: string[] = []
    const limitsNow = limits()
    const items = parseQueriesInput(input, limitsNow)
    if (parseSourcesSpec(spec).size > 0)
      throw new CommandError(
        'command.unsupported',
        '页面 live 查询暂不支持多源 sources（请回退磁盘分析）',
      )
    if (Array.isArray(spec['joins']) && spec['joins'].length > 0)
      throw new CommandError(
        'command.unsupported',
        '页面 live 查询暂不支持跨表 joins（请回退磁盘分析）',
      )
    const liveSchema = detectLiveSchema(snapshot, spec)
    const { model, view } = resolveSchemaRegion(liveSchema, spec['region'], spec['view'])
    if (model.kind !== 'flat' || view.kind !== 'flat')
      throw new CommandError(
        'analysis.query-requires-flat-source',
        `查询工作表需要 flat 区域（当前 ${model.kind}/${view.kind}）`,
      )
    const activeSnapshot = clipLiveSnapshot(snapshot, model.range)
    const focused = focusedSchema(liveSchema, model)
    const relationName =
      typeof spec['from'] === 'string' && spec['from'] ? spec['from'] : snapshot.sheetName
    const includeSummaryRows = spec['includeSummaryRows'] === true
    if (includeSummaryRows) extraWarnings.push('aggregate.summary-rows-included')
    const relation = buildLiveRelation(activeSnapshot, focused, ref, relationName, includeSummaryRows)
    const snapshotHash = createHash('sha256')
      .update(stableStringify(snapshot))
      .digest('hex')
      .slice(0, 16)
    const built: BuiltQueryRelation[] = [
      {
        relation,
        fingerprint: `live|${snapshotHash}|${model.id}|${view.id}|${relationName}`,
        appliedOverrides: focused.appliedOverrides,
      },
    ]
    const relationSpecs = built.map((entry) => ({
      name: entry.relation.name,
      columns: entry.relation.columns.map((column) => ({
        id: column.id,
        name: column.name,
      })),
    }))
    for (const item of items) {
      const resolution = resolveSqlAst(item.guarded.ast, relationSpecs)
      if (resolution.unresolvedRelations.length > 0)
        throw new CommandError(
          'command.unsupported',
          `页面 live 快照仅包含当前工作表；查询引用了未包含关系：${resolution.unresolvedRelations.join(' / ')}（请回退磁盘分析）`,
        )
    }
    if (items.length === 1) {
      const executed = await withDuckDb((duck) =>
        executeReadOnlyQueries(duck, built, items, extraWarnings, {
          pageLive: true,
          liveFallback: false,
        }),
      )
      return { envelope: executed.results[0]!.envelope }
    }
    const batchBudget = {
      initialBytes: limitsNow.analysisBatchMaxTotalBytes,
      remainingBytes: limitsNow.analysisBatchMaxTotalBytes,
    }
    const executed = await withDuckDb((duck) =>
      executeReadOnlyQueries(duck, built, items, extraWarnings, {
        pageLive: true,
        liveFallback: false,
        isolateFailures: true,
        batchBudget,
      }),
    )
    return {
      envelope: assembleBatchEnvelope(executed.results, items, limitsNow, 0),
    }
  } catch (error) {
    wrapError(error)
  }
}

export async function analyzeLiveDiagnoseSnapshot(
  snapshotInput: LiveSnapshot,
  ref: string,
  input: AnyRecord,
  internal: { contentHash?: string } = {},
): Promise<{ envelope: AnalysisEnvelope<Record<string, unknown>> }> {
  try {
    const snapshot = validateLiveSnapshot(snapshotInput)
    const spec = applySessionOverrides(ref, internal.contentHash ?? ref, parseSpec(input))
    const extraWarnings: string[] = []
    if (parseSourcesSpec(spec).size > 0)
      throw new CommandError(
        'command.unsupported',
        '页面 live diagnose 暂不支持多源 sources（请回退磁盘分析）',
      )
    const liveSchema = detectLiveSchema(snapshot, spec)
    const { model, view } = resolveSchemaRegion(liveSchema, spec['region'], spec['view'])
    if (model.kind !== 'flat' || view.kind !== 'flat')
      throw new CommandError(
        'command.unsupported',
        `diagnose 目前只支持 flat 区域（当前 ${model.kind}/${view.kind}）`,
      )
    const activeSnapshot = clipLiveSnapshot(snapshot, model.range)
    const focused = focusedSchema(liveSchema, model)
    const relationName =
      typeof spec['from'] === 'string' && spec['from'] ? spec['from'] : snapshot.sheetName
    const relation = buildLiveRelation(
      activeSnapshot,
      focused,
      ref,
      relationName,
      spec['includeSummaryRows'] === true,
    )
    const rawCols = input['cols'] ?? spec['cols']
    const selection = expandColumnSelection(rawCols)
    let selectedIds: Set<string> | undefined
    if (selection) {
      selectedIds = new Set<string>()
      for (const token of selection) {
        const column =
          schemaColumnForToken(focused, token) ??
          focused.columns.find((item) => item.id === token)
        if (!column)
          throw new CommandError(
            'relation.unknown-column',
            `Relation ${relationName} 中找不到列：${token}`,
          )
        const relationColumn = relation.columns.find(
          (item) => item.sourceColumn === column.sourceColumn,
        )
        if (!relationColumn)
          throw new CommandError(
            'relation.unknown-column',
            `Relation ${relationName} 中找不到列：${token}`,
          )
        selectedIds.add(relationColumn.id)
      }
    }
    const issue = String(input['issue'] ?? spec['issue'] ?? 'all')
    if (issue !== 'all' && issue !== 'typeMismatch' && issue !== 'error' && issue !== 'type-mismatch')
      invalid(`issue 只能是 all / typeMismatch / error：${issue}`)
    const limitRaw = input['limit'] ?? spec['limit']
    const limit =
      limitRaw === undefined || limitRaw === null || limitRaw === '' ? 100 : Number(limitRaw)
    if (!Number.isInteger(limit) || limit <= 0 || limit > 1000)
      invalid('diagnose limit 必须是 1..1000 的整数')
    return buildDiagnoseEnvelope(relation, selectedIds, issue, limit, extraWarnings, {
      pageLive: true,
    })
  } catch (error) {
    wrapError(error)
  }
}
