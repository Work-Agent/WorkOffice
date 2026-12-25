// ─── xlsx.read：单文件只读投影 ───────────────────────────────────
//
// P0 只读磁盘；P3 接入页面租约后，有页面时改问 live 模型（同一条命令、同一形状）。

import { assertXlsxFile } from '../ref'
import { loadView, projectRead, tsParseBudget, type ReadWhat } from '../read'
import { projectWasmRead } from '../read-wasm'
import { readLayoutOrFormat } from '../read-layout'
import { hashOfFile } from '../hash'
import {
  analyzeAggregate,
  analyzeLiveSnapshot,
  analyzeProfile,
  analyzeSchema,
  type LiveSnapshot,
} from '../analysis/service'
import { wasmUnavailableLabel } from '../wasm'
import { CommandError, invalid } from '../errors'
import { formatAddress } from '@genoffice/xlsx-gateway/domain/cell-address'
import { enqueue, leaseOf, syncLeaseState } from '../state'
import {
  buildRangeOutput,
  decodeRangeCursor,
  encodeRangeCursor,
  prepareRangeRequest,
  type RangeProjectedCell,
  type RangeProjectedRow,
} from '../range-pagination'

const WHATS: ReadWhat[] = [
  'context',
  'sheets',
  'range',
  'formulas',
  'find',
  'audit',
  'layout',
  'format',
  'schema',
  'profile',
  'aggregate',
]

export interface ReadResult {
  ref: string
  what: ReadWhat
  hash: string
  size: number
  text: string
  data?: unknown
}

function mergeEnvelopeCoverage(
  base: unknown,
  fromData: unknown,
): Record<string, unknown> | unknown {
  if (fromData && typeof fromData === 'object' && !Array.isArray(fromData)) {
    const baseRecord =
      base && typeof base === 'object' && !Array.isArray(base)
        ? (base as Record<string, unknown>)
        : {}
    return { ...baseRecord, ...(fromData as Record<string, unknown>) }
  }
  return base
}

function applyRangeFallback<T extends { text: string; data?: unknown }>(
  projection: T,
  fallback: boolean,
): T {
  if (!fallback) return projection
  const data =
    projection.data && typeof projection.data === 'object' && !Array.isArray(projection.data)
      ? (projection.data as Record<string, unknown>)
      : undefined
  return {
    ...projection,
    text: `${projection.text}\nwarnings:\n- live-edits-not-included`,
    ...(data
      ? {
          data: {
            ...data,
            live: 'disk-fallback',
            warnings: [...new Set([...(Array.isArray(data['warnings']) ? data['warnings'] : []), 'live-edits-not-included'])],
          },
        }
      : {}),
  }
}

export async function read(input: Record<string, unknown>): Promise<ReadResult> {
  const ref = String(input.ref ?? '')
  const what = String(input.what ?? 'context') as ReadWhat
  if (!WHATS.includes(what))
    invalid(`what 非法：${what}（可用：${WHATS.join(' / ')}）`)

  const file = await assertXlsxFile(ref)

  // 分析类读暂不消费页面 live 模型：有租约时显式回退磁盘并标 live-edits-not-included。
  const analysisWhat = what === 'schema' || what === 'profile' || what === 'aggregate'
  const rangeAdvanced =
    what === 'range' &&
    (input['cols'] !== undefined ||
      input['maxRows'] !== undefined ||
      input['where'] !== undefined ||
      input['cursor'] !== undefined)
  // 有页面：读 live 模型（含未保存修改）。页面没实现 / 懒加载范围不足时回退磁盘。
  const lease = leaseOf(ref)
  let pageFallback = false
  if (lease) {
    try {
      let pageInput: Record<string, unknown> = input
      if (rangeAdvanced && typeof input['cursor'] === 'string' && input['cursor']) {
        try {
          const cursor = decodeRangeCursor(input['cursor'])
          pageInput = {
            ...input,
            ...(input['sheet'] === undefined &&
            input['sheetId'] === undefined
              ? { sheet: cursor.sheet }
              : {}),
            ...(input['range'] === undefined &&
            input['start'] === undefined &&
            input['end'] === undefined
              ? { range: cursor.range }
              : {}),
          }
        } catch {
          /* cursor 非法交给磁盘路径统一报错 */
        }
      }
      const payload = await enqueue(ref, { type: 'read', what, params: pageInput })
      if (payload.error) throw new CommandError(payload.error.code, payload.error.message)
      const data = (payload.data ?? {}) as {
        text?: unknown
        version?: unknown
        docRev?: unknown
        structureEpoch?: unknown
        liveSnapshot?: unknown
      }
      // 令牌与 hash 以页面回包为准并同步回租约：页面上的改动 / 自动保存 / 回滚都会
      // 推进页面令牌，租约若只靠主动 report 可能落后（读回 0、校验按 1 的现场矛盾）。
      const live = syncLeaseState(ref, {
        ...(typeof data.version === 'string' && data.version ? { hash: data.version } : {}),
        ...(typeof data.docRev === 'number' ? { docRev: data.docRev } : {}),
        ...(typeof data.structureEpoch === 'number' ? { structureEpoch: data.structureEpoch } : {}),
      }) ?? lease

      if ((analysisWhat || rangeAdvanced) && data.liveSnapshot) {
        const snapshot = data.liveSnapshot as LiveSnapshot
        if (analysisWhat) {
          const result = await analyzeLiveSnapshot(
            snapshot,
            ref,
            what as 'schema' | 'profile' | 'aggregate',
            input,
            { contentHash: live.hash },
          )
          const envelope = result.envelope
          const envelopeData =
            envelope.data && typeof envelope.data === 'object' && !Array.isArray(envelope.data)
              ? (envelope.data as unknown as Record<string, unknown>)
              : {}
          const lineage =
            envelope.lineage && typeof envelope.lineage === 'object' && !Array.isArray(envelope.lineage)
              ? { ...(envelope.lineage as Record<string, unknown>), live: 'page', docRev: live.docRev, structureEpoch: live.structureEpoch }
              : { live: 'page', docRev: live.docRev, structureEpoch: live.structureEpoch }
          const resultData: Record<string, unknown> = {
            ...envelopeData,
            what: envelope.what,
            text: envelope.text,
            warnings: envelope.warnings,
            coverage: mergeEnvelopeCoverage(envelope.coverage, envelopeData.coverage),
            lineage,
            source: 'page',
            live: 'page',
            docRev: live.docRev,
            structureEpoch: live.structureEpoch,
            ...(envelope.truncated === undefined ? {} : { truncated: envelope.truncated }),
            ...(envelope.cached === undefined ? {} : { cached: envelope.cached }),
          }
          return {
            ref,
            what,
            hash: live.hash,
            size: file.size,
            text: `hash=${live.hash} size=${file.size} docRev=${live.docRev} structureEpoch=${live.structureEpoch}\n${envelope.text}`,
            data: resultData,
          }
        }
        const compositeHash = `${live.hash}|docRev=${live.docRev}|structureEpoch=${live.structureEpoch}`
        const prepared = prepareRangeRequest(input, {
          hash: compositeHash,
          resolveSheet: (wanted) => {
            if (
              wanted === snapshot.sheetName ||
              wanted === snapshot.sheetId ||
              wanted.toLowerCase() === snapshot.sheetName.toLowerCase()
            )
              return { name: snapshot.sheetName, id: snapshot.sheetId }
            throw new CommandError('command.not-found', `工作表不存在：${wanted}`)
          },
        })
        const pageEndRow = Math.min(prepared.bounds.endRow, prepared.startRow + prepared.pageRows - 1)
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
              hash: compositeHash,
            })
        const snapshotCells = new Map<string, LiveSnapshot['cells'][number]>()
        for (const cell of snapshot.cells ?? []) {
          if (!cell) continue
          snapshotCells.set(`${cell.row}:${cell.column}`, cell)
        }
        const rows: RangeProjectedRow[] = []
        for (let row = prepared.startRow; row <= pageEndRow; row += 1) {
          const cells: RangeProjectedCell[] = []
          for (const column of prepared.cols) {
            const cell = snapshotCells.get(`${row}:${column}`)
            const value = cell?.value ?? null
            const formula = typeof cell?.formula === 'string' && cell.formula
              ? cell.formula.startsWith('=')
                ? cell.formula
                : `=${cell.formula}`
              : undefined
            const text =
              formula ??
              (value === null || value === undefined
                ? ''
                : typeof value === 'boolean'
                  ? value
                    ? 'TRUE'
                    : 'FALSE'
                  : String(value))
            cells.push({
              ref: formatAddress(row, column),
              value,
              ...(formula === undefined ? {} : { formula }),
              text,
            })
          }
          rows.push({ row, cells })
        }
        const output = buildRangeOutput({
          source: 'page',
          prepared,
          rows,
          complete,
          ...(nextCursor === undefined ? {} : { nextCursor }),
        })
        return {
          ref,
          what,
          hash: live.hash,
          size: file.size,
          text: `hash=${live.hash} size=${file.size} docRev=${live.docRev} structureEpoch=${live.structureEpoch}\n${output.text}`,
          data: {
            ...(output.data as Record<string, unknown>),
            live: 'page',
            docRev: live.docRev,
            structureEpoch: live.structureEpoch,
          },
        }
      }

      const body = typeof data.text === 'string' ? data.text : JSON.stringify(payload.data)
      return {
        ref,
        what,
        hash: live.hash,
        size: file.size,
        text: `hash=${live.hash} size=${file.size} docRev=${live.docRev} structureEpoch=${live.structureEpoch}\n${body}`,
        data: payload.data,
      }
    } catch (error) {
      // layout/format / 分析类 / range / find：页面代理未实现、live 快照过大、
      // 懒加载范围不覆盖或搜索结果不完整时回退磁盘，并提示“可能不含未保存修改”。
      const canFallback =
        (what === 'layout' ||
          what === 'format' ||
          analysisWhat ||
          rangeAdvanced ||
          what === 'range' ||
          what === 'find') &&
        error instanceof CommandError &&
        error.code === 'command.unsupported'
      if (!canFallback) throw error
      pageFallback = true
    }
  }

  if (what === 'layout' || what === 'format') {
    const result = await readLayoutOrFormat(file, what, input)
    const fallback = lease ? ' disk-fallback' : ''
    return {
      ref,
      what,
      hash: result.hash,
      size: result.size,
      text: `hash=${result.hash} size=${result.size}${fallback}\n${result.text}`,
      data: result.data,
    }
  }

  if (analysisWhat) {
    const hash = await hashOfFile(file)
    const commandOptions = {
      liveFallback: lease !== null,
      ...(input['cache'] === false ? { cache: false } : {}),
    }
    const result =
      what === 'schema'
        ? await analyzeSchema(file, hash, input, commandOptions)
        : what === 'profile'
          ? await analyzeProfile(file, hash, input, commandOptions)
          : await analyzeAggregate(file, hash, input, commandOptions)
    const envelope = result.envelope
    const envelopeData =
      envelope.data && typeof envelope.data === 'object' && !Array.isArray(envelope.data)
        ? (envelope.data as unknown as Record<string, unknown>)
        : {}
    const fallback = lease ? ' live=disk-fallback' : ''
    const data: Record<string, unknown> = {
      ...envelopeData,
      what: envelope.what,
      text: envelope.text,
      warnings: envelope.warnings,
      coverage: mergeEnvelopeCoverage(envelope.coverage, envelopeData.coverage),
      lineage: envelope.lineage,
      source: 'disk',
      ...(lease ? { live: 'disk-fallback' } : {}),
      ...(envelope.truncated === undefined ? {} : { truncated: envelope.truncated }),
      ...(envelope.cached === undefined ? {} : { cached: envelope.cached }),
    }
    return {
      ref,
      what,
      hash,
      size: file.size,
      text: `hash=${hash} size=${file.size}${fallback}\n${envelope.text}`,
      data,
    }
  }

  // 大文件：绝不进 TS 整包解析（500 万格 ≈ 332 s / 2.7 GB → 主进程卡死/OOM）。
  // 改走 wasm 读投影（meta / 窗口 read_range / 公式索引 / 分页 find）。
  const budget = await tsParseBudget(file)
  if (budget.exceeded) {
    const hash = budget.hash ?? (await hashOfFile(file))
    const rawProjection = await projectWasmRead(
      file,
      hash,
      what as 'context' | 'sheets' | 'range' | 'formulas' | 'find' | 'audit',
      input,
    )
    if (!rawProjection)
      throw new CommandError(
        'command.too-large',
        `工作簿过大（${budget.detail}），且 wasm 引擎不可用` +
          `（${wasmUnavailableLabel()}）：无法读取。`,
      )
    const fallback = lease !== null && (rangeAdvanced || pageFallback)
    const projection = applyRangeFallback(rawProjection, fallback)
    return {
      ref,
      what,
      hash,
      size: file.size,
      text: `hash=${hash} size=${file.size}${fallback ? ' live=disk-fallback' : ''}\n${projection.text}`,
      ...(projection.data === undefined ? {} : { data: projection.data }),
    }
  }

  const entry = await loadView(file)
  const rawProjection = await projectRead(entry, file, what, input)
  const fallback = lease !== null && (rangeAdvanced || pageFallback)
  const projection = applyRangeFallback(rawProjection, fallback)
  return {
    ref,
    what,
    hash: entry.hash,
    size: entry.size,
    // 首行令牌：写命令的唯一基线来源（P3 起 apply 用它做磁盘 CAS）。
    text: `hash=${entry.hash} size=${entry.size}${fallback ? ' live=disk-fallback' : ''}\n${projection.text}`,
    ...(projection.data === undefined ? {} : { data: projection.data }),
  }
}
/**
 * `xlsx.analyze` 入口：与 `xlsx.read` 的 schema/profile/aggregate 共享同一套
 * 分析服务与页面 live/磁盘回退逻辑；旧 `xlsx.read` 分析分支保留兼容转发。
 */
export async function analyze(input: Record<string, unknown>): Promise<ReadResult> {
  const what = String(input.what ?? 'schema')
  if (what !== 'schema' && what !== 'profile' && what !== 'aggregate') {
    invalid(`分析类型非法：${what}（可用：schema / profile / aggregate）`)
  }
  return read({ ...input, what })
}

