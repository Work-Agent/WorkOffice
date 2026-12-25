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
import { assertXlsxFile, type XlsxFile } from '../ref'
import { getScope } from '../scope'
import type { EngineTransport } from '../transport'
import { wasmSession } from '../wasm-read'
import type { WasmSheetMeta, WasmWorkbookMeta } from '../wasm-contract'
import {
  AnalysisCache,
  ANALYSIS_CACHE_VERSIONS,
  queryCacheKey,
} from './cache'
import {
  detectAnalysisSchema,
  materializeRelation,
  runAggregate,
  runProfile,
  schemaEnvelope,
  type AnalysisEnvelope,
  type AggregateData,
  type AnalysisSource,
  type ProfileData,
} from './analyzer'
import { DuckDbEngine } from './duckdb'
import {
  buildRelation,
  findRelationColumn,
  relationColumnValues,
  RelationSet,
  type Relation,
  type RelationColumnOverride,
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
let cachedRelation: { key: string; relation: Relation } | null = null

function timeoutMs(): number {
  return limits().timeouts.analysis
}

async function createDuck(): Promise<DuckDbEngine> {
  const limitsNow = limits()
  return DuckDbEngine.create({
    timeoutMs: timeoutMs(),
    maxResultRows: limitsNow.analysisMaxResultRows,
    maxResultBytes: limitsNow.analysisMaxResultBytes,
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
  cachedRelation = null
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
  let range: ExportRelationRange
  if (rangeRaw !== undefined) {
    range = parseRangeBounds(rangeRaw)
  } else {
    const used = usedRangeOf(sheet)
    if (!used)
      throw new CommandError('command.invalid', `工作表 ${sheet.name} 为空，无法分析`)
    range = used
  }
  const maxColumnsRaw = Number(spec['maxColumns'] ?? 200)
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

async function relationFor(
  context: SourceContext,
  schema: DetectedSchema,
  relationName: string,
  includeSummaryRows: boolean,
  cache?: AnalysisCache,
  selectSourceColumns?: readonly number[],
): Promise<{ relation: Relation; fingerprint: string }> {
  const fingerprint = schemaFingerprint(context.source, schema, includeSummaryRows)
  const selectedKey = selectSourceColumns
    ? [...selectSourceColumns].sort((a, b) => a - b).join(',')
    : '*'
  const cacheKey = `${fingerprint}|name=${relationName}|cols=${selectedKey}`
  if (cachedRelation?.key === cacheKey) {
    return { relation: cachedRelation.relation, fingerprint }
  }
  const relation = await materializeRelation({
    engine: context.engine,
    source: context.source,
    schema,
    relationName,
    includeSummaryRows,
    ...(selectSourceColumns ? { selectSourceColumns } : {}),
    ...(cache ? { cache } : {}),
  })
  cachedRelation = { key: cacheKey, relation }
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
  cache?: boolean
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
  const raw = spec['sources']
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
  if (/^file:\/\//i.test(raw)) return raw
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

export async function analyzeProfile(
  file: XlsxFile,
  hash: string,
  input: AnyRecord,
  options: AnalysisCommandOptions = {},
): Promise<AnalysisCommandResult> {
  try {
    const spec = applySessionOverrides(file.ref, hash, parseSpec(input))
    const sampling = parseProfileSampling(spec, input)
    const extraWarnings: string[] = []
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
    const { relation, fingerprint } = await relationFor(
      context,
      focused,
      relationName,
      spec['includeSummaryRows'] === true,
      cache,
    )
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
      region: model.id,
      view: view.id,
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
        return { envelope: withWarnings }
      }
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
      options.liveFallback === true,
    ) as AnalysisEnvelope<ProfileData>
    stampSchemaEcho(finalEnvelope, focused)
    if (cache && options.cache !== false) await cache.putJson(queryKey, envelope)
    return { envelope: finalEnvelope }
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

function validateAggregateSemanticsMulti(
  spec: AnalysisSpec,
  schemas: Map<string, DetectedSchema>,
): void {
  for (const measure of spec.measures ?? []) {
    if (measure.column === '*' || measure.caseWhen) continue
    if (measure.op !== 'sum' && measure.op !== 'avg' && measure.op !== 'median') continue
    const column = schemaColumnForTokenMulti(schemas, measure.column)
    if (!column) continue
    if (column.type !== 'number' && column.type !== 'int64')
      throw new CommandError(
        'analysis.not-numeric',
        `列 ${column.name}（${column.id}）类型为 ${column.type}，不能做 ${measure.op} 聚合`,
      )
    if (column.unitUnknown === true)
      throw new CommandError(
        'analysis.unit-unknown',
        `列 ${column.name}（${column.id}）单位/口径未确认，拒绝 ${measure.op}；` +
          '请通过 spec.overrides.columns 或 spec.sources[].overrides 提供 unit 或 aggregatable:true 确认',
      )
    if (column.aggregatable === false)
      throw new CommandError(
        'analysis.not-aggregatable',
        `列 ${column.name}（${column.id}）角色/口径不可做 ${measure.op} 聚合`,
      )
  }
}

function validateAggregateSemantics(spec: AnalysisSpec, schema: DetectedSchema): void {
  for (const measure of spec.measures ?? []) {
    if (measure.column === '*' || measure.caseWhen) continue
    if (measure.op !== 'sum' && measure.op !== 'avg' && measure.op !== 'median') continue
    const column = schemaColumnForToken(schema, measure.column)
    if (!column) continue
    if (column.type !== 'number' && column.type !== 'int64')
      throw new CommandError(
        'analysis.not-numeric',
        `列 ${column.name}（${column.id}）类型为 ${column.type}，不能做 ${measure.op} 聚合`,
      )
    if (column.unitUnknown === true)
      throw new CommandError(
        'analysis.unit-unknown',
        `列 ${column.name}（${column.id}）单位/口径未确认，拒绝 ${measure.op}；` +
          '请通过 spec.overrides.columns 提供 unit 或 aggregatable:true 确认',
      )
    if (column.aggregatable === false)
      throw new CommandError(
        'analysis.not-aggregatable',
        `列 ${column.name}（${column.id}）角色/口径不可做 ${measure.op} 聚合`,
      )
  }
}

async function executeAggregateWithDuck(
  duck: DuckDbEngine,
  relationInput: Relation | readonly Relation[],
  normalizedSpec: AnalysisSpec,
): Promise<AnalysisEnvelope<AggregateData>> {
  const relationList = Array.isArray(relationInput)
    ? [...(relationInput as readonly Relation[])]
    : [relationInput as Relation]
  const relations = new RelationSet()
  for (const relation of relationList) {
    relations.add(relation)
    await duck.registerRelation(relation)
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
        const preview = await duck.query(compiledPreflight.sql, {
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
  try {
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
    const context = await buildSource(
      baseIdentity.file,
      baseIdentity.hash,
      baseForeign ? {} : input,
      buildSpec,
      extraWarnings,
    )
    const includeSummaryRows =
      spec['includeSummaryRows'] === true || baseDef?.includeSummaryRows === true
    if (includeSummaryRows) extraWarnings.push('aggregate.summary-rows-included')
    const cache = options.cache === false ? undefined : cacheOf()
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
    const focused = focusedSchema(detected.schema, model)
    const normalizedSpec = normalizeAggregateSpec(spec, context.sheet.name)
    const referencedTokens = collectAggregateColumnTokens(normalizedSpec)
    const baseSelectColumns = selectSourceColumnsForRelation(
      focused,
      normalizedSpec.from,
      referencedTokens,
    )
    const { relation, fingerprint } = await relationFor(
      context,
      focused,
      normalizedSpec.from,
      includeSummaryRows,
      cache,
      baseSelectColumns,
    )
    const schemas = new Map<string, DetectedSchema>([[normalizedSpec.from, focused]])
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
      const joinFocused = focusedSchema(joinDetected.schema, joinRegion.model)
      const joinIncludeSummary = def?.includeSummaryRows === true
      const joinSelectColumns = selectSourceColumnsForRelation(
        joinFocused,
        join.relation,
        referencedTokens,
      )
      const joinRelation = await materializeRelation({
        engine: joinContext.engine,
        source: joinContext.source,
        schema: joinFocused,
        relationName: join.relation,
        includeSummaryRows: joinIncludeSummary,
        ...(joinSelectColumns ? { selectSourceColumns: joinSelectColumns } : {}),
        ...(cache ? { cache } : {}),
      })
      joinedRelations.push(joinRelation)
      schemas.set(join.relation, joinFocused)
      joinFingerprints.push(
        `${join.relation}:${schemaFingerprint(joinContext.source, joinFocused, joinIncludeSummary)}`,
      )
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
      executeAggregateWithDuck(duck, [relation, ...joinedRelations], paging.fetchSpec),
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
  }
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
      executeAggregateWithDuck(duck, [relation], paging.fetchSpec),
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
