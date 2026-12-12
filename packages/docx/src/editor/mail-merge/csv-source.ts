import type { MergeDataSource } from '../../shared/ipc'

/**
 * 邮件合并的数据源：把用户**粘贴的 CSV 文本**解析成 `MergeDataSource`。
 *
 * 这是"不需要宿主"的那条路：
 * 宿主提供"选 .xlsx/.csv"能力之前，用户可以自己把表格从 Excel / WPS /
 * Numbers 里复制出来粘进来，插件侧就能把整套合并流程跑通。
 *
 * 规则（与 Word/WPS 的 CSV 习惯一致）：
 *   - 去掉 UTF-8 BOM；`\r\n` / `\r` 一律按 `\n` 处理
 *   - 分隔符从首行自动判断：`,` / `;` / `\t` 里在引号外出现最多的那个
 *   - RFC 4180 引号：`"a,b"` 是一个字段，`""` 是引号本体，引号内可含换行
 *   - 首行是表头；空表头补 `列N`，重名加 `_2`、`_3`
 *   - 全空的行跳过；字段数不足补空串，多出的忽略
 */

const BOM = '\uFEFF'
const DELIMITERS = [',', ';', '\t'] as const
export type CsvDelimiter = (typeof DELIMITERS)[number]

/** 首行（引号外）出现最多的候选分隔符；都不出现时用逗号 */
export function detectCsvDelimiter(text: string): CsvDelimiter {
  const line = text.split('\n').find((l) => l.trim() !== '') ?? ''
  let best: CsvDelimiter = ','
  let bestCount = 0
  for (const candidate of DELIMITERS) {
    let count = 0
    let quoted = false
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]
      if (ch === '"') {
        if (quoted && line[i + 1] === '"') i += 1
        else quoted = !quoted
      } else if (!quoted && ch === candidate) count += 1
    }
    if (count > bestCount) {
      best = candidate
      bestCount = count
    }
  }
  return best
}

/** RFC 4180 解析：返回行 × 字段 */
export function parseCsv(text: string, delimiter = detectCsvDelimiter(text)): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  const src = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n')

  const endField = () => {
    row.push(field)
    field = ''
  }
  const endRow = () => {
    endField()
    rows.push(row)
    row = []
  }

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"'
          i += 1
        } else quoted = false
      } else field += ch
      continue
    }
    if (ch === '"') {
      quoted = true
      continue
    }
    if (ch === delimiter) {
      endField()
      continue
    }
    if (ch === '\n') {
      endRow()
      continue
    }
    field += ch
  }
  // 末尾没有换行时补最后一行
  if (field !== '' || row.length > 0) endRow()
  return rows
}

const isBlankRow = (row: readonly string[]): boolean => row.every((cell) => cell.trim() === '')

/** 表头去重：空名补 `列N`，重名加 `_2`、`_3` */
export function uniqueFieldNames(header: readonly string[]): string[] {
  const seen = new Map<string, number>()
  return header.map((raw, index) => {
    const trimmed = raw.trim()
    const base = trimmed === '' ? `列${index + 1}` : trimmed
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    return count === 0 ? base : `${base}_${count + 1}`
  })
}

/**
 * 粘贴的 CSV 文本 → 数据源。没有任何有效行时返回 error（UI 直接显示原因）。
 */
export function csvToDataSource(
  text: string,
  name = '粘贴的数据',
): { ok: true; source: MergeDataSource } | { ok: false; error: string } {
  const cleaned = text.startsWith(BOM) ? text.slice(BOM.length) : text
  if (cleaned.trim() === '') return { ok: false, error: 'empty' }
  const rows = parseCsv(cleaned).filter((row) => !isBlankRow(row))
  if (rows.length === 0) return { ok: false, error: 'empty' }
  const fields = uniqueFieldNames(rows[0])
  if (rows.length === 1) return { ok: false, error: 'no-records' }
  const records = rows.slice(1).map((row) => {
    const record: Record<string, string> = {}
    fields.forEach((field, index) => {
      record[field] = row[index] ?? ''
    })
    return record
  })
  return { ok: true, source: { path: '', name, fields, records } }
}
