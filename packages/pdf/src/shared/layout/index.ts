// ─── 一页文本 → 结构化版面 ─────────────────────────────────────────
//
// 行/段的几何聚类直接用 GenOffice 的 groupPageBlocks（vendor 索引），
// 这里只加 PDF 契约需要的分类：标题层级、列表、表格、页眉页脚、栏数。
// 输出 bbox 与 viewer 的几何空间一致，locator 可带 `@x1,y1,x2,y2`。

import type { PageEntry } from '../vendor'
import { groupPageBlocks } from '../vendor'
import type { PageRule } from '../rule-geom'
import type { Block, PageLayout, Rect, RawTextItem } from '../text-types'
import { pageEntryOf } from './page-entry'
import { detectTables, overlapsTable } from './tables'
import { decoratePages } from './decorate'

const LIST_MARKER =
  /^(?:[•◦▪▫‣⁃●○■□◆◇►▶➢✓✔]|[(（]?\d{1,2}(?:[.)]\s|[）、]))/

const HEADING_RATIO = 1.15
const MAX_HEADING_LINES = 3
const MAX_HEADING_CHARS = 120

function weightedMedian(pairs: [value: number, weight: number][]): number {
  const usable = pairs.filter(([value, weight]) => value > 0 && weight > 0)
  if (usable.length === 0) return 0
  usable.sort((a, b) => a[0] - b[0])
  const total = usable.reduce((sum, [, weight]) => sum + weight, 0)
  let seen = 0
  for (const [value, weight] of usable) {
    seen += weight
    if (seen >= total / 2) return value
  }
  return usable[usable.length - 1]![0]
}

function headingLevel(size: number, body: number, tiers: readonly number[]): number {
  if (size < body * HEADING_RATIO) return 0
  let level = tiers.length
  for (let i = 0; i < tiers.length; i += 1) {
    if (size >= tiers[i]!) {
      level = i + 1
      break
    }
  }
  return Math.max(1, Math.min(4, level))
}

function columnsOf(blocks: Block[], width: number): number {
  const mid = blocks.filter((block) => block.type !== 'header' && block.type !== 'footer')
  if (mid.length < 4 || !(width > 0)) return 1
  const left = mid.filter((block) => (block.bbox[0] + block.bbox[2]) / 2 < width / 2)
  const right = mid.filter((block) => (block.bbox[0] + block.bbox[2]) / 2 >= width / 2)
  if (left.length < 2 || right.length < 2) return 1
  // 左右两栏在垂直方向有交叠才算双栏；上下排布的单栏页不算
  const leftTop = Math.min(...left.map((b) => b.bbox[1]))
  const leftBottom = Math.max(...left.map((b) => b.bbox[3]))
  const rightTop = Math.min(...right.map((b) => b.bbox[1]))
  const rightBottom = Math.max(...right.map((b) => b.bbox[3]))
  return Math.min(leftBottom, rightBottom) - Math.max(leftTop, rightTop) > 0 ? 2 : 1
}

export function buildPageLayout(
  entry: PageEntry,
  page: number,
  width: number,
  height: number,
  rules?: readonly PageRule[],
): PageLayout {
  const geometryBlocks = groupPageBlocks(entry)
  const tables = detectTables(entry, rules)
  const fontSizes: [number, number][] = []
  for (const block of geometryBlocks) {
    const weight = block.lines.reduce((sum, line) => sum + line.text.length, 0)
    fontSizes.push([block.fontSize, weight])
  }
  const body = weightedMedian(fontSizes)
  const tiers = [...new Set(fontSizes.filter(([size]) => size >= body * HEADING_RATIO).map(([s]) => s))]
    .sort((a, b) => b - a)
    .slice(0, 4)

  const blocks: Block[] = []
  const pendingTables = [...tables].sort((a, b) => b.bbox[3] - a.bbox[3])
  for (const block of geometryBlocks) {
    const bbox = block.rect
    if (overlapsTable(bbox, tables)) continue
    while (pendingTables[0] && pendingTables[0].bbox[3] > bbox[3]) {
      const table = pendingTables.shift()!
      blocks.push({ type: 'table', text: table.text, bbox: table.bbox })
    }
    const text = block.lines.map((line) => line.text).join(' ').trim()
    if (!text) continue
    const level = headingLevel(block.fontSize, body, tiers)
    const type =
      level > 0 && block.lines.length <= MAX_HEADING_LINES && text.length <= MAX_HEADING_CHARS
        ? 'heading'
        : LIST_MARKER.test(block.lines[0]?.text.trim() ?? '')
          ? 'list'
          : 'para'
    blocks.push({
      type,
      text,
      bbox,
      ...(type === 'heading' ? { level } : {}),
      lines: block.lines.map((line) => ({ text: line.text, bbox: line.rect })),
    })
  }

  for (const table of pendingTables) {
    blocks.push({ type: 'table', text: table.text, bbox: table.bbox })
  }
  // 无文本层：给一个 figure 块，让 agent 知道「这页要 OCR」
  if (blocks.length === 0) {
    blocks.push({
      type: 'figure',
      text: '',
      bbox: [0, 0, width, height] as Rect,
    })
  }

  const warnings: string[] = []
  if (tables.length === 0 && geometryBlocks.length > 0) {
    const dense = geometryBlocks.filter((block) => block.lines.length >= 3).length
    if (dense >= 3) warnings.push('table-unreliable')
  }

  return {
    page,
    width,
    height,
    columns: columnsOf(blocks, width),
    blocks,
    source: 'text-layer',
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

/** 一页的原始 TextItem → 结构化版面（engine / 测试共用）。 */
export function layoutOfItems(
  items: readonly RawTextItem[],
  page: number,
  width: number,
  height: number,
): PageLayout {
  return buildPageLayout(pageEntryOf(items), page, width, height)
}

/** 整份文档：先逐页重建，再做跨页页眉页脚装饰。 */
export function buildDocumentLayout(pages: PageLayout[]): PageLayout[] {
  return decoratePages(pages)
}
