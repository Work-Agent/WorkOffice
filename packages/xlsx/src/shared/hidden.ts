// ─── 隐藏列 / 隐藏行（读投影共用） ────────────────────────────────────
//
// 问「有没有隐藏列」时，助手看的是 xlsx.read 的文本投影（context / sheets /
// layout / audit）。以前这些投影里完全没有隐藏信息（TS 解析器还直接丢掉了
// `<col hidden>`/`<row hidden>`），于是带隐藏列的工作簿被答成「没有隐藏列」。
// 这里统一表示与文本格式：列/行都用 0-based 索引存，输出时列转字母、行 +1。

export interface ColSpan {
  /** 0-based 起始列（含）。 */
  start: number
  /** 0-based 结束列（含）。 */
  end: number
}

export function normalizeColSpans(spans: readonly ColSpan[]): ColSpan[] {
  const cleaned = spans
    .filter((span) => Number.isFinite(span.start) && Number.isFinite(span.end))
    .map((span) => ({
      start: Math.max(0, Math.floor(Math.min(span.start, span.end))),
      end: Math.max(0, Math.floor(Math.max(span.start, span.end))),
    }))
    .filter((span) => span.end >= span.start && span.start < 16_384)
    .map((span) => ({ start: span.start, end: Math.min(span.end, 16_383) }))
    .sort((a, b) => a.start - b.start)
  const merged: ColSpan[] = []
  for (const span of cleaned) {
    const last = merged[merged.length - 1]
    if (last && span.start <= last.end + 1) last.end = Math.max(last.end, span.end)
    else merged.push({ ...span })
  }
  return merged
}

function columnLabelOf(index: number): string {
  let label = ''
  let value = index + 1
  while (value > 0) {
    const rem = (value - 1) % 26
    label = String.fromCharCode(65 + rem) + label
    value = Math.floor((value - 1) / 26)
  }
  return label
}

/** 连续 >=4 的列/行压成区间（E:F 这种短的就逐个列出，读起来最明确）。 */
function joinRuns(values: number[], render: (value: number) => string, max: number): string {
  const parts: string[] = []
  let index = 0
  while (index < values.length) {
    let end = index
    while (end + 1 < values.length && values[end + 1] === values[end] + 1) end += 1
    const count = end - index + 1
    if (count >= 4) parts.push(`${render(values[index])}:${render(values[end])}`)
    else for (let at = index; at <= end; at += 1) parts.push(render(values[at]))
    index = end + 1
  }
  if (parts.length <= max) return parts.join(',')
  const total = values.length
  return `${parts.slice(0, max).join(',')}…（共 ${total} 项）`
}

function expandCols(spans: readonly ColSpan[]): number[] {
  const cols = new Set<number>()
  for (const span of normalizeColSpans(spans))
    for (let column = span.start; column <= span.end; column += 1) cols.add(column)
  return [...cols].sort((a, b) => a - b)
}

/** 隐藏列标签：`E,F`（长隐藏区压成 `E:Z`）。没有隐藏列返回空串。 */
export function hiddenColumnsText(spans: readonly ColSpan[], max = 60): string {
  const cols = expandCols(spans)
  if (cols.length === 0) return ''
  return joinRuns(cols, columnLabelOf, max)
}

/** 隐藏行标签：`3,5-7`（1-based 显示）。没有隐藏行返回空串。 */
export function hiddenRowsText(rows: readonly number[], max = 60): string {
  const set = new Set<number>()
  for (const row of rows) if (Number.isFinite(row) && row >= 0) set.add(Math.floor(row))
  const sorted = [...set].sort((a, b) => a - b)
  if (sorted.length === 0) return ''
  return joinRuns(sorted, (row) => String(row + 1), max)
}
