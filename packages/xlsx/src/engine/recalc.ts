// ─── 保存前重算（wasm `recalc_cells`） ────────────────────────────────
//
// 顺序不能反（上游 §14.3.5）：先拿到 stale 缓存值与新写公式的计算结果，
// 再和本次编辑一起交给 gateway 组包；反过来会把旧 `<v>` 写回文件。
// 重算失败不阻断保存，只在 warnings 里说明（Excel 打开时会全量重算）。

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

import type { CellEdit, FormulaCachedValue, SheetFormulaValues } from '@genoffice/xlsx-gateway/gateway/xlsx-gateway'

import type { XlsxSaveRequest } from '../shared/save-request'
import { getScope } from './scope'
import { loadWasmEngine } from './wasm'
import type { EngineTransport } from './transport'
import { limits } from './limits'

interface RecalcCell {
  sheet: string
  row: number
  column: number
  formatted: string
  number?: number
  boolean?: boolean
  isError: boolean
  isFormula: boolean
}

function recalcInputOf(edit: CellEdit): string {
  const cell = edit.cell as { value?: unknown; formula?: string } | undefined
  if (cell?.formula) return cell.formula
  if (cell?.value === null || cell?.value === undefined) return ''
  return String(cell.value)
}

function cachedValueOf(cell: RecalcCell): FormulaCachedValue {
  if (cell.isError) return { error: cell.formatted }
  if (typeof cell.number === 'number') return cell.number
  if (typeof cell.boolean === 'boolean') return cell.boolean
  return cell.formatted
}

export interface RecalcOutcome {
  formulaValues: SheetFormulaValues[] | null
  notices: string[]
}

export async function recalcFormulaValues(
  baseline: Uint8Array,
  request: XlsxSaveRequest,
): Promise<RecalcOutcome> {
  // 大文件不做 IronCalc 全量导入重算：保留文件缓存值并明确提示（同渲染端
  // RECALC_MAX_FILE_BYTES 的口径；否则保存会被几分钟的重算拖死）。
  const maxRecalcBytes = limits().maxRecalcBytes
  if (baseline.byteLength > maxRecalcBytes)
    return {
      formulaValues: null,
      notices: [
        `recalc-skipped:文件 ${(baseline.byteLength / 1048576).toFixed(1)} MB 超过重算上限 ` +
          `${(maxRecalcBytes / 1048576).toFixed(0)} MB（保留文件缓存值）`,
      ],
    }
  const engine = await loadWasmEngine(getScope().tempDir)
  if (!engine) return { formulaValues: null, notices: [] }

  const notices: string[] = []
  const runId = randomUUID().slice(0, 8)
  const fileName = `recalc-${runId}.xlsx`
  const guest = await engine.writeTemp(fileName, baseline)
  try {
    const result = await engine.invoke<{
      cells?: RecalcCell[]
      stale?: RecalcCell[]
      staleUnrefreshed?: unknown[]
      auditSkipped?: string
    }>({
      version: 1,
      requestId: `recalc-${runId}`,
      command: 'recalc_cells',
      path: guest,
      edits: request.edits
        .filter((edit) => edit.writeValue)
        .map((edit) => ({
          sheet: edit.sheetName,
          row: edit.row,
          column: edit.column,
          input: recalcInputOf(edit),
        })),
      // 新写的公式单元格在文件里没有旧 `<v>`，`stale` 审计抓不到它 —— 显式
      // 读回来拿引擎算出的值（1×1 range、按编辑顺序、上限 2000 条）。
      reads: request.edits
        .filter(
          (edit) => edit.writeValue && typeof (edit.cell as { formula?: string } | undefined)?.formula === 'string',
        )
        .slice(0, 2000)
        .map((edit) => ({
          sheet: edit.sheetName,
          range: {
            startRow: edit.row,
            endRow: edit.row,
            startColumn: edit.column,
            endColumn: edit.column,
          },
        })),
      reportStale: true,
    })
    if (result.auditSkipped) notices.push(`recalc-audit-skipped:${String(result.auditSkipped)}`)
    if ((result.staleUnrefreshed?.length ?? 0) > 0)
      notices.push(`recalc-unrefreshed:${result.staleUnrefreshed!.length}`)

    const merged = new Map<string, RecalcCell>()
    const keyOf = (cell: RecalcCell) => `${cell.sheet}\u0000${cell.row}\u0000${cell.column}`
    for (const cell of result.cells ?? []) if (cell.isFormula) merged.set(keyOf(cell), cell)
    for (const cell of result.stale ?? []) merged.set(keyOf(cell), cell)
    const stale = [...merged.values()]
    if (stale.length === 0) return { formulaValues: null, notices }

    const bySheet = new Map<string, Array<{ row: number; column: number; value: FormulaCachedValue }>>()
    for (const cell of stale) {
      const list = bySheet.get(cell.sheet) ?? []
      list.push({ row: cell.row, column: cell.column, value: cachedValueOf(cell) })
      bySheet.set(cell.sheet, list)
    }
    return {
      formulaValues: [...bySheet].map(([sheetName, cells]) => ({ sheetName, cells })),
      notices,
    }
  } finally {
    await rm(join(engine.tempDir, fileName), { force: true }).catch(() => undefined)
  }
}

// ─── 页面侧车重算（`xlsx.page { op: 'recalc' }`） ─────────────────────
//
// 与保存前重算共用 `recalc_cells`，但三点不同：
//   · edits 是页面当前的用户输入，不产生写入；
//   · `reportStale:false` 才走 IronCalc 的常驻模型（true 会强制冷导入）；
//   · 临时副本按 (ref, hash) 固定命名，模型缓存才能跨调用复用 —— 每次换
//     随机文件名等于每次把整本工作簿重新导入一遍。

export interface PageRecalcEdit {
  sheet: string
  row: number
  column: number
  input: string
}

export interface PageRecalcRead {
  sheet: string
  range: { startRow: number; endRow: number; startColumn: number; endColumn: number }
}

export interface PageRecalcCell {
  sheet: string
  row: number
  column: number
  formatted: string
  number?: number
  boolean?: boolean
  isError: boolean
  isFormula: boolean
}

const PAGE_RECALC_PREFIX = 'page-recalc-'

function pageCopyTag(ref: string): string {
  return ref.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-60)
}

/// 同一 ref 只保留当前版本的副本（旧版本再也不会被命中）。
async function purgePageCopies(dir: string, tag: string, keep: string): Promise<void> {
  const prefix = `${PAGE_RECALC_PREFIX}${tag}-`
  const names = await readdir(dir).catch(() => [] as string[])
  await Promise.all(
    names
      .filter((name) => name.startsWith(prefix) && name !== keep)
      .map((name) => rm(join(dir, name), { force: true }).catch(() => undefined)),
  )
}

export async function recalcPageCells(
  engine: EngineTransport,
  file: { ref: string; path: string },
  hash: string,
  /** XLSX 字节（CSV 会话传物化基线）：侧车只能导入真 XLSX。 */
  baseline: Uint8Array,
  edits: readonly PageRecalcEdit[],
  reads: readonly PageRecalcRead[],
): Promise<PageRecalcCell[]> {
  const tag = pageCopyTag(file.ref)
  const fileName = `${PAGE_RECALC_PREFIX}${tag}-${hash.slice(0, 12)}.xlsx`
  if (!existsSync(join(engine.tempDir, fileName))) {
    await engine.writeTemp(fileName, baseline)
    await purgePageCopies(engine.tempDir, tag, fileName)
  }
  const result = await engine.invoke<{ cells?: PageRecalcCell[] }>({
    version: 1,
    requestId: `recalc-page-${randomUUID().slice(0, 8)}`,
    command: 'recalc_cells',
    path: engine.guestPath(fileName),
    edits,
    reads,
    reportStale: false,
  })
  return result.cells ?? []
}
