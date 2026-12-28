// ─── 设计稿展开：高层页面（版式 + 内容）→ 低层 spec（px 元素） ──────────
//
// 模型写"这一页是什么版式、里面有什么"，引擎按预设的 token 把元素摆出来。
// 这一步做完，页面就是普通的 `{background, elements}` spec，后面走同一条
// parseDeckSpec + buildDeckPptx，校验和构建都不需要知道"高层"这回事。

import type { SpecElement } from '@genoffice/pipelines/slides/page-spec'
import { buildLayoutElements, LAYOUT_NAMES, type DesignItem, type DesignPage } from './layouts'
import { normalizeImageStyle } from './image-effects'
import { parseBrand, type BrandKit } from './brand'
import { DEFAULT_PRESET, findPreset, presetColors, type StylePreset } from './styles'
import {
  BACKGROUND_ROLES,
  PALETTE_KEYS,
  normalizeHex,
  parseStyleSpec,
  validateStyleSpec,
  type StyleBackgrounds,
  type StyleChart,
  type StyleIssue,
  type StyleScale,
  type StyleSpec,
  type StyleValidation,
} from './style-spec'
import { describeFonts, resolveFonts, type ResolvedFonts } from './fonts'

export interface StyleResolution {
  /** 生效的视觉规范（内置预设 / 预设+覆盖 / 自定义 StyleSpec）。 */
  spec: StyleSpec | null
  /** 仅当规范来自内置预设（含其覆盖）时给出。 */
  preset: StylePreset | null
  /** 字体解析结果（check / create 报告共用）。 */
  fonts: ResolvedFonts | null
  /** Brand Kit：颜色/字体已合并进 spec，logo/产品图留给版式。 */
  brand?: BrandKit
  /** 自定义 style.md 纯文本（只用来做调色板取色检查，不参与设计）。 */
  markdown?: string
  validation: StyleValidation
  notes: string[]
}

const EMPTY_VALIDATION: StyleValidation = { errors: [], warnings: [] }
const OVERRIDE_KEYS = new Set<string>([
  'preset',
  'name',
  'colors',
  'brand',
  'font',
  'scale',
  'backgrounds',
  'chart',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function mergeValidation(...parts: StyleValidation[]): StyleValidation {
  const errors: StyleIssue[] = []
  const warnings: StyleIssue[] = []
  const seen = new Set<string>()
  for (const part of parts) {
    for (const issue of part.errors) {
      const key = `e:${issue.path}:${issue.message}`
      if (seen.has(key)) continue
      seen.add(key)
      errors.push(issue)
    }
    for (const issue of part.warnings) {
      const key = `w:${issue.path}:${issue.message}`
      if (seen.has(key)) continue
      seen.add(key)
      warnings.push(issue)
    }
  }
  return { errors, warnings }
}

/** 校验 + 字体解析 → 统一风格结果（notes 里带 warning 与字体报告）。 */
function finalizeStyle(
  spec: StyleSpec,
  args: {
    preset?: StylePreset | null
    brand?: BrandKit | null
    adapt?: StyleValidation
    notes?: string[]
    markdown?: string
  } = {},
): StyleResolution {
  const validation = mergeValidation(args.adapt ?? EMPTY_VALIDATION, validateStyleSpec(spec))
  const fonts = resolveFonts(spec)
  const notes = [...(args.notes ?? [])]
  for (const warning of validation.warnings)
    notes.push(`风格提示 ${warning.path}：${warning.message}`)
  notes.push(describeFonts(fonts))
  return {
    spec,
    preset: args.preset ?? null,
    fonts,
    ...(args.brand ? { brand: args.brand } : {}),
    ...(args.markdown !== undefined ? { markdown: args.markdown } : {}),
    validation,
    notes,
  }
}

function errorResolution(message: string, hasHighLevel: boolean, notes: string[]): StyleResolution {
  const fallback = hasHighLevel ? (findPreset(DEFAULT_PRESET) as StylePreset) : null
  return {
    spec: fallback,
    preset: fallback,
    fonts: fallback ? resolveFonts(fallback) : null,
    validation: { errors: [{ path: 'style', message }], warnings: [] },
    notes,
  }
}

/** 全量 StyleSpec 对象（内部/派生输出格式）：严格校验，不静默修正。 */
function resolveFullSpec(
  obj: Record<string, unknown>,
  brand: BrandKit | null,
  notes: string[],
): StyleResolution {
  const { brand: _brand, ...rest } = obj
  const { spec: normalized, validation: parsed } = parseStyleSpec(rest)
  if (!normalized) return errorResolution('StyleSpec 需要对象', true, notes)
  let spec: StyleSpec = normalized
  let brandValidation: StyleValidation = EMPTY_VALIDATION
  if (brand) {
    const palette = { ...spec.palette }
    for (const key of PALETTE_KEYS)
      if (brand.colors?.[key]) palette[key] = normalizeHex(brand.colors[key]) ?? palette[key]
    spec = {
      ...spec,
      palette,
      ...(brand.fonts ? { font: { ...spec.font, ...brand.fonts } } : {}),
    }
    notes.push(`品牌 Kit：${brand.name ?? '自定义'}（覆盖在 StyleSpec 之上）`)
    brandValidation = validateStyleSpec(spec)
  }
  return finalizeStyle(spec, {
    preset: spec.source === 'builtin' ? (spec as StylePreset) : null,
    brand,
    adapt: mergeValidation(parsed, brandValidation),
    notes,
  })
}

/** 兼容适配：`{ preset, colors, font?, backgrounds?, chart?, scale?, brand? }`（既有输入形态）。 */
function resolveOverride(
  obj: Record<string, unknown>,
  hasHighLevel: boolean,
  brand: BrandKit | null,
  notes: string[],
): StyleResolution {
  const errors: StyleIssue[] = []
  const warnings: StyleIssue[] = []
  const requested =
    typeof obj['preset'] === 'string'
      ? obj['preset']
      : typeof obj['name'] === 'string'
        ? obj['name']
        : DEFAULT_PRESET
  const found = findPreset(requested)
  const base = found ?? (findPreset(DEFAULT_PRESET) as StylePreset)
  if (!found) notes.push(`未知预设「${requested}」，按「${base.id}」摆`)

  for (const key of Object.keys(obj))
    if (!OVERRIDE_KEYS.has(key)) warnings.push({ path: key, message: '未知字段，已忽略' })
  if (obj['brand'] !== undefined && !brand)
    warnings.push({ path: 'brand', message: '品牌 Kit 为空或格式不合法，已忽略' })

  const palette = { ...base.palette }
  let colorsApplied = false
  const applyColors = (raw: unknown, label: string): void => {
    if (raw === undefined) return
    if (!isRecord(raw)) {
      warnings.push({ path: label, message: '需要对象，已忽略' })
      return
    }
    for (const [key, value] of Object.entries(raw)) {
      if (!(PALETTE_KEYS as readonly string[]).includes(key)) {
        warnings.push({
          path: `${label}.${key}`,
          message: `未知配色槽位（可用 ${PALETTE_KEYS.join(' / ')}），已忽略`,
        })
        continue
      }
      const hex = normalizeHex(value)
      if (!hex) {
        warnings.push({
          path: `${label}.${key}`,
          message: `需要 #RRGGBB（当前「${String(value)}」），已忽略`,
        })
        continue
      }
      ;(palette as Record<string, string>)[key] = hex
      colorsApplied = true
    }
  }
  // 既有优先级：显式 colors 优先于 brand.colors（见 shared/brand.ts 注释）
  applyColors((obj['brand'] as { colors?: unknown } | undefined)?.colors, 'brand.colors')
  applyColors(obj['colors'], 'colors')

  let font = { ...base.font }
  if (brand?.fonts) font = { ...font, ...brand.fonts }
  if (obj['font'] !== undefined) {
    if (!isRecord(obj['font'])) warnings.push({ path: 'font', message: '需要 { title?, body? }，已忽略' })
    else {
      for (const role of ['title', 'body'] as const) {
        const value = obj['font'][role]
        if (value === undefined) continue
        if (typeof value !== 'string' || !value.trim()) {
          warnings.push({ path: `font.${role}`, message: '需要非空字体名，已忽略' })
          continue
        }
        font = { ...font, [role]: value.trim() }
      }
    }
  }

  let backgrounds: StyleBackgrounds | undefined = base.backgrounds
    ? { ...base.backgrounds }
    : undefined
  if (obj['backgrounds'] !== undefined) {
    if (!isRecord(obj['backgrounds']))
      errors.push({ path: 'backgrounds', message: '需要对象 { cover?, content?, section?, closing? }' })
    else {
      backgrounds = { ...(backgrounds ?? {}) }
      for (const [role, value] of Object.entries(obj['backgrounds'])) {
        if (!(BACKGROUND_ROLES as readonly string[]).includes(role)) {
          warnings.push({ path: `backgrounds.${role}`, message: '未知背景角色，已忽略' })
          continue
        }
        if (value === undefined) continue
        const hex = normalizeHex(value)
        if (!hex) {
          errors.push({ path: `backgrounds.${role}`, message: `需要 #RRGGBB（当前「${String(value)}」）` })
          continue
        }
        ;(backgrounds as Record<string, string>)[role] = hex
      }
    }
  }

  let chart: StyleChart | undefined = base.chart
  if (obj['chart'] !== undefined) {
    const raw = isRecord(obj['chart']) ? obj['chart']['series'] : undefined
    if (!Array.isArray(raw) || raw.length === 0) {
      errors.push({ path: 'chart.series', message: '需要至少 1 个 #RRGGBB 颜色' })
    } else {
      const series: string[] = []
      for (const [index, value] of raw.entries()) {
        const hex = normalizeHex(value)
        if (!hex) errors.push({ path: `chart.series[${index}]`, message: `需要 #RRGGBB（当前「${String(value)}」）` })
        else series.push(hex)
      }
      chart = { series }
    }
  }

  let scale: StyleScale = { ...base.scale }
  if (obj['scale'] !== undefined) {
    if (!isRecord(obj['scale'])) errors.push({ path: 'scale', message: '需要对象 { cover?, h1?, … }' })
    else scale = { ...scale, ...(obj['scale'] as Partial<StyleScale>) }
  }

  const spec: StyleSpec = {
    ...base,
    ...(colorsApplied ? { id: `${base.id}+custom`, label: `${base.label}（自定义色）` } : {}),
    palette,
    font,
    scale,
    ...(backgrounds ? { backgrounds } : {}),
    ...(chart ? { chart } : {}),
  }
  if (brand)
    notes.push(
      `品牌 Kit：${brand.name ?? '自定义'}${brand.fonts ? '（字体已覆盖）' : ''}${brand.colors ? '（颜色已覆盖）' : ''}`,
    )
  return finalizeStyle(spec, {
    preset: { ...(spec as StylePreset), source: 'builtin' },
    brand,
    adapt: { errors, warnings },
    notes,
  })
}

function resolveStyleObject(
  obj: Record<string, unknown>,
  hasHighLevel: boolean,
  notes: string[],
): StyleResolution {
  const brand = parseBrand(obj['brand'])
  if (isRecord(obj['brand'])) {
    const rawColors = obj['brand']['colors']
    if (rawColors !== undefined && !isRecord(rawColors))
      notes.push('风格提示 brand.colors：需要对象，已忽略')
  }
  if ('palette' in obj || 'v' in obj) return resolveFullSpec(obj, brand, notes)
  return resolveOverride(obj, hasHighLevel, brand, notes)
}

/**
 * 解析 `style` 参数（兼容适配 → 归一化 → 校验 → 字体解析）：
 *   - 预设 id / 中文名 → 内置 StyleSpec；
 *   - 对象 `{ preset }` / `{ preset, colors, font?, backgrounds?, chart?, scale?, brand? }`
 *     → 归一化成 StyleSpec；未知键与不可用颜色给 warning；
 *   - 对象带 `palette` / `v` → 当作 StyleSpec（严格校验）；
 *   - 字符串且像 JSON 对象 → 先按 JSON 解析，不当作 style.md；
 *   - 其他字符串 → style.md 纯文本：只用来做调色板取色检查，不参与设计；
 *   - 不给 → 有高层页面就用默认预设，否则不设风格。
 */
export function resolveStyle(styleInput: unknown, hasHighLevel: boolean): StyleResolution {
  const notes: string[] = []
  if (styleInput === undefined || styleInput === null || styleInput === '') {
    if (!hasHighLevel) return { spec: null, preset: null, fonts: null, validation: EMPTY_VALIDATION, notes }
    const fallback = findPreset(DEFAULT_PRESET) as StylePreset
    return finalizeStyle(fallback, { preset: fallback, notes })
  }
  if (Array.isArray(styleInput))
    return errorResolution('style 需要对象或字符串，收到数组', hasHighLevel, notes)
  if (typeof styleInput === 'object')
    return resolveStyleObject(styleInput as Record<string, unknown>, hasHighLevel, notes)

  const preset = findPreset(styleInput)
  if (preset) return finalizeStyle(preset, { preset, notes })

  const text = String(styleInput)
  const trimmed = text.trim()
  if (/^[{[]/.test(trimmed)) {
    let parsed: unknown
    let parsedOk = false
    try {
      parsed = JSON.parse(trimmed)
      parsedOk = true
    } catch {
      parsedOk = false
    }
    if (parsedOk) {
      if (isRecord(parsed)) return resolveStyleObject(parsed, hasHighLevel, notes)
      return errorResolution('style JSON 需要对象（不要把数组/标量当风格）', hasHighLevel, notes)
    }
    // 解析失败：仍按 style.md 纯文本处理（正文里可能贴了 JSON 片段）
  }
  notes.push('style.md 纯文本：仅用于调色板取色检查，不参与配色/版式设计（要改风格请传 { preset, colors, … } 对象）')
  const fallback = hasHighLevel ? (findPreset(DEFAULT_PRESET) as StylePreset) : null
  if (!fallback)
    return {
      spec: null,
      preset: null,
      fonts: null,
      markdown: text,
      validation: EMPTY_VALIDATION,
      notes,
    }
  const resolved = finalizeStyle(fallback, { preset: fallback, notes })
  return { ...resolved, markdown: text }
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
function darkPreset(preset: StyleSpec): StyleSpec {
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
function pagePreset(preset: StyleSpec, page: DesignPage): StyleSpec {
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
  /** 展开时用的 StyleSpec（调色板检查 / 字体报告用） */
  spec: StyleSpec | null
  /** 字体解析结果（check / create 共用） */
  fonts: ResolvedFonts | null
  /** 风格校验结果（errors 非空时 create 应拒绝） */
  validation: StyleValidation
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
    const basePreset = (page.style ? findPreset(page.style) : null) ?? style.spec
    if (page.style && !findPreset(page.style))
      notes.push(`p${index}: 未知预设「${String(page.style)}」，按整份风格「${style.spec?.id ?? '无'}」摆`)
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
    spec: style.spec,
    fonts: style.fonts,
    validation: style.validation,
    ...(style.brand ? { brand: style.brand } : {}),
    ...(style.markdown !== undefined ? { markdown: style.markdown } : {}),
    highLevel,
    notes,
  }
}

type PageRole = 'cover' | 'content' | 'section' | 'closing'

/** 版式 → 页面背景角色（与 StyleSpec.backgrounds 对应）。 */
function backgroundRoleOf(layout: string): PageRole {
  if (layout.startsWith('cover_')) return 'cover'
  if (layout.startsWith('closing_')) return 'closing'
  if (layout === 'section_divider') return 'section'
  if (layout === 'full_image_text_overlay') return 'cover'
  return 'content'
}

function backgroundFor(layout: string, preset: StyleSpec): string {
  const role = backgroundRoleOf(layout)
  const backgrounds = preset.backgrounds
  if (role === 'content') return backgrounds?.content ?? preset.palette.bgContent
  return backgrounds?.[role] ?? preset.palette.bg
}

/** 展开后用于调色板检查的颜色集合。 */
export function paletteOf(deck: ExpandedDeck): Set<string> | null {
  if (deck.spec) return new Set(presetColors(deck.spec))
  return null
}

export type { DesignItem, DesignPage, SpecElement }
