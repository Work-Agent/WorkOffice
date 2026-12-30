// ─── 统一页面分类与质量门控（OCR-003 共享纯函数） ──────────────────

import type { OcrConfidence, OcrQuality } from './ocr-contract'
import { OCR_COMPAT_POLICY_VERSION } from './ocr-contract'

export const OCR_POLICY_VERSION = 'v1' as const
export const MIN_TEXT_CHARS = 8
export const MIN_LINE_CONFIDENCE = 0.3
export const MIN_AVG_CONFIDENCE = 0.55
export const MIN_PAPER_SHARE = 0.45
export const MIN_TEXT_COVERAGE = 0.004

export type PageKind = 'text' | 'scanned' | 'mixed' | 'blank' | 'unknown'
export type PageDecision = 'use-text-layer' | 'ocr' | 'ocr-forced' | 'skip-blank'

export interface PageInspection {
  pageIndex: number
  kind: PageKind
  charCount: number
  textCoverage?: number
  imageCount?: number
  decision: PageDecision
  reason: string
  ruleVersion: string
}

/** 扫描页判定（与现有页面侧 `< 8` 非空白字符规则一致）。 */
export function isScannedText(text: string): boolean {
  return text.replace(/\s/g, '').length < MIN_TEXT_CHARS
}

export function classifyPageText(
  text: string,
  options: {
    pageIndex?: number
    forceOcr?: boolean
    hasImages?: boolean
    blankHint?: boolean
    ruleVersion?: string
  } = {},
): PageInspection {
  const charCount = text.replace(/\s/g, '').length
  const pageIndex = options.pageIndex ?? 0
  const ruleVersion = options.ruleVersion ?? OCR_POLICY_VERSION
  let kind: PageKind
  if (options.blankHint === true && charCount === 0) kind = 'blank'
  else if (charCount === 0) kind = options.hasImages === false ? 'blank' : 'unknown'
  else if (charCount < MIN_TEXT_CHARS) kind = options.hasImages === true ? 'mixed' : 'scanned'
  else kind = options.hasImages === true ? 'mixed' : 'text'

  if (charCount === 0 && options.blankHint === true && !options.forceOcr) {
    return {
      pageIndex,
      kind: 'blank',
      charCount,
      decision: 'skip-blank',
      reason: 'blank-page',
      ruleVersion,
    }
  }
  if (options.forceOcr === true) {
    return {
      pageIndex,
      kind,
      charCount,
      decision: 'ocr-forced',
      reason: 'force-ocr',
      ruleVersion,
    }
  }
  if (charCount >= MIN_TEXT_CHARS) {
    return {
      pageIndex,
      kind,
      charCount,
      decision: 'use-text-layer',
      reason: 'text-layer-sufficient',
      ruleVersion,
    }
  }
  return {
    pageIndex,
    kind,
    charCount,
    decision: 'ocr',
    reason: 'insufficient-text-layer',
    ruleVersion,
  }
}

export interface OcrPolicyLine {
  text: string
  confidence?: number
  box?: readonly [number, number, number, number] // normalized [x,y,w,h]
}

export interface OcrGateMetrics {
  meanConfidence?: number
  weightedConfidence?: number
  lowConfidenceShare?: number
  textCoverage?: number
  paperShare?: number
  charCount: number
}

export interface OcrGateOutcome<T extends OcrPolicyLine = OcrPolicyLine> {
  accepted: boolean
  qualityStatus: OcrQuality['status']
  warnings: string[]
  metrics: OcrGateMetrics
  confidence?: OcrConfidence
  /** 保留全部行；低置信度行标记 needsReview（不在此处丢弃） */
  lines: Array<T & { needsReview?: boolean }>
  /** 旧版语义下参与版面重建的行（低置信度已过滤） */
  usableLines: T[]
  compatPolicyVersion: string
}

function normalizedConfidence(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  return Math.max(0, Math.min(1, value))
}

function weightedConfidenceOf(lines: readonly OcrPolicyLine[]): {
  mean?: number
  weighted?: number
  lowShare?: number
  source: OcrConfidence['source']
} {
  const withConf = lines.filter((line) => normalizedConfidence(line.confidence) !== undefined)
  if (withConf.length === 0) {
    return { source: 'unavailable' }
  }
  const weights = withConf.map((line) => Math.max(1, line.text.length))
  const totalWeight = weights.reduce((sum, n) => sum + n, 0)
  const weighted =
    withConf.reduce((sum, line, i) => sum + normalizedConfidence(line.confidence)! * weights[i]!, 0) /
    Math.max(1, totalWeight)
  const mean =
    withConf.reduce((sum, line) => sum + normalizedConfidence(line.confidence)!, 0) /
    Math.max(1, withConf.length)
  const low = withConf.filter(
    (line) => normalizedConfidence(line.confidence)! < MIN_LINE_CONFIDENCE,
  ).length
  return {
    mean,
    weighted,
    lowShare: low / withConf.length,
    source: 'derived',
  }
}

/**
 * 共享质量门控：
 *   - accepted / warnings 沿用现有外部/系统路径语义（保持命令兼容）
 *   - qualityStatus 区分执行结果质量（accepted / low-confidence / needs-review / rejected）
 *   - 保留全部行，低置信度行打 needsReview；`usableLines` 供旧输出适配
 */
export function evaluateOcrQuality<T extends OcrPolicyLine>(
  input: {
    lines: readonly T[]
    paperShare?: number
    pageConfidence?: OcrConfidence
    hasConfidence?: boolean
  },
): OcrGateOutcome<T> {
  const warnings: string[] = []
  const normalized = input.lines.map((line) => {
    const conf = normalizedConfidence(line.confidence)
    return {
      ...line,
      ...(conf !== undefined && conf < MIN_LINE_CONFIDENCE ? { needsReview: true } : {}),
    }
  })
  const usableLines = input.lines.filter((line) => {
    const conf = normalizedConfidence(line.confidence)
    if (conf !== undefined && conf < MIN_LINE_CONFIDENCE) return false
    return line.text.trim().length > 0
  })
  const usableText = usableLines.map((line) => line.text).join('')
  const charCount = usableText.replace(/\s+/g, '').length
  if (charCount < MIN_TEXT_CHARS) warnings.push('ocr-rejected:too-few-chars')

  const confStats = weightedConfidenceOf(input.lines)
  const confidence = confStats.weighted ?? 1

  if (input.paperShare !== undefined && input.paperShare < MIN_PAPER_SHARE) {
    warnings.push('ocr-rejected:not-a-document')
  } else if (input.paperShare === undefined && confidence < MIN_AVG_CONFIDENCE) {
    warnings.push('ocr-rejected:low-confidence')
  }

  let coverage: number | undefined
  if (usableLines.some((line) => line.box)) {
    coverage = usableLines.reduce((sum, line) => {
      const box = line.box
      return sum + (box ? Math.abs(box[2] * box[3]) : 0)
    }, 0)
    if (coverage < MIN_TEXT_COVERAGE) warnings.push('ocr-rejected:sparse')
  }

  const accepted = !warnings.some((warning) => warning.startsWith('ocr-rejected:'))
  const allLines = input.lines.map((line) => normalizedConfidence(line.confidence))
  const hasAnyConfidence =
    input.hasConfidence === true || allLines.some((value) => value !== undefined)
  const hasLowLine = normalized.some((line) => line.needsReview === true)
  let qualityStatus: OcrQuality['status']
  if (!accepted) qualityStatus = 'rejected'
  else if (hasLowLine || (hasAnyConfidence && confidence < MIN_AVG_CONFIDENCE)) {
    qualityStatus = 'low-confidence'
  } else if (!hasAnyConfidence && input.paperShare === undefined) {
    qualityStatus = 'needs-review'
  } else qualityStatus = 'accepted'

  const metrics: OcrGateMetrics = {
    charCount,
    ...(confStats.mean !== undefined ? { meanConfidence: confStats.mean } : {}),
    ...(confStats.weighted !== undefined ? { weightedConfidence: confStats.weighted } : {}),
    ...(confStats.lowShare !== undefined ? { lowConfidenceShare: confStats.lowShare } : {}),
    ...(coverage !== undefined ? { textCoverage: coverage } : {}),
    ...(input.paperShare !== undefined ? { paperShare: input.paperShare } : {}),
  }

  const confidenceValue: OcrConfidence | undefined = input.pageConfidence
    ? { ...input.pageConfidence }
    : confStats.weighted !== undefined
      ? { value: confStats.weighted, source: confStats.source }
      : { source: 'unavailable' }

  if (accepted && qualityStatus === 'low-confidence' && warnings.length === 0) {
    warnings.push('ocr-low-confidence')
  }
  if (qualityStatus === 'needs-review' && warnings.length === 0) {
    warnings.push('ocr-needs-review')
  }

  return {
    accepted,
    qualityStatus,
    warnings,
    metrics,
    ...(confidenceValue ? { confidence: confidenceValue } : {}),
    lines: normalized,
    usableLines,
    compatPolicyVersion: OCR_COMPAT_POLICY_VERSION,
  }
}

export interface PageInspectionSummary {
  pageIndex: number
  kind: PageKind
  decision: PageDecision
  charCount: number
  ruleVersion: string
}

export function inspectPageTextSummary(
  pageIndex: number,
  text: string,
  options: { forceOcr?: boolean; hasImages?: boolean; blankHint?: boolean } = {},
): PageInspectionSummary {
  const inspection = classifyPageText(text, { pageIndex, ...options })
  return {
    pageIndex,
    kind: inspection.kind,
    decision: inspection.decision,
    charCount: inspection.charCount,
    ruleVersion: inspection.ruleVersion,
  }
}
