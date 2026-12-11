// ─── 结构 lint + 对比度：不替代视觉评审，但先挡住“明显不适合交付”的页面 ─
//
// 每条 finding 带 severity：
//   blocking（不可交付，必须改）：对比度不足、空文本、文字量超限；
//   advisory（建议，不触发重写）：段落偏多、字号层级偏多。
//
// 只看低层 spec，不依赖渲染：
//   - 单页文字量 / 段落数 / 字号层级；
//   - 空文本元素；
//   - 文字与背景的对比度（形状填充优先，图片上跳过）。
//
// 阈值故意放宽：目标是抓“明显过载 / 明显看不清”，不是替设计师做审美判断。

import type { SpecElement } from '@genoffice/pipelines/slides/page-spec'

const MAX_CHARS_PER_PAGE = 700
const MAX_PARAGRAPHS_PER_ELEMENT = 8
const MAX_FONT_SIZES = 6

interface TextRun {
  text?: unknown
  sizePt?: unknown
  color?: unknown
}

interface Paragraph {
  runs?: TextRun[]
}

interface TextLike {
  paragraphs?: Paragraph[]
}

interface Box {
  x: number
  y: number
  w: number
  h: number
}

interface RGB {
  r: number
  g: number
  b: number
}

function boxOf(element: SpecElement): Box | null {
  const value = element as unknown as { x?: unknown; y?: unknown; w?: unknown; h?: unknown }
  const x = Number(value.x)
  const y = Number(value.y)
  const w = Number(value.w)
  const h = Number(value.h)
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null
  return { x, y, w, h }
}

function overlapRatio(a: Box, b: Box): number {
  const left = Math.max(a.x, b.x)
  const top = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.w, b.x + b.w)
  const bottom = Math.min(a.y + a.h, b.y + b.h)
  if (right <= left || bottom <= top) return 0
  return ((right - left) * (bottom - top)) / (a.w * a.h)
}

function parseColor(value: unknown): RGB | null {
  if (typeof value !== 'string') return null
  const text = value.trim().replace(/^#/, '')
  if (!/^[0-9a-f]{3}$|^[0-9a-f]{6}$|^[0-9a-f]{8}$/i.test(text)) return null
  // 8 位 alpha 只认完全不透明；半透明文字与背景合成太复杂，跳过。
  if (text.length === 8 && text.slice(6).toLowerCase() !== 'ff') return null
  const hex = text.length === 3 ? text.split('').map((c) => c + c).join('') : text.slice(0, 6)
  return {
    r: parseInt(hex.slice(0, 2), 16),
    g: parseInt(hex.slice(2, 4), 16),
    b: parseInt(hex.slice(4, 6), 16),
  }
}

function luminance({ r, g, b }: RGB): number {
  const channel = (value: number): number => {
    const x = value / 255
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

function contrast(a: RGB, b: RGB): number {
  const l1 = luminance(a)
  const l2 = luminance(b)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function paragraphsOf(element: SpecElement): Paragraph[] {
  const value = element as unknown as TextLike
  return Array.isArray(value.paragraphs) ? value.paragraphs : []
}

/** 返回页级 warning；没有问题时返回空数组。 */
export function rubricFindings(
  elements: readonly SpecElement[],
  pageBackground = '#FFFFFF',
): string[] {
  const findings: string[] = []
  let chars = 0
  const sizes = new Set<number>()
  let emptyText = 0
  const prior: SpecElement[] = []
  const pageBg = parseColor(pageBackground)

  for (const element of elements) {
    const paragraphs = paragraphsOf(element)
    if (paragraphs.length > 0) {
      if (paragraphs.length > MAX_PARAGRAPHS_PER_ELEMENT)
        findings.push(`段落过多（${paragraphs.length} 段，建议 ≤ ${MAX_PARAGRAPHS_PER_ELEMENT}）`)

      let elementHasText = false
      const elementRuns: TextRun[] = []
      for (const paragraph of paragraphs) {
        for (const run of paragraph.runs ?? []) {
          const text = typeof run.text === 'string' ? run.text : ''
          if (text.trim()) {
            elementHasText = true
            chars += [...text].length
          }
          const size = Number(run.sizePt)
          if (Number.isFinite(size) && size > 0) sizes.add(Math.round(size))
          elementRuns.push(run)
        }
      }
      if (!elementHasText) emptyText += 1

      const box = boxOf(element)
      if (box) {
        let background = pageBg
        let imageBehind = false
        for (const previous of prior) {
          const previousBox = boxOf(previous)
          if (!previousBox || overlapRatio(box, previousBox) <= 0.5) continue
          if (previous.type === 'image') imageBehind = true
          if (previous.type === 'shape') {
            const fill = (previous as unknown as { fill?: unknown }).fill
            const color = parseColor(fill)
            if (color) background = color
          }
        }
        if (element.type === 'shape') {
          const fill = (element as unknown as { fill?: unknown }).fill
          const color = parseColor(fill)
          if (color) background = color
        }
        if (!imageBehind && background) {
          const low: string[] = []
          for (const run of elementRuns) {
            const text = typeof run.text === 'string' ? run.text.trim() : ''
            if (!text) continue
            const color = parseColor(run.color) ?? { r: 0, g: 0, b: 0 }
            const sizePt = Number(run.sizePt) || 18
            const ratio = contrast(color, background)
            const threshold = sizePt >= 24 ? 3 : 4.5
            if (ratio < threshold) low.push(`${text.slice(0, 24)}（${ratio.toFixed(1)}:1）`)
          }
          if (low.length > 0)
            findings.push(`对比度不足：${low.slice(0, 3).join('、')}，正文需 ≥ 4.5:1`)
        }
      }
    }
    prior.push(element)
  }

  if (chars > MAX_CHARS_PER_PAGE)
    findings.push(`本页文字 ${chars} 字，超过建议上限 ${MAX_CHARS_PER_PAGE}（拆页或删文案）`)
  if (sizes.size > MAX_FONT_SIZES)
    findings.push(`字号层级 ${sizes.size} 种，超过建议上限 ${MAX_FONT_SIZES}（每页最多 3–4 级）`)
  if (emptyText > 0) findings.push(`有 ${emptyText} 个空文本元素（删除或补内容）`)
  return findings
}

export type FindingSeverity = 'blocking' | 'advisory'

/**
 * Severity of a rubric finding from its message. Kept string-based so the
 * check output format and downstream consumers do not change; the SKILL only
 * lets `blocking` findings trigger an apply round.
 */
export function findingSeverity(message: string): FindingSeverity {
  if (message.startsWith('对比度不足')) return 'blocking'
  if (message.startsWith('有 ') && message.includes('空文本元素')) return 'blocking'
  if (message.startsWith('本页文字')) return 'blocking'
  return 'advisory'
}
