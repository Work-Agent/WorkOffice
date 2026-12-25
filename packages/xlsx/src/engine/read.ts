// ─── 字节侧读投影（旧 what 的读实现） ─────────────────────────────────
//
// context / sheets / range / formulas / find / audit 仍用 TS 解析；
// layout / format 在 engine/read-layout.ts 里 wasm 优先、TS 兜底。
// 缓存形状不变：按 ref 存一份，哈希变了才重解析。

import {
  auditText,
  cellText,
  contextOf,
  contextText,
  findCells,
  parseWorkbook,
  readRange,
  sheetText,
  usedRange,
  type RangeRead,
  type WorkbookContext,
  type WorkbookView,
} from '../shared/workbook'
import { baselineOf, sourceOf } from './csv-source'
import { hashOfFile, sha256Hex, rememberHash } from './hash'
import { prewarmWasmIndex, wasmMeta } from './wasm-read'
import { engineKindNow, wasmUnavailableLabel } from './wasm'
import { emitOpenProgress } from './open-progress'
import { CommandError, invalid, notFound } from './errors'
import { limits } from './limits'
import { cellLocator } from '../shared/search-location'
import { formatAddress } from '@genoffice/xlsx-gateway/domain/cell-address'
import {
  buildRangeOutput,
  encodeRangeCursor,
  prepareRangeRequest,
  type RangeProjectedCell,
  type RangeProjectedRow,
} from './range-pagination'
import type { XlsxFile } from './ref'
import { isCsvPath, tierOf } from './ref'

export interface LoadedView {
  ref: string
  hash: string
  size: number
  view: WorkbookView
}

/// 只留最近 2 个工作簿（与 wasm 会话预算一致）。
const MAX_VIEWS = 2
const views = new Map<string, LoadedView>()

/// TS 整包解析（fast-xml-parser 建整棵对象树）的预算。
/// 实测：20 万格 ≈ 5 s / 435 MB，60 万格 ≈ 15 s / 1.1 GB，500 万格 ≈ 332 s / 2.7 GB
/// —— 50 万行、87 MB 的工作簿直接在主进程里解析 = 卡死 / OOM 闪退。
/// 超过预算的读改走 wasm 投影（read-wasm.ts），写入（无页面 apply）直接拒。
export const TS_PARSE_MAX_BYTES = 8 * 1024 * 1024
export const TS_PARSE_MAX_CELLS = 150_000
/// 小于这个体积的文件不打扰 wasm 引擎（TS 解析几百 KB 是毫秒级）。
const TS_PROBE_MIN_BYTES = 512 * 1024

export interface TsParseBudget {
  exceeded: boolean
  detail: string
  hash?: string
}

/** 这份工作簿能不能走整包 TS 解析？（大文件绝不让 fast-xml-parser 碰） */
export async function tsParseBudget(file: XlsxFile, knownHash?: string): Promise<TsParseBudget> {
  if (file.size > TS_PARSE_MAX_BYTES)
    return {
      exceeded: true,
      detail: `文件 ${(file.size / 1048576).toFixed(1)} MB > ${TS_PARSE_MAX_BYTES / 1048576} MB`,
      ...(knownHash === undefined ? {} : { hash: knownHash }),
    }
  if (file.size < TS_PROBE_MIN_BYTES) return { exceeded: false, detail: '' }
  const hash = knownHash ?? (await hashOfFile(file))
  try {
    const wasm = await wasmMeta(file, hash)
    const sheets = ((wasm?.meta as { sheets?: Array<Record<string, unknown>> } | undefined)?.sheets ?? [])
    let cells = 0
    let known = false
    for (const sheet of sheets) {
      const stored = Number(sheet['storedCellCount'])
      const value = Number(sheet['valueCellCount'])
      if (Number.isFinite(stored) && stored > 0) {
        cells += stored
        known = true
      } else if (Number.isFinite(value) && value > 0) {
        cells += value
        known = true
      }
    }
    if (known && cells > TS_PARSE_MAX_CELLS)
      return { exceeded: true, detail: `单元格 ${cells} > ${TS_PARSE_MAX_CELLS}`, hash }
    if (known) return { exceeded: false, detail: '', hash }
    // 拿不到计数（引擎没返回计数）：保守按体积判断
    if (file.size > 2 * 1024 * 1024)
      return { exceeded: true, detail: `文件 ${(file.size / 1048576).toFixed(1)} MB（引擎未给出单元格计数）`, hash }
    return { exceeded: false, detail: '', hash }
  } catch {
    // wasm 不可用：按体积兜底，超大文件宁可直接拒也不要在主进程里解析
    if (file.size > TS_PARSE_MAX_BYTES)
      return { exceeded: true, detail: `文件 ${(file.size / 1048576).toFixed(1)} MB`, hash }
    return { exceeded: false, detail: '', hash }
  }
}

export async function loadView(file: XlsxFile): Promise<LoadedView> {
  const hash = await hashOfFile(file)
  const hit = views.get(file.ref)
  if (hit && hit.hash === hash) {
    views.delete(file.ref)
    views.set(file.ref, hit)
    return hit
  }
  const budget = await tsParseBudget(file, hash)
  if (budget.exceeded)
    throw new CommandError(
      'command.too-large',
      `工作簿过大（${budget.detail}）：不做整包解析（会卡住并耗尽内存）；` +
        '读请用 xlsx.read 的 range/layout/format（大文件走 wasm 投影），编辑请打开页面（流式）。',
    )
  // CSV 走物化基线；哈希仍是**磁盘 CSV 字节**的（CAS 与页面 `baseHash` 用它）。
  const csv = isCsvPath(file.path)
  const bytes = await baselineOf(file)
  if (!csv) rememberHash(file.path, file.size, file.mtime, sha256Hex(bytes))
  let view: WorkbookView
  try {
    view = await parseWorkbook(bytes)
  } catch (error) {
    invalid(`不是有效的 XLSX 包：${error instanceof Error ? error.message : String(error)}`)
  }
  const entry: LoadedView = { ref: file.ref, hash, size: bytes.byteLength, view }
  views.set(file.ref, entry)
  while (views.size > MAX_VIEWS) {
    const oldest = views.keys().next().value
    if (!oldest) break
    views.delete(oldest)
  }
  return entry
}

/** 页面 `meta`：wasm 可用时给 open 的完整元数据，否则给薄清单（页面回退整份字节）。 */
/** wasm 单线程降级上限校验（xlsx 与 CSV 物化基线共用）。 */
function assertWasmSizeWithinLimits(
  file: XlsxFile,
  meta: Record<string, unknown>,
  detail: string,
): void {
  const lim = limits()
  if (file.size > lim.wasmMaxBytes)
    throw new CommandError(
      'command.too-large',
      `工作簿 ${(file.size / 1048576).toFixed(1)} MB 超过 wasm 引擎上限 ` +
        `${(lim.wasmMaxBytes / 1048576).toFixed(0)} MB：无法打开。`,
    )
  const sheets = Array.isArray(meta['sheets'])
    ? (meta['sheets'] as Array<Record<string, unknown>>)
    : []
  let cells = 0
  let maxRows = 0
  for (const sheet of sheets) {
    const stored = Number(sheet['storedCellCount'])
    const value = Number(sheet['valueCellCount'])
    const rows = Number(sheet['rowCount'])
    const columns = Number(sheet['columnCount'])
    if (Number.isFinite(stored) && stored > 0) cells += stored
    else if (Number.isFinite(value) && value > 0) cells += value
    else if (Number.isFinite(rows) && Number.isFinite(columns)) cells += rows * columns
    if (Number.isFinite(rows)) maxRows = Math.max(maxRows, rows)
  }
  if (cells > lim.wasmMaxCells || maxRows > lim.wasmMaxRows)
    throw new CommandError(
      'command.too-large',
      `工作簿规模（${maxRows} 行 / ${cells} 格；${detail}）超过 wasm 引擎上限` +
        `（${lim.wasmMaxRows} 行 / ${lim.wasmMaxCells} 格）：无法流式打开；请缩小范围后重试。`,
    )
}

export async function pageMeta(file: XlsxFile, hash: string): Promise<Record<string, unknown>> {
  // CSV：小文件强制 TS 底座（整份字节 + 页面解析，保存需要 preloadComplete）；
  // 大文件（>8MB 或 >15 万格，如 39MB 的订单明细 CSV）物化出的 XLSX 基线如果
  // 再走主进程/页面 fast-xml-parser 整包解析会重演大 xlsx 的卡死/OOM —— 走 wasm
  // 流式引擎读基线（meta + range + find），与 xlsx 大文件同一条路。
  const csv = await sourceOf(file, hash)
  if (csv) {
    const budget = await tsParseBudget(file, hash)
    if (budget.exceeded) {
      emitOpenProgress(file.ref, 'engine-open', 0)
      const wasm = await wasmMeta(file, hash)
      emitOpenProgress(file.ref, 'engine-ready', 1)
      if (!wasm)
        throw new CommandError(
          'command.too-large',
          `CSV 物化基线过大（${budget.detail}），且 wasm 引擎不可用` +
            `（${wasmUnavailableLabel()}）：主进程/页面整包解析会卡死，无法打开。`,
        )
      const meta = (wasm.meta ?? {}) as unknown as Record<string, unknown>
      assertWasmSizeWithinLimits(file, meta, budget.detail)
      prewarmWasmIndex(file, hash)
      return {
        ref: file.ref,
        size: file.size,
        hash,
        tier: tierOf(file.size),
        ...meta,
        // 引擎 meta.name 是临时会话文件名（session-…xlsx），不能覆盖真实文件名。
        name: file.name,
        source: 'wasm',
        format: 'csv',
        csvDialect: csv.dialect,
        emptyCsv: csv.empty,
        baselineSize: csv.baseline.byteLength,
        active: (Array.isArray(meta['sheets']) ? meta['sheets'][0]?.name : undefined) ?? '',
        engine: engineKindNow(),
        degraded: ['single-thread-full-index', 'cancel-unavailable'],
      }
    }
    emitOpenProgress(file.ref, 'engine-ready', 1)
    const entry = await loadView(file)
    const context = contextOf(entry.view, file.name)
    return {
      ref: file.ref,
      name: file.name,
      size: file.size,
      hash,
      tier: tierOf(file.size),
      source: 'ts',
      format: 'csv',
      csvDialect: csv.dialect,
      emptyCsv: csv.empty,
      baselineSize: csv.baseline.byteLength,
      sheets: context.sheets,
      active: context.sheets[0]?.name ?? '',
    }
  }
  const legacyMeta = file.legacyFormat
    ? {
        format: file.legacyFormat,
        sourceName: file.sourceName,
        importRef: file.storageRef,
        name: file.name,
        size: file.size,
      }
    : {}
  const lim = limits()
  // wasm 引擎上限：超过就明确拒，不让页面进入“能打开但索引几分钟”。
  if (file.size > lim.wasmMaxBytes)
    throw new CommandError(
      'command.too-large',
      `工作簿 ${(file.size / 1048576).toFixed(1)} MB 超过 wasm 引擎上限 ` +
        `${(lim.wasmMaxBytes / 1048576).toFixed(0)} MB：无法打开。`,
    )
  emitOpenProgress(file.ref, 'prepare', 0.1)
  emitOpenProgress(file.ref, 'engine-open', 0)
  const wasm = await wasmMeta(file, hash)
  if (wasm) {
    emitOpenProgress(file.ref, 'engine-ready', 1)
    const meta = (wasm.meta ?? {}) as unknown as Record<string, unknown>
    assertWasmSizeWithinLimits(file, meta, 'xlsx')
    prewarmWasmIndex(file, hash)
    return {
      ref: file.ref,
      size: file.size,
      hash,
      tier: tierOf(file.size),
      source: 'wasm',
      ...legacyMeta,
      ...meta,
      // 引擎 meta.name 是临时会话文件名，不能覆盖真实文件名。
      name: file.name,
      // `source: 'wasm'` 是「引擎流式可用」的协议位（渲染端据此走 meta+range）。
      engine: engineKindNow(),
      // 诚实上报能力位：当前 wasm 单线程构建无 progressive / 无真取消（见 wasm.rs）。
      degraded: ['single-thread-full-index', 'cancel-unavailable'],
    }
  }
  // wasm 不可用时的 TS 兜底：大文件绝不能落到这里（整包解析 = 卡死/OOM）。
  if (file.size > TS_PARSE_MAX_BYTES)
    throw new CommandError(
      'command.too-large',
      `工作簿 ${(file.size / 1048576).toFixed(1)} MB 过大，且 wasm 引擎不可用` +
        `（${wasmUnavailableLabel()}）：页面回退的 TS 解析会耗尽内存，无法打开。`,
    )
  emitOpenProgress(file.ref, 'engine-ready', 1)
  const entry = await loadView(file)
  const context = contextOf(entry.view, file.name)
  return {
    ref: file.ref,
    name: file.name,
    size: file.size,
    hash: entry.hash,
    tier: tierOf(file.size),
    source: 'ts',
    ...legacyMeta,
    // 降级原因（module-missing / wasi-unavailable / init-failed / abi-mismatch / worker-unavailable / worker-init-failed）：
    // 页面据此在 console 留痕；否则只能从“行数变成垫底的 1,000”这种旁证猜。
    degraded: wasmUnavailableLabel(),
    sheets: context.sheets,
    active: context.sheets[0]?.name ?? '',
  }
}

export function resetViews(): void {
  views.clear()
}

/** 页面通道的 `meta`：工作表清单 + 已用区域（几 KB，不传单元格）。 */
export function metaOf(entry: LoadedView, name: string): {
  ref: string
  name: string
  size: number
  hash: string
  tier: string
  sheets: WorkbookContext['sheets']
  active: string
} {
  const context = contextOf(entry.view, name)
  return {
    ref: entry.ref,
    name,
    size: entry.size,
    hash: entry.hash,
    tier: tierOf(entry.size),
    sheets: context.sheets,
    active: context.sheets[0]?.name ?? '',
  }
}

function sheetNameOf(view: WorkbookView, wanted: string): string {
  if (view.byName.has(wanted)) return wanted
  const byId = view.sheetNamesById[wanted]
  if (byId) return byId
  const lower = wanted.toLowerCase()
  const match = view.sheets.find((sheet) => sheet.name.toLowerCase() === lower)
  if (match) return match.name
  return notFound(`工作表不存在：${wanted}（可用：${view.sheets.map((s) => s.name).join(' / ')}）`)
}

export function rangeOf(
  entry: LoadedView,
  input: { sheetId?: string; sheet?: string; range?: string; start?: string; end?: string },
  maxCells = 5_000,
): RangeRead & { hash: string; size: number; sheetId: string } {
  const wanted = String(input.sheetId ?? input.sheet ?? '')
  if (!wanted) invalid('缺少 sheet / sheetId')
  const sheetName = sheetNameOf(entry.view, wanted)
  const text =
    typeof input.range === 'string' && input.range
      ? input.range
      : `${input.start ?? 'A1'}:${input.end ?? input.start ?? 'A1'}`
  let result: RangeRead
  try {
    result = readRange(entry.view, sheetName, text, maxCells)
  } catch (error) {
    invalid(error instanceof Error ? error.message : String(error))
  }
  const sheetId = entry.view.sheets.find((sheet) => sheet.name === sheetName)?.id ?? sheetName
  return { ...result, hash: entry.hash, size: entry.size, sheetId }
}

export type ReadWhat =
  | 'context'
  | 'sheets'
  | 'range'
  | 'formulas'
  | 'find'
  | 'audit'
  | 'layout'
  | 'format'
  | 'schema'
  | 'profile'
  | 'aggregate'

export interface ReadProjection {
  text: string
  data?: unknown
}

export async function projectRead(
  entry: LoadedView,
  file: XlsxFile,
  what: ReadWhat,
  params: Record<string, unknown>,
): Promise<ReadProjection> {
  if (what === 'context') return { text: contextText(entry.view, file.name) }
  if (what === 'sheets') {
    const parts = entry.view.sheets.map((sheet) => sheetText(entry.view, sheet.name, 20, 6_000))
    return { text: parts.join('\n\n').slice(0, 200_000) }
  }
  if (what === 'range') {
    const prepared = prepareRangeRequest(params, {
      hash: entry.hash,
      resolveSheet: (wanted) => {
        const name = sheetNameOf(entry.view, wanted)
        const sheet = entry.view.byName.get(name)
        return { name, ...(sheet?.id ? { id: sheet.id } : {}) }
      },
    })
    const sheet = entry.view.byName.get(prepared.sheetName)
    if (!sheet) notFound(`工作表不存在：${prepared.sheetName}`)
    const pageEndRow = Math.min(
      prepared.bounds.endRow,
      prepared.startRow + prepared.pageRows - 1,
    )
    const complete = pageEndRow >= prepared.bounds.endRow
    const nextCursor = complete
      ? undefined
      : encodeRangeCursor({
          v: 1,
          sheet: prepared.sheetName,
          range: prepared.canonicalRange,
          cols: prepared.cols,
          where: prepared.where ?? null,
          nextRow: pageEndRow + 1,
          lastRow: pageEndRow,
          hash: entry.hash,
        })
    const rows: RangeProjectedRow[] = []
    for (let row = prepared.startRow; row <= pageEndRow; row += 1) {
      const cells: RangeProjectedCell[] = []
      for (const column of prepared.cols) {
        const ref = formatAddress(row, column)
        const cell = sheet.cells[ref]
        const value = cell?.value ?? null
        const formula = cell?.formula
        const text = cellText(cell)
        cells.push({
          ref,
          value,
          ...(formula === undefined ? {} : { formula }),
          text,
        })
      }
      rows.push({ row, cells })
    }
    return buildRangeOutput({
      source: 'ts',
      prepared,
      rows,
      complete,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    })
  }
  if (what === 'formulas') {
    const limit = Math.max(1, Math.min(2_000, Number(params['limit'] ?? 200)))
    const sheetFilter = typeof params['sheet'] === 'string' ? params['sheet'] : undefined
    const lines = ['# formulas']
    let count = 0
    for (const sheet of entry.view.sheets) {
      if (sheetFilter && sheet.name !== sheetFilter) continue
      for (const [address, cell] of Object.entries(sheet.cells)) {
        if (!cell.formula) continue
        lines.push(`${sheet.name}!${address}\t${cell.formula}`)
        count += 1
        if (count >= limit) {
          lines.push(`…（截断于 ${limit} 条）`)
          return { text: lines.join('\n') }
        }
      }
    }
    if (count === 0) lines.push('(no formulas)')
    return { text: lines.join('\n') }
  }
  if (what === 'find') {
    const query = String(params['query'] ?? params['q'] ?? '')
    if (!query) invalid('缺少 query')
    const result = findCells(entry.view, query, {
      ...(typeof params['sheet'] === 'string' ? { sheet: params['sheet'] } : {}),
      ...(params['regex'] === true ? { regex: true } : {}),
      ...(params['matchCase'] === true ? { matchCase: true } : {}),
      ...(typeof params['limit'] === 'number' ? { limit: params['limit'] } : {}),
    })
    const lines = [`# find ${query}`, `hits=${result.hits.length}${result.truncated ? ' (truncated)' : ''}`]
    for (const hit of result.hits) lines.push(`${hit.sheet}!${hit.address}\t${hit.text}`)
    return {
      text: lines.join('\n'),
      data: {
        source: 'disk',
        truncated: result.truncated,
        hits: result.hits.map((hit) => ({ ...hit, ref: file.ref, locator: cellLocator(hit.sheet, hit.address) })),
      },
    }
  }
  const bytes = await baselineOf(file)
  return { text: await auditText(bytes, entry.view) }
}

export { usedRange }
