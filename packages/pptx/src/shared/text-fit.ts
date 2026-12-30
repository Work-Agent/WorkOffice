// ─── P1-A 版式容量预测（font metrics + text lines） ─────────────────────
//
// 定位：只做容量预测/建议，不做自动排版引擎；不改写内容、不静默缩小字号。
// 输出：当前文字预计占用行数、文本框可容纳行数、预计超出像素/比例、处理建议
// （缩短标题 / 拆分内容 / 调整字号 / 更换现有版式）。
//
// 度量可注入真实字体度量；默认提供与渲染器 HeuristicMetrics 同量级的启发式
// 回退（仅用于提前预警，warning 级别，不冒充 blocking）。

export interface TextMeasureStyle {
  fontFamily?: string
  fontSizePx: number
  bold?: boolean
}

export type TextMeasure = (text: string, style: TextMeasureStyle) => number

export interface TextFitFinding {
  page: number
  element: number
  currentLines: number
  capacityLines: number
  overflowPx: number
  overflowRatio: number
  suggestion: string
  severity: 'warning'
}

function charAdvanceEm(ch: string): number {
  const code = ch.codePointAt(0) ?? 0
  if (code >= 0x1100 && code <= 0x115f) return 1
  if (code >= 0x2e80 && code <= 0x303e) return 1
  if (code >= 0x3041 && code <= 0x33ff) return 1
  if (code >= 0x3400 && code <= 0x9fff) return 1
  if (code >= 0xac00 && code <= 0xd7a3) return 1
  if (code >= 0xf900 && code <= 0xfaff) return 1
  if (code >= 0xff00 && code <= 0xff60) return 1
  if (code >= 0x1f000 || (code >= 0x2600 && code <= 0x27bf)) return 1
  if ("iIlj.,:;'!|".includes(ch)) return 0.28
  if (' ftr'.includes(ch)) return 0.32
  if ('mwMW'.includes(ch)) return 0.82
  return 0.52
}

export const heuristicTextMeasure: TextMeasure = (text, style) => {
  let em = 0
  for (const ch of text) em += charAdvanceEm(ch)
  return em * style.fontSizePx * (style.bold ? 1.04 : 1)
}

function wrapLineCount(text: string, widthPx: number, measureLine: (s: string) => number): number {
  if (!text) return 1
  if (widthPx <= 0) return 1
  // 按字符（CJK 可断行）贪心换行；英文单词优先整体断行
  const tokens: string[] = []
  let word = ''
  for (const ch of text) {
    if (/[A-Za-z0-9]/.test(ch)) {
      word += ch
    } else {
      if (word) {
        tokens.push(word)
        word = ''
      }
      tokens.push(ch)
    }
  }
  if (word) tokens.push(word)
  let lines = 1
  let current = ''
  for (const token of tokens) {
    if (token === '\n') {
      lines += 1
      current = ''
      continue
    }
    const next = current + token
    if (current && measureLine(next) > widthPx) {
      lines += 1
      current = token === ' ' ? '' : token
    } else {
      current = next
    }
  }
  return lines
}

/**
 * 对展开后的页面元素做文本容量预测：
 *   - 基于元素文本框 w/h 与真实字体度量（或注入的度量函数）估算换行行数与高度；
 *   - 预计超出文本框高度 >4px 时给出 warning（含行数/可容纳行数/超出量/建议）；
 *   - 不修改任何元素/文案/字号。
 */
export function predictTextFit(
  pages: readonly unknown[],
  measure: TextMeasure = heuristicTextMeasure,
): TextFitFinding[] {
  const findings: TextFitFinding[] = []
  for (const [pageIndex, rawPage] of pages.entries()) {
    if (!rawPage || typeof rawPage !== 'object') continue
    const elements = (rawPage as { elements?: unknown }).elements
    if (!Array.isArray(elements)) continue
    for (const [elementIndex, rawElement] of elements.entries()) {
      if (!rawElement || typeof rawElement !== 'object') continue
      const el = rawElement as Record<string, unknown>
      if (el['type'] !== 'text') continue
      const w = Number(el['w'])
      const h = Number(el['h'])
      if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) continue
      const paragraphs = el['paragraphs']
      if (!Array.isArray(paragraphs)) continue
      let totalHeight = 0
      let totalLines = 0
      let maxFontPx = 0
      let avgLineHeight = 0
      let lineSamples = 0
      for (const paragraph of paragraphs) {
        if (!paragraph || typeof paragraph !== 'object') continue
        const p = paragraph as Record<string, unknown>
        const runs = Array.isArray(p['runs']) ? (p['runs'] as Array<Record<string, unknown>>) : []
        const text = runs.map((run) => (typeof run['text'] === 'string' ? run['text'] : '')).join('')
        if (!text.trim()) continue
        const sizePt = Math.max(
          ...runs.map((run) => Number(run['sizePt'] ?? 0)).filter((n) => Number.isFinite(n)),
          0,
        )
        if (sizePt <= 0) continue
        const fontPx = sizePt * (96 / 72)
        maxFontPx = Math.max(maxFontPx, fontPx)
        const bold = runs.some((run) => run['bold'] === true)
        const family = typeof runs[0]?.['font'] === 'string' ? String(runs[0]['font']) : undefined
        const style: TextMeasureStyle = { fontSizePx: fontPx, bold, ...(family ? { fontFamily: family } : {}) }
        const lines = wrapLineCount(text, w, (s) => measure(s, style))
        const spacingPct = Number(p['lineSpacingPct'] ?? 100)
        const lineHeight = fontPx * 1.2 * (Number.isFinite(spacingPct) ? spacingPct / 100 : 1)
        totalLines += lines
        totalHeight += lines * lineHeight
        const afterPt = Number(p['spaceAfterPt'])
        if (Number.isFinite(afterPt) && afterPt > 0) totalHeight += afterPt * (96 / 72)
        avgLineHeight += lineHeight
        lineSamples += 1
      }
      if (totalLines === 0) continue
      const overflowPx = Math.max(0, totalHeight - h)
      if (overflowPx <= 4) continue
      const lineHeight = lineSamples > 0 ? avgLineHeight / lineSamples : maxFontPx * 1.2
      const capacityLines = Math.max(1, Math.floor(h / Math.max(1, lineHeight)))
      const suggestion =
        maxFontPx >= 36
          ? '缩短标题/核心句，或拆分为多页'
          : paragraphs.length > 2
            ? '拆分内容到更多页，或改用文字容量更高的版式'
            : '缩短文案、调整字号或更换现有版式'
      findings.push({
        page: pageIndex,
        element: elementIndex,
        currentLines: totalLines,
        capacityLines,
        overflowPx: Math.round(overflowPx),
        overflowRatio: Math.round((overflowPx / h) * 100) / 100,
        suggestion,
        severity: 'warning',
      })
    }
  }
  return findings
}

export function formatTextFitFindings(findings: readonly TextFitFinding[]): string[] {
  if (findings.length === 0) return ['文本容量预测：未发现预计超出文本框的文本（warning 级预测）。']
  const lines = [
    `文本容量预测：${findings.length} 处预计超出文本框（warning；不自动改写/缩小字号，仅给建议）`,
  ]
  for (const f of findings.slice(0, 20))
    lines.push(
      `p${f.page} 文本[${f.element}]: 预计 ${f.currentLines} 行 / 可容纳约 ${f.capacityLines} 行，` +
        `超出约 ${f.overflowPx}px（${Math.round(f.overflowRatio * 100)}%）；建议：${f.suggestion}`,
    )
  if (findings.length > 20) lines.push(`… 还有 ${findings.length - 20} 条容量预测未展示`)
  return lines
}
