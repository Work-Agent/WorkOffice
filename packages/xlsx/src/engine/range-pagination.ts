// ─── xlsx.read range：列选择 / where / maxRows / 不透明 cursor ───────────
//
// 小表 TS 路径与大表 wasm 投影共用同一套参数归一、游标编解码与输出形状，
// 保证两条路径返回同形 data/text；游标只是带 hash 校验的不透明 base64url JSON
// （不宣称防篡改；hash 不一致走 command.stale）。

import {
  columnLabel,
  formatAddress,
  parseRange,
  type RangeBounds,
} from '@genoffice/xlsx-gateway/domain/cell-address'

import { CommandError, invalid } from './errors'

export const RANGE_WHERE_VALUES = [
  'all',
  'formula',
  'error',
  'blank',
  'nonEmpty',
  'number',
  'text',
] as const
export type RangeWhere = (typeof RANGE_WHERE_VALUES)[number]

export const RANGE_DEFAULT_MAX_ROWS = 500
export const RANGE_MAX_ROWS = 5_000
export const RANGE_MAX_CELLS = 5_000

export interface PreparedRangeRequest {
  sheetName: string
  sheetId?: string
  bounds: RangeBounds
  canonicalRange: string
  cols: number[]
  where?: RangeWhere
  maxRows: number
  pageRows: number
  startRow: number
  cursor: boolean
}

export interface RangeCursorPayload {
  v: 1
  sheet: string
  range: string
  cols: number[]
  where: RangeWhere | null
  nextRow: number
  lastRow: number
  hash: string
}

export interface RangeRequestContext {
  hash: string
  resolveSheet(wanted: string): { name: string; id?: string }
}

export interface RangeProjectedCell {
  ref: string
  value: unknown
  formula?: string
  text: string
}

export interface RangeProjectedRow {
  /** 0-based row index */
  row: number
  cells: RangeProjectedCell[]
}

const ERROR_RE =
  /^#(?:NULL!|DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A|SPILL!|CALC!|FIELD!|BLOCKED!|UNKNOWN!|CONNECT!|GETTING_DATA)$/i

export function canonicalRangeText(bounds: RangeBounds): string {
  const start = formatAddress(bounds.startRow, bounds.startColumn)
  const end = formatAddress(bounds.endRow, bounds.endColumn)
  return start === end ? start : `${start}:${end}`
}

export function parseRangeWhere(raw: unknown): RangeWhere | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string' || !(RANGE_WHERE_VALUES as readonly string[]).includes(raw))
    invalid(`where 非法：${String(raw)}（可用：${RANGE_WHERE_VALUES.join(' / ')}）`)
  return raw as RangeWhere
}

export function parseRangeCols(raw: unknown): number[] | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  const tokens: Array<string | number> = []
  if (typeof raw === 'string') {
    tokens.push(...raw.split(',').map((part) => part.trim()))
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' || typeof item === 'number') tokens.push(item)
      else invalid('cols 数组元素必须是列字母')
    }
  } else invalid('cols 必须是字符串')
  const out: number[] = []
  const add = (value: number): void => {
    if (!out.includes(value)) out.push(value)
  }
  const labelToIndex = (label: string): number => {
    const normalized = label.trim().toUpperCase()
    if (!/^[A-Z]+$/.test(normalized)) invalid(`cols 列字母非法：${label}`)
    let value = 0
    for (const char of normalized) value = value * 26 + (char.charCodeAt(0) - 64)
    return value - 1
  }
  for (const item of tokens) {
    const token = String(item).trim()
    if (!token) continue
    const match = /^([A-Za-z]+):([A-Za-z]+)$/.exec(token)
    if (match) {
      const start = labelToIndex(match[1]!)
      const end = labelToIndex(match[2]!)
      if (end < start) invalid(`cols 区间顺序颠倒：${token}`)
      for (let index = start; index <= end; index += 1) add(index)
      continue
    }
    const index = labelToIndex(token)
    if (index >= 0) add(index)
  }
  if (out.length === 0) invalid('cols 不能为空')
  return out
}

export function parseRangeMaxRows(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return RANGE_DEFAULT_MAX_ROWS
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) invalid(`maxRows 必须是正整数：${String(raw)}`)
  return Math.min(RANGE_MAX_ROWS, value)
}

export function encodeRangeCursor(payload: RangeCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

export function decodeRangeCursor(token: string): RangeCursorPayload {
  if (!token) invalid('cursor 不能为空')
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
  } catch {
    invalid('cursor 非法（不是有效的不透明游标）')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) invalid('cursor 非法')
  const record = parsed as Record<string, unknown>
  if (record['v'] !== 1) invalid(`cursor 版本不支持：${String(record['v'])}`)
  if (typeof record['sheet'] !== 'string' || !record['sheet']) invalid('cursor.sheet 非法')
  if (typeof record['range'] !== 'string' || !record['range']) invalid('cursor.range 非法')
  if (
    !Array.isArray(record['cols']) ||
    record['cols'].length === 0 ||
    record['cols'].some((value) => !Number.isInteger(value) || Number(value) < 0)
  )
    invalid('cursor.cols 非法')
  const where = record['where']
  if (
    where !== null &&
    (typeof where !== 'string' || !(RANGE_WHERE_VALUES as readonly string[]).includes(where))
  )
    invalid('cursor.where 非法')
  if (!Number.isInteger(record['nextRow']) || Number(record['nextRow']) < 0)
    invalid('cursor.nextRow 非法')
  if (!Number.isInteger(record['lastRow']) || Number(record['lastRow']) < -1)
    invalid('cursor.lastRow 非法')
  if (typeof record['hash'] !== 'string' || !record['hash']) invalid('cursor.hash 非法')
  return {
    v: 1,
    sheet: record['sheet'],
    range: record['range'],
    cols: (record['cols'] as number[]).map((value) => Number(value)),
    where: where as RangeWhere | null,
    nextRow: Number(record['nextRow']),
    lastRow: Number(record['lastRow']),
    hash: record['hash'],
  }
}

function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

function parseBoundsText(text: string): RangeBounds {
  try {
    return parseRange(text)
  } catch (error) {
    invalid(`range 非法：${text}（${error instanceof Error ? error.message : String(error)}）`)
  }
}

export function prepareRangeRequest(
  params: Record<string, unknown>,
  context: RangeRequestContext,
): PreparedRangeRequest {
  const rawCursor = params['cursor']
  const cursor =
    rawCursor !== undefined && rawCursor !== null && rawCursor !== ''
      ? decodeRangeCursor(String(rawCursor))
      : null
  if (cursor && cursor.hash !== context.hash)
    throw new CommandError('command.stale', '工作簿已变化（cursor.hash 不匹配），请重新读取 range')

  const explicitSheet =
    typeof params['sheet'] === 'string' && params['sheet']
      ? params['sheet']
      : typeof params['sheetId'] === 'string' && params['sheetId']
        ? params['sheetId']
        : ''
  if (!explicitSheet && !cursor) invalid('缺少 sheet / sheetId')

  if (explicitSheet && cursor && explicitSheet !== cursor.sheet) {
    // 允许用 sheetId 命中同一张表：先按名称快速比对，不同则解析后比对
    const resolved = context.resolveSheet(explicitSheet)
    if (resolved.name !== cursor.sheet)
      invalid(`cursor 与 sheet 冲突：cursor=${cursor.sheet} / 参数=${resolved.name}`)
  }
  const resolvedSheet = context.resolveSheet(explicitSheet || cursor!.sheet)
  if (cursor && resolvedSheet.name !== cursor.sheet)
    invalid(`cursor 与 sheet 冲突：cursor=${cursor.sheet} / 解析=${resolvedSheet.name}`)

  const hasRangeParams =
    params['range'] !== undefined || params['start'] !== undefined || params['end'] !== undefined
  let bounds: RangeBounds
  let canonicalRange: string
  if (cursor && !hasRangeParams) {
    canonicalRange = cursor.range
    bounds = parseBoundsText(canonicalRange)
  } else {
    const rangeText =
      typeof params['range'] === 'string' && params['range']
        ? params['range']
        : `${String(params['start'] ?? 'A1')}:${String(params['end'] ?? params['start'] ?? 'A1')}`
    bounds = parseBoundsText(rangeText)
    canonicalRange = canonicalRangeText(bounds)
    if (cursor && canonicalRange !== cursor.range)
      invalid(`cursor 与 range 冲突：cursor=${cursor.range} / 参数=${canonicalRange}`)
  }

  const parsedCols = parseRangeCols(params['cols'])
  let cols: number[]
  if (cursor && parsedCols === undefined) {
    cols = [...cursor.cols]
  } else {
    if (parsedCols) {
      for (const column of parsedCols) {
        if (column < bounds.startColumn || column > bounds.endColumn)
          invalid(
            `cols 列 ${columnLabel(column)} 超出 range ${canonicalRange}（${columnLabel(bounds.startColumn)}:${columnLabel(bounds.endColumn)}）`,
          )
      }
      cols = parsedCols
    } else {
      cols = []
      for (let column = bounds.startColumn; column <= bounds.endColumn; column += 1)
        cols.push(column)
    }
    if (cursor && !sameNumbers(cols, cursor.cols))
      invalid('cursor 与 cols 冲突：续读必须保持相同列选择')
  }

  const parsedWhere = parseRangeWhere(params['where'])
  let where: RangeWhere | undefined
  if (cursor) {
    const cursorWhere = cursor.where ?? undefined
    if (parsedWhere !== undefined && parsedWhere !== cursorWhere)
      invalid('cursor 与 where 冲突：续读必须保持相同过滤条件')
    where = cursorWhere
  } else {
    where = parsedWhere
  }

  if (cols.length > RANGE_MAX_CELLS)
    invalid(`cols 列数 ${cols.length} 超过单页上限 ${RANGE_MAX_CELLS}`)
  const maxRows = parseRangeMaxRows(params['maxRows'])
  const pageRows = Math.max(
    1,
    Math.min(maxRows, Math.floor(RANGE_MAX_CELLS / Math.max(1, cols.length))),
  )
  const startRow = cursor ? cursor.nextRow : bounds.startRow
  if (startRow < bounds.startRow || startRow > bounds.endRow + 1)
    invalid('cursor 超出当前 range 行范围')

  return {
    sheetName: resolvedSheet.name,
    ...(resolvedSheet.id === undefined ? {} : { sheetId: resolvedSheet.id }),
    bounds,
    canonicalRange,
    cols,
    ...(where === undefined ? {} : { where }),
    maxRows,
    pageRows,
    startRow,
    cursor: cursor !== null,
  }
}

export function isRangeErrorValue(value: unknown, text?: string): boolean {
  if (typeof value === 'string' && ERROR_RE.test(value.trim())) return true
  if (typeof text === 'string' && ERROR_RE.test(text.trim())) return true
  return false
}

export function matchesRangeWhere(
  cell: { value: unknown; formula?: string; text: string },
  where: RangeWhere,
): boolean {
  const blank =
    (cell.value === null || cell.value === undefined || cell.value === '') && !cell.formula
  switch (where) {
    case 'all':
      return true
    case 'formula':
      return Boolean(cell.formula)
    case 'error':
      return isRangeErrorValue(cell.value, cell.text)
    case 'blank':
      return blank
    case 'nonEmpty':
      return !blank
    case 'number':
      return typeof cell.value === 'number' && Number.isFinite(cell.value)
    case 'text':
      return (
        typeof cell.value === 'string' &&
        cell.value !== '' &&
        !isRangeErrorValue(cell.value, cell.text)
      )
  }
}

function displayTextOf(cell: RangeProjectedCell): string {
  if (cell.text) return cell.text
  if (cell.value === null || cell.value === undefined) return ''
  return typeof cell.value === 'boolean' ? (cell.value ? 'TRUE' : 'FALSE') : String(cell.value)
}

export function buildRangeOutput(args: {
  source: 'ts' | 'wasm' | 'page'
  prepared: PreparedRangeRequest
  rows: RangeProjectedRow[]
  complete: boolean
  nextCursor?: string
}): { text: string; data: Record<string, unknown> } {
  const { source, prepared, rows, complete, nextCursor } = args
  const labels = prepared.cols.map((column) => columnLabel(column))
  const suffix =
    !complete && nextCursor !== undefined
      ? `…（超过上限，已截断，nextCursor=${nextCursor}）`
      : ''
  if (prepared.where) {
    const hits: Array<Record<string, unknown>> = []
    const lines = [`# ${prepared.sheetName}!${prepared.canonicalRange} where=${prepared.where} hits=0`]
    const hitLines: string[] = []
    for (const row of rows) {
      for (const cell of row.cells) {
        const normalized: RangeProjectedCell = {
          ref: cell.ref,
          value: cell.value,
          ...(cell.formula === undefined ? {} : { formula: cell.formula }),
          text: cell.text,
        }
        if (!matchesRangeWhere(normalized, prepared.where)) continue
        hits.push({
          ref: normalized.ref,
          value: normalized.value,
          ...(normalized.formula === undefined ? {} : { formula: normalized.formula }),
        })
        hitLines.push(`${normalized.ref}\t${displayTextOf(normalized)}`)
      }
    }
    lines[0] = `# ${prepared.sheetName}!${prepared.canonicalRange} where=${prepared.where} hits=${hits.length}${complete ? '' : ' (truncated)'}`
    lines.push(...hitLines)
    if (suffix) lines.push(suffix)
    return {
      text: lines.join('\n'),
      data: {
        source,
        sheet: prepared.sheetName,
        ...(prepared.sheetId === undefined ? {} : { sheetId: prepared.sheetId }),
        range: prepared.canonicalRange,
        cols: labels,
        where: prepared.where,
        complete,
        truncated: !complete,
        ...(complete || nextCursor === undefined ? {} : { nextCursor }),
        cells: hits,
      },
    }
  }
  const outRows = rows.map((row) => ({
    row: row.row + 1,
    cells: row.cells.map((cell) => ({
      ref: cell.ref,
      text: cell.text || displayTextOf(cell),
    })),
  }))
  const lines = [`# ${prepared.sheetName}!${prepared.canonicalRange}`]
  for (const row of outRows) {
    lines.push(`${row.row}\t${row.cells.map((cell) => cell.text.replace(/\t/g, ' ')).join('\t')}`)
  }
  if (suffix) lines.push(suffix)
  return {
    text: lines.join('\n'),
    data: {
      source,
      sheet: prepared.sheetName,
      ...(prepared.sheetId === undefined ? {} : { sheetId: prepared.sheetId }),
      range: prepared.canonicalRange,
      cols: labels,
      complete,
      truncated: !complete,
      ...(complete || nextCursor === undefined ? {} : { nextCursor }),
      rows: outRows,
    },
  }
}
