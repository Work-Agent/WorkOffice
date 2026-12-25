/**
 * 页面代理：`xlsx/events` → pending → 编辑器事务 → 保存 → ack。
 *
 * 页面是唯一执行者：引擎把请求入队后只推 id/type，正文由页面取；
 * 令牌（docRev / structureEpoch）在这里按 op 级校验。
 */

import { opTier, tokenNeeds } from '../shared/op-tiers'
import { cellLocator, cellTarget } from '../shared/search-location'
import { normalizeSearchText } from '../../../../shared/search'
import { isPageRequestFor } from '../shared/page-events'

import type { EditorBridge } from './bridge'
import type { Channel } from './channel'

interface PageRequest {
  id: string
  type: 'apply' | 'read' | 'locate'
  commands?: unknown[]
  what?: string
  params?: Record<string, unknown>
  docRev?: number
  structureEpoch?: number
  dryRun?: boolean
}

interface EditorHandle {
  findCells(sheetId: string | undefined, limit: number, test: (text: string) => boolean): Promise<{
    matches: Array<{ sheetName: string; address: string; value: unknown; formula?: string }>
    truncated: boolean
    incompleteSheets: string[]
    error?: string
  }>
  hasWorkbook(): boolean
  selectRange(sheetId: string, range: string): Promise<{ ok: boolean; error?: string }>
  context(): unknown
  readCells(addresses: string[], sheetId?: string): Record<string, unknown>
  sheets(): ReadonlyArray<{ id: string; name: string }>
  applyOps(ops: unknown[], dryRun: boolean): Promise<Record<string, unknown>>
  save(): Promise<{ ok: boolean; error?: string } | undefined>
  docRev(): number
  structureEpoch(): number
  undo(): boolean
  undoDepth(): number
}

const MAX_READ_CELLS = 2_000
const LIVE_SNAPSHOT_MAX_CELLS = 20_000

type AnyRecord = Record<string, unknown>

function editor(): EditorHandle | null {
  return (window.__xlsxEditor as EditorHandle | undefined) ?? null
}

/** 请求可能早于 App 的 effect 到达：最多等 5 s。 */
async function waitForEditor(): Promise<EditorHandle | null> {
  const deadline = Date.now() + 5_000
  for (;;) {
    const handle = editor()
    if (handle?.hasWorkbook()) return handle
    if (Date.now() >= deadline) return null
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

function errorOf(error: unknown): { code: string; message: string } {
  const code = (error as { code?: unknown } | null)?.code
  return {
    code: typeof code === 'string' ? code : 'command.invalid',
    message: error instanceof Error ? error.message : String(error),
  }
}

export function installAgent(channel: Channel, bridge: EditorBridge): () => void {
  const bridgeApi = window.workStudio
  if (!bridgeApi) return () => {}

  const off = bridgeApi.onUpdate((update) => {
    if (update.domain !== 'xlsx' || update.resource !== 'events') return
    if (update.type !== 'event' || update.event !== 'request') return
    const data = update.data as { id?: unknown; type?: unknown; pageId?: unknown } | null
    // 事件是广播给所有打开的 xlsx 标签的：只处理发给自己这个页面的请求，
    // 否则多开时会把别人的请求套用到自己的工作簿上（改错文件）。
    if (!isPageRequestFor(data, channel.pageId)) return
    const id = typeof data?.id === 'string' ? data.id : ''
    const type = typeof data?.type === 'string' ? data.type : ''
    if (id) void handleRequest(channel, bridge, id, type)
  })
  void bridgeApi.subscribe('xlsx', 'events').catch(() => undefined)
  return off
}

async function handleRequest(
  channel: Channel,
  bridge: EditorBridge,
  id: string,
  type: string,
): Promise<void> {
  const ack = async (ok: boolean, payload: Record<string, unknown>): Promise<void> => {
    try {
      await channel.call('ack', { id, ok, payload })
    } catch {
      /* pending 已超时：无从补救 */
    }
  }

  try {
    const request = await channel.call<PageRequest>('pending', { id })
    if (type === 'locate') {
      const params = request.params ?? {}
      await locateCell(String(params['locator'] ?? ''), params['structureEpoch'])
      await ack(true, { data: { located: true } })
      return
    }
    if (type === 'read') {
      await ack(true, { data: await readFromPage(bridge, request) })
      return
    }
    if (type !== 'apply') {
      await ack(false, { error: { code: 'command.unsupported', message: `不支持的请求：${type}` } })
      return
    }

    const handle = await waitForEditor()
    if (!handle) throw Object.assign(new Error('编辑器尚未就绪'), { code: 'command.page-unavailable' })
    const raw = Array.isArray(request.commands) ? request.commands : []
    if (raw.length === 0) throw new Error('请求没有 commands')
    const sheets = handle.sheets()
    const sheetIds = new Set(sheets.map((sheet) => sheet.id))
    const idsByName = new Map(sheets.map((sheet) => [sheet.name, sheet.id]))
    const commands = raw.map((command) => {
      const operation = { ...command as AnyRecord }
      for (const field of ['sheetId', 'sourceSheetId', 'targetSheetId']) {
        const value = operation[field]
        if (typeof value === 'string' && !sheetIds.has(value)) {
          operation[field] = idsByName.get(value) ?? value
        }
      }
      if (operation.op === 'rename_sheet' && typeof operation.name === 'string'
          && typeof operation.sheetId === 'string' && sheetIds.has(operation.sheetId)) {
        idsByName.set(operation.name, operation.sheetId)
      }
      return operation
    })

    // op 级令牌：L1 → docRev，L2 → structureEpoch。
    const needs = tokenNeeds(commands)
    const docRev = handle.docRev()
    const epoch = handle.structureEpoch()
    if (needs.structureEpoch) {
      if (request.structureEpoch === undefined)
        throw Object.assign(new Error('批内含 A1 绝对坐标命令，必须带上 structureEpoch'), {
          code: 'command.stale-index',
        })
      if (request.structureEpoch !== epoch)
        throw Object.assign(
          new Error(`工作表结构已变（structureEpoch ${request.structureEpoch} → ${epoch}）；重新读取后再发命令`),
          { code: 'command.stale-index' },
        )
    }
    if (needs.docRev) {
      if (request.docRev === undefined)
        throw Object.assign(new Error('批内含读内容型命令，必须带上 docRev'), {
          code: 'command.stale-index',
        })
      if (request.docRev !== docRev)
        throw Object.assign(
          new Error(`页面内容已变（docRev ${request.docRev} → ${docRev}）；重新读取后再发命令`),
          { code: 'command.stale-index' },
        )
    }

    const depthBefore = handle.undoDepth()
    /** 把页面撤回到本批开始前的撤销深度（一个批次可能拆成多个 undo 单元）。 */
    const rollbackToDepth = (): boolean => {
      let guard = 0
      for (;;) {
        const current = handle.undoDepth()
        if (current <= depthBefore) return true
        if (guard >= 256) return false
        guard += 1
        if (!handle.undo()) return false
        if (handle.undoDepth() >= current) return false
      }
    }
    /** 回滚/失败后把实时令牌与 hash 报回租约，避免租约停旧值导致后续合法命令被误判 stale。 */
    const reportPageState = async (): Promise<void> => {
      await channel
        .report({
          hash: bridge.hash(),
          docRev: handle.docRev(),
          structureEpoch: handle.structureEpoch(),
        })
        .catch(() => undefined)
    }
    let outcome: Record<string, unknown>
    try {
      outcome = await handle.applyOps(commands, request.dryRun === true)
    } catch (error) {
      // 执行器抛异常（而不是返回 ok:false）时同样不能把已落下的部分修改留在页面上：
      // 自动保存会把它写进磁盘，而 agent 只收到错误回执。
      if (request.dryRun !== true && handle.undoDepth() > depthBefore) {
        const rolled = rollbackToDepth()
        await reportPageState()
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(
          message +
            (rolled ? '（已回滚本批修改）' : '（本批已产生部分修改且回滚失败：请人工确认页面内容）'),
        )
      }
      throw error
    }
    if (outcome['ok'] !== true) {
      const reason = String(outcome['reason'] ?? '命令执行失败')
      const partial =
        outcome['partiallyApplied'] === true || handle.undoDepth() > depthBefore
      let rolledBack = outcome['rolledBack'] === true
      if (request.dryRun !== true && partial) {
        if (!rolledBack) rolledBack = rollbackToDepth()
        await reportPageState()
      }
      const note =
        request.dryRun === true
          ? ''
          : rolledBack
            ? partial
              ? '（已回滚本批修改）'
              : ''
            : '（本批已产生部分修改且回滚失败：请人工确认页面内容）'
      throw new Error(`${reason}${note}`)
    }
    if (request.dryRun === true) {
      await ack(true, {
        applied: 0,
        mutated: false,
        dryRun: true,
        wouldApply:
          Number(outcome['cellChangeCount'] ?? 0) +
          (Array.isArray(outcome['structuralChanges']) ? (outcome['structuralChanges'] as unknown[]).length : 0),
      })
      return
    }

    const saved = await handle.save()
    if (!saved?.ok) {
      // 落盘失败：把本批撤销掉，页面保持 clean（否则 agent 之后的读会看到「已应用」）。
      const rolledBack = rollbackToDepth()
      await reportPageState()
      throw new Error(
        `${saved?.error ?? '保存失败：工作簿未落盘'}` +
          (rolledBack ? '（已回滚本批修改）' : '（回滚失败：请人工确认）'),
      )
    }

    // 先把新令牌写回租约，再 ack —— 引擎在 ack 解析后读到的是写完后的值。
    await channel
      .report({ hash: bridge.hash(), docRev: handle.docRev(), structureEpoch: handle.structureEpoch(), dirty: false })
      .catch(() => undefined)

    const receipt = window.__xlsxHost?.getReceipt?.() as
      | { ref?: string; hash?: string; size?: number; at?: number }
      | null
    await ack(true, {
      applied: commands.length,
      mutated: true,
      ...(receipt ? { receipt: { ref: receipt.ref ?? bridge.ref, hash: receipt.hash ?? bridge.hash(), size: receipt.size ?? 0, at: receipt.at ?? Date.now(), applied: commands.length } } : {}),
    })
  } catch (error) {
    await ack(false, { error: errorOf(error) })
  }
}

export async function locateCell(locator: string, expectedEpoch?: unknown): Promise<void> {
  const target = cellTarget(locator)
  if (!target) throw new Error('单元格位置无效')
  const handle = await waitForEditor()
  if (!handle) throw Object.assign(new Error('工作簿尚未就绪'), { code: 'command.page-unavailable' })
  if (typeof expectedEpoch === 'number' && handle.structureEpoch() !== expectedEpoch) {
    throw Object.assign(new Error('工作表结构已变，请重新查找'), { code: 'command.stale-index' })
  }
  const sheet = handle.sheets().find((entry) => entry.name === target.sheet)
  if (!sheet) throw new Error('找不到工作表，请重新查找：' + target.sheet)
  const outcome = await handle.selectRange(sheet.id, target.range)
  if (!outcome.ok) throw new Error(outcome.error ?? '无法选中区域')
}

// ─── 读投影（页面 live 模型） ─────────────────────────────────────────

async function readFromPage(
  bridge: EditorBridge,
  request: PageRequest,
): Promise<AnyRecord> {
  const handle = editor()
  if (!handle) throw Object.assign(new Error('编辑器尚未就绪'), { code: 'command.page-unavailable' })
  const ctx = (handle.context() ?? {}) as AnyRecord
  const base = {
    source: 'page',
    version: bridge.hash(),
    docRev: handle.docRev(),
    structureEpoch: handle.structureEpoch(),
  }
  const wanted = String(request.what ?? 'context')
  const params = request.params ?? {}

  if (wanted === 'context' || wanted === 'meta') {
    const sheets = (ctx['sheets'] as Array<AnyRecord> | undefined) ?? []
    const lines = ['# workbook.xlsx', `sheets=${sheets.length}`]
    for (const sheet of sheets) {
      const extent =
        typeof sheet['rows'] === 'number' && typeof sheet['columns'] === 'number'
          ? ` rows=${String(sheet['rows'])} columns=${String(sheet['columns'])}`
          : ''
      lines.push(`- ${String(sheet['name'])} id=${String(sheet['id'])}${extent}`)
    }
    if (typeof ctx['sheetName'] === 'string')
      lines.push(`active=${ctx['sheetName']}${typeof ctx['selection'] === 'string' ? ` selection=${ctx['selection']}` : ''}`)
    if (typeof ctx['loadedRange'] === 'string') lines.push(`loaded=${ctx['loadedRange']}`)
    lines.push('（页面 live 模型：含未保存修改）')
    return {
      ...base,
      text: lines.join('\n'),
      sheets: handle.sheets(),
      ...(wanted === 'meta' ? { data: ctx } : {}),
    }
  }

  const rangeAdvanced =
    wanted === 'range' &&
    (params['cols'] !== undefined ||
      params['maxRows'] !== undefined ||
      params['where'] !== undefined ||
      params['cursor'] !== undefined)
  if (
    wanted === 'schema' ||
    wanted === 'profile' ||
    wanted === 'aggregate' ||
    wanted === 'inspect' ||
    wanted === 'query' ||
    wanted === 'diagnose' ||
    rangeAdvanced
  ) {
    if (wanted === 'inspect') {
      // 页面快照只含一个工作表；未指定 sheet 的多表工作簿需要回退磁盘以返回全部 Sheet。
      let requestedSheet =
        typeof params['sheet'] === 'string' ? String(params['sheet']) : ''
      if (!requestedSheet && params['spec']) {
        try {
          const spec =
            typeof params['spec'] === 'string'
              ? (JSON.parse(params['spec']) as AnyRecord)
              : (params['spec'] as AnyRecord)
          if (spec && typeof spec['sheet'] === 'string') requestedSheet = spec['sheet']
        } catch {
          /* 非法 spec 由 buildLiveSnapshot 统一报错 */
        }
      }
      const sheetList = Array.isArray(ctx['sheets']) ? (ctx['sheets'] as AnyRecord[]) : []
      if (!requestedSheet && sheetList.length > 1)
        throw Object.assign(
          new Error('页面 live inspect 未指定 sheet 且工作簿包含多个工作表；请指定 sheet 或回退磁盘分析'),
          { code: 'command.unsupported' },
        )
    }
    const liveSnapshot = buildLiveSnapshot(handle, ctx, params)
    return { ...base, liveSnapshot, text: '（页面 live 快照）' }
  }

  if (wanted !== 'range' && wanted !== 'formulas' && wanted !== 'find')
    throw Object.assign(
      new Error(`页面读不支持 what=${wanted}（支持：context / meta / range / formulas / find）`),
      { code: 'command.unsupported' },
    )

  if (wanted === 'find' && typeof params['range'] !== 'string') {
    const query = String(params['query'] ?? '')
    const test = findMatcher(query, params)
    const sheetName = typeof params['sheet'] === 'string' ? params['sheet'] : ''
    const sheet = handle.sheets().find((entry) => entry.name === sheetName)
    if (sheetName && !sheet) throw new Error('工作表不存在：' + sheetName)
    const result = await handle.findCells(sheet?.id, findLimit(params), test)
    if (result.error) throw new Error(result.error)
    if (result.truncated || result.incompleteSheets.length > 0) {
      const lazy = ctx['mode'] === 'lazy' || ctx['streaming'] === true
      if (lazy)
        throw Object.assign(
          new Error('页面懒加载模型的搜索结果不完整；请回退磁盘搜索'),
          { code: 'command.unsupported' },
        )
    }
    if (base.docRev !== handle.docRev() || base.structureEpoch !== handle.structureEpoch()) {
      throw Object.assign(new Error('搜索期间工作簿已变化，请重新查找'), { code: 'command.stale-index' })
    }
    const hits = result.matches.map(({ sheetName: name, address, value, formula }) => ({
      ref: bridge.ref,
      sheet: name,
      address,
      locator: cellLocator(name, address),
      value,
      ...(formula ? { formula } : {}),
      text: String(value ?? formula ?? ''),
    }))
    const matches = hits.map((hit) => hit.sheet + '!' + hit.address + '\t' + hit.text)
    const partial = result.truncated || result.incompleteSheets.length > 0
    return {
      ...base,
      text: ['# find ' + query, 'hits=' + hits.length + (partial ? '（部分范围）' : ''), ...matches].join('\n'),
      hits,
      matches,
      truncated: partial,
      incompleteSheets: result.incompleteSheets,
    }
  }
  const sheets = (ctx['sheets'] as Array<AnyRecord> | undefined) ?? []
  const sheetName = String(params['sheet'] ?? ctx['sheetName'] ?? (sheets[0]?.['name'] as string) ?? '')
  const sheet = handle.sheets().find((entry) => entry.name === sheetName)
  if (!sheet) throw Object.assign(new Error(`工作表不存在：${sheetName}`), { code: 'command.not-found' })

  const text =
    typeof params['range'] === 'string' && params['range']
      ? params['range']
      : typeof ctx['loadedRange'] === 'string' && ctx['loadedRange']
        ? ctx['loadedRange']
        : 'A1:F30'
  const bounds = parseBounds(text)
  assertLiveRangeLoaded(ctx, sheet.id, bounds)

  const addresses: string[] = []
  let truncated = false
  for (let row = bounds.startRow; row <= bounds.endRow; row += 1) {
    for (let column = bounds.startColumn; column <= bounds.endColumn; column += 1) {
      if (addresses.length >= MAX_READ_CELLS) {
        truncated = true
        break
      }
      addresses.push(`${columnLabel(column)}${row + 1}`)
    }
    if (truncated) break
  }
  const cells = handle.readCells(addresses, sheet.id) ?? {}

  if (wanted === 'find') {
    const query = String(params['query'] ?? '')
    const test = findMatcher(query, params)
    const limit = findLimit(params)
    const matches: string[] = []
    const hits: Array<{ ref: string; sheet: string; address: string; locator: string; text: string }> = []
    for (const address of addresses) {
      const cell = cells[address] as AnyRecord | undefined
      if (!cell) continue
      const value = [cell['display'], cell['value'], cell['formula']]
        .map((part) => String(part ?? ''))
        .find((part) => part && test(part))
      if (value === undefined) continue
      if (hits.length >= limit) {
        truncated = true
        break
      }
      matches.push(sheetName + '!' + address + '\t' + value)
      hits.push({ ref: bridge.ref, sheet: sheetName, address, locator: cellLocator(sheetName, address), text: value })
    }
    if (truncated) {
      const lazy = ctx['mode'] === 'lazy' || ctx['streaming'] === true
      if (lazy)
        throw Object.assign(
          new Error('页面懒加载模型的范围搜索结果不完整；请回退磁盘搜索'),
          { code: 'command.unsupported' },
        )
    }
    return {
      ...base,
      text: ['# ' + sheetName + '!' + text + ' 命中 ' + matches.length, ...matches].join('\n'),
      matches,
      hits,
      range: text,
      truncated,
    }
  }

  if (wanted === 'formulas') {
    const lines: string[] = []
    for (const address of addresses) {
      const cell = cells[address] as AnyRecord | undefined
      if (!cell?.['formula']) continue
      lines.push(`${sheetName}!${address}\t${String(cell['formula'])}`)
    }
    return { ...base, text: [`# ${sheetName} 公式 ${lines.length}`, ...lines].join('\n'), truncated }
  }

  const lines: string[] = [`# ${sheetName}!${text}`]
  const width = bounds.endColumn - bounds.startColumn + 1
  for (let offset = 0; offset < addresses.length; offset += width) {
    const row = addresses.slice(offset, offset + width).map((address) => {
      const cell = cells[address] as AnyRecord | undefined
      return String(cell?.['value'] ?? cell?.['display'] ?? '').replace(/\t/g, ' ').replace(/\n/g, ' ')
    })
    lines.push(`${bounds.startRow + Math.floor(offset / width) + 1}\t${row.join('\t')}`)
  }
  if (truncated) lines.push(`…（超过 ${MAX_READ_CELLS} 格，已截断）`)
  return { ...base, text: lines.join('\n'), truncated }
}

function parseLiveRangeBounds(text: string): {
  startRow: number
  endRow: number
  startColumn: number
  endColumn: number
} | null {
  const match = /^\s*([A-Za-z]+)(\d+)(?::([A-Za-z]+)(\d+))?\s*$/.exec(text)
  if (!match) return null
  let startColumn = 0
  for (const char of match[1]!.toUpperCase()) startColumn = startColumn * 26 + char.charCodeAt(0) - 64
  startColumn -= 1
  const startRow = Number(match[2]) - 1
  let endColumn = startColumn
  let endRow = startRow
  if (match[3]) {
    endColumn = 0
    for (const char of match[3].toUpperCase()) endColumn = endColumn * 26 + char.charCodeAt(0) - 64
    endColumn -= 1
    endRow = Number(match[4]) - 1
  }
  if (startRow < 0 || startColumn < 0 || endRow < 0 || endColumn < 0) return null
  return {
    startRow: Math.min(startRow, endRow),
    endRow: Math.max(startRow, endRow),
    startColumn: Math.min(startColumn, endColumn),
    endColumn: Math.max(startColumn, endColumn),
  }
}

function boundsWithin(
  inner: { startRow: number; endRow: number; startColumn: number; endColumn: number },
  outer: { startRow: number; endRow: number; startColumn: number; endColumn: number },
): boolean {
  return (
    inner.startRow >= outer.startRow &&
    inner.endRow <= outer.endRow &&
    inner.startColumn >= outer.startColumn &&
    inner.endColumn <= outer.endColumn
  )
}

/** 懒加载/流式页面只保证已加载窗口里的单元格有效；越界必须回退磁盘。 */
function assertLiveRangeLoaded(
  ctx: AnyRecord,
  sheetId: string,
  bounds?: { startRow: number; endRow: number; startColumn: number; endColumn: number },
): void {
  const lazy = ctx['mode'] === 'lazy' || ctx['streaming'] === true
  if (!lazy) return
  const activeSheetId = String(ctx['sheetId'] ?? '')
  if (activeSheetId && sheetId !== activeSheetId)
    throw Object.assign(new Error('页面懒加载模型仅包含当前工作表；请回退磁盘读取该表'), {
      code: 'command.unsupported',
    })
  const loadedRaw = typeof ctx['loadedRange'] === 'string' ? ctx['loadedRange'] : ''
  const loaded = loadedRaw ? parseLiveRangeBounds(loadedRaw) : null
  if (!loaded)
    throw Object.assign(new Error('页面懒加载模型尚未报告已加载范围；请回退磁盘读取'), {
      code: 'command.unsupported',
    })
  if (bounds && !boundsWithin(bounds, loaded))
    throw Object.assign(
      new Error(`请求范围超出页面已加载范围 ${loadedRaw}；请回退磁盘读取完整数据`),
      { code: 'command.unsupported' },
    )
}

function buildLiveSnapshot(
  handle: EditorHandle,
  ctx: AnyRecord,
  params: AnyRecord,
): {
  sheetId: string
  sheetName: string
  range: { startRow: number; endRow: number; startColumn: number; endColumn: number }
  cells: Array<{ row: number; column: number; value: unknown; formula?: string }>
} {
  let spec: AnyRecord = {}
  const rawSpec = params['spec']
  if (typeof rawSpec === 'string' && rawSpec.trim()) {
    try {
      const parsed = JSON.parse(rawSpec) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        spec = parsed as AnyRecord
    } catch {
      throw Object.assign(new Error('spec 不是合法 JSON'), { code: 'command.invalid' })
    }
  } else if (rawSpec && typeof rawSpec === 'object' && !Array.isArray(rawSpec)) {
    spec = rawSpec as AnyRecord
  }
  const sheets = Array.isArray(ctx['sheets']) ? (ctx['sheets'] as AnyRecord[]) : []
  let sheetId = String(ctx['sheetId'] ?? '')
  let sheetName = String(ctx['sheetName'] ?? '')
  const requestedSheet =
    typeof spec['sheet'] === 'string' && spec['sheet']
      ? spec['sheet']
      : typeof params['sheet'] === 'string' && params['sheet']
        ? params['sheet']
        : ''
  if (requestedSheet) {
    const match = sheets.find(
      (sheet) =>
        String(sheet['id']) === requestedSheet ||
        String(sheet['name']) === requestedSheet ||
        String(sheet['name']).toLowerCase() === requestedSheet.toLowerCase(),
    )
    if (match) {
      sheetId = String(match['id'] ?? sheetId)
      sheetName = String(match['name'] ?? sheetName)
    } else {
      const fallback = handle
        .sheets()
        .find(
          (sheet) =>
            sheet.id === requestedSheet ||
            sheet.name === requestedSheet ||
            sheet.name.toLowerCase() === requestedSheet.toLowerCase(),
        )
      if (!fallback)
        throw Object.assign(new Error(`工作表不存在：${requestedSheet}`), {
          code: 'command.not-found',
        })
      sheetId = fallback.id
      sheetName = fallback.name
    }
  }
  if (!sheetId) {
    const first = handle.sheets()[0]
    if (!first) throw Object.assign(new Error('工作簿没有可读取的工作表'), { code: 'command.not-found' })
    sheetId = first.id
    sheetName = first.name
  }
  const rangeRaw =
    typeof spec['range'] === 'string' && spec['range']
      ? spec['range']
      : typeof params['range'] === 'string' && params['range']
        ? params['range']
        : typeof params['start'] === 'string' || typeof params['end'] === 'string'
          ? `${String(params['start'] ?? 'A1')}:${String(params['end'] ?? params['start'] ?? 'A1')}`
          : undefined
  let bounds = rangeRaw ? parseLiveRangeBounds(rangeRaw) : null
  if (rangeRaw && !bounds)
    throw Object.assign(new Error(`range 非法：${rangeRaw}`), { code: 'command.invalid' })
  if (!bounds) {
    const info = sheets.find(
      (sheet) => String(sheet['id']) === sheetId || String(sheet['name']) === sheetName,
    )
    const loadedRange =
      sheetId === String(ctx['sheetId'] ?? '') && typeof ctx['loadedRange'] === 'string'
        ? parseLiveRangeBounds(ctx['loadedRange'])
        : null
    if (loadedRange) {
      bounds = loadedRange
    } else {
      const rows = Number(info?.['rows'] ?? 0)
      const columns = Number(info?.['columns'] ?? 0)
      if (Number.isFinite(rows) && Number.isFinite(columns) && rows > 0 && columns > 0) {
        bounds = {
          startRow: 0,
          endRow: Math.min(rows - 1, 1_048_575),
          startColumn: 0,
          endColumn: Math.min(columns - 1, 16_383),
        }
      }
    }
    if (!bounds) {
      const known = Array.isArray(ctx['knownAddresses']) ? (ctx['knownAddresses'] as string[]) : []
      let maxRow = -1
      let maxColumn = -1
      for (const address of known) {
        const parsed = parseAddress(address)
        if (parsed.row > maxRow) maxRow = parsed.row
        if (parsed.column > maxColumn) maxColumn = parsed.column
      }
      if (maxRow >= 0 && maxColumn >= 0)
        bounds = { startRow: 0, endRow: maxRow, startColumn: 0, endColumn: maxColumn }
    }
  }
  if (!bounds)
    throw Object.assign(new Error('页面 live 模型没有可分析区域（请显式传 range 或打开完整表）'), {
      code: 'command.unsupported',
    })
  const lazy = ctx['mode'] === 'lazy' || ctx['streaming'] === true
  if (lazy) {
    assertLiveRangeLoaded(ctx, sheetId, rangeRaw ? bounds : undefined)
    if (!rangeRaw) {
      // 整表分析：只有已加载范围覆盖工作表完整 used extent 才能用 live 快照，
      // 否则预览 160 行会被误当成 50 万行全量。
      const info = sheets.find(
        (sheet) => String(sheet['id']) === sheetId || String(sheet['name']) === sheetName,
      )
      const rows = Number(info?.['rows'] ?? 0)
      const columns = Number(info?.['columns'] ?? 0)
      const loadedRaw = typeof ctx['loadedRange'] === 'string' ? ctx['loadedRange'] : ''
      const loaded = loadedRaw ? parseLiveRangeBounds(loadedRaw) : null
      if (
        !loaded ||
        !(rows > 0 && columns > 0) ||
        !boundsWithin(
          { startRow: 0, endRow: rows - 1, startColumn: 0, endColumn: columns - 1 },
          loaded,
        )
      ) {
        throw Object.assign(
          new Error(
            `页面仅加载了 ${loadedRaw || '部分范围'}，不能代表完整工作表；请回退磁盘分析完整数据`,
          ),
          { code: 'command.unsupported' },
        )
      }
    }
  }
  const width = bounds.endColumn - bounds.startColumn + 1
  const height = bounds.endRow - bounds.startRow + 1
  const cellsCount = width * height
  if (cellsCount > LIVE_SNAPSHOT_MAX_CELLS)
    throw Object.assign(
      new Error(
        `页面 live 快照区域 ${cellsCount} 格超过上限 ${LIVE_SNAPSHOT_MAX_CELLS}；请缩小 range 或回退磁盘`,
      ),
      { code: 'command.unsupported' },
    )
  const addresses: string[] = []
  for (let row = bounds.startRow; row <= bounds.endRow; row += 1) {
    for (let column = bounds.startColumn; column <= bounds.endColumn; column += 1) {
      addresses.push(`${columnLabel(column)}${row + 1}`)
    }
  }
  const rawCells = handle.readCells(addresses, sheetId) ?? {}
  const cells: Array<{ row: number; column: number; value: unknown; formula?: string }> = []
  for (let row = bounds.startRow; row <= bounds.endRow; row += 1) {
    for (let column = bounds.startColumn; column <= bounds.endColumn; column += 1) {
      const address = `${columnLabel(column)}${row + 1}`
      const cell = rawCells[address] as AnyRecord | undefined
      if (!cell) continue
      const rawValue = cell['value']
      const formula = typeof cell['formula'] === 'string' && cell['formula'] ? cell['formula'] : undefined
      if ((rawValue === null || rawValue === undefined || rawValue === '') && !formula) continue
      let value: unknown = rawValue ?? null
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) value = null
      } else if (value === null || typeof value === 'string' || typeof value === 'boolean') {
        /* JSON safe */
      } else {
        value = String(value)
      }
      cells.push({
        row,
        column,
        value,
        ...(formula ? { formula } : {}),
      })
    }
  }
  return { sheetId, sheetName, range: bounds, cells }
}

function findLimit(params: AnyRecord): number {
  const value = Number(params['limit'] ?? 100)
  return Number.isFinite(value) ? Math.max(1, Math.min(Math.trunc(value), 1_000)) : 100
}

function findMatcher(query: string, params: AnyRecord): (text: string) => boolean {
  const matchCase = params['matchCase'] === true
  const needle = normalizeSearchText(query, matchCase)
  if (!needle) throw new Error('find 缺少 query')
  if (params['regex'] === true) {
    const pattern = new RegExp(query, matchCase ? '' : 'i')
    return (text) => pattern.test(text)
  }
  return (text) => normalizeSearchText(text, matchCase).includes(needle)
}

function parseBounds(text: string): {
  startRow: number
  endRow: number
  startColumn: number
  endColumn: number
} {
  const [start, end = start] = text.split(':')
  const a = parseAddress(start ?? 'A1')
  const b = parseAddress(end ?? 'A1')
  return {
    startRow: Math.min(a.row, b.row),
    endRow: Math.max(a.row, b.row),
    startColumn: Math.min(a.column, b.column),
    endColumn: Math.max(a.column, b.column),
  }
}

function parseAddress(address: string): { row: number; column: number } {
  const match = /^([A-Z]+)(\d+)$/i.exec(address.trim())
  if (!match) return { row: 0, column: 0 }
  let column = 0
  for (const char of match[1]!.toUpperCase()) column = column * 26 + char.charCodeAt(0) - 64
  return { row: Number(match[2]) - 1, column: column - 1 }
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

export { opTier }
