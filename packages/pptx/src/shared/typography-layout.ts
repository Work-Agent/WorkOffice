// ─── 文本几何检查（P0-A2）：基于实际渲染文字区域，而非容器矩形 ──────────
//
// 输入是 pptx-render 的 RenderSlide（buildRenderSlide 已按真实字体度量做
// 换行/行高/对齐，GlyphRun 带相对文本框的 x/widthPx/baselineY）：
//   1. title_orphan（blocking）：大字号标题/数值换行后末行只剩 1 个 CJK 字
//      或 1 个不可拆单位（万元/人/%/年…）；
//   2. text_collision（blocking）：两个元素的**实际字形墨迹区域**相交
//      （容器矩形相交不算；基于 baseline/ascent/descent 估算实际文字 bbox）。
// 格式规范化（typography_format）由页面前置 check/create/apply 负责，不在渲染层
// 对行片段重复检查（渲染行会拆字并吞空格，避免误报）。
// 多行行距/视觉留白等观察项留给后续校准，不在首版冒充 blocking。

import type { RenderSlide } from '@genoffice/pptx-render'
import { normalizeTypography } from './typography'

export type TypographyLayoutCode = 'title_orphan' | 'text_collision' | 'typography_format'

export interface TypographyLayoutFinding {
  code: TypographyLayoutCode
  level: 'blocking'
  el: string
  els?: string[]
  message: string
  box: { x: number; y: number; w: number; h: number }
}

interface Box {
  x: number
  y: number
  w: number
  h: number
}

interface TextNodeInfo {
  id: string
  lines: Array<{ box: Box; text: string }>
  maxFontPx: number
}

const UNIT_ONLY_RE =
  /^(?:万元|亿元|万单|千元|百万元|百万|千万|万|亿|元|人|名|位|个|家|店|单|笔|件|台|套|张|条|项|份|页|次|天|小时|分钟|秒|周|月|年|季度|%|％)$/
const CJK_SINGLE_RE = /^[\u4e00-\u9fff]$/
const TITLE_MIN_FONT_PX = 28

function collectTextNodes(slide: RenderSlide): TextNodeInfo[] {
  const out: TextNodeInfo[] = []
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return
    const value = node as Record<string, unknown>
    if (value['type'] === 'group' && Array.isArray(value['children'])) {
      for (const child of value['children']) visit(child)
      return
    }
    if (value['type'] !== 'shape' && value['type'] !== 'text') return
    const text = value['text']
    if (!text || typeof text !== 'object') return
    const layout = text as {
      lines?: Array<{
        top?: number
        height?: number
        runs?: Array<{
          text?: string
          x?: number
          baselineY?: number
          widthPx?: number
          fontSizePx?: number
        }>
      }>
    }
    if (!Array.isArray(layout.lines)) return
    const boxRaw = value['box'] as { x?: unknown; y?: unknown; w?: unknown; h?: unknown } | undefined
    const boxX = Number(boxRaw?.x)
    const boxY = Number(boxRaw?.y)
    if (!Number.isFinite(boxX) || !Number.isFinite(boxY)) return
    const lines: Array<{ box: Box; text: string }> = []
    let maxFontPx = 0
    for (const line of layout.lines) {
      const runs = (line.runs ?? []).filter(
        (run) => typeof run.text === 'string' && run.text.trim().length > 0,
      )
      if (runs.length === 0) continue
      let minX = Number.POSITIVE_INFINITY
      let maxX = Number.NEGATIVE_INFINITY
      let minY = Number.POSITIVE_INFINITY
      let maxY = Number.NEGATIVE_INFINITY
      let lineText = ''
      let lineFont = 0
      for (const run of runs) {
        const x = Number(run.x ?? 0)
        const width = Number(run.widthPx ?? 0)
        const fontPx = Number(run.fontSizePx ?? 0)
        const baseline = Number(run.baselineY ?? NaN)
        if (Number.isFinite(x)) minX = Math.min(minX, x)
        if (Number.isFinite(x) && Number.isFinite(width)) maxX = Math.max(maxX, x + width)
        if (Number.isFinite(baseline) && fontPx > 0) {
          // 实际字形墨迹区域（而非行框）：ascent ≈ 0.8em, descent ≈ 0.2em
          minY = Math.min(minY, baseline - fontPx * 0.8)
          maxY = Math.max(maxY, baseline + fontPx * 0.2)
        }
        lineText += run.text ?? ''
        lineFont = Math.max(lineFont, fontPx)
      }
      if (!Number.isFinite(minX) || !Number.isFinite(maxX) || maxX <= minX) continue
      let top = minY
      let height = maxY - minY
      if (!Number.isFinite(top) || !Number.isFinite(height) || height <= 0) {
        top = Number(line.top ?? 0)
        height = Math.max(1, Number(line.height ?? lineFont * 1.2))
      }
      maxFontPx = Math.max(maxFontPx, lineFont)
      lines.push({
        box: { x: boxX + minX, y: boxY + top, w: maxX - minX, h: height },
        text: lineText.trim(),
      })
    }
    if (lines.length === 0) return
    const id = String(
      (value['durableId'] as string | undefined) ??
        (value['sourceId'] as string | undefined) ??
        (value['id'] as string | undefined) ??
        'el',
    )
    out.push({ id, lines, maxFontPx })
  }
  for (const node of slide.nodes) visit(node)
  return out
}

function overlap(a: Box, b: Box): { w: number; h: number; area: number } {
  const left = Math.max(a.x, b.x)
  const top = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.w, b.x + b.w)
  const bottom = Math.min(a.y + a.h, b.y + b.h)
  if (right <= left || bottom <= top) return { w: 0, h: 0, area: 0 }
  const w = right - left
  const h = bottom - top
  return { w, h, area: w * h }
}

/**
 * 实际文字区域级检查（blocking）：
 * 只依赖渲染树的真实文字行/字符宽度，不使用容器矩形相交。
 */
export function typographyLayoutFindings(
  slide: RenderSlide,
  idOf: (id: string) => string = (id) => id,
): TypographyLayoutFinding[] {
  const findings: TypographyLayoutFinding[] = []
  const nodes = collectTextNodes(slide)

  // 2) 标题孤字/孤立单位（大字号、多行、末行只剩单字或单位）
  for (const node of nodes) {
    if (node.maxFontPx < TITLE_MIN_FONT_PX || node.lines.length < 2) continue
    const last = node.lines[node.lines.length - 1]!
    const trimmed = last.text.replace(/^[•·\-–—\s]+/, '').trim()
    if (!trimmed) continue
    const chars = [...trimmed]
    const orphan =
      (chars.length === 1 && CJK_SINGLE_RE.test(trimmed)) || UNIT_ONLY_RE.test(trimmed)
    if (orphan) {
      findings.push({
        code: 'title_orphan',
        level: 'blocking',
        el: idOf(node.id),
        message: `标题孤字/孤立单位：换行后最后一行只剩「${trimmed}」（${node.lines.length} 行）`,
        box: last.box,
      })
    }
  }

  // 3) 实际文字区域碰撞（不同元素的实际文字行 bbox 有正面积相交）
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      const a = nodes[i]!
      const b = nodes[j]!
      let best: { w: number; h: number; area: number; box: Box } | null = null
      for (const la of a.lines) {
        for (const lb of b.lines) {
          const hit = overlap(la.box, lb.box)
          if (
            hit.w > 1 &&
            hit.h > 1 &&
            hit.area > 4 &&
            (!best || hit.area > best.area)
          ) {
            best = {
              ...hit,
              box: {
                x: Math.max(la.box.x, lb.box.x),
                y: Math.max(la.box.y, lb.box.y),
                w: hit.w,
                h: hit.h,
              },
            }
          }
        }
      }
      if (best) {
        findings.push({
          code: 'text_collision',
          level: 'blocking',
          el: idOf(a.id),
          els: [idOf(b.id)],
          message: `文字碰撞：${idOf(a.id)} 与 ${idOf(b.id)} 实际文字区域重叠 ${Math.round(best.w)}×${Math.round(best.h)}px（不是容器相交）`,
          box: best.box,
        })
      }
    }
  }
  return findings
}


/** 对已保存/正在编辑的 Slide elements 做排版格式检查（UI 直接编辑无法在 apply 拦截时的兜底）。 */
export function typographySourceFindings(
  elements: readonly unknown[],
  idOf: (id: string) => string = (id) => id,
): TypographyLayoutFinding[] {
  const findings: TypographyLayoutFinding[] = []
  const visit = (el: unknown): void => {
    if (!el || typeof el !== 'object') return
    const value = el as Record<string, unknown>
    if (value['type'] === 'group' && Array.isArray(value['children'])) {
      for (const child of value['children']) visit(child)
      return
    }
    const text = value['text']
    if (!text || typeof text !== 'object') return
    const paragraphs = (text as { paragraphs?: unknown }).paragraphs
    if (!Array.isArray(paragraphs)) return
    const changes: Array<{ before: string; after: string }> = []
    for (const paragraph of paragraphs) {
      if (!paragraph || typeof paragraph !== 'object') continue
      const runs = (paragraph as { runs?: unknown }).runs
      if (!Array.isArray(runs)) continue
      for (const run of runs) {
        if (!run || typeof run !== 'object') continue
        const raw = (run as { text?: unknown }).text
        if (typeof raw !== 'string' || !raw) continue
        const after = normalizeTypography(raw)
        if (after !== raw) changes.push({ before: raw, after })
      }
    }
    if (changes.length === 0) return
    const offset = value['offset'] as { x?: number; y?: number; cx?: number; cy?: number } | undefined
    const px = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) / 9525 : 0)
    const elId = String(value['id'] ?? 'el')
    findings.push({
      code: 'typography_format',
      level: 'blocking',
      el: idOf(elId),
      message: `文本排版未规范化：${changes[0]!.before} → ${changes[0]!.after}${
        changes.length > 1 ? `（共 ${changes.length} 处）` : ''
      }`,
      box: {
        x: px(offset?.x),
        y: px(offset?.y),
        w: px(offset?.cx),
        h: px(offset?.cy),
      },
    })
  }
  for (const el of elements) visit(el)
  return findings
}
