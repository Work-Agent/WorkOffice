// ─── OCR 门控与「OCR → TextItem」转换 ───────────────────────────────
//
// OCR 行只贡献「文本 + 归一化框 + 置信度」，之后走与文本层完全相同的
// shared/layout（行/段/表/页眉页脚），不为 OCR 写第二条排版路径。

import type { RawTextItem } from '../../shared/text-types'
import type { OcrBox, OcrPageResult } from './types'

export interface OcrGate {
  accepted: boolean
  warnings: string[]
  confidence: number
  lines: OcrBox[]
}

const MIN_CHARS = 8
const MIN_AVG_CONFIDENCE = 0.55
const MIN_LINE_CONFIDENCE = 0.3
const MIN_PAPER_SHARE = 0.45
const MIN_TEXT_COVERAGE = 0.004

export function gateOcr(result: OcrPageResult): OcrGate {
  const warnings: string[] = []
  const lines = result.lines.filter((line) => {
    const confidence = line.confidence ?? 1
    if (confidence < MIN_LINE_CONFIDENCE) return false
    return line.text.trim().length > 0
  })
  const text = lines.map((line) => line.text).join('')
  if (text.replace(/\s+/g, '').length < MIN_CHARS) {
    warnings.push('ocr-rejected:too-few-chars')
  }
  const confidence =
    lines.length === 0
      ? 0
      : lines.reduce((sum, line) => sum + (line.confidence ?? 1) * line.text.length, 0) /
        Math.max(1, lines.reduce((sum, line) => sum + line.text.length, 0))
  if (result.paperShare !== undefined && result.paperShare < MIN_PAPER_SHARE) {
    warnings.push('ocr-rejected:not-a-document')
  } else if (result.paperShare === undefined && confidence < MIN_AVG_CONFIDENCE) {
    warnings.push('ocr-rejected:low-confidence')
  }
  const coverage = lines.reduce((sum, line) => sum + line.box[2] * line.box[3], 0)
  if (coverage < MIN_TEXT_COVERAGE) warnings.push('ocr-rejected:sparse')
  if (warnings.some((warning) => warning.startsWith('ocr-rejected:'))) {
    return { accepted: false, warnings, confidence, lines }
  }
  if (confidence < MIN_AVG_CONFIDENCE && result.paperShare === undefined) {
    return { accepted: false, warnings: ['ocr-rejected:low-confidence'], confidence, lines }
  }
  return { accepted: true, warnings, confidence, lines }
}

/** OCR 行 → 与 PDF.js TextItem 同构的项（用户空间，y 向上）。 */
export function ocrLinesToItems(
  lines: readonly OcrBox[],
  widthPt: number,
  heightPt: number,
): RawTextItem[] {
  return lines.map((line) => {
    const [nx, ny, nw, nh] = line.box
    const w = Math.max(0.1, nw * widthPt)
    const h = Math.max(0.1, nh * heightPt)
    const x = nx * widthPt
    const y = ny * heightPt
    return {
      str: line.text,
      transform: [w, 0, 0, h, x, y],
      width: w,
      height: h,
      hasEOL: true,
      dir: 'ltr',
    }
  })
}
