// ─── 单页 OCR → 与文本层同构的版面 ─────────────────────────────────

import { layoutOfItems } from '../../shared/layout'
import type { PageLayout } from '../../shared/text-types'
import { pageEntryOf } from '../../shared/layout/page-entry'
import type { PageEntry } from '../../shared/vendor'
import { gateOcr, ocrLinesToItems } from './policy'
import { resolveOcr } from './engine'
import type { OcrPageInput } from './types'

export interface OcrPageLayout {
  layout: PageLayout
  entry: PageEntry
  engine: string
  confidence: number
  warnings: string[]
}

export async function ocrPage(input: OcrPageInput): Promise<OcrPageLayout> {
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

  const gate = gateOcr(result)
  if (!gate.accepted) {
    return {
      engine: result.engine,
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
    }
  }

  const items = ocrLinesToItems(gate.lines, input.widthPt, input.heightPt)
  const layout = layoutOfItems(items, input.page, input.widthPt, input.heightPt)
  return {
    engine: result.engine,
    confidence: gate.confidence,
    warnings: gate.warnings,
    entry: pageEntryOf(items),
    layout: {
      ...layout,
      source: 'ocr',
      confidence: gate.confidence,
      ...(gate.warnings.length > 0 ? { warnings: gate.warnings } : {}),
    },
  }
}

export { ocrAvailability, resetOcrCache } from './engine'
export type { OcrAvailability, OcrPageInput } from './types'
