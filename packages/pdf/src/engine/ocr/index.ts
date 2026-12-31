// ─── 单页 OCR → 与文本层同构的版面 + 统一结果行 ─────────────────────

import { layoutOfItems } from '../../shared/layout'
import type { PageLayout } from '../../shared/text-types'
import { pageEntryOf } from '../../shared/layout/page-entry'
import type { PageEntry } from '../../shared/vendor'
import { gateOcr, ocrLinesToItems } from './policy'
import { resolveOcr } from './engine'
import type { OcrPageInput } from './types'
import {
  normalizedBoxToUserRect,
  type OcrConfidence,
  type OcrLineResult,
  type OcrQuality,
} from '../../shared/ocr-contract'

export interface OcrPageLayout {
  layout: PageLayout
  entry: PageEntry
  engine: string
  confidence: number
  warnings: string[]
  /** 统一协议行（PDF 用户空间，保留全部行与置信度 / needsReview） */
  lines: OcrLineResult[]
  pageConfidence: OcrConfidence
  quality: OcrQuality
  engineVersion?: string
  modelVersion?: string
  render?: import('../../shared/ocr-contract').OcrRenderMeta
  status: 'completed' | 'empty'
}

export async function ocrPage(
  input: OcrPageInput,
  options: { retainLowConfidence?: boolean } = {},
): Promise<OcrPageLayout> {
  const { engine } = resolveOcr()
  if (!engine) {
    throw new Error('pdf.ocr-unavailable: 本机没有可用 OCR 引擎')
  }
  let result
  try {
    result = await engine.recognize(input)
  } catch (error) {
    throw new Error(
      `pdf.ocr-failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!result) throw new Error('pdf.ocr-failed: OCR 引擎未返回结果')

  const gate = gateOcr(result, options)
  const view = input.pageView ?? [0, 0, input.widthPt, input.heightPt]
  const viewBox = {
    x: view[0],
    y: view[1],
    width: Math.max(0, view[2] - view[0]) || input.widthPt,
    height: Math.max(0, view[3] - view[1]) || input.heightPt,
  }
  const lines: OcrLineResult[] = gate.allLines.map((line) => ({
    text: line.text,
    bbox: normalizedBoxToUserRect(line.box, viewBox),
    ...(line.confidence !== undefined
      ? { confidence: { value: line.confidence, source: 'engine' as const } }
      : { confidence: { source: 'unavailable' as const } }),
    ...(line.needsReview ? { needsReview: true } : {}),
  }))
  const quality: OcrQuality = {
    status: gate.qualityStatus,
    warnings: gate.qualityWarnings,
    metrics: gate.metrics,
  }
  const pageConfidence: OcrConfidence =
    gate.confidenceMeta ?? { source: 'unavailable' }

  if (!gate.accepted) {
    return {
      engine: result.engine,
      ...(result.version ? { engineVersion: result.version } : {}),
      ...(result.modelVersion ? { modelVersion: result.modelVersion } : {}),
      ...(result.render ? { render: result.render } : {}),
      confidence: gate.confidence,
      warnings: gate.warnings,
      entry: { text: '', lower: '', items: [] },
      layout: {
        page: input.page,
        width: input.widthPt,
        height: input.heightPt,
        columns: 1,
        source: 'ocr',
        confidence: gate.confidence,
        warnings: gate.warnings,
        blocks: [{ type: 'figure', text: '', bbox: [0, 0, input.widthPt, input.heightPt] }],
      },
      lines,
      pageConfidence,
      quality,
      status: lines.length > 0 ? 'completed' : 'empty',
    }
  }

  const useLines = options.retainLowConfidence === true ? gate.allLines : gate.lines
  const items = ocrLinesToItems(useLines, input.widthPt, input.heightPt, {
    x: view[0],
    y: view[1],
  })
  const layout = layoutOfItems(items, input.page, input.widthPt, input.heightPt)
  return {
    engine: result.engine,
    ...(result.version ? { engineVersion: result.version } : {}),
    ...(result.modelVersion ? { modelVersion: result.modelVersion } : {}),
    ...(result.render ? { render: result.render } : {}),
    confidence: gate.confidence,
    warnings: gate.warnings,
    entry: pageEntryOf(items),
    layout: {
      ...layout,
      source: 'ocr',
      confidence: gate.confidence,
      ...(gate.warnings.length > 0 ? { warnings: gate.warnings } : {}),
    },
    lines,
    pageConfidence,
    quality,
    status: lines.length > 0 ? 'completed' : 'empty',
  }
}

export { ocrAvailability, resetOcrCache } from './engine'
export type { OcrAvailability, OcrPageInput } from './types'
