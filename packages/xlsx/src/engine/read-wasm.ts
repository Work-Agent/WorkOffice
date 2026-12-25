// ─── `xlsx.read` 的大文件读投影（wasm 兜底，不做整包 TS 解析） ──────────
//
// `read.ts` 的旧读投影靠 `parseWorkbook(bytes)` 用 fast-xml-parser 建整棵对象
// 树：实测 20 万格 ≈ 5 s / 435 MB，60 万格 ≈ 15 s / 1.1 GB，500 万格 ≈ 332 s /
// 2.7 GB —— 50 万行、87 MB 的工作簿会直接把 Electron 主进程拖死/OOM。
//
// 超过预算（`tsParseBudget`）的文件改走这里的投影：只问 wasm 引擎要
// meta / 指定窗口的 `read_range` / 公式索引 / 分页 `find_cells`，内存与时间
// 都与工作簿总量无关，只与返回的窗口有关。小文件仍走 TS 路径（输出形状
// 与测试基线不变）。

import { formatAddress, parseRange } from '@genoffice/xlsx-gateway/domain/cell-address'

import { cellLocator } from '../shared/search-location'
import { hiddenColumnsText, hiddenRowsText } from '../shared/hidden'
import type { WasmCellRecord, WasmSheetMeta, WasmWorkbookMeta } from './wasm-contract'
import { CommandError, invalid, notFound } from './errors'
import {
  buildRangeOutput,
  encodeRangeCursor,
  prepareRangeRequest,
  type RangeProjectedCell,
  type RangeProjectedRow,
} from './range-pagination'
import type { XlsxFile } from './ref'
import { bytesOfPath, unlockedBytes } from './crypto'
import { listZipPartsFromPath, rawZipEntries } from '../shared/zip-raw'
import {
  wasmFormulaCells,
  wasmFindCells,
  wasmRangeBounds,
  wasmSession,
  type WasmFindMatch,
} from './wasm-read'

export interface WasmReadProjection {
  text: string
  data?: unknown
}

const RANGE_MAX_CELLS = 5_000
const SHEET_MAX_ROWS = 20
const SHEET_MAX_CHARS = 6_000

function sheetExtent(sheet: WasmSheetMeta): { rows: number; columns: number } {
  // 超过引擎的存储格统计预算（2,000,000 格）时，Rust 会省略 value/stored 计数，
  // 只剩 `<dimension>` 的 rowCount/columnCount —— 此时用表尺寸兜底，不能误报空表。
  const rows =
    sheet.valueRowCount !== undefined ? sheet.valueRowCount : (sheet.rowCount ?? 0)
  const columns =
    sheet.valueColumnCount !== undefined ? sheet.valueColumnCount : (sheet.columnCount ?? 0)
  return { rows, columns }
}

function usedRangeText(sheet: WasmSheetMeta): string | null {
  const { rows, columns } = sheetExtent(sheet)
  if (rows <= 0 || columns <= 0) return null
  return `${formatAddress(0, 0)}:${formatAddress(rows - 1, columns - 1)}`
}

function cellTextOf(cell: WasmCellRecord | undefined): string {
  if (!cell) return ''
  if (cell.formula) return cell.formula.startsWith('=') ? cell.formula : `=${cell.formula}`
  const value = cell.value
  if (value === null || value === undefined) return ''
  return typeof value === 'boolean' ? (value ? 'TRUE' : 'FALSE') : String(value)
}

function sheetOf(meta: WasmWorkbookMeta, wanted: string): WasmSheetMeta {
  const sheets = meta.sheets ?? []
  const byId = sheets.find((sheet) => sheet.id === wanted)
  if (byId) return byId
  const byName = sheets.find((sheet) => sheet.name === wanted)
  if (byName) return byName
  const lower = wanted.toLowerCase()
  const insensitive = sheets.find((sheet) => sheet.name.toLowerCase() === lower)
  if (insensitive) return insensitive
  return notFound(`工作表不存在：${wanted}（可用：${sheets.map((sheet) => sheet.name).join(' / ')}）`)
}

function wasmHiddenColsText(sheet: WasmSheetMeta): string {
  return hiddenColumnsText(
    (sheet.columnWidths ?? [])
      .filter((span) => span.hidden === true)
      .map((span) => ({ start: span.startColumn, end: span.endColumn })),
  )
}

function contextText(file: XlsxFile, meta: WasmWorkbookMeta): string {
  const sheets = meta.sheets ?? []
  const lines = [`# ${file.name}`, `sheets=${sheets.length}`]
  for (const sheet of sheets) {
    const used = usedRangeText(sheet) ?? '(empty)'
    const hiddenCols = wasmHiddenColsText(sheet)
    const { rows, columns } = sheetExtent(sheet)
    const cells = sheet.storedCellCount ?? sheet.valueCellCount ?? '(超出统计预算)'
    lines.push(
      `- ${sheet.name} id=${sheet.id} used=${used} cells=${cells} ` +
        `rows=${rows} columns=${columns}` +
        (hiddenCols ? ` hiddenCols=${hiddenCols}` : ''),
    )
  }
  return lines.join('\n')
}

async function sheetSummary(
  file: XlsxFile,
  hash: string,
  sheet: WasmSheetMeta,
): Promise<string> {
  const used = usedRangeText(sheet)
  const hiddenCols = wasmHiddenColsText(sheet)
  const lines = [
    `# ${sheet.name}`,
    `used=${used ?? '(empty)'}${hiddenCols ? ` hiddenCols=${hiddenCols}` : ''}`,
  ]
  if (!used) return lines.join('\n')
  const extent = sheetExtent(sheet)
  const rows = extent.rows
  const columns = Math.min(extent.columns, 200)
  const lastRow = Math.min(rows - 1, SHEET_MAX_ROWS - 1)
  const range = await wasmRangeBounds(file, hash, sheet.id, {
    startRow: 0,
    endRow: lastRow,
    startColumn: 0,
    endColumn: Math.max(0, columns - 1),
  })
  const hiddenRows = hiddenRowsText((range?.rows ?? []).filter((row) => row.hidden).map((row) => row.row))
  if (hiddenRows) lines[1] = `${lines[1]} hiddenRows=${hiddenRows}`
  const map = new Map<string, WasmCellRecord>()
  for (const cell of range?.cells ?? []) map.set(`${cell.row}:${cell.column}`, cell)
  for (let row = 0; row <= lastRow; row += 1) {
    const values: string[] = []
    for (let column = 0; column < columns; column += 1) {
      values.push(cellTextOf(map.get(`${row}:${column}`)).replace(/\t/g, ' ').replace(/\n/g, ' '))
    }
    const line = `${row + 1}\t${values.join('\t')}`
    if (lines.join('\n').length + line.length > SHEET_MAX_CHARS) {
      lines.push('…（已截断）')
      return lines.join('\n')
    }
    lines.push(line)
  }
  if (lastRow < rows - 1) lines.push(`…（还有 ${rows - 1 - lastRow} 行）`)
  if (extent.columns > columns) lines.push('…（列已截断）')
  return lines.join('\n')
}

async function rangeProjection(
  file: XlsxFile,
  hash: string,
  meta: WasmWorkbookMeta,
  params: Record<string, unknown>,
): Promise<WasmReadProjection> {
  const prepared = prepareRangeRequest(params, {
    hash,
    resolveSheet: (wanted) => {
      const sheet = sheetOf(meta, wanted)
      return { name: sheet.name, id: sheet.id }
    },
  })
  const sheet = sheetOf(meta, prepared.sheetName)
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
        hash,
      })
  const fetched = new Map<string, WasmCellRecord>()
  if (prepared.startRow <= pageEndRow && (sheet.rowCount ?? 0) > 0 && (sheet.columnCount ?? 0) > 0) {
    const minColumn = Math.min(...prepared.cols)
    const maxColumn = Math.max(...prepared.cols)
    const fetchStartRow = prepared.startRow
    const fetchEndRow = Math.min(pageEndRow, (sheet.rowCount ?? 1) - 1)
    const fetchStartColumn = minColumn
    const fetchEndColumn = Math.min(maxColumn, (sheet.columnCount ?? 1) - 1)
    if (
      fetchStartRow <= fetchEndRow &&
      fetchStartColumn <= fetchEndColumn &&
      fetchStartRow <= (sheet.rowCount ?? 0) - 1 &&
      fetchStartColumn <= (sheet.columnCount ?? 0) - 1
    ) {
      const range = await wasmRangeBounds(file, hash, sheet.id, {
        startRow: fetchStartRow,
        endRow: fetchEndRow,
        startColumn: fetchStartColumn,
        endColumn: fetchEndColumn,
      })
      for (const cell of range?.cells ?? []) fetched.set(`${cell.row}:${cell.column}`, cell)
    }
  }
  const rows: RangeProjectedRow[] = []
  for (let row = prepared.startRow; row <= pageEndRow; row += 1) {
    const cells: RangeProjectedCell[] = []
    for (const column of prepared.cols) {
      const record = fetched.get(`${row}:${column}`)
      const value = record?.value ?? null
      const formula = record?.formula
        ? record.formula.startsWith('=')
          ? record.formula
          : `=${record.formula}`
        : undefined
      cells.push({
        ref: formatAddress(row, column),
        value,
        ...(formula === undefined ? {} : { formula }),
        text: cellTextOf(record),
      })
    }
    rows.push({ row, cells })
  }
  return buildRangeOutput({
    source: 'wasm',
    prepared,
    rows,
    complete,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  })
}

async function formulasProjection(
  file: XlsxFile,
  hash: string,
  meta: WasmWorkbookMeta,
  params: Record<string, unknown>,
): Promise<string> {
  const limit = Math.max(1, Math.min(2_000, Number(params['limit'] ?? 200)))
  const sheetFilter =
    typeof params['sheet'] === 'string'
      ? params['sheet']
      : typeof params['sheetId'] === 'string'
        ? params['sheetId']
        : undefined
  const lines = ['# formulas']
  let count = 0
  const sheets = meta.sheets ?? []
  for (const sheet of sheets) {
    if (sheetFilter && sheet.name !== sheetFilter && sheet.id !== sheetFilter) continue
    const result = await wasmFormulaCells(file, hash, { sheetId: sheet.id })
    for (const cell of result.cells) {
      if (!cell.formula) continue
      lines.push(
        `${sheet.name}!${formatAddress(cell.row, cell.column)}\t${
          cell.formula.startsWith('=') ? cell.formula : `=${cell.formula}`
        }`,
      )
      count += 1
      if (count >= limit) {
        lines.push(`…（截断于 ${limit} 条）`)
        return lines.join('\n')
      }
    }
  }
  if (count === 0) lines.push('(no formulas)')
  return lines.join('\n')
}

async function findProjection(
  file: XlsxFile,
  hash: string,
  meta: WasmWorkbookMeta,
  params: Record<string, unknown>,
): Promise<WasmReadProjection> {
  const query = String(params['query'] ?? params['q'] ?? '')
  if (!query) invalid('缺少 query')
  if (params['regex'] === true)
    throw new CommandError(
      'command.unsupported',
      '大文件不支持正则查找（xlsx.read find regex）；请用关键词或打开页面内查找',
    )
  const limit = Math.max(1, Math.min(2_000, typeof params['limit'] === 'number' ? params['limit'] : 200))
  const sheetWanted = typeof params['sheet'] === 'string' ? params['sheet'] : undefined
  const sheetId = sheetWanted ? sheetOf(meta, sheetWanted).id : undefined
  const nameById = new Map((meta.sheets ?? []).map((sheet) => [sheet.id, sheet.name]))
  const matches: WasmFindMatch[] = []
  let cursor: { sheetId: string; row: number; column: number } | undefined
  let complete = false
  let truncated = false
  let sawEngine = false
  for (let page = 0; page < 12; page += 1) {
    let waited = 0
    let result = await wasmFindCells(file, hash, {
      ...(sheetId === undefined ? {} : { sheetId }),
      query,
      matchCase: params['matchCase'] === true,
      ...(cursor === undefined ? {} : { resumeAt: cursor }),
      // 多要一条用来判定 truncated
      limit: Math.min(100_000, limit - matches.length + 1),
    })
    if (!result) break
    sawEngine = true
    // 行索引还没到：等索引推进后从同一游标重试（同 find.rs 的约定）
    while (!result.indexingComplete && !result.complete && waited < 20) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      waited += 1
      const retried = await wasmFindCells(file, hash, {
        ...(sheetId === undefined ? {} : { sheetId }),
        query,
        matchCase: params['matchCase'] === true,
        ...(cursor === undefined ? {} : { resumeAt: cursor }),
        limit: Math.min(100_000, limit - matches.length + 1),
      })
      if (!retried) break
      result = retried
    }
    matches.push(...result.matches)
    complete = result.complete
    if (matches.length > limit) {
      truncated = true
      matches.length = limit
      break
    }
    if (complete || !result.nextCursor) break
    cursor = result.nextCursor
    if (matches.length >= limit) {
      truncated = true
      break
    }
  }
  // 没有扫完（引擎时间片 / 页数上限 / 索引未就绪）：结果不完整，必须明确标记。
  const incomplete = sawEngine && !complete
  const hits = matches.slice(0, limit).map((match) => {
    const sheetName = nameById.get(match.sheetId) ?? match.sheetId
    const address = formatAddress(match.row, match.column)
    const formula = match.formulaText
      ? match.formulaText.startsWith('=')
        ? match.formulaText
        : `=${match.formulaText}`
      : undefined
    const valueText =
      match.valueText ??
      (match.value === null || match.value === undefined
        ? ''
        : typeof match.value === 'boolean'
          ? match.value
            ? 'TRUE'
            : 'FALSE'
          : String(match.value))
    const text = valueText || formula || ''
    return {
      sheet: sheetName,
      address,
      value: (match.value ?? null) as never,
      ...(formula === undefined ? {} : { formula }),
      text,
      ref: file.ref,
      locator: cellLocator(sheetName, address),
    }
  })
  const lines = [
    `# find ${query}`,
    `hits=${hits.length}${truncated ? ' (truncated)' : incomplete ? ' (incomplete)' : ''}`,
    ...(incomplete ? ['note=索引未就绪或扫描预算用尽，结果可能不完整；请缩小范围或用页面查找'] : []),
  ]
  for (const hit of hits) lines.push(`${hit.sheet}!${hit.address}\t${hit.text}`)
  return {
    text: lines.join('\n'),
    data: { source: 'disk', truncated, complete: !incomplete && !truncated, hits },
  }
}

async function auditProjection(
  file: XlsxFile,
  meta: WasmWorkbookMeta,
): Promise<string> {
  // 大文件走按路径随机读（只读中央目录）；加密已解锁包 / zip64 回退旧路径。
  let parts: { readonly size: number; has(name: string): boolean }
  let bytesLength = file.size
  const unlocked = unlockedBytes(file.path)
  if (unlocked) {
    parts = rawZipEntries(unlocked)
    bytesLength = unlocked.byteLength
  } else {
    try {
      parts = await listZipPartsFromPath(file.path)
    } catch {
      // 回退整份字节路径：区分「加密需要密码」与「包结构损坏」的旧语义。
      const bytes = await bytesOfPath(file.path)
      parts = rawZipEntries(bytes)
      bytesLength = bytes.byteLength
    }
  }
  const sheets = (meta.sheets ?? [])
    .map((sheet) => `${sheet.name}(${sheet.storedCellCount ?? 0})`)
    .join(', ')
  const hiddenLines: string[] = []
  for (const sheet of meta.sheets ?? []) {
    const hiddenCols = wasmHiddenColsText(sheet)
    if (hiddenCols) hiddenLines.push(`hiddenCols=${sheet.name}:${hiddenCols}`)
  }
  return [
    '# XLSX 诊断',
    `parts=${parts.size}`,
    `sheets=${(meta.sheets ?? []).length}${sheets ? `: ${sheets}` : ''}`,
    'formulaCells=(大工作簿不逐格统计)',
    `hasSharedStrings=${parts.has('xl/sharedStrings.xml')}`,
    `hasStyles=${parts.has('xl/styles.xml')}`,
    `hasCalcChain=${parts.has('xl/calcChain.xml')}`,
    `hasWorkbook=${parts.has('xl/workbook.xml')}`,
    `hasContentTypes=${parts.has('[Content_Types].xml')}`,
    `bytes=${bytesLength}`,
    ...hiddenLines,
    'note=大工作文件走 wasm 读投影；不重算公式（缓存值可能保持旧值）',
  ].join('\n')
}

/**
 * 大文件读投影；wasm 不可用时返回 null（调用方给出明确的 too-large 错误）。
 */
export async function projectWasmRead(
  file: XlsxFile,
  hash: string,
  what: 'context' | 'sheets' | 'range' | 'formulas' | 'find' | 'audit',
  params: Record<string, unknown>,
): Promise<WasmReadProjection | null> {
  const battery = await wasmSession(file, hash)
  if (!battery) return null
  const meta = battery.meta
  if (what === 'context') return { text: contextText(file, meta) }
  if (what === 'sheets') {
    const parts: string[] = []
    for (const sheet of meta.sheets ?? []) parts.push(await sheetSummary(file, hash, sheet))
    return { text: parts.join('\n\n').slice(0, 200_000) }
  }
  if (what === 'range') return await rangeProjection(file, hash, meta, params)
  if (what === 'formulas') return { text: await formulasProjection(file, hash, meta, params) }
  if (what === 'find') return await findProjection(file, hash, meta, params)
  return { text: await auditProjection(file, meta) }
}
