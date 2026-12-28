// ─── WorkStudio ⇄ GenOffice Sheets host adapter ─────────────────────
//
// GenOffice Sheets renderer 通过 window.desktopApi 访问宿主。这里用页面
// 会话实现同一个接口：
//   - 页面数据 → WorkbookFile / readWorkbookRange
//   - 保存 → window.__xlsxPlus.save（页面交保存请求或整份字节，引擎产字节）
//   - 主题 / 语言 / 脏态 → 页面桥（shell/appearance + xlsx.page.report）
//
// 这是“react 页面层”和 WorkStudio 的唯一接缝；renderer 本身尽量不改。

import type { CellLike, CellStyle, SheetLike } from '@xlsx/shared/sheet-types'
import { cellStyleFields } from '@xlsx/shared/local-cell-style'
import { sheetLoadStats } from '@xlsx/shared/sheet-load-stats'
import { planWorkbookSave, saveWorkbookEdits as saveWorkbookEditsToBytes } from './workstudio-save'
import { shouldUseSavePlan } from './save-plan-budget'
import { parseWorkbook } from '@xlsx/shared/xlsx-parse'
import { currentSettings, onSettingChange } from '@xlsx/shared/settings-store'
import { langFromSettings } from './lang'
import { isRecoverableEngineError } from '@xlsx/shared/engine-errors'

export interface XlsxPageData {
  /** 老宿主兼容回退：base64 整份字节。新路径走 `HostOptions.bytes`。 */
  bytes?: string
  name: string
  ref: string
  version: string
  size?: number
  sheets: SheetLike[]
  /** `'csv'` = CSV 会话（磁盘身份是 .csv，保存走文本）。 */
  format?: 'xlsx' | 'csv'
  /** CSV 方言：保存时按它序列化，别把分号表写成逗号表。 */
  csvDialect?: {
    delimiter: ',' | ';' | '\t'
    newline: '\r\n' | '\n' | '\r'
    bom: boolean
    encoding: 'utf-8' | 'utf-16le' | 'utf-16be' | 'legacy'
  }
  /** 源 CSV 没有数据行：页面显示空表提示。 */
  emptyCsv?: boolean
  restoredFromRecovery?: boolean
}

export interface XlsxProReceipt {
  ref?: string
  txnId?: string
  version?: string
  epoch?: number
  applied?: number
  /** 保存产物摘要与体积：页面据此对齐基线，不回读整包。 */
  hash?: string
  size?: number
  at?: number
  warnings?: string[]
  notices?: string[]
  /** `sync.sha256`：保存产物摘要。页面据此重建 file 模型，不回读整包。 */
  sync?: { kind: string; sheets?: unknown[]; sha256?: string }
  audit?: { sha256?: string; touchedEntries?: string[] }
}

interface HostOptions {
  sessionId: string
  data: XlsxPageData
  /** 启动字节（同进程直传，避免 base64）；缺失时回退 data.bytes。 */
  bytes?: Uint8Array | undefined
  epoch?: number
  onDirty: (dirty: boolean) => void
  onToast: (message: string) => void
  onReceipt?: (receipt: XlsxProReceipt) => void
}

const DEFAULT_STYLE = {
  bold: false,
  italic: false,
  underline: false,
  strikethrough: false,
  wrapText: false,
  diagonalUp: false,
  diagonalDown: false,
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function parseAddress(address: string): { row: number; column: number } | null {
  const match = /^([A-Z]+)(\d+)$/.exec(address)
  if (!match) return null
  let column = 0
  for (const ch of match[1]!) column = column * 26 + (ch.charCodeAt(0) - 64)
  return { row: Number(match[2]) - 1, column: column - 1 }
}

function parseArea(ref: string): {
  startRow: number
  startColumn: number
  endRow: number
  endColumn: number
} | null {
  const [a, b = a] = ref.split(':')
  const start = parseAddress(a ?? '')
  const end = parseAddress(b ?? '')
  if (!start || !end) return null
  return {
    startRow: Math.min(start.row, end.row),
    startColumn: Math.min(start.column, end.column),
    endRow: Math.max(start.row, end.row),
    endColumn: Math.max(start.column, end.column),
  }
}

function columnLabel(index: number): string {
  let label = ''
  let value = index + 1
  while (value > 0) {
    const rem = (value - 1) % 26
    label = String.fromCharCode(65 + rem) + label
    value = Math.floor((value - 1) / 26)
  }
  return label
}

function styleOf(cell: CellLike): Record<string, unknown> | null {
  return styleRecord(cell.style)
}

/// 与 `styleOf` 同形，但直接吃 CellStyle —— 纯样式格（`<c s="…"/>`）没有
/// CellLike 外壳，parseWorkbook 把它们放在 `sheet.formats` 里。
/// 字段映射见 shared/local-cell-style.ts（漏字段会静默丢格式）。
function styleRecord(style: CellStyle | undefined): Record<string, unknown> | null {
  if (!style) return null
  return { ...DEFAULT_STYLE, ...cellStyleFields(style) }
}

function normalizeValue(value: CellLike['value']): string | number | boolean | null {
  if (value === undefined) return null
  return value
}

/// 本地快照能提供的公式索引上限（对齐 WorkbookFormulaCellsResult 的 schema 上限）。
const MAX_LOCAL_FORMULA_INDEX = 100_000
let formulaIndexWarned = false

function warnFormulaIndexUnavailable(detail?: unknown): void {
  if (formulaIndexWarned) return
  formulaIndexWarned = true
  console.warn(
    '[xlsx] 公式索引不可用：闭包分析退化为空索引，流式大表的公式只能显示文件缓存值',
    detail instanceof Error ? detail.message : (detail ?? ''),
  )
}

/// 本地快照的公式索引：与引擎 `read_formula_cells` 同形（共享公式组留空）。
function localFormulaIndex(
  data: XlsxPageData,
  sheetId: string,
): Record<string, unknown> {
  const sheet = sheetOf(data, sheetId)
  if (!sheet) throw new Error(`Unknown worksheet ${sheetId}`)
  const cells: Array<Record<string, unknown>> = []
  let truncated = false
  for (const [address, cell] of Object.entries(sheet.cells)) {
    if (!cell.formula) continue
    if (cells.length >= MAX_LOCAL_FORMULA_INDEX) {
      truncated = true
      break
    }
    const parsed = parseAddress(address)
    if (!parsed) continue
    cells.push({
      row: parsed.row,
      column: parsed.column,
      formula: cell.formula,
      value: normalizeValue(cell.value),
    })
  }
  return { cells, sharedGroups: [], indexingComplete: true, truncated }
}

/// 范围读取缓存：有界 LRU（大文件滚动会持续产生新 key，无界 Map 会吃光内存）。
class RangeCache {
  private readonly map = new Map<string, unknown>()
  constructor(private readonly limit = 200) {}
  has(key: string): boolean {
    return this.map.has(key)
  }
  get(key: string): unknown {
    const value = this.map.get(key)
    if (value !== undefined) {
      // 命中即刷新为最近使用
      this.map.delete(key)
      this.map.set(key, value)
    }
    return value
  }
  set(key: string, value: unknown): void {
    this.map.delete(key)
    this.map.set(key, value)
    while (this.map.size > this.limit) {
      const oldest = this.map.keys().next()
      if (oldest.done) break
      this.map.delete(oldest.value)
    }
  }
  clear(): void {
    this.map.clear()
  }
}

/// 用引擎的 `open` 元数据重建 file 模型 —— 这是**原始协议形状**（fork 就是照它写的），
/// 比 `buildWorkbookFile` 从字节里猜的那份更完整（freeze / hidden / tabColor /
/// columnWidths / tables / comments / pivot 都是真值）。
/// 注意：`styles` 与范围读取返回的 `styleIndex` 必须同源，所以两者要么都用引擎的，
/// 要么都不用 —— 见 `rangeSource`。
function fileFromMeta(meta: any, options: HostOptions, sha256: string): any {
  return {
    sessionId: options.sessionId,
    name: options.data.name || meta?.name || '',
    // 渲染层的崩溃恢复判据需要 `state.file.path`（univer-sync recoverSidecarSession）：
    // 只放 ref（逻辑层身份），不放绝对路径（页面不拿绝对路径的约定）。
    path: options.data.ref,
    sha256,
    entryCount: Number(meta?.entryCount ?? 0),
    // Match the upstream metadata schema's default when an older WASM artifact
    // omits sparkline groups.
    sheets: Array.isArray(meta?.sheets)
      ? meta.sheets.map((sheet: Record<string, unknown>) => ({
          ...sheet,
          sparklines: Array.isArray(sheet.sparklines) ? sheet.sparklines : [],
        }))
      : [],
    activeTab: Number(meta?.activeTab ?? 0),
    styles: Array.isArray(meta?.styles) && meta.styles.length > 0 ? meta.styles : [{ ...DEFAULT_STYLE }],
    dxfStyles: meta?.dxfStyles ?? [],
    visuals: meta?.visuals ?? [],
    definedNames: meta?.definedNames ?? [],
    ...(meta?.themeColors ? { themeColors: meta.themeColors } : {}),
    ...(meta?.themeFonts ? { themeFonts: meta.themeFonts } : {}),
    ...(meta?.normalFontName ? { normalFontName: meta.normalFontName } : {}),
    ...(meta?.workbookProtection ? { workbookProtection: meta.workbookProtection } : {}),
    ...(meta?.date1904 === undefined ? {} : { date1904: meta.date1904 }),
    ...(meta?.shortDateFormat ? { shortDateFormat: meta.shortDateFormat } : {}),
    ...csvSessionFields(
      meta?.format === 'csv' ? 'csv' : undefined,
      options,
      meta?.csvDialect,
      meta?.emptyCsv,
    ),
    readOnly: false,
  }
}

/**
 * CSV 会话字段（`WorkbookFile` 的 `csvPath` / `emptyCsv` / `csvDialect`）。
 *
 * `csvPath` 用 **ref** 而不是绝对路径：插件页拿不到、也不需要绝对路径，
 * 而这个字段在 renderer 里只当身份用（`confirmedCsvSaves` 的键、`isCsv` 判断、
 * `CELL("filename")`）。绝对路径留在引擎侧。
 */
function csvSessionFields(
  format: 'xlsx' | 'csv' | undefined,
  options: HostOptions,
  dialect?: XlsxPageData['csvDialect'],
  emptyCsv?: unknown,
): Record<string, unknown> {
  if (format !== 'csv') return {}
  return {
    csvPath: options.data.ref,
    ...(emptyCsv === true ? { emptyCsv: true } : {}),
    ...(dialect ? { csvDialect: dialect } : {}),
  }
}

function buildWorkbookFile(options: HostOptions, sha256: string): any {
  const styleList: Array<Record<string, unknown>> = [{ ...DEFAULT_STYLE }]
  const styleIndex = new Map<string, number>()
  const cellStyleIndex = new Map<string, number>()
  let entryCount = 0

  const registerStyle = (
    sheetId: string,
    address: string,
    style: Record<string, unknown> | null,
  ): void => {
    if (!style) return
    const key = JSON.stringify(style)
    let index = styleIndex.get(key)
    if (index === undefined) {
      index = styleList.length
      styleList.push(style)
      styleIndex.set(key, index)
    }
    cellStyleIndex.set(`${sheetId}:${address}`, index)
  }

  for (const sheet of options.data.sheets) {
    for (const [address, cell] of Object.entries(sheet.cells)) {
      entryCount += 1
      registerStyle(sheet.id, address, styleOf(cell))
    }
    // 纯样式格（`<c s="12"/>`，有格式无值）：parseWorkbook 只把它们放进
    // formats。不登记进样式表，本地范围读取就回放不出底纹/边框。
    for (const [address, style] of Object.entries(sheet.formats ?? {})) {
      registerStyle(sheet.id, address, styleRecord(style))
    }
  }

  const sheets = options.data.sheets.map((sheet) => {
    // 真实格子统计（与引擎 meta 的 storedCellCount/valueCellCount 同源，
    // 见 shared/sheet-load-stats.ts）：垫底行列只决定可滚动范围，不能
    // 参与装载预算，否则小表也会被判成 52,000 格的大表而掉进缓存模式。
    const stats = sheetLoadStats(sheet)
    const columnWidths: Array<Record<string, unknown>> = []
    for (const [label, width] of Object.entries(sheet.colWidths ?? {})) {
      const parsed = parseAddress(`${label}1`)
      if (!parsed) continue
      columnWidths.push({
        startColumn: parsed.column,
        endColumn: parsed.column,
        width: Math.max(0.1, (width - 5) / 7),
        hidden: false,
      })
    }
    return {
      id: sheet.id,
      name: sheet.name,
      rowCount: stats.rowCount,
      columnCount: stats.columnCount,
      valueRowCount: stats.valueRowCount,
      valueColumnCount: stats.valueColumnCount,
      valueCellCount: stats.valueCellCount,
      storedCellCount: stats.storedCellCount,
      columnWidths,
      defaultRowHeight: 15,
      defaultColumnWidth: null,
      freeze: null,
      hidden: false,
      tabColor: null,
      showGridLines: true,
      tables: [],
      comments: [],
      pivotRanges: [],
      pivotTables: [],
      sparklines: [],
      cellImages: [],
    }
  })

  return {
    sessionId: options.sessionId,
    name: options.data.name,
    path: options.data.ref,
    sha256,
    entryCount,
    sheets,
    activeTab: 0,
    styles: styleList,
    dxfStyles: [],
    visuals: [],
    definedNames: [],
    ...csvSessionFields(
      options.data.format,
      options,
      options.data.csvDialect,
      options.data.emptyCsv,
    ),
    readOnly: false,
    restoredFromRecovery: options.data.restoredFromRecovery === true,
  }
}

/** 合并工作簿的源快照：selectWorkbooksForMerge 读入的解析结果，按临时 session 存。 */
const mergeSourceSheets = new Map<string, readonly SheetLike[]>()

export function mergeSourceSheetsFor(sessionId: string): readonly SheetLike[] | undefined {
  return mergeSourceSheets.get(sessionId)
}

/** 从解析好的工作表建一个 renderer 认识的 WorkbookFile（合并源只读用）。 */
export function workbookFileOf(
  sessionId: string,
  name: string,
  ref: string,
  version: string,
  sheets: SheetLike[],
): any {
  return buildWorkbookFile(
    {
      sessionId,
      data: { name, ref, version, sheets },
      onDirty: () => undefined,
      onToast: () => undefined,
    },
    version,
  )
}

function sheetOf(data: XlsxPageData, sheetId: string): SheetLike | null {
  return data.sheets.find((sheet) => sheet.id === sheetId) ?? null
}

/**
 * 导出 CSV 的对话框默认名：优先请求自带的 `fileName`（页面已经算好 `Book.csv`），
 * 其次 `targetPath` 的 basename（fork 的“另存为 → 选 CSV”分支会带它；
 * WorkStudio 用 `save:` token，本分支目前不可达，但别丢掉这个线索）。
 */
function csvNameOf(request: Record<string, any>): string {
  const explicit = typeof request['fileName'] === 'string' ? request['fileName'] : ''
  const targetPath = typeof request['targetPath'] === 'string' ? request['targetPath'] : ''
  const name = explicit || targetPath.split(/[\\/]/).pop() || 'Book1.csv'
  return /\.[^./\\]+$/.test(name) ? name : `${name}.csv`
}

/** 页面内的本地文件选择（插件页没有原生 openFile；导入只读副本）。 */
function pickLocalFiles(accept: string, multiple: boolean): Promise<File[] | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.multiple = multiple
    input.style.display = 'none'
    document.body.append(input)
    const done = (files: File[] | null): void => {
      input.remove()
      resolve(files)
    }
    input.addEventListener(
      'change',
      () => {
        const files = [...(input.files ?? [])]
        done(files.length > 0 ? files : null)
      },
      { once: true },
    )
    input.addEventListener('cancel', () => done(null), { once: true })
    input.click()
  })
}

async function digest(bytes: Uint8Array): Promise<string> {
  try {
    const hash = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
    return [...new Uint8Array(hash)]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
  } catch {
    return '0'.repeat(64)
  }
}

/** 读取宿主主题：`shell/appearance` 订阅由页面桥缓存，缺失时回退系统偏好。 */
export async function readHostTheme(): Promise<'light' | 'dark'> {
  try {
    const theme = await window.__xlsxPlus?.theme()
    if (theme === 'dark' || theme === 'light') return theme
  } catch {
    /* fallthrough */
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

export async function installWorkStudioHost(options: HostOptions): Promise<void> {
  // P5：打开时可能没有整份字节（宿主有 invoke 时页面不读文件）。
  // 需要字节的只有两条回退路径，统一走 `ensureBytes()`。
  const initialBytes =
    options.bytes ??
    (options.data.bytes === undefined ? null : base64ToBytes(options.data.bytes))
  let currentBytes: Uint8Array | null = initialBytes
  // 没有字节时用宿主的内容哈希当 file 身份（与 `version` 同源）。
  const initialSha = initialBytes
    ? await digest(initialBytes)
    : String(options.data.version ?? '')
  // **哈希身份以页面桥为准**：CSV 会话传进来的字节是物化基线，对基线求摘要
  // 得到的不是磁盘文件的哈希，拿它做保存的 `baseHash` 会必然报 stale
  // （引擎比的是磁盘 CSV 字节）。桥的初始 hash 就是 `status.hash`，xlsx 下与
  // 字节摘要同值，CSV 下才是对的那一个。
  const sessionHash = window.__xlsxPlus?.hash?.() || initialSha
  let currentFile: any = buildWorkbookFile(options, sessionHash)
  let version = options.data.version
  let currentHash = sessionHash
  let epoch = options.epoch ?? 0
  let origin: 'page' | 'agent' = 'page'
  let lastReceipt: XlsxProReceipt | null = null

  // 引擎读通道：宿主没接线（无 invoke）或 wasm 不可用时保持 'local'，
  // 一旦 'local' 就永远不用引擎的范围结果（styles 与 styleIndex 必须同源）。
  // 流式打开：wasm 可用时范围读取走 `__xlsxPlus.range`，否则本地解析整份字节。
  let rangeSource = (window.__xlsxPlus?.supportsEngineRange ? 'engine' : 'local') as
    | 'engine'
    | 'local'
  let readFallbackWarned = false

  const rangeReads = new RangeCache(200)

  // 引擎崩溃/超时事件：复用 `<pluginId>/events` 广播（与 agent `request` 同通道）。
  // 渲染层（vendor App `onSidecarCrashed` → noteSidecarCrash，历史 API 命名）注册回调；
  // 引擎触发恢复时，由这里把事件转成回调。不需要宿主/ SDK 改任何接口。
  const crashListeners = new Set<() => void>()
  const notifyEngineCrash = (): void => {
    for (const listener of [...crashListeners]) {
      try {
        listener()
      } catch {
        /* 渲染层回调失败不影响其它监听 */
      }
    }
  }
  const hostBridge = typeof window === 'undefined' ? undefined : window.workStudio
  if (hostBridge && typeof hostBridge.onUpdate === 'function') {
    hostBridge.onUpdate((update) => {
      if (update.domain !== 'xlsx' || update.resource !== 'events') return
      if (update.type !== 'event') return
      if (update.event === 'open-progress') {
        // 进度事件转发给页面（启动早期 boot 屏直接订阅 workStudio；React 挂载后
        // App 通过 window 事件更新覆盖层，例如原地排序后的重新物化）。
        if (
          typeof window !== 'undefined' &&
          typeof window.dispatchEvent === 'function' &&
          typeof CustomEvent === 'function'
        ) {
          window.dispatchEvent(new CustomEvent('xlsx-open-progress', { detail: update.data }))
        }
        return
      }
      if (update.event !== 'engine-crashed') return
      notifyEngineCrash()
    })
    const subscribed = hostBridge.subscribe?.('xlsx', 'events')
    if (subscribed && typeof subscribed.catch === 'function') subscribed.catch(() => undefined)
  }

  /// 启动时 App 会先问一次 `hasQueuedWorkbook()` 再调 `selectWorkbook()` —— 那一次
  /// 要的是「打开我被交给的文件」，不是文件对话框。arm 之后第一次消费即清掉，
  /// 之后用户从菜单点「打开」走的是真实意图：本宿主没有文件选择器，得诚实说清楚。
  let bootNudgeArmed = false

  const toast = (message: string): void => options.onToast(message)

  /// 调只读工具（`xlsx_read what:'cells'|'meta'`），结果可能被宿主包了信封。
  async function invokeRead(input: Record<string, unknown>): Promise<any> {
    const bridge = needBridge()
    if (input['what'] === 'meta') return bridge.meta()
    if (input['what'] === 'cells') {
      const mode = typeof input['mode'] === 'string' ? input['mode'] : undefined
      const foreground = input['foreground'] === true
      const preloadPlan = input['preloadPlan'] === true
      return bridge.range(String(input['sheetId']), input['range'], {
        ...(mode === 'wait' || mode === 'viewport' || mode === 'status' ? { mode } : {}),
        ...(foreground ? { foreground: true } : {}),
        ...(preloadPlan ? { preloadPlan: true } : {}),
      })
    }
    throw new Error(`不支持的只读工具：${String(input['what'])}`)
  }

  function noteReadFallback(what: string, error: unknown): void {
    rangeSource = 'local'
    if (readFallbackWarned) return
    readFallbackWarned = true
    console.warn(
      `[xlsx] 引擎范围读取不可用（${what}），回退到本地解析：`,
      error instanceof Error ? error.message : error,
    )
  }

  /// 保存后只取元数据（几 KB），不再回读整包字节。
  /// 返回 false 表示拿不到元数据 —— 调用方需要走原来的整包刷新。
  async function refreshFileFromMeta(sha256: string): Promise<boolean> {
    if (rangeSource !== 'engine') return false
    try {
      const meta = await invokeRead({ what: 'meta' })
      if (!meta?.sheets) return false
      currentFile = fileFromMeta(meta, options, sha256)
      rangeReads.clear()
      return true
    } catch (error) {
      // 引擎崩溃/超时是可恢复的：不能把 rangeSource 永久降级到本地（流式会话
      // 的本地快照是空占位，降级 = 空白网格）；交给调用方/渲染层恢复。
      if (isRecoverableEngineError(error)) return false
      noteReadFallback('meta', error)
      return false
    }
  }

  /// 按需取整份字节（惰性、带版本守卫）。只在回退路径调用。
  async function ensureBytes(force = false): Promise<Uint8Array> {
    if (currentBytes && !force) return currentBytes
    const bridge = needBridge()
    const fetched = await bridge.bytes()
    currentBytes = fetched.bytes
    currentHash = fetched.hash
    options.data.size = fetched.size
    return currentBytes
  }

  function needBridge() {
    const bridge = window.__xlsxPlus
    if (!bridge) throw new Error('页面桥未就绪（window.__xlsxPlus）')
    return bridge
  }

  /** 另存为：宿主对话框签 `save:` token，引擎写新文件；通道随之指向新 ref。 */
  async function saveAsToFile(request: any): Promise<{
    canceled: boolean
    file: unknown
    touchedEntries: string[]
  }> {
    const choice = await needBridge().pickSaveFile(options.data.name || 'workbook.xlsx')
    if (!choice) return { canceled: true, file: currentFile, touchedEntries: [] }

    const saved = await saveWorkbookEditsToBytes(
      await ensureBytes(!options.data.restoredFromRecovery), request, currentFile,
    )
    const receipt = await needBridge().saveAs(saved.bytes, choice.token)
    currentHash = String(receipt.hash)
    version = currentHash
    currentBytes = saved.bytes
    options.data.name = choice.name ?? options.data.name
    options.data.ref = receipt.ref
    options.data.size = receipt.size
    options.data.version = currentHash
    options.data.restoredFromRecovery = false
    try {
      options.data.sheets = parseWorkbook(currentBytes)
    } catch (error) {
      console.warn('[xlsx] 另存后解析失败，范围读取仍用旧快照', error)
    }
    currentFile = {
      ...saved.file,
      ...buildWorkbookFile(options, currentHash),
      name: options.data.name,
      fileBytes: currentBytes.length,
      sha256: currentHash,
    }
    rangeReads.clear()
    lastReceipt = receipt
    if (origin === 'page') options.onDirty(false)
    options.onReceipt?.(receipt)
    return { canceled: false, file: currentFile, touchedEntries: saved.touchedEntries }
  }

  /**
   * CSV 会话的保存：页面已经把当前表序列化成文本（含方言），这里只负责
   * 交回执与刷新会话状态。
   *
   * 刷新为什么必须重新取字节：CSV 保存后磁盘上换了一份文本，物化基线也
   * 就换了（引擎缓存按哈希失效）。渲染层会 reopen 同一 session，若
   * `options.data.sheets` 还是旧的，刚保存的值会被“退回”成保存前的样子。
   */
  async function saveCsvText(request: any): Promise<{
    canceled: boolean
    file: unknown
    touchedEntries: string[]
  }> {
    const receipt = await needBridge().save({
      csvText: String(request.csvContent),
      baseHash: currentHash,
    })
    currentHash = String(receipt.hash ?? currentHash)
    version = currentHash
    lastReceipt = receipt
    const refreshed = await needBridge().bytes()
    currentBytes = refreshed.bytes
    currentHash = refreshed.hash
    options.data.size = refreshed.bytes.byteLength
    try {
      options.data.sheets = parseWorkbook(currentBytes)
    } catch (error) {
      console.warn('[xlsx] CSV 保存后解析基线失败，range 仍使用旧快照', error)
    }
    currentFile = {
      ...currentFile,
      name: currentFile?.name ?? options.data.name,
      sha256: currentHash,
      // 磁盘上现在是 CSV 文本：体积按回执，别留成基线的长度。
      fileBytes: Number(receipt.size ?? currentBytes.length),
    }
    rangeReads.clear()
    if (origin === 'page') options.onDirty(false)
    options.onReceipt?.(receipt)
    return { canceled: false, file: currentFile, touchedEntries: [] }
  }

  const styleIndexFor = (sheetId: string, address: string): number | undefined => {
    // Recompute the style index lazily from the file's style table; the table
    // is small and the lookup is only used for visible ranges.
    const sheet = sheetOf(options.data, sheetId)
    const style = styleRecord(sheet?.cells[address]?.style ?? sheet?.formats?.[address])
    if (!style) return undefined
    const key = JSON.stringify(style)
    const index = currentFile.styles.findIndex(
      (item: Record<string, unknown>) => JSON.stringify(item) === key,
    )
    return index > 0 ? index : undefined
  }

  /// 大编辑集的分块传输（> SAVE_EDITS_INLINE_MAX 时 App 不再把 edits 放进请求）。
  /// 页面宿主不跨进程，所以这里只是把分块收进内存再合并 —— 但不实现就等于
  /// 静默丢掉这些编辑（旧实现把三个方法留空，超大批量保存会丢数据）。
  const saveEditTransfers = new Map<string, { total: number; chunks: Map<number, string> }>()

  function takeStagedEdits(request: any): any {
    const transferId = request?.editsTransferId
    if (typeof transferId !== 'string') return request
    const transfer = saveEditTransfers.get(transferId)
    saveEditTransfers.delete(transferId)
    if (!transfer) return request
    const staged: unknown[] = []
    for (const [, json] of [...transfer.chunks.entries()].sort((left, right) => left[0] - right[0])) {
      const slice = JSON.parse(json)
      if (Array.isArray(slice)) staged.push(...slice)
    }
    if (staged.length !== transfer.total)
      throw new Error(
        `保存数据不完整：编辑分块收到 ${staged.length} 条，期望 ${transfer.total} 条`,
      )
    return { ...request, edits: [...(request.edits ?? []), ...staged] }
  }

  /// 回读权威字节：`kind:'save'` 的提交只上行请求，页面不再持有权威字节。
  /// 保存后的 reopen（save-actions → openLazyWorkbook）要从 `options.data.sheets`
  /// 取数，所以这里必须重新解析一次，否则重开会把刚保存的修改退回旧值。
  async function refreshAuthoritativeBytes(): Promise<void> {
    const bytes = await ensureBytes(true)
    try {
      options.data.sheets = parseWorkbook(bytes)
    } catch (error) {
      console.warn('[xlsx] 保存后解析工作簿失败，range 仍使用旧快照', error)
    }
    const sha256 = await digest(bytes)
    currentFile = {
      ...currentFile,
      ...buildWorkbookFile(options, sha256),
      fileBytes: bytes.length,
      sha256,
    }
    rangeReads.clear()
    // 这份 file 模型的 styles 是本地去重表，与引擎的 styleIndex 不同源 ——
    // 之后的范围读取必须也回本地解析。
    rangeSource = 'local'
  }

  /// `plan { kind:'save' }`：上行只有请求（几十 KB），字节由执行点产出。
  /// 提交成功后页面基线按回执对齐，再回读一次权威字节供 reopen 使用。
  async function saveViaPlan(
    plan: ReturnType<typeof planWorkbookSave>,
    decision: ReturnType<typeof shouldUseSavePlan>,
  ): Promise<{ canceled: boolean; file: unknown; touchedEntries: string[]; planKind: 'save' }> {
    let receipt: XlsxProReceipt
    try {
      // 页面只交「保存请求」；字节由引擎的 gateway 产出。请求带上基线哈希，
      // 外部改动会让引擎在锁内拒绝（stale），不会覆盖别人的写入。
      receipt = await needBridge().save({ request: plan, baseHash: currentHash })
    } catch (error) {
      console.error('[xlsx] save request failed', {
        baseHash: currentHash,
        planBytes: decision.planBytes,
        error,
      })
      throw error
    }
    currentHash = String(receipt.hash ?? currentHash)
    version = currentHash
    if (typeof receipt.size === 'number') options.data.size = receipt.size
    lastReceipt = receipt
    // 流式打开时只重建元数据（几 KB）；否则回读整份字节。
    const rebuilt = await refreshFileFromMeta(currentHash)
    if (!rebuilt) await refreshAuthoritativeBytes()
    if (origin === 'page') options.onDirty(false)
    options.onReceipt?.(receipt)
    void needBridge().clearDraft()
    return { canceled: false, file: currentFile, touchedEntries: [], planKind: 'save' }
  }

  // 启动：优先用引擎元数据重建 file（与范围读取的 styleIndex 同源）。
  // 拿不到就保留上面那份从字节猜出来的模型，范围读取也走本地解析。
  if (rangeSource === 'engine') {
    const ok = await refreshFileFromMeta(currentFile.sha256)
    if (!ok) currentFile = buildWorkbookFile(options, initialBytes ? await digest(initialBytes) : initialSha)
  }

  const api: any = {
    getLanguage: async () => langFromSettings(),
    onLanguageChanged: (handler: (lang: string) => void) =>
      onSettingChange('locale', () => handler(langFromSettings())),
    getTheme: async () => readHostTheme(),
    onThemeChanged: (handler: (theme: string) => void) =>
      needBridge().onTheme((next) => handler(next)),
    getDocumentTheme: async () => 'follow',
    onDocumentThemeChanged: () => () => {},
    getAutoSaveDefault: async () => ({ on: currentSettings().autoSave.on, updatedAt: 0 }),
    getCsvImportLimit: async () => currentSettings().csv.importLimitMb,
    onAutoSaveDefaultChanged: (handler: (value: { on: boolean; updatedAt: number }) => void) =>
      onSettingChange<boolean>('autoSave.on', (on) => handler({ on, updatedAt: 0 })),
    getAiPanelPrefs: async () => null,
    setAiPanelPrefs: async () => null,
    onAiPanelPrefsChanged: () => () => {},
    onChromePressed: () => () => {},
    selectWorkbook: async () => {
      // 启动 nudge：把「我被交给的那个文件」交给 App 去打开。
      if (bootNudgeArmed) {
        bootNudgeArmed = false
        return currentFile
      }
      // 用户主动「打开其它文件」：插件页没有文件对话框（宿主未提供），
      // 与其静默重载当前文件，不如说清楚该去哪儿开。
      toast('打开其它文件请用 WorkStudio 的文件菜单（本插件暂未接入文件选择器）')
      return null
    },
    selectWorkbooksForMerge: async () => {
      const files = await pickLocalFiles('.xlsx,.xlsm,.xltx', true)
      if (!files || files.length === 0) return null
      const sources: any[] = []
      for (const file of files) {
        try {
          const bytes = new Uint8Array(await file.arrayBuffer())
          const sheets = parseWorkbook(bytes)
          const sessionId =
            typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
              ? crypto.randomUUID()
              : `merge-${Date.now()}-${Math.random().toString(36).slice(2)}`
          mergeSourceSheets.set(sessionId, sheets)
          sources.push(workbookFileOf(sessionId, file.name, file.name, await digest(bytes), sheets))
        } catch {
          /* 不可读的文件跳过；合并面板会按已读到的源继续 */
        }
      }
      return sources.length > 0 ? sources : null
    },
    // 复制为 EMF 是 Windows 宿主 helper 的能力，页面侧明确不支持：
    // 返回 false 后 renderer 直接跳过 payload 构造（copy-emf.ts 也是 try/catch 兜底）。
    // 数字分隔符：页面里语言由插件设置决定，和 main.tsx 用同一个来源。
    getNumberLocale: async () => langFromSettings(),
    // 大筛选面板：流式大表的 AutoFilter 交给 wasm 引擎 `filter_rows`（引擎索引未建完时
    // 回 ready:false，面板会轮询）。引擎不可用时照实报错。
    filterWorkbookRows: async (request: any) => {
      const bridge = needBridge()
      if (typeof bridge.filterRows !== 'function') {
        throw new Error('大筛选面板需要 wasm 引擎的 filter_rows（当前页面桥不支持）。')
      }
      return bridge.filterRows(request)
    },
    // 刷新查询要宿主按 workbook 里的连接去联网取数，页面桥没有网络与连接解析。
    refreshWorkbookConnection: async () => {
      throw new Error('刷新查询需要宿主联网取数，页面桥暂未实现该宿主 API（见 docs/xlsx/xlsx-design.md §宿主 API）。')
    },
    isCopyEmfAvailable: async () => false,
    appendCopyEmf: async () => ({ ok: false }),
    openWorkbooksForMerge: async () => null,
    // 原地排序（WPS 式）：引擎写同目录临时副本后原子替换源 CSV，再按新哈希
    // 重新取 meta 重建 file（覆盖层显示真实物化进度）；不产生副本文件。
    sortCsvInPlace: async (request: any) => {
      const bridge = needBridge()
      if (typeof bridge.sortSaveCsv !== 'function')
        throw new Error('当前页面桥不支持大表排序（请更新插件）')
      const receipt = (await bridge.sortSaveCsv({
        ...(Array.isArray(request?.keys) ? { keys: request.keys } : {}),
        hasHeader: request?.hasHeader !== false,
        ...(typeof request?.delimiter === 'string' && request.delimiter
          ? { delimiter: request.delimiter }
          : {}),
        inPlace: true,
        ...(request?.discardEdits === true ? { discardEdits: true } : {}),
      })) as XlsxProReceipt
      const newHash = String(receipt.hash ?? '')
      if (!newHash) throw new Error('排序回执缺少 hash')
      currentHash = newHash
      version = newHash
      if (typeof receipt.size === 'number') options.data.size = receipt.size
      lastReceipt = receipt
      currentBytes = null
      rangeReads.clear()
      const rebuilt = await refreshFileFromMeta(newHash)
      if (!rebuilt) throw new Error('排序完成，但刷新工作簿失败；请重新打开该文件。')
      options.onDirty(false)
      options.onReceipt?.(receipt)
      void bridge.clearDraft().catch(() => undefined)
      return { canceled: false, receipt, file: currentFile }
    },
    // 撤销最近一次原地排序：恢复排序前备份并重新取 meta 刷新模型。
    sortCsvUndo: async (request: any) => {
      const bridge = needBridge()
      if (typeof bridge.sortUndoCsv !== 'function')
        throw new Error('当前页面桥不支持撤销排序（请更新插件）')
      const receipt = (await bridge.sortUndoCsv({
        undoToken: String(request?.undoToken ?? ''),
      })) as XlsxProReceipt
      const newHash = String(receipt.hash ?? '')
      if (!newHash) throw new Error('撤销回执缺少 hash')
      currentHash = newHash
      version = newHash
      if (typeof receipt.size === 'number') options.data.size = receipt.size
      lastReceipt = receipt
      currentBytes = null
      rangeReads.clear()
      const rebuilt = await refreshFileFromMeta(newHash)
      if (!rebuilt) throw new Error('已撤销排序，但刷新工作簿失败；请重新打开该文件。')
      options.onDirty(false)
      options.onReceipt?.(receipt)
      void bridge.clearDraft().catch(() => undefined)
      return { canceled: false, receipt, file: currentFile }
    },
    // 大表排序并另存副本（CSV/TSV）：让用户选保存位置，引擎流式外部归并写出新文件。
    sortCsvCopy: async (request: any) => {
      const bridge = needBridge()
      if (typeof bridge.sortSaveCsv !== 'function')
        throw new Error('当前页面桥不支持大表排序另存（请更新插件）')
      const name = String(currentFile?.name ?? options.data.name ?? 'workbook.csv')
      const ext = /\.tsv$/i.test(name) ? '.tsv' : '.csv'
      const base = name.replace(/\.[^.]+$/, '')
      const choice = await bridge.pickSaveFile(`${base}.sorted${ext}`)
      if (!choice) return { canceled: true }
      const receipt = await bridge.sortSaveCsv({
        ...(Array.isArray(request?.keys) ? { keys: request.keys } : {}),
        hasHeader: request?.hasHeader !== false,
        ...(typeof request?.delimiter === 'string' && request.delimiter
          ? { delimiter: request.delimiter }
          : {}),
        saveToken: choice.token,
      })
      toast(`已另存排序副本：${String((receipt as { name?: unknown })?.name ?? choice.name)}`)
      return { canceled: false, receipt }
    },
    reopenWorkbook: async () => {
      // 渲染层 recoverSidecarSession 的入口：引擎重建后重新取 meta 重建 file，
      // 清空范围缓存并回到引擎读通道。
      rangeReads.clear()
      if (window.__xlsxPlus?.supportsEngineRange) {
        rangeSource = 'engine'
        const rebuilt = await refreshFileFromMeta(currentHash).catch(() => false)
        if (rebuilt) return currentFile
      }
      return currentFile
    },
    onSidecarCrashed: (callback: () => void) => {
      if (typeof callback !== 'function') return () => {}
      crashListeners.add(callback)
      return () => {
        crashListeners.delete(callback)
      }
    },
    readWorkbookRedactions: async () => {
      // 读不出来就如实报 unreadable：调用方据此 fail closed（不画标记、保存发 null）。
      try {
        return await needBridge().redactions()
      } catch (error) {
        return {
          status: 'unreadable',
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },
    readWorkbookRange: async (request: any) => {
      const mode = typeof request.mode === 'string' ? request.mode : undefined
      const foreground = request.foreground === true
      const preloadPlan = request.preloadPlan === true
      // status / preloadPlan 是一次性控制请求：不能与窗口读共用缓存，也不能写缓存。
      const cacheable = !preloadPlan && mode !== 'status'
      const key = `${request.sheetId}:${mode ?? 'wait'}:${foreground ? 1 : 0}:${JSON.stringify(request.range)}`
      if (cacheable) {
        const cached = rangeReads.get(key)
        if (cached !== undefined) return cached
      }
      // 引擎优先：O(范围)，且 styles 与 styleIndex 同源。
      if (rangeSource === 'engine') {
        try {
          const data = await invokeRead({
            what: 'cells',
            sheetId: request.sheetId,
            range: request.range,
            ...(mode ? { mode } : {}),
            ...(foreground ? { foreground: true } : {}),
            ...(preloadPlan ? { preloadPlan: true } : {}),
          })
          if (data && typeof data === 'object') {
            const result = {
              ...(data as Record<string, unknown>),
              sessionId: currentFile.sessionId,
              sheetId: request.sheetId,
            }
            // 只缓存「索引与表尾元数据都已就绪」的结果。引擎的 `read_range`
            // （默认 wait 模式）只等行索引，不等合并区/筛选/条件格式那一批
            // 表尾元数据（`metadataReady`，false 时 serde 会省掉字段）；
            // 第一读若把这份缺合并的结果钉进缓存，页面后续的重试永远读到旧值
            // —— 表现就是「首次打开空白合并单元格不渲染」（XLS-02）。
            // 未就绪的回包照样返回，页面会按 indexingComplete/metadataReady
            // 自己轮询重试。
            const settled = data['indexingComplete'] === true && data['metadataReady'] === true
            if (cacheable && settled) rangeReads.set(key, result)
            return result
          }
          throw new Error('引擎返回了空的 RangeResult')
        } catch (error) {
          // 可恢复错误（引擎崩溃/超时/session 丢失）：向上抛给渲染层走
          // recoverSidecarSession，不永久降级本地（流式会话的本地快照是空占位）。
          if (isRecoverableEngineError(error)) throw error
          noteReadFallback('cells', error)
        }
      }
      const sheet = sheetOf(options.data, request.sheetId)
      if (!sheet) throw new Error(`Unknown worksheet ${request.sheetId}`)
      const { startRow, endRow, startColumn, endColumn } = request.range
      const cells: any[] = []
      // 纯样式格（有格式、无值）：本地快照只把它们放在 formats 里。不输出
      // 就会丢掉合计行的底纹/边框 —— 引擎那条路的 read_range 是带的。
      for (const address of Object.keys(sheet.formats ?? {})) {
        if (sheet.cells[address]) continue
        const parsed = parseAddress(address)
        if (!parsed) continue
        if (
          parsed.row < startRow ||
          parsed.row > endRow ||
          parsed.column < startColumn ||
          parsed.column > endColumn
        )
          continue
        const styleIndex = styleIndexFor(sheet.id, address)
        cells.push({
          row: parsed.row,
          column: parsed.column,
          value: null,
          ...(styleIndex !== undefined ? { styleIndex } : {}),
        })
      }
      for (const [address, cell] of Object.entries(sheet.cells)) {
        const parsed = parseAddress(address)
        if (!parsed) continue
        if (
          parsed.row < startRow ||
          parsed.row > endRow ||
          parsed.column < startColumn ||
          parsed.column > endColumn
        )
          continue
        cells.push({
          row: parsed.row,
          column: parsed.column,
          value: normalizeValue(cell.value),
          ...(cell.formula ? { formula: cell.formula } : {}),
          ...(styleIndexFor(sheet.id, address) !== undefined
            ? { styleIndex: styleIndexFor(sheet.id, address) }
            : {}),
        })
      }
      const rows: any[] = []
      for (let row = startRow; row <= endRow; row++) {
        const height = sheet.rowHeights?.[String(row + 1)]
        rows.push({
          row,
          ...(height ? { height: (height * 72) / 96, customHeight: true } : {}),
          hidden: false,
        })
      }
      const merges = (sheet.merges ?? [])
        .map(parseArea)
        .filter(
          (area): area is NonNullable<typeof area> =>
            area !== null &&
            area.endRow >= startRow &&
            area.startRow <= endRow &&
            area.endColumn >= startColumn &&
            area.startColumn <= endColumn,
        )
      const result = {
        cells,
        rows,
        merges,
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
        indexedThroughRow: sheet.gridRows ?? 1000,
        indexingComplete: true,
        metadataReady: true,
        sessionId: currentFile.sessionId,
        sheetId: request.sheetId,
      }
      rangeReads.set(key, result)
      return result
    },
    readWorkbookFormulas: async (request: any) => {
      const sheetId = String(request?.sheetId ?? '')
      if (rangeSource === 'engine') {
        const bridge = window.__xlsxPlus
        if (!bridge?.formulas) {
          // 旧页面桥：闭包分析没数据源，只能退化成空索引。
          warnFormulaIndexUnavailable('页面桥没有 formulas op')
          return { cells: [], sharedGroups: [], indexingComplete: true, truncated: false }
        }
        try {
          const data = await bridge.formulas(sheetId)
          if (data && typeof data === 'object') return data
          throw new Error('引擎返回了空的公式索引')
        } catch (error) {
          warnFormulaIndexUnavailable(error)
          return { cells: [], sharedGroups: [], indexingComplete: true, truncated: false }
        }
      }
      // 本地回退：快照就是数据源（闭包模式因此也能在 TS 兜底工作簿里工作）。
      return localFormulaIndex(options.data, sheetId)
    },
    findWorkbookCells: async (request: any) => {
      const bridge = window.__xlsxPlus
      if (rangeSource !== 'engine' || typeof bridge?.findCells !== 'function') {
        return { matches: [], complete: true, indexingComplete: true }
      }
      const limit = Number.isFinite(Number(request?.limit))
        ? Math.max(1, Math.min(100_000, Math.floor(Number(request.limit))))
        : 1_000
      return bridge.findCells({
        ...(typeof request?.sheetId === 'string' && request.sheetId
          ? { sheetId: request.sheetId }
          : {}),
        query: String(request?.query ?? ''),
        matchCase: request?.matchCase === true,
        matchEntireCell: request?.matchEntireCell === true,
        lookIn: typeof request?.lookIn === 'string' ? request.lookIn : 'both',
        wildcards: request?.wildcards === true,
        ...(request?.resumeAt && typeof request.resumeAt === 'object'
          ? { resumeAt: request.resumeAt }
          : {}),
        limit,
      })
    },
    readWorkbookRowOutline: async (request: any) => {
      const bridge = window.__xlsxPlus
      if (rangeSource !== 'engine' || typeof bridge?.rowOutline !== 'function')
        return { rows: [], indexingComplete: true }
      try {
        const sheetId = String(request?.sheetId ?? '')
        if (!sheetId) return { rows: [], indexingComplete: true }
        return await bridge.rowOutline({ sheetId })
      } catch (error) {
        if (isRecoverableEngineError(error)) throw error
        return { rows: [], indexingComplete: true }
      }
    },
    recalcWorkbook: async (request: any) => {
      const bridge = window.__xlsxPlus
      if (rangeSource !== 'engine' || !bridge?.recalc)
        // 明确失败而不是返回空数组：渲染层会 fail-soft 保留文件缓存值，
        // 但日志里不能假称“重算成功而没有结果”。
        throw new Error('当前会话没有重算引擎（wasm 侧车不可用）：公式保留文件缓存值')
      // 引擎按 ref + hash 取会话；页面模型里的 sessionId 只是 ref，不下发。
      return bridge.recalc({ edits: request?.edits ?? [], reads: request?.reads ?? [] })
    },
    readWorkbookMedia: async () => null,
    // 透视表定义：页面刷新透视表、恢复切片器 panel 都靠它。旧页面桥没有这个
    // op 时仍然返回 null（调用方会报 appPivotDefNotLoaded，不静默）。
    readPivotDefinition: async (request: any) => {
      const bridge = window.__xlsxPlus
      if (!bridge?.pivotDefinition) return null
      return bridge.pivotDefinition({
        path: String(request?.path ?? ''),
        cachePath: String(request?.cachePath ?? ''),
      })
    },
    // 切片器控件（打开时恢复面板）。旧页面桥没有这个 op 时返回空数组：
    // 没有 restored 控件就不会被标记 dirty，保存也不会碰文件里的部件。
    readSlicerState: async () => {
      const bridge = window.__xlsxPlus
      if (!bridge?.slicers) return []
      return bridge.slicers()
    },
    // 外部链接列表：旧页面桥没有 op 时返回空列表（面板显示“没有链接”）。
    listExternalLinks: async () => {
      const bridge = window.__xlsxPlus
      if (!bridge?.externalLinks) return { links: [] }
      return bridge.externalLinks()
    },
    readExternalLinkUsage: async () => {
      const bridge = window.__xlsxPlus
      if (!bridge?.externalLinkUsage) return { links: [] }
      return bridge.externalLinkUsage()
    },
    // 查询与连接：旧页面桥没有 op 时返回空列表。
    readWorkbookQueries: async () => {
      const bridge = window.__xlsxPlus
      if (!bridge?.queries) return []
      return bridge.queries()
    },
    // 可刷新的连接列表（Data ▸ 刷新查询 / 查询对话框里的「刷新」按钮）：
    // 引擎的 queries 已经带了源 URL 与目标区域，这里把它映成页面要的
    // `WorkbookConnection`。刷新本身仍要宿主联网取数（refreshWorkbookConnection），
    // 页面桥是显式降级 stub —— 但入口得能点、能把原因显示出来。
    listWorkbookConnections: async () => {
      const bridge = window.__xlsxPlus
      const raw = bridge?.queries ? await bridge.queries() : []
      const queries = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : []
      const connections = queries.flatMap((query, index) => {
        const destination = query['destination'] as Record<string, unknown> | undefined
        if (query['kind'] !== 'web' || !destination) return []
        const sheetName = String(destination['sheet'] ?? '')
        if (sheetName === '') return []
        return [
          {
            id: `query-${index + 1}`,
            name: String(query['name'] ?? `Query ${index + 1}`),
            kind: 'web' as const,
            source: String(query['source'] ?? ''),
            sheetName,
            range: String(destination['range'] ?? 'A1'),
            headerRows: Number(destination['headerRows'] ?? 0),
            totalsRows: Number(destination['totalsRows'] ?? 0),
            hasTable: destination['hasTable'] === true,
          },
        ]
      })
      return { connections }
    },
    readLocalImage: async () => null,
    captureScreenSources: async () => ({ status: 'denied', sources: [] }),
    captureScreenSource: async () => null,
    saveWorkbookEdits: async (rawRequest: any) => {
      const request = takeStagedEdits(rawRequest)
      if (request?.mode === 'save-as') return saveAsToFile(request)
      // CSV 会话：产物是文本，没有 XLSX 可组包。
      if (currentFile?.csvPath !== undefined && typeof request?.csvContent === 'string')
        return saveCsvText(request)
      const plan = planWorkbookSave(request, currentFile)
      const decision = shouldUseSavePlan(plan, { mode: request?.mode ?? 'save' })
      if (decision.usePlan && !options.data.restoredFromRecovery) return saveViaPlan(plan, decision)
      const saved = await saveWorkbookEditsToBytes(await ensureBytes(), request, currentFile)
      let receipt: XlsxProReceipt
      try {
        receipt = await needBridge().save({ bytes: saved.bytes, baseHash: currentHash })
      } catch (error) {
        console.error('[xlsx] save bytes failed', {
          baseHash: currentHash,
          bytes: saved.bytes?.byteLength,
          error,
        })
        throw error
      }
      currentHash = String(receipt.hash ?? currentHash)
      version = currentHash
      lastReceipt = receipt
      currentBytes = saved.bytes
      options.data.restoredFromRecovery = false
      // 保存后文件长度会变：把新体积写回页面数据，分块读取据此判"截断"。
      options.data.size = saved.bytes.byteLength
      // Ctrl+S 后页面会 reopen 同一个 session；host 的 range 读取仍从
      // `options.data.sheets` 取数，必须用刚保存的字节刷新快照，否则
      // 重开会把用户刚保存的修改“退回”成旧值。
      try {
        options.data.sheets = parseWorkbook(currentBytes)
      } catch (error) {
        console.warn('[xlsx] 保存后解析工作簿失败，range 仍使用旧快照', error)
      }
      const sha256 = await digest(currentBytes)
      currentFile = {
        ...saved.file,
        ...buildWorkbookFile(options, sha256),
        name: saved.file.name,
        fileBytes: currentBytes.length,
        sha256,
      }
      rangeReads.clear()
      if (origin === 'page') options.onDirty(false)
      options.onReceipt?.(receipt)
      await needBridge().clearDraft()
      return {
        canceled: false,
        file: currentFile,
        touchedEntries: saved.touchedEntries,
      }
    },
    beginSaveEditsTransfer: async (transfer: {
      transferId: string
      total: number
    }) => {
      saveEditTransfers.set(transfer.transferId, { total: transfer.total, chunks: new Map() })
    },
    sendSaveEditsChunk: async (chunk: {
      transferId: string
      seq: number
      editsJson: string
    }) => {
      saveEditTransfers.get(chunk.transferId)?.chunks.set(chunk.seq, chunk.editsJson)
    },
    abortSaveEditsTransfer: async (transfer: { transferId: string }) => {
      saveEditTransfers.delete(transfer.transferId)
    },
    writeWorkbookRecovery: async (payload: unknown) => {
      try {
        return await needBridge().draft(planWorkbookSave(takeStagedEdits(payload), currentFile))
      } catch (error) {
        console.warn('[xlsx] 恢复副本写入失败', error)
        return { ok: false }
      }
    },
    autoRenameWorkbook: async (_sessionId: string, name: string) => {
      currentFile = { ...currentFile, name }
      return currentFile
    },
    exportPdf: async () => ({ ok: false, error: '暂不支持' }),
    printWorkbook: async () => ({ ok: false, error: '暂不支持' }),
    listPrinters: async () => [],
    exportCsv: async (rawRequest: any) => {
      const request: Record<string, any> = rawRequest ?? {}
      const content = typeof request['content'] === 'string' ? request['content'] : ''
      // 空文本 = 页面自己已经放弃（空表由序列化方决定要不要导），别拿它去盖一个已有文件。
      if (!content) return { canceled: true }
      // CSV only stores the current result of a formula.
      if (request['hasFormulas'] === true) {
        const zh = /^zh/i.test(navigator.language)
        const proceed = window.confirm(zh
          ? 'CSV 只保留公式的当前值。继续导出？'
          : 'CSV preserves only the current values of formulas. Export anyway?')
        if (!proceed) return { canceled: true }
      }
      const receipt = await needBridge().exportCsv({ name: csvNameOf(request), content })
      // 取消 = 用户在对话框里点了取消：不是错误，页面会显示“已取消”。
      if (!receipt) return { canceled: true }
      // 只回文件名：插件页不该拿到绝对路径（与 `fileToken` 的原则一致）。
      return { canceled: false, path: receipt.name }
    },
    // CSV 会话的“保留 CSV 格式？”问题。claims 里还没有 csv（C2 才可达），
    // 这里先固定答“保持 CSV”；真要弹对话框得等 C2 的会话提示条。
    confirmCsvSave: async () => 'csv',
    closeWorkbook: async (sessionId: string) => {
      mergeSourceSheets.delete(sessionId)
    },
    openExternal: async () => {},
    onMenuAction: () => () => {},
    onWorkbookRenamed: () => () => {},
    notifyPendingEdits: (count: number) => options.onDirty(count > 0),
    onCloseSaveRequest: () => () => {},
    reportCloseSaveResult: () => {},
    onRecoveryPrompt: () => () => {},
    replyRecoveryPrompt: () => {},
    consumeNewBlankWorkbook: async () => false,
    onMcpCommand: () => () => {},
    reportMcpResult: () => {},
    signalMcpReady: () => {},
    hasQueuedWorkbook: async () => {
      bootNudgeArmed = true
      return true
    },
    consumeHeadlessExport: async () => null,
    headlessExportDone: () => {},
    getUserDisplayName: async () => 'WorkStudio',
    onUserDisplayNameChanged: () => () => {},
    getPathForFile: () => '',
    pickAttachments: async () => null,
    addAttachmentPaths: async () => ({ accepted: [], rejected: [] }),
    addPastedImage: async () => ({ accepted: [], rejected: [] }),
    readAttachment: async () => ({ ok: false }),
    readAttachmentImage: async () => ({ ok: false }),
    openSourcePath: async () => {},
    fetchImage: async () => null,
    onAiStream: () => () => {},
  }

  ;(window as unknown as { desktopApi: unknown }).desktopApi = api
  ;(window as unknown as { __xlsxHost?: unknown }).__xlsxHost = {
    getVersion: () => version,
    getEpoch: () => epoch,
    getReceipt: () => lastReceipt,
    getFile: () => currentFile,
    getBytes: () => currentBytes ?? new Uint8Array(0),
    setOrigin: (next: 'page' | 'agent') => {
      origin = next
    },
    commitBytes: async (bytes: Uint8Array, source: 'page' | 'agent' = 'page') => {
      void source
      const receipt = await needBridge().save({ bytes, baseHash: currentHash })
      currentHash = String(receipt.hash ?? currentHash)
      version = currentHash
      lastReceipt = receipt
      return receipt
    },
  }
}
