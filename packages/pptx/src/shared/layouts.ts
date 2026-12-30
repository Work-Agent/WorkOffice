// ─── 版式库：内容 + 预设 → 1280×720 的页面元素 ─────────────────────────
//
// 模型只写"这一页是什么版式 + 里面有什么内容"，坐标由这里算。
// 理由和 genoffice 的 layout script 一样：坐标不该经过 LLM token 往返，
// 手算出来的间距一定不齐，版式也就没有层次。
//
// 每个版式都只依赖 StyleSpec 的 token（色/字号/圆角），换预设就换皮。

import type {
  SpecElement,
  SpecImage,
  SpecParagraph,
  SpecShape,
  SpecText,
} from '@genoffice/pipelines/slides/page-spec'
import type { StyleSpec } from './style-spec'
import type { LayoutParams, OrgChartNode, OrgChartParams, RoadmapParams } from './layout-params'
import {
  ROADMAP_CARD_HEIGHT,
  ROADMAP_CARD_TOP,
  ROADMAP_MIN_ITEM_PT,
  ROADMAP_MIN_NAME_PT,
  ROADMAP_MIN_PERIOD_PT,
  roadmapMetrics,
} from './layout-params'
import { readableText } from './color'
import { resolveFont } from './fonts'

export const CANVAS_W = 1280
export const CANVAS_H = 720
/** 左右安全边距 */
const M = 80
const W = CANVAS_W - M * 2
const GAP = 32

export interface DesignItem {
  /** 卡片标题 */
  title?: string
  /** 大数字 / 关键值 */
  value?: string
  /** 说明文字（可多段，用 \n 分） */
  note?: string
  /** 纯符号列表项 */
  bullet?: string
}

export interface DesignPage {
  /** 版式名；给了 layout 就忽略 elements（元素由引擎摆） */
  layout?: string
  type?: string
  title?: string
  /** 眉标：章节号 / 分类 / 日期 */
  kicker?: string
  subtitle?: string
  items?: DesignItem[]
  body?: string | string[]
  /** 来源行，放页面底部 */
  footnote?: string
  /** 图片 URL / 本地路径 / data: URL（版式里有图位时用） */
  image?: string
  imageCaption?: string
  /** 图片网格 / 多图版式：按顺序使用 */
  images?: string[]
  /** 素材检索词：页面级，供 sources 阶段生成候选（不写就不检索） */
  imageQueries?: string[]
  /** Brand Kit：封面/章节/结尾右上角的 logo。 */
  logo?: string
  /** Brand Kit：没有 page.image 时可作为图片位的后备。 */
  productImages?: string[]
  /** chart_with_insight 用原生 PowerPoint 图表（由 create 后处理写入）。 */
  nativeChart?: boolean
  /** 原生图表内部标题（可选；不要与页面标题重复；缺省不写内部标题） */
  chartTitle?: string
  /** data_table 用原生 PowerPoint 表格（由 create 后处理写入）。 */
  nativeTable?: boolean
  /** 页级背景覆盖 */
  background?: string
  /** 页级预设覆盖 */
  style?: string
  /** 版式参数：密度。airy = 更松，dense = 更紧（文字/形状盒按画布中心缩放） */
  density?: 'airy' | 'normal' | 'dense'
  /** 版式参数：明暗。dark = 用同一预设的深色 token 组合 */
  tone?: 'light' | 'dark'
  /** 版式参数：装饰。覆盖预设的 decor（none = 去掉装饰线/块） */
  decor?: 'none' | 'line' | 'block'
  /** 版式参数：标题对齐。center = 居中标题；asymmetric = 标题左移并收窄（刻意的失衡） */
  align?: 'left' | 'center' | 'asymmetric'
  /** 版式参数：单图版式的图位比例（full-bleed = 占满可用列） */
  imageRatio?: '1:1' | '4:3' | '16:9' | 'full-bleed'
  /** 版式参数：图片色调蒙层（#RRGGBB 或 #RRGGBBAA；建议带 alpha，如 #0E1A2B66） */
  imageTint?: string
  /** 图片像素级效果（引擎写入 OOXML）：双色调 / 亮度 / 对比度 */
  imageStyle?: {
    /** [dark, light]：#RRGGBB */
    duotone?: [string, string]
    /** -1..1 */
    brightness?: number
    /** -1..1 */
    contrast?: number
  }
  /** DeckPlan 对账元数据（P0-B）：稳定页面 id 与议程归属；布局不使用 */
  planPageId?: string
  agendaId?: string
  /** 参数化固定版式的语义内容参数（独立对象；schema 见 shared/layout-params.ts） */
  params?: LayoutParams | Record<string, unknown>
  /** 低层直摆（和 layout 二选一） */
  elements?: SpecElement[]
}

// ─── 元素构造小工具 ──────────────────────────────────────────────────

function box(x: number, y: number, w: number, h: number) {
  return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) }
}

function text(
  x: number,
  y: number,
  w: number,
  h: number,
  paragraphs: SpecParagraph[],
  valign?: 'top' | 'middle' | 'bottom',
): SpecText {
  return { type: 'text', ...box(x, y, w, h), paragraphs, ...(valign ? { valign } : {}) }
}

function para(
  content: string,
  o: {
    sizePt: number
    bold?: boolean
    color: string
    font?: string
    align?: 'left' | 'center' | 'right'
    lineSpacingPct?: number
    spaceAfterPt?: number
    bullet?: boolean
  },
): SpecParagraph {
  return {
    runs: [
      {
        text: content,
        sizePt: o.sizePt,
        color: o.color,
        ...(o.bold ? { bold: true } : {}),
        font: resolveFont(content, o.font),
      },
    ],
    ...(o.align ? { align: o.align } : {}),
    ...(o.lineSpacingPct ? { lineSpacingPct: o.lineSpacingPct } : {}),
    ...(o.spaceAfterPt !== undefined ? { spaceAfterPt: o.spaceAfterPt } : {}),
    ...(o.bullet ? { bullet: true } : {}),
  }
}

function rect(
  x: number,
  y: number,
  w: number,
  h: number,
  fill: string,
  o: { radius?: number; stroke?: string; widthPt?: number } = {},
): SpecShape {
  return {
    type: 'shape',
    shape: (o.radius ?? 0) > 0 ? 'roundRect' : 'rect',
    ...box(x, y, w, h),
    fill,
    ...(o.stroke ? { stroke: { color: o.stroke, widthPt: o.widthPt ?? 1 } } : {}),
  }
}

function picture(x: number, y: number, w: number, h: number, url: string, caption?: string): SpecElement[] {
  const out: SpecElement[] = [{ type: 'image', ...box(x, y, w, h), url } as SpecImage]
  if (caption)
    out.push(
      text(x, y + h + 12, w, 28, [para(caption, { sizePt: 12, color: '#8A93A3' })]),
    )
  return out
}

function rule(x: number, y: number, w: number, preset: StyleSpec): SpecElement[] {
  if (preset.decor === 'none') return []
  if (preset.decor === 'block') return [rect(x, y, Math.min(w, 96), 8, preset.palette.accent)]
  return [rect(x, y, Math.min(w, 220), 3, preset.palette.accent)]
}

function bodyParagraphs(page: DesignPage, preset: StyleSpec, color: string): SpecParagraph[] {
  const p = preset.palette
  const lines = Array.isArray(page.body) ? page.body : page.body ? page.body.split('\n') : []
  const out = lines
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, i, all) =>
      para(line, {
        sizePt: preset.scale.body,
        color,
        lineSpacingPct: 130,
        bullet: true,
        ...(i === all.length - 1 ? {} : { spaceAfterPt: Math.round(preset.scale.body * 0.9) }),
      }),
    )
  for (const item of page.items ?? []) {
    if (item.value || item.title) continue
    if (item.note)
      out.push(para(item.note, { sizePt: preset.scale.body, color, lineSpacingPct: 130, bullet: true }))
  }
  return out.length > 0 ? out : [para(' ', { sizePt: preset.scale.body, color: p.inkOnLight })]
}

/** 卡片：底 + 数字 + 标题 + 说明。 */
function card(
  x: number,
  y: number,
  w: number,
  h: number,
  item: DesignItem,
  preset: StyleSpec,
): SpecElement[] {
  const p = preset.palette
  const pad = 28
  const out: SpecElement[] = [
    rect(x, y, w, h, p.card, { radius: preset.radius, stroke: p.border, widthPt: 1 }),
  ]
  let cursor = y + pad
  if (item.value) {
    out.push(
      text(x + pad, cursor, w - pad * 2, Math.round(preset.scale.number * 1.5), [
        para(item.value, {
            sizePt: preset.scale.number,
            bold: true,
            color: readableText(p.accent, p.card, p.inkOnLight),
          }),
      ]),
    )
    cursor += Math.round(preset.scale.number * 1.5) + 8
  }
  if (item.title) {
    out.push(
      text(x + pad, cursor, w - pad * 2, Math.round(preset.scale.h2 * 1.7), [
        para(item.title, { sizePt: preset.scale.h2, bold: true, color: p.inkOnLight }),
      ]),
    )
    cursor += Math.round(preset.scale.h2 * 1.7) + 8
  }
  if (item.note) {
    out.push(
      text(x + pad, cursor, w - pad * 2, Math.max(48, y + h - pad - cursor), [
        para(item.note, { sizePt: preset.scale.caption + 2, color: p.mutedOnLight, lineSpacingPct: 130 }),
      ]),
    )
  }
  return out
}

function numericValue(value?: string): number | null {
  if (!value) return null
  const cleaned = value.replace(/[,，\s]/g, '').replace(/^\+/, '')
  const match = /^-?\d+(?:\.\d+)?/.exec(cleaned)
  if (!match) return null
  const n = Number(match[0])
  return Number.isFinite(n) ? n : null
}

/** 标题区：眉标 + 页标题 + 强调线。 */
function heading(page: DesignPage, preset: StyleSpec, y = 64): SpecElement[] {
  const p = preset.palette
  const out: SpecElement[] = []
  let cursor = y
  if (page.kicker) {
    out.push(text(M, cursor, W, 28, [para(page.kicker.toUpperCase(), { sizePt: preset.scale.caption + 2, bold: true, color: p.accent })]))
    cursor += 34
  }
  if (page.title) {
    out.push(
      text(M, cursor, W, Math.round(preset.scale.h1 * 1.4), [
        para(page.title, { sizePt: preset.scale.h1, bold: true, color: p.inkOnLight, font: preset.font.title }),
      ]),
    )
    cursor += Math.round(preset.scale.h1 * 1.4) + 10
  }
  out.push(...rule(M, cursor, W, preset))
  return out
}

function footnote(page: DesignPage, preset: StyleSpec): SpecElement[] {
  if (!page.footnote) return []
  return [
    text(M, CANVAS_H - 56, W, 28, [
      para(page.footnote, { sizePt: preset.scale.caption, color: preset.palette.mutedOnLight }),
    ]),
  ]
}

// ─── 封面 ────────────────────────────────────────────────────────────

function coverTypographyHero(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  const out: SpecElement[] = []
  if (page.kicker)
    out.push(text(M, 120, W, 30, [para(page.kicker.toUpperCase(), { sizePt: preset.scale.caption + 3, bold: true, color: p.accent })]))
  out.push(
    text(M, 180, W, 260, [
      para(page.title ?? '', {
        sizePt: preset.scale.cover,
        bold: true,
        color: p.ink,
        font: preset.font.title,
        lineSpacingPct: 108,
      }),
    ], 'middle'),
  )
  out.push(...rule(M, 462, W, preset))
  if (page.subtitle)
    out.push(
      text(M, 494, Math.min(W, 900), 80, [
        para(page.subtitle, { sizePt: preset.scale.h2, color: p.muted, lineSpacingPct: 130 }),
      ]),
    )
  out.push(...footnote(page, preset))
  return out
}

function coverDarkMinimal(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  const out: SpecElement[] = [rect(M, 140, 72, 10, p.accent)]
  out.push(
    text(M, 260, Math.min(W, 1000), 240, [
      para(page.title ?? '', {
        sizePt: preset.scale.cover,
        bold: true,
        color: p.ink,
        font: preset.font.title,
        lineSpacingPct: 104,
      }),
    ], 'bottom'),
  )
  if (page.subtitle)
    out.push(text(M, 526, Math.min(W, 900), 40, [para(page.subtitle, { sizePt: preset.scale.h2, color: p.muted })]))
  if (page.kicker)
    out.push(text(M, 580, W, 28, [para(page.kicker, { sizePt: preset.scale.caption + 2, color: p.muted })]))
  return out
}

function coverSplitColor(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  const splitW = Math.round(CANVAS_W * 0.42)
  const out: SpecElement[] = [
    rect(CANVAS_W - splitW, 0, splitW, CANVAS_H, p.accent),
    text(M, 200, CANVAS_W - splitW - M * 1.6, 220, [
      para(page.title ?? '', {
        sizePt: preset.scale.cover - 8,
        bold: true,
        color: p.ink,
        font: preset.font.title,
        lineSpacingPct: 110,
      }),
    ], 'middle'),
  ]
  if (page.subtitle)
    out.push(
      text(M, 452, CANVAS_W - splitW - M * 1.6, 90, [
        para(page.subtitle, { sizePt: preset.scale.h2, color: p.muted, lineSpacingPct: 130 }),
      ]),
    )
  if (page.kicker)
    out.push(text(M, 150, 600, 30, [para(page.kicker.toUpperCase(), { sizePt: preset.scale.caption + 2, bold: true, color: p.accent })]))
  // 色块里放一个反白的关键词，让 40% 的色块有内容
  const key = page.items?.[0]?.value ?? page.items?.[0]?.title
  if (key)
    out.push(
      text(CANVAS_W - splitW + 40, 300, splitW - 80, 140, [
        para(key, { sizePt: preset.scale.number, bold: true, color: p.onAccent, align: 'left' }),
      ], 'middle'),
    )
  return out
}

function coverMagazine(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  const out: SpecElement[] = []
  if (page.kicker)
    out.push(text(M, 90, W, 28, [para(page.kicker.toUpperCase(), { sizePt: preset.scale.caption + 2, bold: true, color: p.accent })]))
  out.push(...rule(M, 132, W, preset))
  out.push(
    text(M, 170, W, 300, [
      para(page.title ?? '', {
        sizePt: preset.scale.cover,
        bold: false,
        color: p.ink,
        font: preset.font.title,
        lineSpacingPct: 112,
      }),
    ], 'middle'),
  )
  if (page.subtitle)
    out.push(
      text(M, 500, Math.min(W, 820), 90, [
        para(page.subtitle, { sizePt: preset.scale.h2, color: p.mutedOnLight, lineSpacingPct: 130 }),
      ]),
    )
  out.push(...footnote(page, preset))
  return out
}

function coverSplitImage(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  const leftW = Math.round(CANVAS_W * 0.52)
  const out: SpecElement[] = []
  if (page.image) out.push(...picture(leftW, 0, CANVAS_W - leftW, CANVAS_H, page.image, page.imageCaption))
  else out.push(rect(leftW, 0, CANVAS_W - leftW, CANVAS_H, p.accent))
  out.push(
    text(M, 200, leftW - M * 1.8, 220, [
      para(page.title ?? '', {
        sizePt: preset.scale.cover - 10,
        bold: true,
        color: p.ink,
        font: preset.font.title,
        lineSpacingPct: 110,
      }),
    ], 'middle'),
  )
  if (page.subtitle)
    out.push(
      text(M, 452, leftW - M * 1.8, 100, [
        para(page.subtitle, { sizePt: preset.scale.h2, color: p.muted, lineSpacingPct: 130 }),
      ]),
    )
  return out
}

function coverFullImageOverlay(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  if (!page.image) return coverTypographyHero(page, preset)
  return [
    ...picture(0, 0, CANVAS_W, CANVAS_H, page.image, page.imageCaption),
    rect(0, 0, CANVAS_W, CANVAS_H, `${p.bg}D9`),
    text(M, 300, Math.min(W, 960), 220, [
      para(page.title ?? '', {
        sizePt: preset.scale.cover,
        bold: true,
        color: p.ink,
        font: preset.font.title,
        lineSpacingPct: 108,
      }),
    ], 'bottom'),
    ...(page.subtitle
      ? [text(M, 540, Math.min(W, 820), 60, [para(page.subtitle, { sizePt: preset.scale.h2, color: p.ink })])]
      : []),
  ]
}

// ─── 内容页 ──────────────────────────────────────────────────────────

function threeColumnCards(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const items = (page.items ?? []).slice(0, 4)
  if (items.length === 0) return heroBigNumber(page, preset)
  const n = items.length
  const w = Math.round((W - GAP * (n - 1)) / n)
  const y = 220
  const h = 300
  const out: SpecElement[] = heading(page, preset)
  items.forEach((item, i) => out.push(...card(M + i * (w + GAP), y, w, h, item, preset)))
  out.push(...footnote(page, preset))
  return out
}

function kpiCardsRow(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const items = (page.items ?? []).slice(0, 4)
  if (items.length === 0) return heroBigNumber(page, preset)
  const n = items.length
  const w = Math.round((W - GAP * (n - 1)) / n)
  const out: SpecElement[] = heading(page, preset)
  const y = 236
  const h = 204
  const valueH = Math.round(preset.scale.number * 1.5)
  items.forEach((item, i) => {
    const x = M + i * (w + GAP)
    const p = preset.palette
    out.push(rect(x, y, w, h, p.card, { radius: preset.radius, stroke: p.border, widthPt: 1 }))
    out.push(
      text(x + 24, y + 24, w - 48, valueH, [
        para(item.value ?? item.title ?? '', {
          sizePt: preset.scale.number,
          bold: true,
          color: readableText(p.accent, p.card, p.inkOnLight),
        }),
      ]),
    )
    out.push(
      text(x + 24, y + 24 + valueH + 4, w - 48, 34, [
        para(item.title ?? '', { sizePt: preset.scale.h2 - 2, color: p.inkOnLight, bold: true }),
      ]),
    )
    if (item.note)
      out.push(
        text(x + 24, y + h - 38, w - 48, 26, [
          para(item.note, { sizePt: preset.scale.caption, color: p.mutedOnLight }),
        ]),
      )
  })
  if (page.body) {
    out.push(
      text(M, 470, W, 140, bodyParagraphs(page, preset, preset.palette.inkOnLight)),
    )
  }
  out.push(...footnote(page, preset))
  return out
}

function heroBigNumber(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  const items = page.items ?? []
  const head = items[0]
  const rest = items.slice(1)
  const out: SpecElement[] = heading(page, preset)
  const bigY = 250
  out.push(
    text(M, bigY, 620, 190, [
      para(head?.value ?? head?.title ?? '', {
        sizePt: Math.max(preset.scale.number, 72),
        bold: true,
        color: readableText(p.accent, p.bgContent, p.inkOnLight),
        font: preset.font.title,
      }),
    ], 'middle'),
  )
  if (head?.title)
    out.push(text(M, bigY + 190, 620, 70, [para(head.title, { sizePt: preset.scale.h2 + 2, color: p.inkOnLight })]))
  if (head?.note)
    out.push(text(M, bigY + 260, 620, 90, [para(head.note, { sizePt: preset.scale.body - 2, color: p.mutedOnLight, lineSpacingPct: 130 })]))
  const list = page.body ?? rest.map((i) => i.note ?? i.title ?? '').filter(Boolean)
  const listPage: DesignPage = { body: list, items: rest.filter((i) => i.bullet) }
  if (list.length > 0 || listPage.items?.length)
    out.push(
      text(760, bigY - 10, CANVAS_W - M - 760, 340, bodyParagraphs(listPage, preset, p.inkOnLight)),
    )
  out.push(...footnote(page, preset))
  return out
}

function twoColumnComparison(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  const items = (page.items ?? []).slice(0, 2)
  const out: SpecElement[] = heading(page, preset)
  const w = Math.round((W - GAP) / 2)
  const y = 210
  const h = 340
  items.forEach((item, i) => {
    const x = M + i * (w + GAP)
    const fill = i === 0 ? p.card : p.accentSoft
    const border = i === 0 ? p.border : p.accentSoft
    out.push(rect(x, y, w, h, fill, { radius: preset.radius, stroke: border, widthPt: 1 }))
    // 关键值做成右上角徽标：卡片下半部分整块留给论据。
    // 旧版式修复：徽标宽度不再固定 150（大字号预设下「2 小时」会末行孤字）；
    // 按文本估算宽度在 150–280 之间自适应，超宽时仅对徽标值降字号（不缩正文、
    // 不删文案、不影响无 value 的旧基线页面）。
    const baseValuePt = Math.max(12, preset.scale.number - 8)
    const valueUnits = item.value
      ? [...item.value].reduce((sum, ch) => {
          if (/\s/.test(ch)) return sum + 0.35
          if (/[\u2e80-\u9fff\uff00-\uffef]/.test(ch)) return sum + 1
          return sum + 0.55
        }, 0)
      : 0
    const maxBadgeW = Math.max(150, Math.min(280, w - 64 - 200))
    const valuePt =
      item.value && valueUnits > 0
        ? Math.min(baseValuePt, Math.max(14, Math.floor((maxBadgeW * 72) / (96 * valueUnits))))
        : baseValuePt
    const badgeW = item.value
      ? Math.max(
          150,
          Math.min(maxBadgeW, Math.ceil(valueUnits * valuePt * (96 / 72)) + 8),
        )
      : 0
    out.push(
      text(x + 32, y + 24, w - 64 - badgeW, 44, [
        para(item.title ?? '', { sizePt: preset.scale.h2 + 2, bold: true, color: p.inkOnLight }),
      ]),
    )
    if (item.value)
      out.push(
        text(x + w - 32 - badgeW, y + 12, badgeW, 64, [
          para(item.value, {
            sizePt: valuePt,
            bold: true,
            color: readableText(p.accent, i === 0 ? p.card : p.accentSoft, p.inkOnLight),
            align: 'right',
          }),
        ], 'middle'),
      )
    const lines = (item.note ?? '').split('\n').filter((l) => l.trim())
    if (lines.length > 0)
      out.push(
        text(
          x + 32,
          y + 92,
          w - 64,
          h - 92 - 24,
          lines.map((line, k) =>
            para(line, {
              sizePt: preset.scale.body - 1,
              color: p.mutedOnLight,
              bullet: true,
              lineSpacingPct: 135,
              ...(k === lines.length - 1 ? {} : { spaceAfterPt: 10 }),
            }),
          ),
        ),
      )
  })
  out.push(...footnote(page, preset))
  return out
}

/** 数据页：柱状图 + 右侧洞察。没有可解析的数值时退回 KPI 卡片。 */
function chartWithInsight(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  const items = (page.items ?? []).slice(0, 4)
  const values = items.map((item) => numericValue(item.value ?? item.title))
  if (items.length < 2 || values.some((value) => value === null))
    return kpiCardsRow(page, preset)

  const numbers = values as number[]
  const max = Math.max(...numbers, 1)
  const out: SpecElement[] = heading(page, preset)
  const insight =
    page.body ??
    items
      .map((item) => item.note ?? item.title)
      .filter((line): line is string => Boolean(line))
  if (page.nativeChart) {
    if (insight.length > 0)
      out.push(text(740, 220, 460, 340, bodyParagraphs({ body: insight }, preset, p.inkOnLight)))
    out.push(...footnote(page, preset))
    return out
  }
  if (numbers.some((value) => value < 0)) return kpiCardsRow(page, preset)
  const baseline = 500
  const plotW = 620
  const plotH = 220
  const n = items.length
  const barW = Math.round((plotW - GAP * (n - 1)) / n)
  // 图表系列色：StyleSpec.chart.series 按顺序确定性循环；缺失时维持旧的单 accent 行为。
  const seriesColors = preset.chart?.series ?? []
  const barColor = (index: number): string =>
    seriesColors.length > 0 ? seriesColors[index % seriesColors.length]! : p.accent

  out.push(rect(M, baseline, plotW, 2, p.border))
  items.forEach((item, i) => {
    const x = M + i * (barW + GAP)
    const height = Math.max(8, Math.round((numbers[i]! / max) * plotH))
    const color = barColor(i)
    out.push(rect(x, baseline - height, barW, height, color, { radius: Math.min(preset.radius, 8) }))
    out.push(
      text(x, baseline - height - 34, barW, 28, [
        para(item.value ?? String(numbers[i]), {
          sizePt: preset.scale.caption + 4,
          bold: true,
          color: readableText(color, p.bgContent, p.inkOnLight, 4.5),
          align: 'center',
        }),
      ]),
    )
    if (item.title)
      out.push(
        text(x, baseline + 12, barW, 32, [
          para(item.title, {
            sizePt: preset.scale.h2 - 4,
            bold: true,
            color: p.inkOnLight,
            align: 'center',
          }),
        ]),
      )
    if (item.note)
      out.push(
        text(x, baseline + 46, barW, 80, [
          para(item.note, {
            sizePt: preset.scale.caption,
            color: p.mutedOnLight,
            align: 'center',
            lineSpacingPct: 130,
          }),
        ]),
      )
  })

  if (insight.length > 0)
    out.push(text(740, 220, 460, 340, bodyParagraphs({ body: insight }, preset, p.inkOnLight)))
  out.push(...footnote(page, preset))
  return out
}

/** 章节页：大号章节号 + 标题 + 副标题。 */
function sectionDivider(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  const out: SpecElement[] = [rect(M, 120, 72, 10, p.accent)]
  const number = page.items?.[0]?.value
  if (number)
    out.push(
      text(M, 160, W, Math.round(preset.scale.cover * 1.5), [
        para(number, {
          sizePt: preset.scale.cover + 20,
          bold: true,
          color: p.accent,
          font: preset.font.title,
        }),
      ]),
    )
  out.push(
    text(M, 360, Math.min(W, 980), 160, [
      para(page.title ?? '', {
        sizePt: preset.scale.cover - 8,
        bold: true,
        color: p.ink,
        font: preset.font.title,
        lineSpacingPct: 108,
      }),
    ], 'bottom'),
  )
  if (page.subtitle)
    out.push(
      text(M, 550, Math.min(W, 900), 60, [
        para(page.subtitle, { sizePt: preset.scale.h2, color: p.muted }),
      ]),
    )
  if (page.kicker)
    out.push(
      text(M, 620, W, 28, [
        para(page.kicker.toUpperCase(), { sizePt: preset.scale.caption + 2, color: p.muted }),
      ]),
    )
  return out
}

/** 议程：编号 + 条目标题 + 说明。 */
function agenda(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  const items = (page.items ?? []).slice(0, 6)
  if (items.length === 0) return titleAndBullets(page, preset)
  const out: SpecElement[] = heading(page, preset)
  const top = 210
  const rowH = 62
  items.forEach((item, i) => {
    const y = top + i * rowH
    out.push(
      text(M, y, 70, 44, [
        para(String(i + 1).padStart(2, '0'), {
          sizePt: preset.scale.h2,
          bold: true,
          color: readableText(p.accent, p.bgContent, p.inkOnLight, 4.5),
        }),
      ], 'middle'),
    )
    out.push(
      text(M + 82, y, W - 82, 44, [
        para(item.title ?? '', {
          sizePt: preset.scale.h2,
          bold: true,
          color: p.inkOnLight,
        }),
      ], 'middle'),
    )
    if (item.note)
      out.push(
        text(M + 460, y, W - 460, 44, [
          para(item.note, { sizePt: preset.scale.body - 2, color: p.mutedOnLight }),
        ], 'middle'),
      )
    if (i < items.length - 1) out.push(rect(M, y + rowH - 1, W, 1, p.border))
  })
  out.push(...footnote(page, preset))
  return out
}

/** 引用页：大引号 + 引文 + 出处。 */
function quote(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  if (!page.title) return titleAndBullets(page, preset)
  const out: SpecElement[] = [
    text(M, 80, 120, 120, [
      para('“', {
        sizePt: 110,
        bold: true,
        color: readableText(p.accent, p.bgContent, p.mutedOnLight),
        font: preset.font.title,
      }),
    ]),
  ]
  out.push(
    text(M, 190, Math.min(W, 1020), 300, [
      para(page.title, {
        sizePt: preset.scale.cover - 12,
        bold: false,
        color: p.inkOnLight,
        font: preset.font.title,
        lineSpacingPct: 118,
      }),
    ], 'middle'),
  )
  if (page.subtitle)
    out.push(
      text(M, 520, Math.min(W, 900), 50, [
        para(page.subtitle, { sizePt: preset.scale.h2, color: p.mutedOnLight }),
      ]),
    )
  out.push(...footnote(page, preset))
  return out
}

/** 图片网格：2–4 张图 + 图注；没有图时退回卡片网格。 */
function imageGrid(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const source = page.images?.length ? page.images : page.productImages ?? []
  const images = source.filter(Boolean).slice(0, 4)
  if (images.length === 0) return twoByTwoGrid(page, preset)
  const out: SpecElement[] = heading(page, preset)
  const n = images.length
  const cols = n === 4 ? 2 : n
  const rows = Math.ceil(n / cols)
  const gap = 24
  const cellW = Math.round((W - gap * (cols - 1)) / cols)
  const cellH = Math.round((400 - gap * (rows - 1)) / rows)
  images.forEach((url, i) => {
    const x = M + (i % cols) * (cellW + gap)
    const y = 220 + Math.floor(i / cols) * (cellH + gap)
    const caption = page.items?.[i]?.title
    out.push(...picture(x, y, cellW, cellH, url, caption))
  })
  out.push(...footnote(page, preset))
  return out
}

/** 团队页：首字母 / 头像位 + 姓名 + 角色。 */
function teamGrid(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  const items = (page.items ?? []).slice(0, 4)
  if (items.length === 0) return threeColumnCards(page, preset)
  const out: SpecElement[] = heading(page, preset)
  const n = items.length
  const cols = n === 4 ? 2 : n
  const rows = Math.ceil(n / cols)
  const gap = 24
  const cellW = Math.round((W - gap * (cols - 1)) / cols)
  const cellH = Math.round((380 - gap * (rows - 1)) / rows)
  items.forEach((item, i) => {
    const x = M + (i % cols) * (cellW + gap)
    const y = 220 + Math.floor(i / cols) * (cellH + gap)
    out.push(rect(x, y, cellW, cellH, p.card, { radius: preset.radius, stroke: p.border, widthPt: 1 }))
    const initial = (item.value ?? item.title ?? '?').trim().slice(0, 1)
    out.push(rect(x + 28, y + 28, 64, 64, p.accentSoft, { radius: 32 }))
    out.push(
      text(x + 28, y + 28, 64, 64, [
        para(initial, {
          sizePt: preset.scale.h2,
          bold: true,
          color: readableText(p.accent, p.accentSoft, p.inkOnLight, 4.5),
          align: 'center',
        }),
      ], 'middle'),
    )
    out.push(
      text(x + 108, y + 34, cellW - 132, 36, [
        para(item.title ?? '', { sizePt: preset.scale.h2 - 2, bold: true, color: p.inkOnLight }),
      ]),
    )
    if (item.note)
      out.push(
        text(x + 108, y + 72, cellW - 132, 40, [
          para(item.note, { sizePt: preset.scale.body - 2, color: p.mutedOnLight }),
        ]),
      )
    if (item.value && item.value !== initial)
      out.push(
        text(x + 28, y + cellH - 56, cellW - 56, 32, [
          para(item.value, { sizePt: preset.scale.caption, color: p.mutedOnLight }),
        ]),
      )
  })
  out.push(...footnote(page, preset))
  return out
}

/** 数据表：三列表格（项目 / 数值 / 说明），用形状 + 文本摆，不依赖原生 table。 */
function dataTable(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  const rows = (page.items ?? []).slice(0, 8)
  if (rows.length === 0) return kpiCardsRow(page, preset)
  const body = Array.isArray(page.body) ? page.body : page.body ? [page.body] : []
  const headers = [body[0] ?? '项目', body[1] ?? '数值', body[2] ?? '说明']
  const out: SpecElement[] = heading(page, preset)
  if (page.nativeTable) {
    out.push(...footnote(page, preset))
    return out
  }
  const top = 220
  const headerH = 44
  const rowH = 48
  const tableH = headerH + rowH * rows.length
  const col1 = Math.round(W * 0.42)
  const col2 = Math.round(W * 0.22)
  const col3 = W - col1 - col2
  const xs = [M, M + col1, M + col1 + col2]
  const ws = [col1, col2, col3]
  const pad = 20

  out.push(rect(M, top, W, headerH, p.accentSoft, { radius: Math.min(preset.radius, 6) }))
  headers.forEach((header, i) => {
    out.push(text(xs[i]! + pad, top, ws[i]! - pad * 2, headerH, [
      para(header, { sizePt: preset.scale.body - 2, bold: true, color: p.inkOnLight }),
    ], 'middle'))
  })
  rows.forEach((row, r) => {
    const y = top + headerH + r * rowH
    const rowBg = r % 2 === 0 ? p.card : p.bgContent
    out.push(rect(M, y, W, rowH, rowBg))
    out.push(rect(M, y + rowH - 1, W, 1, p.border))
    const cells = [row.title ?? '', row.value ?? '', row.note ?? '']
    cells.forEach((cell, i) => {
      if (!cell) return
      out.push(text(xs[i]! + pad, y, ws[i]! - pad * 2, rowH, [
        para(cell, {
          sizePt: i === 2 ? preset.scale.caption + 1 : preset.scale.body - 1,
          bold: i === 1,
          color: i === 1 ? readableText(p.accent, rowBg, p.inkOnLight, 4.5) : i === 2 ? p.mutedOnLight : p.inkOnLight,
        }),
      ], 'middle'))
    })
  })
  out.push(rect(M, top + tableH, W, 2, p.inkOnLight))
  out.push(...footnote(page, preset))
  return out
}

/** 对比页：左右两块 + 中间箭头。 */
function beforeAfter(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const items = (page.items ?? []).slice(0, 2)
  if (items.length < 2) return twoColumnComparison(page, preset)
  const p = preset.palette
  const out: SpecElement[] = heading(page, preset)
  const gap = 56
  const w = Math.round((W - gap) / 2)
  const y = 220
  const h = 320
  items.forEach((item, i) => {
    const x = i === 0 ? M : M + w + gap
    const fill = i === 0 ? p.card : p.accentSoft
    out.push(rect(x, y, w, h, fill, { radius: preset.radius, stroke: p.border, widthPt: 1 }))
    out.push(
      text(x + 28, y + 24, w - 56, 40, [
        para(item.title ?? '', { sizePt: preset.scale.h2, bold: true, color: p.inkOnLight }),
      ]),
    )
    // 旧版式修复：value 盒高随 number 字号估算行高（≥70，60pt→96px），note 下移 10px；
    // 44pt 等小数字保持原位置（旧视觉不变），不删内容/不缩字号。
    const valueH = Math.max(70, Math.round(preset.scale.number * (96 / 72) * 1.2))
    let noteY = y + 158
    if (item.value) {
      out.push(
        text(x + 28, y + 78, w - 56, valueH, [
          para(item.value, {
            sizePt: preset.scale.number,
            bold: true,
            color: readableText(p.accent, fill, p.inkOnLight),
          }),
        ]),
      )
      noteY = y + 78 + valueH + 10
    }
    if (item.note)
      out.push(
        text(x + 28, noteY, w - 56, Math.max(48, y + h - 24 - noteY), [
          para(item.note, { sizePt: preset.scale.body - 1, color: p.mutedOnLight, lineSpacingPct: 135 }),
        ]),
      )
  })
  out.push(rect(M + w + 14, y + h / 2 - 18, 28, 36, p.accent, { radius: 6 }))
  out.push(...footnote(page, preset))
  return out
}

function twoByTwoGrid(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const items = (page.items ?? []).slice(0, 4)
  const out: SpecElement[] = heading(page, preset)
  const w = Math.round((W - GAP) / 2)
  const h = 190
  items.forEach((item, i) => {
    const x = M + (i % 2) * (w + GAP)
    const y = 200 + Math.floor(i / 2) * (h + 24)
    out.push(...card(x, y, w, h, item, preset))
  })
  out.push(...footnote(page, preset))
  return out
}

function timelineHorizontal(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  const items = (page.items ?? []).slice(0, 5)
  const out: SpecElement[] = heading(page, preset)
  const y = 330
  const n = Math.max(items.length, 1)
  // 首末节点的文字左右各占 110px：行程区要内缩，否则最后一列会被画布裁掉。
  const half = 110
  const usable = W - half * 2
  out.push(rect(M + half, y, usable, 2, p.border))
  const step = n === 1 ? 0 : usable / (n - 1)
  items.forEach((item, i) => {
    const cx = Math.round(M + half + i * step)
    out.push(rect(cx - 9, y - 8, 18, 18, p.accent, { radius: 9 }))
    if (item.value)
      out.push(
        text(cx - 100, y - 78, 200, 56, [
          para(item.value, {
            sizePt: preset.scale.number - 10,
            bold: true,
            color: readableText(p.accent, p.bgContent, p.inkOnLight),
            align: 'center',
          }),
        ]),
      )
    if (item.title)
      out.push(
        text(cx - 110, y + 30, 220, 40, [
          para(item.title, { sizePt: preset.scale.h2 - 2, bold: true, color: p.inkOnLight, align: 'center' }),
        ]),
      )
    if (item.note)
      out.push(
        text(cx - 110, y + 74, 220, 100, [
          para(item.note, { sizePt: preset.scale.caption + 1, color: p.mutedOnLight, align: 'center', lineSpacingPct: 130 }),
        ]),
      )
  })
  if (page.body)
    out.push(text(M, 520, W, 100, bodyParagraphs(page, preset, p.inkOnLight)))
  out.push(...footnote(page, preset))
  return out
}

function titleAndBullets(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  const out: SpecElement[] = heading(page, preset)
  out.push(text(M, 220, Math.min(W, 980), 400, bodyParagraphs(page, preset, p.inkOnLight)))
  out.push(...footnote(page, preset))
  return out
}

function leftTextRightImage(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  const out: SpecElement[] = heading(page, preset)
  // 图位比例：默认 540×420；按页面的 imageRatio 调宽，占满可用列时按 cover 裁切
  const imgH = 420
  const maxW = W - 2 * M - 320
  const ratioW: Record<string, number> = { '1:1': 420, '4:3': 560, '16:9': 746, 'full-bleed': maxW }
  const imgW = Math.min(maxW, ratioW[page.imageRatio ?? ''] ?? 540)
  const textW = W - imgW - GAP
  const y = 210
  if (page.image) out.push(...picture(CANVAS_W - M - imgW, y, imgW, 420, page.image, page.imageCaption))
  if (page.body)
    out.push(text(M, y + 8, textW, 380, bodyParagraphs(page, preset, p.inkOnLight)))
  const item = page.items?.[0]
  if (item?.value)
    out.push(
      text(M, 520, textW, 60, [
        para(item.value, {
          sizePt: preset.scale.number,
          bold: true,
          color: readableText(p.accent, p.bgContent, p.inkOnLight),
        }),
      ]),
    )
  out.push(...footnote(page, preset))
  return out
}

function fullImageTextOverlay(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  if (!page.image) return leftTextRightImage(page, preset)
  const out: SpecElement[] = [...picture(0, 0, CANVAS_W, CANVAS_H, page.image, page.imageCaption)]
  out.push(rect(0, CANVAS_H - 320, CANVAS_W, 320, `${p.bg}E6`))
  out.push(
    text(M, CANVAS_H - 290, Math.min(W, 900), 120, [
      para(page.title ?? '', {
        sizePt: preset.scale.h1 + 6,
        bold: true,
        color: p.ink,
        font: preset.font.title,
        lineSpacingPct: 112,
      }),
    ]),
  )
  if (page.body || page.subtitle)
    out.push(
      text(
        M,
        CANVAS_H - 160,
        Math.min(W, 900),
        90,
        page.body
          ? bodyParagraphs({ body: page.body }, preset, p.ink)
          : [para(page.subtitle ?? '', { sizePt: preset.scale.h2, color: p.muted })],
      ),
    )
  return out
}

// ─── 结尾 ────────────────────────────────────────────────────────────

function closingThankYou(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  const out: SpecElement[] = [
    text(0, 260, CANVAS_W, 160, [
      para(page.title ?? '谢谢', {
        sizePt: preset.scale.cover,
        bold: true,
        color: p.ink,
        font: preset.font.title,
        align: 'center',
      }),
    ], 'middle'),
  ]
  if (page.subtitle)
    out.push(
      text(0, 440, CANVAS_W, 60, [para(page.subtitle, { sizePt: preset.scale.h2, color: p.muted, align: 'center' })]),
    )
  if (page.footnote)
    out.push(text(0, 540, CANVAS_W, 40, [para(page.footnote, { sizePt: preset.scale.caption, color: p.muted, align: 'center' })]))
  return out
}

function closingCta(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const p = preset.palette
  const out: SpecElement[] = []
  if (page.title)
    out.push(
      text(M, 240, Math.min(W, 900), 200, [
        para(page.title, {
          sizePt: preset.scale.cover - 8,
          bold: true,
          color: p.ink,
          font: preset.font.title,
          lineSpacingPct: 110,
        }),
      ], 'middle'),
    )
  if (page.subtitle)
    out.push(text(M, 460, Math.min(W, 820), 80, [para(page.subtitle, { sizePt: preset.scale.h2, color: p.muted, lineSpacingPct: 130 })]))
  const cta = page.items?.[0]?.value ?? page.items?.[0]?.title
  if (cta) {
    const width = Math.max(220, Math.min(420, cta.length * (preset.scale.h2 + 6) + 96))
    out.push(rect(M, 570, width, 64, p.accent, { radius: preset.radius }))
    out.push(
      text(M, 570, width, 64, [
        para(cta, { sizePt: preset.scale.h2, bold: true, color: p.onAccent, align: 'center' }),
      ], 'middle'),
    )
  }
  if (page.footnote)
    out.push(text(M + (cta ? Math.max(220, Math.min(420, cta.length * (preset.scale.h2 + 6) + 96)) + 24 : 0), 570, 520, 64, [
      para(page.footnote, { sizePt: preset.scale.caption, color: p.muted }),
    ], 'middle'))
  return out
}


// ─── 参数化固定版式：org_chart（P3-C1） ──────────────────────────────
//
// 仅消费 page.params 的语义树（name/role/note/children），坐标/列宽/层高/
// 连接线全部由这里计算；输出既有 SpecElement[]（shape/text），走同一条
// parseDeckSpec + buildDeckPptx 渲染管线。校验与错误路径见 shared/layout-params.ts。

interface OrgChartEntry {
  node: OrgChartNode
  depth: number
  parent: OrgChartEntry | null
  children: OrgChartEntry[]
  x: number
  y: number
  w: number
  h: number
}

function orgChartEntries(params: OrgChartParams): OrgChartEntry[][] {
  const levels: OrgChartEntry[][] = []
  const add = (node: OrgChartNode, depth: number, parent: OrgChartEntry | null): OrgChartEntry => {
    const entry: OrgChartEntry = {
      node,
      depth,
      parent,
      children: [],
      x: 0,
      y: 0,
      w: 0,
      h: 0,
    }
    if (!levels[depth - 1]) levels[depth - 1] = []
    levels[depth - 1]!.push(entry)
    for (const child of node.children ?? []) entry.children.push(add(child, depth + 1, entry))
    return entry
  }
  for (const root of params.items) add(root, 1, null)
  return levels
}

function orgChartText(value: string | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function orgChart(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const params = page.params as OrgChartParams | undefined
  const roots = params && Array.isArray(params.items) ? params.items : []
  if (roots.length === 0) return titleAndBullets(page, preset)
  const p = preset.palette
  const levels = orgChartEntries({ items: [roots[0]!] })
  const depth = levels.length

  // 几何（固定画布 1280×720）：标题区之上留给 heading；底部避开 footnote。
  const areaTop = 168
  const areaBottom = 640
  const areaH = areaBottom - areaTop
  const rowGap = depth >= 3 ? 28 : 38
  const rowH =
    depth >= 3
      ? Math.floor((areaH - rowGap * 2) / 3)
      : depth === 2
        ? Math.min(164, Math.floor((areaH - rowGap) / 2))
        : 132
  const totalH = depth * rowH + (depth - 1) * rowGap
  const startY = areaTop + Math.max(0, Math.round((areaH - totalH) / 2))

  for (const [levelIndex, level] of levels.entries()) {
    const n = level.length
    const gap = n <= 3 ? 32 : n <= 5 ? 24 : 12
    const rawW = Math.floor((W - gap * (n - 1)) / n)
    const w = Math.max(76, Math.min(280, rawW))
    const totalW = n * w + gap * (n - 1)
    const startX = M + Math.round((W - totalW) / 2)
    const y = startY + levelIndex * (rowH + rowGap)
    for (const [index, entry] of level.entries()) {
      entry.x = startX + index * (w + gap)
      entry.y = y
      entry.w = w
      entry.h = rowH
    }
  }

  const out: SpecElement[] = heading(page, preset)
  const line = p.border

  // 连接线：父节点底部 → 层间总线 → 每个子节点顶部（细矩形，均为调色板 token）。
  for (const level of levels.slice(0, -1)) {
    for (const parent of level) {
      if (parent.children.length === 0) continue
      const parentCx = Math.round(parent.x + parent.w / 2)
      const parentBottom = parent.y + parent.h
      const childTop = parent.children[0]!.y
      const busY = Math.round((parentBottom + childTop) / 2)
      out.push(rect(parentCx - 1, parentBottom, 2, Math.max(0, busY - parentBottom), line))
      const centers = parent.children.map((child) => Math.round(child.x + child.w / 2))
      const minCx = Math.min(parentCx, ...centers)
      const maxCx = Math.max(parentCx, ...centers)
      if (maxCx > minCx)
        out.push(rect(minCx, busY - 1, maxCx - minCx + 2, 2, line))
      for (const center of centers)
        out.push(rect(center - 1, busY, 2, Math.max(0, childTop - busY), line))
    }
  }

  // 节点卡片：根节点用 accentSoft + accent 描边突出；其余 card + border。
  // 文本盒只放一个 text（name/role/note 多段），避免卡片内多个文本框相叠；
  // 布局窄时按宽度降字号（最低 10pt），不改内容、不截断。
  for (const level of levels) {
    for (const entry of level) {
      const { x, y, w, h } = entry
      const isRoot = entry.depth === 1
      out.push(
        rect(x, y, w, h, isRoot ? p.accentSoft : p.card, {
          radius: preset.radius,
          stroke: isRoot ? p.accent : p.border,
          widthPt: 1,
        }),
      )
      const padX = w >= 140 ? 14 : w >= 100 ? 10 : 8
      const padY = 10
      const nameSize =
        w >= 140
          ? preset.scale.h2
          : w >= 100
            ? Math.max(12, preset.scale.body)
            : Math.max(11, Math.min(14, preset.scale.body - 4))
      const roleSize =
        w >= 140
          ? Math.max(10, preset.scale.body - 2)
          : w >= 100
            ? Math.max(10, preset.scale.body - 3)
            : Math.max(10, preset.scale.caption)
      const noteSize =
        w >= 140
          ? Math.max(10, preset.scale.caption + 1)
          : Math.max(10, preset.scale.caption)
      const name = orgChartText(entry.node.name) ?? ''
      const role = orgChartText(entry.node.role)
      const note = orgChartText(entry.node.note)
      const paragraphs: SpecParagraph[] = [
        para(name, {
          sizePt: nameSize,
          bold: true,
          color: p.inkOnLight,
          font: preset.font.title,
          align: 'center',
          lineSpacingPct: 108,
          ...(role || note ? { spaceAfterPt: 2 } : {}),
        }),
      ]
      if (role)
        paragraphs.push(
          para(role, {
            sizePt: roleSize,
            color: p.mutedOnLight,
            font: preset.font.body,
            align: 'center',
            lineSpacingPct: 110,
            ...(note ? { spaceAfterPt: 2 } : {}),
          }),
        )
      if (note)
        paragraphs.push(
          para(note, {
            sizePt: noteSize,
            color: p.mutedOnLight,
            font: preset.font.body,
            align: 'center',
            lineSpacingPct: 110,
          }),
        )
      out.push(text(x + padX, y + padY, w - padX * 2, h - padY * 2, paragraphs, 'middle'))
    }
  }

  out.push(...footnote(page, preset))
  return out
}


// ─── 参数化固定版式：roadmap（P3-C2） ────────────────────────────────
//
// 仅消费 page.params.phases（name/period/items），阶段列宽/卡片/列头/条目
// 排版全部由这里按阶段数与画布计算；输出既有 SpecElement[]，与 org_chart 走同一
// 条 styles/字体/颜色/渲染/审查管线（不另造通用布局引擎抽象）。

function roadmap(page: DesignPage, preset: StyleSpec): SpecElement[] {
  const params = page.params as RoadmapParams | undefined
  const phases = params && Array.isArray(params.phases) ? params.phases : []
  if (phases.length === 0) return titleAndBullets(page, preset)
  const p = preset.palette
  const out: SpecElement[] = heading(page, preset)
  const n = phases.length
  const top = ROADMAP_CARD_TOP
  const cardH = ROADMAP_CARD_HEIGHT
  const metrics = roadmapMetrics(n)
  const { gap, colWidth: colW, pad, headerHeight: headerH, innerWidth: innerW, itemsHeight: itemsH } = metrics
  const totalW = n * colW + gap * (n - 1)
  const startX = M + Math.round((W - totalW) / 2)
  const ruleY = top + pad + headerH + 4
  const itemsY = ruleY + 16

  // 字号自适应有明确可读性下限（见 layout-params ROADMAP_MIN_*_PT）；
  // 低于下限的内容在 validateRoadmapFit 中直接报错建议拆页，不会无限缩小。
  const nameSize = Math.max(
    ROADMAP_MIN_NAME_PT,
    colW >= 300
      ? Math.max(22, preset.scale.h1 - 4)
      : colW >= 240
        ? Math.max(20, preset.scale.h2 + 2)
        : preset.scale.h2,
  )
  const itemSize = Math.max(
    ROADMAP_MIN_ITEM_PT,
    colW >= 300
      ? preset.scale.body
      : colW >= 240
        ? Math.max(13, preset.scale.body - 2)
        : Math.max(12, preset.scale.body - 4),
  )
  const periodSize = Math.max(ROADMAP_MIN_PERIOD_PT, preset.scale.caption + 1)
  const accentText = readableText(p.accent, p.card, p.inkOnLight, 4.5)

  for (const [index, phase] of phases.entries()) {
    const x = startX + index * (colW + gap)
    out.push(
      rect(x, top, colW, cardH, p.card, {
        radius: preset.radius,
        stroke: p.border,
        widthPt: 1,
      }),
    )
    const period = orgChartText(phase.period)
    const name = orgChartText(phase.name) ?? ''
    const headerParas: SpecParagraph[] = []
    if (period)
      headerParas.push(
        para(period, {
          sizePt: periodSize,
          bold: true,
          color: accentText,
          font: preset.font.body,
          lineSpacingPct: 110,
          spaceAfterPt: 4,
        }),
      )
    headerParas.push(
      para(name, {
        sizePt: nameSize,
        bold: true,
        color: p.inkOnLight,
        font: preset.font.title,
        lineSpacingPct: 108,
      }),
    )
    out.push(text(x + pad, top + pad, innerW, headerH, headerParas, 'bottom'))
    out.push(rect(x + pad, ruleY, Math.min(44, innerW), 3, p.accent))

    const items = Array.isArray(phase.items) ? phase.items : []
    const itemParas: SpecParagraph[] = items.map((raw, itemIndex) =>
      para(typeof raw === 'string' ? raw.trim() : String(raw ?? ''), {
        sizePt: itemSize,
        color: p.inkOnLight,
        font: preset.font.body,
        bullet: true,
        lineSpacingPct: 122,
        ...(itemIndex < items.length - 1
          ? { spaceAfterPt: Math.round(itemSize * 0.7) }
          : {}),
      }),
    )
    if (itemParas.length === 0)
      itemParas.push(para(' ', { sizePt: itemSize, color: p.inkOnLight, font: preset.font.body }))
    out.push(text(x + pad, itemsY, innerW, itemsH, itemParas, 'top'))
  }

  out.push(...footnote(page, preset))
  return out
}

// ─── 注册表 ──────────────────────────────────────────────────────────

type Builder = (page: DesignPage, preset: StyleSpec) => SpecElement[]

export const LAYOUTS: Readonly<Record<string, Builder>> = {
  cover_typography_hero: coverTypographyHero,
  cover_dark_minimal: coverDarkMinimal,
  cover_split_color: coverSplitColor,
  cover_magazine: coverMagazine,
  cover_split_image: coverSplitImage,
  cover_full_image_overlay: coverFullImageOverlay,
  three_column_cards: threeColumnCards,
  kpi_cards_row: kpiCardsRow,
  chart_with_insight: chartWithInsight,
  hero_big_number: heroBigNumber,
  section_divider: sectionDivider,
  data_table: dataTable,
  agenda,
  quote,
  image_grid: imageGrid,
  team_grid: teamGrid,
  before_after: beforeAfter,
  two_column_comparison: twoColumnComparison,
  two_by_two_grid: twoByTwoGrid,
  timeline_horizontal: timelineHorizontal,
  title_and_bullets: titleAndBullets,
  left_text_right_image: leftTextRightImage,
  full_image_text_overlay: fullImageTextOverlay,
  closing_thank_you: closingThankYou,
  closing_cta: closingCta,
  org_chart: orgChart,
  roadmap,
}

export const LAYOUT_NAMES = Object.keys(LAYOUTS)

/** 需要图片的版式：没给 image 时回退到不带图的版式，不画灰块。 */
const NEEDS_IMAGE = new Set([
  'cover_split_image',
  'cover_full_image_overlay',
  'left_text_right_image',
  'full_image_text_overlay',
])

const FALLBACK: Readonly<Record<string, string>> = {
  cover_split_image: 'cover_split_color',
  cover_full_image_overlay: 'cover_typography_hero',
  left_text_right_image: 'hero_big_number',
  full_image_text_overlay: 'hero_big_number',
}

/** 按版式把内容摆成元素；未知版式 → null（交给调用方报错）。 */
export function buildLayoutElements(
  page: DesignPage,
  preset: StyleSpec,
): { elements: SpecElement[]; layout: string; fallback?: string } | null {
  const requested = page.layout ?? ''
  let name = requested
  let fallback: string | undefined
  let effective = page
  if (NEEDS_IMAGE.has(name) && !effective.image && effective.productImages?.length)
    effective = { ...effective, image: effective.productImages[0] }
  if (NEEDS_IMAGE.has(name) && !effective.image) {
    name = FALLBACK[name] ?? 'hero_big_number'
    fallback = name
  }
  const builder = LAYOUTS[name]
  if (!builder) return null
  const elements = builder(effective, preset)
  if (
    effective.logo &&
    (name.startsWith('cover_') || name.startsWith('closing_') || name === 'section_divider')
  )
    elements.push(...picture(CANVAS_W - M - 120, 40, 120, 44, effective.logo))
  return {
    elements,
    layout: name,
    ...(fallback ? { fallback: requested } : {}),
  }
}
