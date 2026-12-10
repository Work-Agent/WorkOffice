// ─── 页眉 / 页脚 / 页码识别 ─────────────────────────────────────────
//
// 先按页面上下 8% 带做单页判定，再用「跨页重复」把真正的页眉页脚从正文里
// 分出来（≥3 页重复，或 ≥30% 页重复；数字差异视为同一串）。

import type { PageLayout } from '../text-types'

const BAND = 0.08
const REPEAT_RATIO = 0.3
const MIN_REPEAT = 3

function norm(text: string): string {
  return text
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

const PAGE_NUMBER = /^[-–—]?\s*\d{1,4}\s*[-–—]?$/

export function decoratePages(pages: PageLayout[]): PageLayout[] {
  const counts = new Map<string, number>()
  for (const page of pages) {
    const seen = new Set<string>()
    for (const block of page.blocks) {
      if (!inBand(block.bbox, page.height)) continue
      const key = norm(block.text)
      if (!key || seen.has(key)) continue
      seen.add(key)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }
  const threshold = Math.max(MIN_REPEAT, Math.ceil(pages.length * REPEAT_RATIO))
  return pages.map((page) => {
    const blocks = page.blocks.map((block) => {
      const top = block.bbox[1] >= page.height * (1 - BAND)
      const bottom = block.bbox[3] <= page.height * BAND
      if (!top && !bottom) return block
      const text = block.text.trim()
      const repeated = (counts.get(norm(block.text)) ?? 0) >= threshold
      if (bottom && PAGE_NUMBER.test(text)) return { ...block, type: 'footer' as const }
      if (!repeated && !(top || bottom)) return block
      if (repeated) return { ...block, type: top ? ('header' as const) : ('footer' as const) }
      return block
    })
    return { ...page, blocks }
  })
}

function inBand(bbox: [number, number, number, number], height: number): boolean {
  return bbox[1] >= height * (1 - BAND) || bbox[3] <= height * BAND
}
