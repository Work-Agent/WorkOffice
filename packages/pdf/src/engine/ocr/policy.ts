// ─── OCR 门控与「OCR → TextItem」转换 ───────────────────────────────
//
// 阈值与质量判定来自 shared/ocr-policy；本文件只保留 engine 侧适配。

import type { RawTextItem } from '../../shared/text-types'
import type { OcrBox, OcrPageResult } from './types'
import { evaluateOcrQuality, type OcrGateOutcome } from '../../shared/ocr-policy'
import type { OcrConfidence, OcrQuality } from '../../shared/ocr-contract'

export interface OcrGate {
  accepted: boolean
  warnings: string[]
  confidence: number
  lines: OcrBox[]
  /** 全部非空行（低置信度带 needsReview，不丢弃） */
  allLines: Array<OcrBox & { needsReview?: boolean }>
  qualityStatus: OcrQuality['status']
  qualityWarnings: string[]
  metrics: NonNullable<OcrQuality['metrics']>
  confidenceMeta?: OcrConfidence
}

export function gateOcr(
  result: OcrPageResult,
  options: { retainLowConfidence?: boolean } = {},
): OcrGate {
  const policyLines = result.lines
    .filter((line) => line.text.trim().length > 0)
    .map((line) => ({
      text: line.text,
      ...(line.confidence !== undefined ? { confidence: line.confidence } : {}),
      box: line.box,
    }))
  const outcome: OcrGateOutcome<(typeof policyLines)[number]> = evaluateOcrQuality({
    lines: policyLines,
    ...(result.paperShare !== undefined ? { paperShare: result.paperShare } : {}),
    hasConfidence: policyLines.some((line) => line.confidence !== undefined),
  })
  const allLines = outcome.lines.map((line, index) => ({
    text: line.text,
    box: line.box ?? result.lines[index]?.box ?? [0, 0, 0, 0],
    ...(line.confidence !== undefined ? { confidence: line.confidence } : {}),
    ...(line.needsReview ? { needsReview: true } : {}),
  })) as Array<OcrBox & { needsReview?: boolean }>
  const chosen = options.retainLowConfidence === true
    ? allLines
    : outcome.usableLines.map((line) => ({
        text: line.text,
        box: line.box ?? [0, 0, 0, 0],
        ...(line.confidence !== undefined ? { confidence: line.confidence } : {}),
      })) as Array<OcrBox & { needsReview?: boolean }>
  const confidence = outcome.metrics.weightedConfidence ?? outcome.confidence?.value ?? 0
  return {
    accepted: outcome.accepted,
    warnings: outcome.warnings,
    confidence,
    lines: chosen,
    allLines,
    qualityStatus: outcome.qualityStatus,
    qualityWarnings: outcome.warnings,
    metrics: outcome.metrics,
    ...(outcome.confidence ? { confidenceMeta: outcome.confidence } : {}),
  }
}

/** OCR 行 → 与 PDF.js TextItem 同构的项（用户空间，y 向上；支持 CropBox 原点偏移）。 */
export function ocrLinesToItems(
  lines: readonly OcrBox[],
  widthPt: number,
  heightPt: number,
  offset: { x?: number; y?: number } = {},
): RawTextItem[] {
  const ox = offset.x ?? 0
  const oy = offset.y ?? 0
  return lines.map((line) => {
    const [nx, ny, nw, nh] = line.box
    const w = Math.max(0.1, nw * widthPt)
    const h = Math.max(0.1, nh * heightPt)
    const x = ox + nx * widthPt
    const y = oy + ny * heightPt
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
