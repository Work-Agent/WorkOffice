// ─── wasm 结构化读：meta（open 原样元数据）+ range（read_range） ─────
//
// 页面流式打开时只调这两个 op：一次 `open` 拿工作表清单/样式/列宽/合并，
// 之后按可视区 `read_range`。会话按 (ref, hash) 缓存，保存后 hash 变即换会话。

import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { parseRange } from '@genoffice/xlsx-gateway/domain/cell-address'
import { isNumericCell } from '@genoffice/xlsx-gateway/gateway/csv-import'
import { materializeBaseline, sourceOf } from './csv-source'
import { CommandError, invalid, notFound } from './errors'
import { limits } from './limits'
import type { XlsxFile } from './ref'
import { isRecoverableEngineCode, isRecoverableEngineError } from '../shared/engine-errors'
import { getScope } from './scope'
import { ensureSession, type EngineSession } from './sessions'
import { loadWasmEngine } from './wasm'
import type { EngineTransport } from './transport'
import type {
  WasmFormulaCellsResult,
  WasmRangeResult,
  WasmSheetMeta,
  WasmWorkbookMeta,
} from './wasm-contract'

const workDir = (): string => {
  // 资源检索等 worker 线程里没有宿主 activate 过的 scope：退到系统临时目录，
  // 引擎只需要一个可写目录（会话/分块缓存）。
  try {
    return getScope().tempDir
  } catch {
    return tmpdir()
  }
}

/** 默认读整表时的上限：只用于 layout/format 的默认范围，不限制显式 range。 */
const MAX_DEFAULT_ROWS = 500
const MAX_DEFAULT_COLUMNS = 100

export interface WasmMeta {
  source: 'wasm'
  meta: WasmWorkbookMeta
  sessionId: string
  cached: boolean
}

export interface WasmSession {
  engine: EngineTransport
  session: EngineSession
  meta: WasmWorkbookMeta
}

export interface WasmLayoutData {
  meta: WasmWorkbookMeta
  sheet: WasmSheetMeta
  range: WasmRangeResult
  bounds: { startRow: number; endRow: number; startColumn: number; endColumn: number }
}

export async function wasmSession(
  file: XlsxFile,
  hash: string,
): Promise<WasmSession | null> {
  const engine = await loadWasmEngine(workDir())
  if (!engine) return null
  // 字节来源统一走 `baselineOf`：XLSX 是磁盘字节，CSV 是物化基线。
  // wasm 只应该看见 XLSX（CSV 的 meta 强制走 TS），但 apply / recalc / layout
  // 仍会经过这里，喂原始 CSV 字节只会得到一个“不是 ZIP”的报错。
  // 会话键用规范化 file URL：同一路径的未编码/编码写法必须共享同一会话，
  // 否则 CSV/中文路径会重复 open（大 CSV 单次 open 约 20s）。
  const sessionRef = pathToFileURL(file.path).href
  const session = await ensureSession(engine, sessionRef, hash, (target) => materializeBaseline(file, target))
  return {
    engine,
    session,
    meta: session.metadata as WasmWorkbookMeta,
  }
}

export async function wasmMeta(
  file: XlsxFile,
  hash: string,
): Promise<WasmMeta | null> {
  const battery = await wasmSession(file, hash)
  if (!battery) return null
  return {
    source: 'wasm',
    meta: battery.meta,
    sessionId: battery.session.sessionId,
    cached: battery.session.cached,
  }
}

/**
 * `layout` / `format` 共用的一次 read_range。
 * wasm 不可用返回 null；wasm 可用但表不存在等调用错误照常抛。
 */
export async function wasmLayoutRange(
  file: XlsxFile,
  hash: string,
  input: { sheetId?: string; sheet?: string; range?: string; start?: string; end?: string },
): Promise<WasmLayoutData | null> {
  const battery = await wasmSession(file, hash)
  if (!battery) return null
  const wanted = String(input.sheetId ?? input.sheet ?? '')
  const sheet = wanted
    ? resolveSheet(battery.meta, wanted)
    : battery.meta.sheets?.[0] ??
      notFound(`工作表不存在：工作簿没有可读工作表`)
  const bounds = boundsOfLayout(input, sheet)
  const range = await readWasmRange(battery, sheet.id, clampToSheet(bounds, sheet))
  return { meta: battery.meta, sheet, range, bounds }
}

export const RANGE_READ_MODES = ['wait', 'viewport', 'status'] as const
export type RangeReadMode = (typeof RANGE_READ_MODES)[number]

function rangeModeOf(value: unknown): RangeReadMode | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const mode = String(value)
  if (!(RANGE_READ_MODES as readonly string[]).includes(mode))
    invalid(`mode 非法：${mode}（可用：${RANGE_READ_MODES.join(' / ')}）`)
  return mode as RangeReadMode
}

/** 单次 `read_range` 上限校验：格数 + Excel 行列边界。 */
function assertRangeAllowed(bounds: {
  startRow: number
  endRow: number
  startColumn: number
  endColumn: number
}): void {
  const lim = limits()
  if (bounds.endRow >= lim.maxRows || bounds.endColumn >= lim.maxColumns)
    invalid(`range 越过工作表上限（${lim.maxRows} 行 × ${lim.maxColumns} 列）`)
  const cells = (bounds.endRow - bounds.startRow + 1) * (bounds.endColumn - bounds.startColumn + 1)
  if (cells > lim.maxRangeCells)
    invalid(`range ${cells} 格超过单次上限 ${lim.maxRangeCells} 格：请按窗口分批读取`)
}

// ─── 首屏预览 + 后台建索引（大 CSV 打开后先出前几百行）─────────────
// wasm 是单线程构建：第一次 read_range 会同步扫完整张表建索引（几十万行要
// 几秒），期间页面空白。这里把 CSV 物化时留下的前 600 行当作即时窗口；
// 同时在 worker 里预热一次 read_range 建索引，索引好了自动切回真实引擎结果。

const warmingSessions = new Map<string, Promise<void>>()
const warmedSessions = new Set<string>()

/** 预热（或查询）会话索引状态：'warming' 表示索引还在建。 */
function startWasmWarmup(battery: WasmSession): 'warming' | 'ready' {
  const key = battery.session.sessionId
  if (warmedSessions.has(key)) return 'ready'
  if (warmingSessions.has(key)) return 'warming'
  // 进程内同步 WASM 回退：invoke 会阻塞主线程，没法后台预热，直接走真实读取。
  if (battery.engine.background === false) return 'ready'
  const sheet = battery.meta.sheets?.[0]
  if (!sheet) return 'ready'
  const run = battery.engine
    .invoke({
      version: 1,
      requestId: `warmup-${Date.now()}`,
      command: 'read_range',
      sessionId: key,
      sheetId: sheet.id,
      range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 },
      mode: 'wait',
    })
    .then(() => {
      warmedSessions.add(key)
      if (warmedSessions.size > 64) {
        const oldest = warmedSessions.values().next().value
        if (oldest) warmedSessions.delete(oldest)
      }
    })
    .catch(() => {
      /* 预热失败不在这里报：后续真实读取会给出可恢复错误 */
    })
    .finally(() => {
      warmingSessions.delete(key)
    })
  warmingSessions.set(key, run)
  return 'warming'
}

/** 打开 meta 后主动开始后台建索引（不阻塞 meta 返回）。 */
export function prewarmWasmIndex(file: XlsxFile, hash: string): void {
  void wasmSession(file, hash)
    .then((battery) => {
      if (battery) startWasmWarmup(battery)
    })
    .catch(() => undefined)
}

async function csvPreviewRange(
  file: XlsxFile,
  hash: string,
  bounds: { startRow: number; endRow: number; startColumn: number; endColumn: number },
  statusOnly: boolean,
): Promise<WasmRangeResult | null> {
  const source = await sourceOf(file, hash).catch(() => null)
  const rows = source?.preview
  if (!rows || rows.length === 0 || bounds.startRow >= rows.length) return null
  const lastRow = Math.min(bounds.endRow, rows.length - 1)
  const cells: WasmRangeResult['cells'] = []
  if (!statusOnly) {
    for (let row = bounds.startRow; row <= lastRow; row += 1) {
      const values = rows[row] ?? []
      const lastColumn = Math.min(bounds.endColumn, values.length - 1)
      for (let column = bounds.startColumn; column <= lastColumn; column += 1) {
        const text = values[column] ?? ''
        if (text === '') continue
        cells.push({
          row,
          column,
          value: isNumericCell(text) ? Number(text) : text,
          styleIndex: 0,
        })
      }
    }
  }
  return {
    cells,
    rows: [],
    merges: [],
    hyperlinks: [],
    conditionalRules: [],
    autoFilter: null,
    autoFilterColumns: [],
    dataValidations: [],
    sheetProtection: null,
    rowBreaks: [],
    colBreaks: [],
    pageSetup: null,
    protectedRanges: [],
    indexedThroughRow: rows.length - 1,
    indexingComplete: false,
  }
}

export async function wasmRange(
  file: XlsxFile,
  hash: string,
  input: {
    sheetId?: string
    sheet?: string
    range?: unknown
    start?: string
    end?: string
    mode?: unknown
    foreground?: unknown
    preloadPlan?: unknown
  },
): Promise<unknown> {
  const battery = await wasmSession(file, hash)
  if (!battery)
    throw new CommandError(
      'command.unsupported',
      '结构化范围读取需要 wasm 引擎（当前为 TS 底座）；页面应回退到整份字节',
    )

  const wanted = String(input.sheetId ?? input.sheet ?? '')
  if (!wanted) invalid('缺少 sheet / sheetId')
  const sheet = resolveSheet(battery.meta, wanted)
  if (input.preloadPlan === true) return wasmPreloadPlanWith(battery, sheet.id)
  const mode = rangeModeOf(input.mode)
  const bounds = boundsOf(input)
  assertRangeAllowed(bounds)
  const warmState = startWasmWarmup(battery)
  if (warmState === 'warming') {
    const preview = await csvPreviewRange(file, hash, bounds, mode === 'status')
    if (preview) return preview
  }
  return readWasmRange(battery, sheet.id, bounds, {
    ...(mode === undefined ? {} : { mode }),
    ...(input.foreground === true ? { foreground: true } : {}),
  })
}

/** `read_preload_plan`（整本预载的分块计划）；引擎不支持时由调用方兜底。 */
function wasmPreloadPlanWith(battery: WasmSession, sheetId: string): Promise<unknown> {
  return battery.engine.invoke({
    version: 1,
    requestId: `preload-${Date.now()}`,
    command: 'read_range',
    sessionId: battery.session.sessionId,
    sheetId,
    range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 },
    mode: 'status',
    preloadPlan: true,
  })
}

export async function wasmPreloadPlan(
  file: XlsxFile,
  hash: string,
  input: { sheetId?: unknown; sheet?: unknown; range?: unknown; start?: string; end?: string },
): Promise<unknown> {
  const battery = await wasmSession(file, hash)
  if (!battery)
    throw new CommandError('command.unsupported', '预载计划需要 wasm 引擎（当前为 TS 底座）')
  const wanted = String(input.sheetId ?? input.sheet ?? '')
  if (!wanted) invalid('缺少 sheet / sheetId')
  const sheet = resolveSheet(battery.meta, wanted)
  return wasmPreloadPlanWith(battery, sheet.id)
}

/// 公式索引：闭包分析（流式大表的“哪些公式可以实时算”）用。
/// 未索引完时 `indexingComplete:false`，调用方轮询；超上限时 `truncated:true`。
export async function wasmFormulaCells(
  file: XlsxFile,
  hash: string,
  input: { sheetId?: unknown; sheet?: unknown },
): Promise<WasmFormulaCellsResult> {
  const battery = await wasmSession(file, hash)
  if (!battery)
    throw new CommandError(
      'command.unsupported',
      '公式索引需要 wasm 引擎（当前为 TS 底座）；页面应回退到本地快照',
    )
  const wanted = String(input.sheetId ?? input.sheet ?? '')
  if (!wanted) invalid('缺少 sheet / sheetId')
  const sheet = resolveSheet(battery.meta, wanted)
  return battery.engine.invoke<WasmFormulaCellsResult>({
    version: 1,
    requestId: `formulas-${Date.now()}`,
    command: 'read_formula_cells',
    sessionId: battery.session.sessionId,
    sheetId: sheet.id,
  })
}

/**
 * 大表 AutoFilter：把渲染层的 WorkbookFilterRequest 交给 wasm 的 `filter_rows`
 *（ready:false 表示索引未建完，调用方轮询；隐藏行掩码是 base64 位图）。
 */
export async function wasmFilterRows(
  file: XlsxFile,
  hash: string,
  request: Record<string, unknown>,
): Promise<unknown> {
  const battery = await wasmSession(file, hash)
  if (!battery)
    throw new CommandError(
      'command.unsupported',
      '大筛选面板需要 wasm 引擎（当前为 TS 底座）；页面应回退到本地筛选',
    )
  const sheetId = String(request['sheetId'] ?? '')
  if (!sheetId) invalid('filterRows 缺少 sheetId')
  const startRow = Number(request['startRow'])
  const endRow = Number(request['endRow'])
  if (!Number.isInteger(startRow) || !Number.isInteger(endRow) || startRow < 0 || endRow < startRow)
    invalid('filterRows 的 startRow / endRow 非法')
  const spans = Array.isArray(request['spans']) ? request['spans'] : []
  const criteria = Array.isArray(request['criteria']) ? request['criteria'] : []
  const page = request['page']
  return battery.engine
    .invoke<Record<string, unknown>>({
      version: 1,
      requestId: `filter-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      command: 'filter_rows',
      sessionId: battery.session.sessionId,
      sheetId,
      startRow,
      endRow,
      spans,
      criteria,
      ...(page && typeof page === 'object' ? { page } : {}),
    })
    .catch((error: unknown) => {
      if (isRecoverableEngineError(error)) {
        const code = (error as { code?: unknown } | null)?.code
        const message = error instanceof Error ? error.message : String(error)
        throw new CommandError(
          typeof code === 'string' && code.startsWith('engine.') ? code : 'engine.session-lost',
          message,
        )
      }
      const message = error instanceof Error ? error.message : String(error)
      throw new CommandError('command.invalid', `filter_rows 失败：${message}`)
    })
}

function resolveSheet(meta: WasmWorkbookMeta, wanted: string): WasmSheetMeta {
  const sheets = meta.sheets ?? []
  const byId = sheets.find((sheet) => sheet.id === wanted)
  if (byId) return byId
  const byName = sheets.find((sheet) => sheet.name === wanted)
  if (byName) return byName
  const lower = wanted.toLowerCase()
  const insensitive = sheets.find((sheet) => sheet.name.toLowerCase() === lower)
  if (insensitive) return insensitive
  return notFound(
    `工作表不存在：${wanted}（可用：${sheets.map((sheet) => sheet.name).join(' / ')}）`,
  )
}

async function readWasmRange(
  battery: WasmSession,
  sheetId: string,
  bounds: { startRow: number; endRow: number; startColumn: number; endColumn: number },
  opts: { mode?: RangeReadMode; foreground?: boolean } = {},
): Promise<WasmRangeResult> {
  return battery.engine
    .invoke<WasmRangeResult>({
      version: 1,
      requestId: `range-${Date.now()}`,
      command: 'read_range',
      sessionId: battery.session.sessionId,
      sheetId,
      range: bounds,
      ...(opts.mode === undefined ? {} : { mode: opts.mode }),
      ...(opts.foreground === true ? { foreground: true } : {}),
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      // 空表（`<dimension ref="A1"/>`）读 A1:C3 会被引擎判成越界；空白区域
      // 应当渲染成空格子，而不是让编辑器整页失败。
      if (/outside the worksheet/i.test(message)) return emptyRange(bounds)
      const code = (error as { code?: unknown } | null)?.code
      // 保留可恢复的引擎错误码：页面宿主据此走崩溃恢复，而不是永久降级本地。
      if (isRecoverableEngineCode(code))
        throw new CommandError(code, message)
      if (isRecoverableEngineError(error)) throw new CommandError('engine.session-lost', message)
      throw new CommandError('command.invalid', `read_range 失败：${message}`)
    })
}

/** 空白区域：与 read_range 同形的空结果（编辑器只读这些键）。 */
function emptyRange(bounds: {
  startRow: number
  endRow: number
  startColumn: number
  endColumn: number
}): WasmRangeResult {
  const rows: WasmRangeResult['rows'] = []
  for (let row = bounds.startRow; row <= bounds.endRow; row += 1)
    rows.push({ row, hidden: false })
  return {
    cells: [],
    rows,
    merges: [],
    hyperlinks: [],
    conditionalRules: [],
    autoFilter: null,
    autoFilterColumns: [],
    dataValidations: [],
    sheetProtection: null,
    rowBreaks: [],
    colBreaks: [],
    pageSetup: null,
    protectedRanges: [],
    indexedThroughRow: bounds.endRow + 1,
    indexingComplete: true,
  }
}

function boundsOfLayout(
  input: { range?: unknown; start?: string; end?: string },
  sheet: WasmSheetMeta,
): { startRow: number; endRow: number; startColumn: number; endColumn: number } {
  if (input.range !== undefined || input.start !== undefined || input.end !== undefined)
    return boundsOf(input)
  // 默认范围用**存的表尺寸**（`<dimension>`），不是 `valueRowCount/valueColumnCount`：
  // 后者只数有值的格，会把「只有格式的空格」和「空区上的合并区」排除在外，
  // 于是 `layout` 报 merges=0、`format` 报 cells=0（XLS-02：合并区 B6:C6
  // 在 A1:C9 里），和 WPS/Excel 看到的文件对不上。表尺寸再大也会被
  // MAX_DEFAULT_* 封顶。
  const endRow = Math.min(Math.max(0, (sheet.rowCount ?? 1) - 1), MAX_DEFAULT_ROWS - 1)
  // 隐藏列/自定义列宽写在 `<cols>` 里，往往超出 `<dimension>`（整列隐藏的空白列
  // 不算已用区域）：默认范围必须把 columnWidths 的跨度并进来，否则 layout 会把
  // 隐藏的 E、F 列过滤掉（缺陷：部门清单.xlsx 的隐藏列被答成「没有隐藏列」）。
  let endColumn = Math.max(0, (sheet.columnCount ?? 1) - 1)
  for (const span of sheet.columnWidths ?? []) endColumn = Math.max(endColumn, span.endColumn)
  endColumn = Math.min(endColumn, MAX_DEFAULT_COLUMNS - 1)
  return { startRow: 0, endRow, startColumn: 0, endColumn }
}

/// `read_range` 的边界不能越过表尺寸：引擎会判 `outside the worksheet`，
/// 我们这边再兜成空结果 —— 于是显式要 `A1:H10` 时会读到全空。这里把读取窗口
/// 夹进表内（投影仍用调用方要的 bounds，列信息来自 meta）。
function clampToSheet(
  bounds: { startRow: number; endRow: number; startColumn: number; endColumn: number },
  sheet: WasmSheetMeta,
): { startRow: number; endRow: number; startColumn: number; endColumn: number } {
  const maxRow = Math.max(0, (sheet.rowCount ?? 1) - 1)
  const maxColumn = Math.max(0, (sheet.columnCount ?? 1) - 1)
  return {
    startRow: Math.min(bounds.startRow, maxRow),
    endRow: Math.min(bounds.endRow, maxRow),
    startColumn: Math.min(bounds.startColumn, maxColumn),
    endColumn: Math.min(bounds.endColumn, maxColumn),
  }
}

function boundsOf(input: {
  range?: unknown
  start?: string
  end?: string
}): { startRow: number; endRow: number; startColumn: number; endColumn: number } {
  // 编辑器传的是 `{startRow,endRow,startColumn,endColumn}`；也接受 A1 文本。
  if (input.range && typeof input.range === 'object') {
    const record = input.range as Record<string, unknown>
    const bounds = {
      startRow: Number(record['startRow'] ?? 0),
      endRow: Number(record['endRow'] ?? 0),
      startColumn: Number(record['startColumn'] ?? 0),
      endColumn: Number(record['endColumn'] ?? 0),
    }
    const values = [bounds.startRow, bounds.endRow, bounds.startColumn, bounds.endColumn]
    if (values.some((value) => !Number.isInteger(value) || value < 0))
      throw new CommandError('command.invalid', 'range 边界非法')
    if (bounds.startRow > bounds.endRow || bounds.startColumn > bounds.endColumn)
      throw new CommandError('command.invalid', 'range 边界顺序颠倒')
    return bounds
  }
  const text =
    typeof input.range === 'string' && input.range
      ? input.range
      : `${input.start ?? 'A1'}:${input.end ?? input.start ?? 'A1'}`
  try {
    return parseRange(text)
  } catch (error) {
    throw new CommandError(
      'command.invalid',
      `range 非法：${text}（${error instanceof Error ? error.message : String(error)}）`,
    )
  }
}

export interface WasmFindMatch {
  sheetId: string
  row: number
  column: number
  value?: unknown
  valueText?: string | null
  formulaText?: string
}

export interface WasmFindResult {
  matches: WasmFindMatch[]
  complete: boolean
  nextCursor?: { sheetId: string; row: number; column: number }
  indexingComplete: boolean
}

/** 大文件（不做整包 TS 解析）的查找：直接走引擎的分页 `find_cells`。 */
export const FIND_LOOK_IN = ['values', 'formulas', 'formulas_only', 'both'] as const
export type FindLookIn = (typeof FIND_LOOK_IN)[number]

export async function wasmFindCells(
  file: XlsxFile,
  hash: string,
  input: {
    sheetId?: string | undefined
    query: string
    matchCase?: boolean | undefined
    matchEntireCell?: boolean | undefined
    lookIn?: FindLookIn | undefined
    wildcards?: boolean | undefined
    resumeAt?: { sheetId: string; row: number; column: number } | undefined
    limit: number
  },
): Promise<WasmFindResult | null> {
  const query = String(input.query ?? '')
  if (!query) invalid('缺少 query')
  if (query.length > 10_000) invalid('query 过长（上限 10000 字符）')
  const lookIn = input.lookIn ?? 'both'
  if (!(FIND_LOOK_IN as readonly string[]).includes(lookIn))
    invalid(`lookIn 非法：${String(lookIn)}（可用：${FIND_LOOK_IN.join(' / ')}）`)
  const battery = await wasmSession(file, hash)
  if (!battery) return null
  const sheetId = input.sheetId
    ? resolveSheet(battery.meta, input.sheetId).id
    : undefined
  const limit = Math.max(1, Math.min(limits().maxFindMatches, Math.floor(input.limit)))
  return battery.engine.invoke<WasmFindResult>({
    version: 1,
    requestId: `find-${Date.now()}`,
    command: 'find_cells',
    sessionId: battery.session.sessionId,
    ...(sheetId === undefined ? {} : { sheetId }),
    query,
    ...(input.matchCase ? { matchCase: true } : {}),
    ...(input.matchEntireCell ? { matchEntireCell: true } : {}),
    ...(input.wildcards ? { wildcards: true } : {}),
    lookIn,
    ...(input.resumeAt ? { resumeAt: input.resumeAt } : {}),
    limit,
  })
}

export interface WasmRowOutlineResult {
  rows: Array<{ row: number; level: number; collapsed?: boolean; hidden?: boolean }>
  indexingComplete: boolean
}

/** 行分级/折叠大纲（渲染端的 readWorkbookRowOutline 走这里）。 */
export async function wasmRowOutline(
  file: XlsxFile,
  hash: string,
  input: { sheetId?: unknown; sheet?: unknown },
): Promise<WasmRowOutlineResult | null> {
  const battery = await wasmSession(file, hash)
  if (!battery) return null
  const wanted = String(input.sheetId ?? input.sheet ?? '')
  if (!wanted) invalid('缺少 sheet / sheetId')
  const sheet = resolveSheet(battery.meta, wanted)
  return battery.engine.invoke<WasmRowOutlineResult>({
    version: 1,
    requestId: `outline-${Date.now()}`,
    command: 'read_row_outline',
    sessionId: battery.session.sessionId,
    sheetId: sheet.id,
  })
}

/** 按已解析好的边界读一块范围（大文件读投影用；调用方负责把边界收进表尺寸内）。 */
export async function wasmRangeBounds(
  file: XlsxFile,
  hash: string,
  sheetId: string,
  bounds: { startRow: number; endRow: number; startColumn: number; endColumn: number },
): Promise<WasmRangeResult | null> {
  const battery = await wasmSession(file, hash)
  if (!battery) return null
  return readWasmRange(battery, sheetId, bounds)
}
