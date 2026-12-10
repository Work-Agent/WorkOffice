// ─── 页面侧车重算（`xlsx.page { op: 'recalc' }`） ──────────────────────
//
// 页面只交 sheetId + 用户输入（edits）和读取窗口（reads）；这里把它映射成
// IronCalc 认的 sheet 名，重算后再映射回 sheetId。引擎不可用时明确报
// command.unsupported：渲染层会 fail-soft 保留文件缓存值并停止重试。
//
// 参数上限对齐 editor-shared/desktop-api 的 workbookRecalcRequestSchema，
// 但不复用那个 zod schema —— 它绑定了宿主侧的 sessionId（uuid），而页面
// 会话的 sessionId 就是 ref。

import { CommandError, invalid } from './errors'
import { recalcPageCells, type PageRecalcCell } from './recalc'
import { baselineOf } from './csv-source'
import type { XlsxFile } from './ref'
import { wasmSession } from './wasm-read'

const MAX_EDITS = 10_000
const MAX_READS = 200
const MAX_READ_CELLS = 20_000
const MAX_INPUT_CHARS = 32_767
const MAX_ROWS = 1_048_576
const MAX_COLUMNS = 16_384

export interface PageRecalcResultCell {
  sheetId: string
  row: number
  column: number
  formatted: string
  number?: number
  isError: boolean
  isFormula: boolean
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function integer(value: unknown, name: string, max: number): number {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 0 || parsed >= max) invalid(`${name} 越界：${String(value)}`)
  return parsed
}

export async function pageRecalc(
  file: XlsxFile,
  hash: string,
  input: Record<string, unknown>,
): Promise<{ cells: PageRecalcResultCell[] }> {
  const battery = await wasmSession(file, hash)
  if (!battery)
    throw new CommandError('command.unsupported', '重算需要 wasm 引擎（当前为 TS 底座）')

  const sheets = battery.meta.sheets ?? []
  const idToName = new Map(sheets.map((sheet) => [sheet.id, sheet.name]))
  const nameToId = new Map(sheets.map((sheet) => [sheet.name, sheet.id]))
  const sheetNameOf = (raw: unknown, where: string): string => {
    const wanted = String(raw ?? '')
    const name = idToName.get(wanted) ?? (nameToId.has(wanted) ? wanted : null)
    if (!name) invalid(`${where} 引用了不存在的工作表：${wanted || '(空)'}`)
    return name
  }

  const rawEdits = input['edits']
  const rawReads = input['reads']
  if (rawEdits !== undefined && !Array.isArray(rawEdits)) invalid('edits 必须是数组')
  if (rawReads !== undefined && !Array.isArray(rawReads)) invalid('reads 必须是数组')
  const editList = (rawEdits as unknown[] | undefined) ?? []
  const readList = (rawReads as unknown[] | undefined) ?? []
  if (editList.length > MAX_EDITS) invalid(`edits 超过 ${MAX_EDITS} 条`)
  if (readList.length > MAX_READS) invalid(`reads 超过 ${MAX_READS} 个窗口`)

  const edits = editList.map((raw, index) => {
    const edit = record(raw)
    if (!edit) invalid(`edits[${index}] 不是对象`)
    const value = edit['input']
    if (typeof value !== 'string') invalid(`edits[${index}].input 必须是字符串`)
    if (value.length > MAX_INPUT_CHARS) invalid(`edits[${index}].input 过长`)
    return {
      sheet: sheetNameOf(edit['sheetId'], `edits[${index}]`),
      row: integer(edit['row'], `edits[${index}].row`, MAX_ROWS),
      column: integer(edit['column'], `edits[${index}].column`, MAX_COLUMNS),
      input: value,
    }
  })

  let readCellCount = 0
  const reads = readList.map((raw, index) => {
    const entry = record(raw)
    const range = record(entry?.['range'])
    if (!entry || !range) invalid(`reads[${index}] 缺少 range`)
    const bounds = {
      startRow: integer(range['startRow'], `reads[${index}].range.startRow`, MAX_ROWS),
      endRow: integer(range['endRow'], `reads[${index}].range.endRow`, MAX_ROWS),
      startColumn: integer(range['startColumn'], `reads[${index}].range.startColumn`, MAX_COLUMNS),
      endColumn: integer(range['endColumn'], `reads[${index}].range.endColumn`, MAX_COLUMNS),
    }
    if (bounds.startRow > bounds.endRow || bounds.startColumn > bounds.endColumn)
      invalid(`reads[${index}].range 边界顺序颠倒`)
    readCellCount +=
      (bounds.endRow - bounds.startRow + 1) * (bounds.endColumn - bounds.startColumn + 1)
    if (readCellCount > MAX_READ_CELLS) invalid(`reads 超过 ${MAX_READ_CELLS} 个格子`)
    return { sheet: sheetNameOf(entry['sheetId'], `reads[${index}]`), range: bounds }
  })

  // 侧车只认 XLSX：CSV 会话先把物化基线写到临时文件再算。
  const cells = await recalcPageCells(
    battery.engine,
    file,
    hash,
    await baselineOf(file),
    edits,
    reads,
  )
  return {
    cells: cells.map((cell: PageRecalcCell) => ({
      sheetId: nameToId.get(cell.sheet) ?? cell.sheet,
      row: cell.row,
      column: cell.column,
      formatted: cell.formatted,
      ...(cell.number === undefined ? {} : { number: cell.number }),
      isError: cell.isError,
      isFormula: cell.isFormula,
    })),
  }
}
