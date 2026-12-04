import { readFile } from 'node:fs/promises'
import { openPptx } from '@genoffice/pptx-engine'
import { buildRenderSlide } from '@genoffice/pptx-render'
import { renderSlideToSvg } from '../src/editor/export-svg'

/** 无头渲染入口：pptx 字节 → 每页 SVG（不依赖 WorkStudio 页面）。 */
export async function renderPptx(path: string): Promise<string[]> {
  const bytes = new Uint8Array(await readFile(path))
  const opened = await openPptx(bytes)
  const fitWidthPx = opened.deck.size.cx / 9525
  const out: string[] = []
  for (const [index, slide] of opened.deck.slides.entries()) {
    const rendered = buildRenderSlide(slide, opened.deck.size, { fitWidthPx, slideNo: index + 1 })
    const page = await renderSlideToSvg(rendered, new Map())
    out.push(page.svg)
  }
  return out
}
