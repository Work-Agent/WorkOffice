// ─── 文档对比：逐页文本 diff（纯函数） ───────────────────────────────
//
// 输入是两份文档的逐页文本（已经按行/段拆好），输出每页新增 / 删除的行。
// 不依赖 PDF.js / DOM；页面层只负责把文本取出来。

export interface ComparePage {
  /** 0-based */
  pageIndex: number
  added: string[]
  removed: string[]
  /** 完整新增 / 删除行数（可能大于数组长度，数组只保留前 N 条） */
  addedCount: number
  removedCount: number
  truncated: boolean
}

export interface CompareResult {
  equal: boolean
  pages: ComparePage[]
  leftPages: number
  rightPages: number
  truncated: boolean
}

export interface CompareOptions {
  /** 每页最多比较多少行（默认 1500）。 */
  maxLines?: number
  /** 每页最多展示多少条新增/删除（默认 200）。 */
  maxItems?: number
  /** 最多比较多少页（默认 5000）。 */
  maxPages?: number
}

export const COMPARE_MAX_LINES = 1500
export const COMPARE_MAX_ITEMS = 200
export const COMPARE_MAX_PAGES = 5000

function normalizeLines(text: string, maxLines: number): { lines: string[]; truncated: boolean } {
  const lines: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, ' ').trim()
    if (!line) continue
    lines.push(line)
    if (lines.length >= maxLines) return { lines, truncated: true }
  }
  return { lines, truncated: false }
}

function diffLines(
  left: readonly string[],
  right: readonly string[],
): { added: string[]; removed: string[] } {
  const n = left.length
  const m = right.length
  if (n === 0) return { added: [...right], removed: [] }
  if (m === 0) return { added: [], removed: [...left] }
  const width = m + 1
  const table = new Uint16Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = i * width
    const next = (i + 1) * width
    for (let j = m - 1; j >= 0; j -= 1) {
      table[row + j] =
        left[i] === right[j]
          ? table[next + j + 1]! + 1
          : Math.max(table[next + j]!, table[row + j + 1]!)
    }
  }
  const added: string[] = []
  const removed: string[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (left[i] === right[j]) {
      i += 1
      j += 1
    } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) {
      removed.push(left[i]!)
      i += 1
    } else {
      added.push(right[j]!)
      j += 1
    }
  }
  while (i < n) removed.push(left[i++]!)
  while (j < m) added.push(right[j++]!)
  return { added, removed }
}

export function comparePageTexts(
  left: readonly string[],
  right: readonly string[],
  options: CompareOptions = {},
): CompareResult {
  const maxLines = Math.max(10, options.maxLines ?? COMPARE_MAX_LINES)
  const maxItems = Math.max(1, options.maxItems ?? COMPARE_MAX_ITEMS)
  const maxPages = Math.max(1, options.maxPages ?? COMPARE_MAX_PAGES)
  const leftPages = left.slice(0, maxPages)
  const rightPages = right.slice(0, maxPages)
  const total = Math.max(leftPages.length, rightPages.length)
  const pages: ComparePage[] = []
  let truncated = left.length > maxPages || right.length > maxPages
  let equal = leftPages.length === rightPages.length && !truncated

  for (let pageIndex = 0; pageIndex < total; pageIndex += 1) {
    const l = normalizeLines(leftPages[pageIndex] ?? '', maxLines)
    const r = normalizeLines(rightPages[pageIndex] ?? '', maxLines)
    if (l.truncated || r.truncated) truncated = true
    const diff = diffLines(l.lines, r.lines)
    if (diff.added.length > 0 || diff.removed.length > 0) equal = false
    if (diff.added.length === 0 && diff.removed.length === 0 && !l.truncated && !r.truncated) {
      continue
    }
    pages.push({
      pageIndex,
      added: diff.added.slice(0, maxItems),
      removed: diff.removed.slice(0, maxItems),
      addedCount: diff.added.length,
      removedCount: diff.removed.length,
      truncated: l.truncated || r.truncated || diff.added.length > maxItems || diff.removed.length > maxItems,
    })
  }
  return {
    equal: equal && pages.every((page) => page.addedCount === 0 && page.removedCount === 0),
    pages,
    leftPages: left.length,
    rightPages: right.length,
    truncated,
  }
}
