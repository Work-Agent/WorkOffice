// ─── CSV 方言与序列化（页面与引擎共用） ───────────────────────────────
//
// 分工：
//   - 本模块：方言类型 + **序列化**（字段引号、行尾、BOM）+ 文本 → 字节；
//   - gateway `csv-import.ts`：**解析**（BOM / 编码嗅探、`sep=`、分隔符判定）；
//   - `editor/csv-export.ts`：从 Univer 显示网格取值的序列化（页面侧）。
//
// 刻意不 import gateway：本文件同时被打进引擎（Node）与页面（浏览器），
// 带上 gateway 只会把 node 侧依赖拖进浏览器块。方言**检测**（需要解码）
// 因此放在 `engine/csv-source.ts`，那里本来就握着原始字节。

export type CsvDelimiter = ',' | ';' | '\t'
export type CsvNewline = '\r\n' | '\n' | '\r'
/** 源编码。UTF-8 / UTF-16 LE·BE 按原编码写回；`legacy`（GB18030 等）仍统一写 UTF-8。 */
export type CsvEncoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'legacy'

export interface CsvDialect {
  delimiter: CsvDelimiter
  newline: CsvNewline
  /** 源文件带 UTF-8 BOM（保存时保留；新文件默认带，Excel 认它）。 */
  bom: boolean
  encoding: CsvEncoding
}

/** UTF-8 BOM：Excel 靠它认编码，别在 encodeCsvBytes 之外单独加。 */
export const CSV_BOM = '\uFEFF'

export const DEFAULT_CSV_DIALECT: CsvDialect = {
  delimiter: ',',
  newline: '\r\n',
  bom: true,
  encoding: 'utf-8',
}

/** 嗅探结果收敛到三种可写回的分隔符；其它（如 `|`）回落逗号并原样保留不会发生。 */
export function normalizeDelimiter(raw: string): CsvDelimiter {
  return raw === ';' || raw === '\t' ? raw : ','
}

/** 文中第一个出现的换行符就是这份文件的方言；一个都没有时用会话默认值。 */
export function detectNewline(text: string, fallback: CsvNewline = '\r\n'): CsvNewline {
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (char === '\r') return text[index + 1] === '\n' ? '\r\n' : '\r'
    if (char === '\n') return '\n'
  }
  return fallback
}

/**
 * 一个 CSV 字段。含分隔符、引号或换行时整体加引号，内部 `"` → `""`；
 * 字段内换行统一成 `\n`（Excel 也是这样：CRLF 只属于行分隔）。
 *
 * `sanitizeFormulas`：以 `= + - @ \t \r` 开头的文本在 Excel 里会被当成公式
 *（CSV 注入），开启时前置一个 `'` 强制成文本。默认关，不擅自改写用户数据。
 */
/**
 * 会触发 Excel 公式解析的前缀。`-` 不在这里：显示值里的 `-5` / `-1,234.00`
 * 是合法负数，加前缀会把数字写成文本（宁可让用户自己处理少见的 `-2+3`）。
 */
function formulaLike(text: string): boolean {
  return /^[=+@\t\r]/.test(text)
}

export function csvField(text: string, delimiter: CsvDelimiter = ',', sanitizeFormulas = false): string {
  const guarded = sanitizeFormulas && formulaLike(text) ? `'${text}` : text
  const normalized = guarded.replace(/\r\n|\r/g, '\n')
  const needsQuote = normalized.includes(delimiter) || /[",\n]/.test(normalized)
  return needsQuote ? `"${normalized.replace(/"/g, '""')}"` : normalized
}

/** 行 → CSV 文本：每行以方言换行结尾（含最后一行，与 Excel 一致）。 */
export function csvFromRows(
  rows: readonly (readonly string[])[],
  dialect: CsvDialect = DEFAULT_CSV_DIALECT,
  options: { readonly sanitizeFormulas?: boolean } = {},
): string {
  const sanitize = options.sanitizeFormulas === true
  let out = ''
  for (const row of rows) {
    out +=
      row.map((cell) => csvField(cell, dialect.delimiter, sanitize)).join(dialect.delimiter) +
      dialect.newline
  }
  return out
}

/**
 * CSV 文本 → 落盘字节。
 *
 * `encoding` 决定写回哪种码：源是 UTF-16 LE/BE 就写回 UTF-16（BOM 用对应的
 * FF FE / FE FF），否则统一 UTF-8（`legacy` 的 GB18030 等需要反向编码表，v1
 * 仍写 UTF-8，由页面状态栏提示）。
 *
 * 不做换行/引号规范化、不补结尾行：那是序列化方的事，编码方“帮忙”就会
 * 和页面看到的文本分叉。
 */
export function encodeCsvBytes(
  text: string,
  options?: { bom?: boolean; encoding?: CsvEncoding },
): Uint8Array {
  const bom = options?.bom !== false
  const encoding = options?.encoding ?? 'utf-8'
  if (encoding === 'utf-16le' || encoding === 'utf-16be') {
    const little = encoding === 'utf-16le'
    const bytes = new Uint8Array(text.length * 2 + (bom ? 2 : 0))
    let at = 0
    if (bom) {
      bytes[at++] = little ? 0xff : 0xfe
      bytes[at++] = little ? 0xfe : 0xff
    }
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index)
      bytes[at++] = little ? code & 0xff : code >> 8
      bytes[at++] = little ? code >> 8 : code & 0xff
    }
    return bytes
  }
  return new TextEncoder().encode(bom ? CSV_BOM + text : text)
}

/** 文本字符数是否超出导出上限（按字符，不按字节：上限约束的是 IPC 体积）。 */
export function csvTextTooLong(text: string, limit: number): boolean {
  return text.length > limit
}
