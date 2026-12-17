// ─── wasm 结构化读：meta（open 原样元数据）+ range（read_range） ─────
//
// 页面流式打开时只调这两个 op：一次 `open` 拿工作表清单/样式/列宽/合并，
// 之后按可视区 `read_range`。会话按 (ref, hash) 缓存，保存后 hash 变即换会话。

import { tmpdir } from 'node:os'
import { parseRange } from '@genoffice/xlsx-gateway/domain/cell-address'
import { materializeBaseline } from './csv-source'
import { CommandError, invalid, notFound } from './errors'
import type { XlsxFile } from './ref'
import { getScope } from './scope'
import { ensureSession, type EngineSession } from './sessions'
import { loadWasmEngine, type WasmEngine } from './wasm'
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
  engine: WasmEngine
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
  const session = await ensureSession(engine, file.ref, hash, (target) => materializeBaseline(file, target))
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

export async function wasmRange(
  file: XlsxFile,
  hash: string,
  input: { sheetId?: string; sheet?: string; range?: string; start?: string; end?: string },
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
  return readWasmRange(battery, sheet.id, boundsOf(input))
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
): Promise<WasmRangeResult> {
  return battery.engine
    .invoke<WasmRangeResult>({
      version: 1,
      requestId: `range-${Date.now()}`,
      command: 'read_range',
      sessionId: battery.session.sessionId,
      sheetId,
      range: bounds,
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      // 空表（`<dimension ref="A1"/>`）读 A1:C3 会被引擎判成越界；空白区域
      // 应当渲染成空格子，而不是让编辑器整页失败。
      if (/outside the worksheet/i.test(message)) return emptyRange(bounds)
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
export async function wasmFindCells(
  file: XlsxFile,
  hash: string,
  input: {
    sheetId?: string | undefined
    query: string
    matchCase?: boolean | undefined
    matchEntireCell?: boolean | undefined
    wildcards?: boolean | undefined
    resumeAt?: { sheetId: string; row: number; column: number } | undefined
    limit: number
  },
): Promise<WasmFindResult | null> {
  const battery = await wasmSession(file, hash)
  if (!battery) return null
  const sheetId = input.sheetId
    ? resolveSheet(battery.meta, input.sheetId).id
    : undefined
  return battery.engine.invoke<WasmFindResult>({
    version: 1,
    requestId: `find-${Date.now()}`,
    command: 'find_cells',
    sessionId: battery.session.sessionId,
    ...(sheetId === undefined ? {} : { sheetId }),
    query: input.query,
    ...(input.matchCase ? { matchCase: true } : {}),
    ...(input.matchEntireCell ? { matchEntireCell: true } : {}),
    ...(input.wildcards ? { wildcards: true } : {}),
    lookIn: 'both',
    ...(input.resumeAt ? { resumeAt: input.resumeAt } : {}),
    limit: input.limit,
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
