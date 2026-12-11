// ─── 设计稿展开：高层页面（版式 + 内容）→ 低层 spec（px 元素） ──────────
//
// 模型写"这一页是什么版式、里面有什么"，引擎按预设的 token 把元素摆出来。
// 这一步做完，页面就是普通的 `{background, elements}` spec，后面走同一条
// parseDeckSpec + buildDeckPptx，校验和构建都不需要知道"高层"这回事。

import type { SpecElement } from '@genoffice/pipelines/slides/page-spec'
import { buildLayoutElements, LAYOUT_NAMES, type DesignItem, type DesignPage } from './layouts'
import { normalizeImageStyle } from './image-effects'
import { parseBrand, type BrandKit } from './brand'
import {
  DEFAULT_PRESET,
  findPreset,
  presetColors,
  STYLE_PRESETS,
  type StylePreset,
} from './styles'

export interface StyleResolution {
  preset: StylePreset | null
  /** Brand Kit：颜色/字体已合并进 preset，logo/产品图留给版式。 */
  brand?: BrandKit
  /** 自定义 style.md 文本（只用来做调色板检查） */
  markdown?: string
  notes: string[]
}

const COLOR_KEYS = [
  'bg',
  'bgContent',
  'ink',
  'inkOnLight',
  'muted',
  'mutedOnLight',
  'accent',
  'accentSoft',
  'card',
  'border',
  'onAccent',
] as const

function presetFromColors(name: string, colors: Record<string, unknown>): StylePreset | null {
  const found = findPreset(name) ?? findPreset(DEFAULT_PRESET)
  if (!found) return null
  const palette = { ...found.palette }
  for (const key of COLOR_KEYS) {
    const value = colors[key]
    if (typeof value === 'string' && /^#?[0-9a-f]{6}([0-9a-f]{2})?$/i.test(value.trim())) {
      const hex = value.trim()
      palette[key] = hex.startsWith('#') ? hex.toUpperCase() : `#${hex.toUpperCase()}`
    }
  }
  return { ...found, id: `${found.id}+custom`, label: `${found.label}（自定义色）`, palette }
}

/**
 * 解析 `style` 参数：
 *   - 预设 id / 中文名 → 用预设；
 *   - 对象 `{preset}` / `{colors}` → 预设或预设+自定义色；
 *   - 其他字符串 → 当作 style.md 文本（只做调色板检查）；
 *   - 不给 → 有高层页面就用默认预设，否则不设风格。
 */
export function resolveStyle(styleInput: unknown, hasHighLevel: boolean): StyleResolution {
  const notes: string[] = []
  if (styleInput === undefined || styleInput === null || styleInput === '') {
    return { preset: hasHighLevel ? findPreset(DEFAULT_PRESET) : null, notes }
  }
  if (typeof styleInput === 'object') {
    const obj = styleInput as Record<string, unknown>
    const name = typeof obj['preset'] === 'string' ? obj['preset'] : typeof obj['name'] === 'string' ? obj['name'] : DEFAULT_PRESET
    const brand = parseBrand(obj['brand'])
    const explicit =
      obj['colors'] && typeof obj['colors'] === 'object' && !Array.isArray(obj['colors'])
        ? (obj['colors'] as Record<string, unknown>)
        : {}
    const colors = { ...(brand?.colors ?? {}), ...explicit }
    const base = Object.keys(colors).length > 0 ? presetFromColors(name, colors) : findPreset(name)
    const preset =
      base && brand?.fonts ? { ...base, font: { ...base.font, ...brand.fonts } } : base
    if (brand)
      notes.push(
        `品牌 Kit：${brand.name ?? '自定义'}${brand.fonts ? '（字体已覆盖）' : ''}${brand.colors ? '（颜色已覆盖）' : ''}`,
      )
    if (!preset) notes.push(`未知预设「${name}」，可用：${STYLE_PRESETS.map((p) => p.id).join(' / ')}`)
    return {
      preset: preset ?? (hasHighLevel ? findPreset(DEFAULT_PRESET) : null),
      ...(brand ? { brand } : {}),
      notes,
    }
  }
  const preset = findPreset(styleInput)
  if (preset) return { preset, notes }
  const text = String(styleInput)
  if (hasHighLevel)
    notes.push(
      '自定义 style.md 不会改版式配色：高层页面按默认预设上色。要自定义颜色请传 { colors: { accent: "#…", bg: "#…" } }，或改用低层 elements 自己写颜色。',
    )
  return { preset: hasHighLevel ? findPreset(DEFAULT_PRESET) : null, markdown: text, notes }
}

const TONES = new Set(['light', 'dark'])
const DENSITIES = new Set(['airy', 'normal', 'dense'])
const DECORS = new Set(['none', 'line', 'block'])
const ALIGNS = new Set(['left', 'center', 'asymmetric'])
const IMAGE_RATIOS = new Set(['1:1', '4:3', '16:9', 'full-bleed'])
const TINT_RE = /^#[0-9a-f]{6}([0-9a-f]{2})?$/i
const DENSITY_SCALE: Record<'airy' | 'normal' | 'dense', number> = {
  airy: 1.06,
  normal: 1,
  dense: 0.92,
}

/** Same preset, dark token set: the palettes already carry both sides. */
function darkPreset(preset: StylePreset): StylePreset {
  const p = preset.palette
  return {
    ...preset,
    palette: {
      ...p,
      bg: p.bgContent,
      bgContent: p.bg,
      ink: p.inkOnLight,
      inkOnLight: p.ink,
      muted: p.mutedOnLight,
      mutedOnLight: p.muted,
    },
  }
}

/** 版式参数落到预设上：tone / decor 由预设 token 表达，density 在元素盒上生效。 */
function pagePreset(preset: StylePreset, page: DesignPage): StylePreset {
  const toned = page.tone === 'dark' ? darkPreset(preset) : preset
  return page.decor ? { ...toned, decor: page.decor } : toned
}

/** 以画布中心缩放内容盒；全出血元素（铺满画布）保持不动。 */
function applyDensity(
  elements: readonly Record<string, unknown>[],
  density: DesignPage['density'],
): Array<Record<string, unknown>> {
  const scale = DENSITY_SCALE[density ?? 'normal'] ?? 1
  if (scale === 1) return [...elements]
  const CX = 640
  const CY = 360
  return elements.map((element) => {
    const x = Number(element['x'])
    const y = Number(element['y'])
    const w = Number(element['w'])
    const h = Number(element['h'])
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return element
    // 封面/全图是刻意的出血版式，缩放会留下白边
    if (x <= 1 && w >= 1278) return element
    const nw = Math.min(w * scale, 1280)
    const nh = Math.min(h * scale, 720)
    const nx = Math.max(0, Math.min(CX + (x - CX) * scale, 1280 - nw))
    const ny = Math.max(0, Math.min(CY + (y - CY) * scale, 720 - nh))
    return {
      ...element,
      x: Math.round(nx),
      y: Math.round(ny),
      w: Math.round(nw),
      h: Math.round(nh),
    }
  })
}

/** Largest-font text element = the page heading (all layouts put the title at the top). */
function isHeading(element: Record<string, unknown>, box: { w: number }): boolean {
  if (element['type'] !== 'text' || box.w < 480) return false
  const paragraphs = (element['paragraphs'] ?? []) as Array<{ runs?: Array<{ sizePt?: unknown }> }>
  let size = 0
  for (const paragraph of paragraphs)
    for (const run of paragraph.runs ?? []) size = Math.max(size, Number(run.sizePt) || 0)
  return size >= 24
}

/** align=center/asymmetric 只动标题：卡片/表格的正文不参与，避免整页被误居中。 */
function applyAlign(
  elements: readonly Record<string, unknown>[],
  align: DesignPage['align'],
): Array<Record<string, unknown>> {
  if (!align || align === 'left') return [...elements]
  const target = elements.find((element) => {
    const box = { w: Number(element['w']) }
    return Number.isFinite(box.w) && isHeading(element, box)
  })
  if (!target) return [...elements]
  const withParagraphs = (next: Record<string, unknown>, paragraphAlign: 'center' | 'left') => {
    const paragraphs = (next['paragraphs'] ?? []) as Array<Record<string, unknown>>
    return {
      ...next,
      paragraphs: paragraphs.map((paragraph) => ({ ...paragraph, align: paragraphAlign })),
    }
  }
  return elements.map((element) => {
    if (element !== target) return element
    const w = Number(element['w'])
    const h = Number(element['h'])
    if (!Number.isFinite(w) || !Number.isFinite(h)) return element
    if (align === 'center') {
      const boxed = withParagraphs({ ...element, x: Math.round((1280 - w) / 2) }, 'center')
      return boxed
    }
    // asymmetric: 左移贴边、收窄到 68%，刻意留出右侧空白
    const width = Math.min(w, Math.round(1280 * 0.68))
    return withParagraphs({ ...element, x: 80, w: width }, 'left')
  })
}

/** 图片蒙层：在每张图上方叠一个同尺寸 rect（alpha 走 #RRGGBBAA，OOXML 原生支持）。 */
function applyImageTint(
  elements: readonly Record<string, unknown>[],
  tint: string | undefined,
): Array<Record<string, unknown>> {
  if (!tint) return [...elements]
  const out: Array<Record<string, unknown>> = []
  for (const element of elements) {
    out.push(element)
    if (element['type'] !== 'image') continue
    const x = Number(element['x'])
    const y = Number(element['y'])
    const w = Number(element['w'])
    const h = Number(element['h'])
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue
    out.push({ type: 'shape', shape: 'rect', x, y, w, h, fill: tint })
  }
  return out
}

function autoLayout(page: DesignPage, index: number, total: number): string {
  const type = page.type ?? ''
  const items = page.items ?? []
  if (type === 'cover' || (index === 0 && !type)) return 'cover_typography_hero'
  if (type === 'closing' || (total >= 3 && index === total - 1 && !type))
    return 'closing_thank_you'
  if (type === 'data') {
    if (items.length >= 3) return 'kpi_cards_row'
    if (items.length === 2) return 'two_by_two_grid'
    return 'hero_big_number'
  }
  if (items.length >= 3) return 'three_column_cards'
  if (items.length === 2) return 'two_column_comparison'
  if (items.length === 1 && (items[0]?.value ?? '').length > 0) return 'hero_big_number'
  if (page.image && page.body) return 'left_text_right_image'
  return 'title_and_bullets'
}

export interface ExpandedDeck {
  /** 低层页面 spec（`{title,type,layout,background,elements}`） */
  pages: Array<Record<string, unknown>>
  /** 展开时用的预设（调色板检查用） */
  preset: StylePreset | null
  /** Brand Kit：logo / 产品图已经随页面带给版式。 */
  brand?: BrandKit
  /** style.md 文本（没给预设时做调色板检查） */
  markdown?: string
  /** 有页面走了高层版式 */
  highLevel: boolean
  notes: string[]
}

/** 高层页面 → 低层 spec。低层页面（自带 elements）原样透传。 */
export function expandDeck(rawPages: unknown[], styleInput: unknown): ExpandedDeck {
  const pagesIn = rawPages as DesignPage[]
  const highLevel = pagesIn.some((page) => page && typeof page === 'object' && !Array.isArray(page.elements))
  const style = resolveStyle(styleInput, highLevel)
  const notes = [...style.notes]
  const pages: Array<Record<string, unknown>> = []

  for (const [index, rawPage] of pagesIn.entries()) {
    const page = (rawPage && typeof rawPage === 'object' ? rawPage : {}) as DesignPage
    if (Array.isArray(page.elements)) {
      pages.push({ ...page, elements: page.elements })
      continue
    }
    const requested = page.layout ?? autoLayout(page, index, pagesIn.length)
    const pageWithBrand: DesignPage = {
      ...page,
      ...(style.brand?.logo && !page.logo ? { logo: style.brand.logo } : {}),
      ...(style.brand?.productImages?.length && !page.productImages
        ? { productImages: style.brand.productImages }
        : {}),
    }
    const basePreset = (page.style ? findPreset(page.style) : null) ?? style.preset
    if (!basePreset) {
      notes.push(`p${index}: 没有可用预设，无法展开版式 ${requested}`)
      pages.push({ ...page, elements: [] })
      continue
    }
    if (page.tone && !TONES.has(page.tone))
      notes.push(`p${index}: 未知 tone「${String(page.tone)}」，可选 light / dark，已忽略`)
    if (page.density && !DENSITIES.has(page.density))
      notes.push(`p${index}: 未知 density「${String(page.density)}」，可选 airy / normal / dense，已忽略`)
    if (page.decor && !DECORS.has(page.decor))
      notes.push(`p${index}: 未知 decor「${String(page.decor)}」，可选 none / line / block，已忽略`)
    const preset = pagePreset(basePreset, {
      ...page,
      ...(page.tone && TONES.has(page.tone) ? {} : { tone: undefined }),
      ...(page.decor && DECORS.has(page.decor) ? {} : { decor: undefined }),
    })
    if (page.align && !ALIGNS.has(page.align))
      notes.push(`p${index}: 未知 align「${String(page.align)}」，可选 left / center / asymmetric，已忽略`)
    if (page.imageRatio && !IMAGE_RATIOS.has(page.imageRatio))
      notes.push(
        `p${index}: 未知 imageRatio「${String(page.imageRatio)}」，可选 1:1 / 4:3 / 16:9 / full-bleed，已忽略`,
      )
    if (page.imageTint && !TINT_RE.test(page.imageTint))
      notes.push(`p${index}: imageTint 需要 #RRGGBB 或 #RRGGBBAA（当前「${String(page.imageTint)}」），已忽略`)
    const imageTint =
      typeof page.imageTint === 'string' && TINT_RE.test(page.imageTint) ? page.imageTint : undefined
    if (page.imageStyle !== undefined && !normalizeImageStyle(page.imageStyle))
      notes.push(`p${index}: imageStyle 需要 {duotone:[#RRGGBB,#RRGGBB]} 或 {brightness/contrast:-1..1}，已忽略`)
    const align = page.align && ALIGNS.has(page.align) ? page.align : undefined
    const imageRatio =
      page.imageRatio && IMAGE_RATIOS.has(page.imageRatio) ? page.imageRatio : undefined
    const density = page.density && DENSITIES.has(page.density) ? page.density : undefined
    const built = buildLayoutElements(
      { ...pageWithBrand, layout: requested, ...(imageRatio ? { imageRatio } : {}) },
      preset,
    )
    if (!built) {
      const fallbackLayout = autoLayout(page, index, pagesIn.length)
      notes.push(
        `p${index}: 未知版式「${requested}」，按「${fallbackLayout}」摆。可用：${LAYOUT_NAMES.join(' ')}`,
      )
      const retry = buildLayoutElements({ ...pageWithBrand, layout: fallbackLayout }, preset)
      pages.push({
        ...pageWithBrand,
        title: page.title,
        type: page.type,
        layout: requested,
        background: page.background ?? backgroundFor(fallbackLayout, preset),
        elements: applyImageTint(
          applyAlign(
            applyDensity((retry?.elements ?? []) as unknown as Record<string, unknown>[], density),
            align,
          ),
          imageTint,
        ),
      })
      continue
    }
    if (built.fallback)
      notes.push(
        `p${index}: 版式「${built.fallback}」需要图片但没给 image，已改用「${built.layout}」`,
      )
    pages.push({
      ...pageWithBrand,
      title: pageWithBrand.title,
      type: pageWithBrand.type,
      layout: requested,
      background: page.background ?? backgroundFor(built.layout, preset),
      elements: applyImageTint(
        applyAlign(
          applyDensity(built.elements as unknown as Record<string, unknown>[], density),
          align,
        ),
        imageTint,
      ),
    })
  }

  return {
    pages,
    preset: style.preset,
    ...(style.brand ? { brand: style.brand } : {}),
    ...(style.markdown !== undefined ? { markdown: style.markdown } : {}),
    highLevel,
    notes,
  }
}

function backgroundFor(layout: string, preset: StylePreset): string {
  const dark =
    layout.startsWith('cover_') ||
    layout.startsWith('closing_') ||
    layout === 'full_image_text_overlay' ||
    layout === 'section_divider'
  // 极简黑白 / 杂志暖橙这两套的"深色页"其实是浅底，按预设自己的 bg 走就行。
  return dark ? preset.palette.bg : preset.palette.bgContent
}

/** 展开后用于调色板检查的颜色集合。 */
export function paletteOf(deck: ExpandedDeck): Set<string> | null {
  if (deck.preset) return new Set(presetColors(deck.preset))
  return null
}

export type { DesignItem, DesignPage, SpecElement }
