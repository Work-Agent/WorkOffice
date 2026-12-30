// ─── 设计稿展开：高层页面（版式 + 内容）→ 低层 spec（px 元素） ──────────
//
// 模型写"这一页是什么版式、里面有什么"，引擎按预设的 token 把元素摆出来。
// 这一步做完，页面就是普通的 `{background, elements}` spec，后面走同一条
// parseDeckSpec + buildDeckPptx，校验和构建都不需要知道"高层"这回事。
//
// P2-A：风格解析接入「Brand Kit 归一化 → Override 字段级合并 → 整体校验」核心，
// 并输出独立 StyleProvenance（来源记录）；旧输入的可观察行为保持不变。

import type { SpecElement } from '@genoffice/pipelines/slides/page-spec'
import { buildLayoutElements, LAYOUT_NAMES, type DesignItem, type DesignPage } from './layouts'
import { normalizeImageStyle } from './image-effects'
import { validateLayoutParams, type PageLayoutIssue } from './layout-params'
import { normalizeElementsTypography, summarizeTypographyChanges } from './typography'
import { fixedLayoutCapacityInfo, fixedLayoutCapacityNote } from './layout-fit'
import { emptyDeckTelemetry, type DeckTelemetry } from './telemetry'
import type { BrandKit } from './brand'
import { DEFAULT_PRESET, findPreset, presetColors, type StylePreset } from './styles'
import { validateStyleSpec, type StyleSpec, type StyleValidation } from './style-spec'
import { describeFonts, resolveFonts, type ResolvedFonts } from './fonts'
import {
  applyStyleLayers,
  brandOverrideOf,
  type StyleLayerInput,
  type StyleOverride,
} from './style-override'
import { adaptStyleInput, type AdapterResult } from './style-adapters'
import {
  emptyProvenance,
  formatProvenanceSummary,
  withOrigins,
  type StyleFieldOrigin,
  type StyleIgnoredField,
  type StyleIssueWithOrigin,
  type StyleProvenance,
} from './style-provenance'

export interface StyleResolution {
  /** 生效的视觉规范（内置预设 / 预设+覆盖 / 自定义 StyleSpec）。 */
  spec: StyleSpec | null
  /** 仅当规范来自内置预设（含其覆盖）时给出。 */
  preset: StylePreset | null
  /** 来源记录（独立于 StyleSpec；不参与渲染；旧数据缺失时为空对象）。 */
  provenance: StyleProvenance
  /** 字体解析结果（check / create 报告共用）。 */
  fonts: ResolvedFonts | null
  /** Brand Kit：颜色/字体已合并进 spec，logo/产品图留给版式。 */
  brand?: BrandKit
  /** 自定义 style.md 纯文本（只用来做调色板取色检查，不参与设计）。 */
  markdown?: string
  validation: StyleValidation
  notes: string[]
}

interface ValidationLike {
  errors: StyleIssueWithOrigin[]
  warnings: StyleIssueWithOrigin[]
}

const EMPTY_VALIDATION: StyleValidation = { errors: [], warnings: [] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function mergeValidation(...parts: Array<StyleValidation | ValidationLike>): ValidationLike {
  const errors: StyleIssueWithOrigin[] = []
  const warnings: StyleIssueWithOrigin[] = []
  const seen = new Set<string>()
  for (const part of parts) {
    for (const issue of part.errors) {
      const key = `e:${issue.path}:${issue.message}`
      if (seen.has(key)) continue
      seen.add(key)
      errors.push(issue as StyleIssueWithOrigin)
    }
    for (const issue of part.warnings) {
      const key = `w:${issue.path}:${issue.message}`
      if (seen.has(key)) continue
      seen.add(key)
      warnings.push(issue as StyleIssueWithOrigin)
    }
  }
  return { errors, warnings }
}

/** 校验（带字段来源标注）+ 字体解析 + provenance 摘要 → 统一风格结果。 */
function finalizeStyle(
  spec: StyleSpec,
  args: {
    preset?: StylePreset | null
    brand?: BrandKit | null
    adapt?: ValidationLike
    origins?: Readonly<Record<string, StyleFieldOrigin>>
    notes?: string[]
    markdown?: string
    provenance?: StyleProvenance
  } = {},
): StyleResolution {
  const checked = validateStyleSpec(spec)
  const validated: ValidationLike = {
    errors: withOrigins(checked.errors, args.origins ?? {}),
    warnings: withOrigins(checked.warnings, args.origins ?? {}),
  }
  const validation = mergeValidation(args.adapt ?? { errors: [], warnings: [] }, validated)
  const fonts = resolveFonts(spec)
  const provenance = args.provenance ?? emptyProvenance()
  const notes = [...(args.notes ?? [])]
  for (const warning of validation.warnings)
    notes.push(`风格提示 ${warning.path}：${warning.message}`)
  notes.push(describeFonts(fonts))
  const summary = formatProvenanceSummary(provenance)
  if (summary) notes.push(summary)
  return {
    spec,
    preset: args.preset ?? null,
    provenance,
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
    provenance: fallback ? { base: { kind: 'preset', id: fallback.id }, preset: fallback.id } : emptyProvenance(),
    fonts: fallback ? resolveFonts(fallback) : null,
    validation: { errors: [{ path: 'style', message }], warnings: [] },
    notes,
  }
}

/** 全量 StyleSpec 对象（内部/派生输出格式）：严格校验，不静默修正。 */
function resolveSpecAdapted(adapted: AdapterResult, notes: string[]): StyleResolution {
  const spec0 = adapted.spec
  if (!spec0) return errorResolution('StyleSpec 需要对象', true, notes)
  if (adapted.brandRawColorsInvalid) notes.push('风格提示 brand.colors：需要对象，已忽略')
  const brand = adapted.brand ?? null
  let spec: StyleSpec = spec0
  let origins: Record<string, StyleFieldOrigin> = {}
  let brandAdapt: ValidationLike = { errors: [], warnings: [] }
  let brandOverrides: StyleProvenance['overrides']
  let brandIgnored: StyleIgnoredField[] = []
  if (brand) {
    if (brand.colors || brand.fonts) {
      const merged = applyStyleLayers(spec, [
        {
          layer: 'brand',
          override: brandOverrideOf(brand),
          ...(brand.name ? { label: brand.name } : {}),
        },
      ])
      spec = merged.spec
      origins = merged.origins
      brandAdapt = { errors: merged.errors, warnings: merged.warnings }
      brandOverrides = merged.overrides
      brandIgnored = merged.ignored
    }
    notes.push(`品牌 Kit：${brand.name ?? '自定义'}（覆盖在 StyleSpec 之上）`)
  }
  const provenance: StyleProvenance = {
    base:
      spec.source === 'builtin'
        ? { kind: 'preset', id: spec.id }
        : { kind: 'spec', ...(spec.id ? { id: spec.id } : {}) },
    ...(spec.source === 'builtin' ? { preset: spec.id } : {}),
    ...(brand ? { brandKit: brand.name ?? '自定义' } : {}),
    ...(brandOverrides?.length ? { overrides: brandOverrides } : {}),
    ...(brandIgnored.length > 0 ? { ignored: brandIgnored } : {}),
  }
  const parsed = adapted.specValidation ?? { errors: [], warnings: [] }
  return finalizeStyle(spec, {
    preset: spec.source === 'builtin' ? (spec as StylePreset) : null,
    brand,
    adapt: mergeValidation(parsed, brandAdapt),
    origins,
    notes,
    provenance,
  })
}

/**
 * StyleOverride / DeckStyle 适配结果 → 合并（Brand Kit 归一单层 → 显式层）→ 校验。
 * mode = 'deck-style' 时显式层记为 `deck_style` 并输出 DeckStyle compatibility 说明。
 */
function resolveOverrideAdapted(
  adapted: AdapterResult,
  _hasHighLevel: boolean,
  notes: string[],
  mode: 'override' | 'deck-style',
): StyleResolution {
  const requested = adapted.presetId ?? DEFAULT_PRESET
  const found = findPreset(requested)
  const base = found ?? (findPreset(DEFAULT_PRESET) as StylePreset)
  if (!found) notes.push(`未知预设「${requested}」，按「${base.id}」摆`)
  if (adapted.brandRawColorsInvalid) notes.push('风格提示 brand.colors：需要对象，已忽略')

  const preWarnings: StyleIssueWithOrigin[] = []
  const preIgnored: StyleIgnoredField[] = []
  if (adapted.brandInvalid) {
    preWarnings.push({ path: 'brand', message: '品牌 Kit 为空或格式不合法，已忽略' })
    preIgnored.push({ layer: 'brand', path: 'brand', reason: '格式不合法' })
  }
  const brand = adapted.brand ?? null
  const layers: StyleLayerInput[] = []
  if (brand && (brand.colors || brand.fonts))
    layers.push({
      layer: 'brand',
      override: brandOverrideOf(brand),
      ...(brand.name ? { label: brand.name } : {}),
    })

  const layerName = mode === 'deck-style' ? 'deck_style' : 'style_override'
  if (adapted.compatibility && adapted.compatibility.length > 0)
    notes.push(`DeckStyle compatibility: ${adapted.compatibility.join('; ')}`)
  if (adapted.override && Object.keys(adapted.override).length > 0)
    layers.push({ layer: layerName, override: adapted.override as StyleOverride })

  const merged = applyStyleLayers(base, layers)
  const colorsApplied = merged.overrides.some((record) =>
    record.paths.some((path) => path.startsWith('palette.')),
  )
  const spec: StyleSpec = {
    ...merged.spec,
    ...(colorsApplied ? { id: `${base.id}+custom`, label: `${base.label}（自定义色）` } : {}),
  }
  if (brand)
    notes.push(
      `品牌 Kit：${brand.name ?? '自定义'}${brand.fonts ? '（字体已覆盖）' : ''}${brand.colors ? '（颜色已覆盖）' : ''}`,
    )
  const ignored = [...preIgnored, ...(adapted.ignored ?? []), ...merged.ignored]
  const provenance: StyleProvenance = {
    base: { kind: 'preset', id: base.id },
    preset: base.id,
    ...(brand ? { brandKit: brand.name ?? '自定义' } : {}),
    ...(merged.overrides.length > 0 ? { overrides: merged.overrides } : {}),
    ...(ignored.length > 0 ? { ignored } : {}),
  }
  return finalizeStyle(spec, {
    preset: { ...(spec as StylePreset), source: 'builtin' },
    brand,
    adapt: {
      errors: merged.errors,
      warnings: [...preWarnings, ...adapted.warnings, ...merged.warnings],
    },
    origins: merged.origins,
    notes,
    provenance,
  })
}

/**
 * 模板提取结果（kind='template'）：spec 来自 styleFromTemplate（引擎预处理后的 marker）。
 * provenance 记录 base/template/extraction；校验错误标注 origin.layer='template'。
 */
function resolveTemplateAdapted(adapted: AdapterResult, notes: string[]): StyleResolution {
  const payload = adapted.template
  const spec = adapted.spec ?? payload?.spec
  if (!payload || !spec) return errorResolution('模板风格提取结果缺失', true, notes)
  const record = payload.record
  const origins: Record<string, StyleFieldOrigin> = {}
  const setOrigin = (path: string): void => {
    origins[path] = { path, layer: 'template' }
  }
  for (const key of Object.keys(record.roles ?? {})) setOrigin(`palette.${key}`)
  setOrigin('font.title')
  setOrigin('font.body')
  for (const key of Object.keys(record.scale?.value ?? {})) setOrigin(`scale.${key}`)
  const ignored = payload.ignored ?? []
  const provenance: StyleProvenance = {
    base: { kind: 'template', templateRef: payload.templateRef },
    template: payload.templateRef,
    preset: record.fallbackPreset,
    extraction: record,
    ...(ignored.length > 0 ? { ignored } : {}),
  }
  notes.push(
    `模板风格提取：${payload.templateRef}（confidence ${payload.confidence}；fallback 预设 ${record.fallbackPreset}）`,
  )
  const inference = payload.inferenceNotes ?? []
  if (inference.length > 0)
    notes.push(
      `模板提取证据：${inference.slice(0, 6).join('；')}${inference.length > 6 ? `；…共 ${inference.length} 条` : ''}`,
    )
  return finalizeStyle(spec, {
    preset: null,
    brand: null,
    adapt: { errors: adapted.errors, warnings: adapted.warnings },
    origins,
    notes,
    provenance,
  })
}

/**
 * StyleTemplate 引用 + 可选显式 style 覆盖（优先级：preset → style_template → Brand Kit → 显式 Override）。
 * style_template 提供完整 base StyleSpec；style 只接受字段级覆盖对象（preset/style.md 被忽略并 warning）。
 */
function resolveStyleTemplateAdapted(
  adapted: AdapterResult,
  hasHighLevel: boolean,
  notes: string[],
): StyleResolution {
  const payload = adapted.styleTemplate
  const template = payload?.template
  if (!payload || !template) return errorResolution('StyleTemplate 解析结果缺失', true, notes)
  const baseSpec = template.style
  const baseValidation = validateStyleSpec(baseSpec)
  if (baseValidation.errors.length > 0) {
    const detail = baseValidation.errors.map((e) => `${e.path}: ${e.message}`).join('；')
    return errorResolution(`style_template「${template.name}」校验失败：${detail}`, hasHighLevel, notes)
  }
  if (payload.notes && payload.notes.length > 0) notes.push(...payload.notes)

  const preWarnings: StyleIssueWithOrigin[] = []
  const preIgnored: StyleIgnoredField[] = []
  const layers: StyleLayerInput[] = []
  let brand: BrandKit | null = null
  let explicitOverride: StyleOverride | null = null

  if (payload.styleInput !== undefined) {
    const sub = adaptStyleInput(payload.styleInput)
    if (sub.kind === 'empty') {
      // 无显式覆盖
    } else if (sub.kind === 'override') {
      brand = sub.brand ?? null
      if (sub.brandRawColorsInvalid) notes.push('风格提示 brand.colors：需要对象，已忽略')
      if (sub.brandInvalid) {
        preWarnings.push({ path: 'brand', message: '品牌 Kit 为空或格式不合法，已忽略' })
        preIgnored.push({ layer: 'brand', path: 'brand', reason: '格式不合法' })
      }
      const explicit: Record<string, unknown> = { ...(sub.override ?? {}) }
      // 优先级：style_template > preset → 忽略 style.preset/name（明确 warning）
      if (sub.explicitPreset !== undefined) {
        preWarnings.push({
          path: 'preset',
          message: '已指定 style_template（优先级高于 preset），忽略 style.preset',
        })
        preIgnored.push({ layer: 'style_override', path: 'preset', reason: 'style_template 优先' })
        notes.push('风格提示 preset：已指定 style_template（优先级更高），忽略 style.preset')
      }
      for (const key of ['preset', 'name'] as const) if (key in explicit) delete explicit[key]
      if (brand && (brand.colors || brand.fonts))
        layers.push({
          layer: 'brand',
          override: brandOverrideOf(brand),
          ...(brand.name ? { label: brand.name } : {}),
        })
      if (Object.keys(explicit).length > 0) {
        explicitOverride = explicit as StyleOverride
        layers.push({ layer: 'style_override', override: explicitOverride })
      }
    } else if (sub.kind === 'preset' || sub.kind === 'markdown') {
      const label = sub.kind === 'preset' ? `预设 ${sub.presetId}` : 'style.md 纯文本'
      preWarnings.push({
        path: 'style',
        message: `已指定 style_template（优先级更高），忽略 style（${label}）`,
      })
      preIgnored.push({ layer: 'style_override', path: 'style', reason: 'style_template 优先' })
      notes.push(`风格提示 style：已指定 style_template（优先级更高），忽略 style（${label}）`)
    } else {
      return errorResolution(
        `style_template 与 ${sub.kind} 形式的 style 不能同时使用（请用 { colors, font, scale, backgrounds, chart } 字段覆盖）`,
        hasHighLevel,
        notes,
      )
    }
  }

  const templateOrigins: Record<string, StyleFieldOrigin> = {}
  const setOrigin = (path: string): void => {
    templateOrigins[path] = { path, layer: 'style_template' }
  }
  for (const key of Object.keys(baseSpec.palette)) setOrigin(`palette.${key}`)
  setOrigin('font.title')
  setOrigin('font.body')
  for (const key of Object.keys(baseSpec.scale)) setOrigin(`scale.${key}`)
  if (baseSpec.backgrounds) for (const key of Object.keys(baseSpec.backgrounds)) setOrigin(`backgrounds.${key}`)
  if (baseSpec.chart) setOrigin('chart.series')

  const merged = layers.length > 0 ? applyStyleLayers(baseSpec, layers) : null
  const spec: StyleSpec = merged ? merged.spec : baseSpec
  const origins: Record<string, StyleFieldOrigin> = {
    ...templateOrigins,
    ...(merged?.origins ?? {}),
  }
  const tProv = template.provenance ?? {}
  const base = tProv.base
    ? tProv.base
    : baseSpec.source === 'builtin'
      ? ({ kind: 'preset', id: baseSpec.id } as const)
      : ({ kind: 'spec', ...(baseSpec.id ? { id: baseSpec.id } : {}) } as const)
  const preset = tProv.preset ?? (baseSpec.source === 'builtin' ? baseSpec.id : undefined)
  const ignored = [
    ...preIgnored,
    ...(tProv.ignored ?? []),
    ...(adapted.ignored ?? []),
    ...(merged?.ignored ?? []),
  ]
  const overrides = merged?.overrides ?? []
  const brandKit = brand?.name ?? tProv.brandKit
  const provenance: StyleProvenance = {
    base,
    ...(preset ? { preset } : {}),
    ...(tProv.template ? { template: tProv.template } : {}),
    styleTemplate: { id: template.id, name: template.name },
    ...(brandKit ? { brandKit } : {}),
    ...(overrides.length > 0 ? { overrides } : {}),
    ...(tProv.extraction ? { extraction: tProv.extraction } : {}),
    ...(ignored.length > 0 ? { ignored } : {}),
  }
  if (brand)
    notes.push(
      `品牌 Kit：${brand.name ?? '自定义'}${brand.fonts ? '（字体已覆盖）' : ''}${brand.colors ? '（颜色已覆盖）' : ''}`,
    )
  notes.push(`风格模板：${template.name}（${template.id}）`)
  return finalizeStyle(spec, {
    preset:
      baseSpec.source === 'builtin' || adapted.spec?.source === 'builtin'
        ? ({ ...(spec as StylePreset), source: 'builtin' } as StylePreset)
        : null,
    brand,
    adapt: {
      errors: merged?.errors ?? [],
      warnings: [...preWarnings, ...(merged?.warnings ?? [])],
    },
    origins,
    notes,
    provenance,
  })
}

/**
 * 解析 `style` 参数（统一管线：Adapter 识别/归一 → Brand 归一 → Override 合并 →
 * 整体校验 → 字体解析 → provenance）：
 *   - 预设 id / 中文名 → 内置 StyleSpec；
 *   - 对象 `{ preset, colors, font?, backgrounds?, chart?, scale?, brand? }` → 兼容覆盖；
 *   - 对象带 `palette` / `v` → 完整 StyleSpec（严格校验）；
 *   - 无 preset/palette 且含 DeckStyle 专属字段（boxes/text/language/fonts/accent1..6/...）→ DeckStyle Adapter；
 *   - 字符串且像 JSON 对象 → 先按 JSON 解析；失败或其他字符串 → style.md 纯文本（只做取色检查）；
 *   - 不给 → 有高层页面就用默认预设，否则不设风格。
 */
export function resolveStyle(styleInput: unknown, hasHighLevel: boolean): StyleResolution {
  const notes: string[] = []
  const adapted = adaptStyleInput(styleInput)
  switch (adapted.kind) {
    case 'empty': {
      if (!hasHighLevel)
        return {
          spec: null,
          preset: null,
          provenance: emptyProvenance(),
          fonts: null,
          validation: EMPTY_VALIDATION,
          notes,
        }
      const fallback = findPreset(DEFAULT_PRESET) as StylePreset
      return finalizeStyle(fallback, {
        preset: fallback,
        notes,
        provenance: { base: { kind: 'preset', id: fallback.id }, preset: fallback.id },
      })
    }
    case 'invalid':
      return errorResolution(adapted.errorMessage ?? 'style 需要对象或字符串', hasHighLevel, notes)
    case 'preset': {
      const preset = findPreset(adapted.presetId) ?? (findPreset(DEFAULT_PRESET) as StylePreset)
      return finalizeStyle(preset, {
        preset,
        notes,
        provenance: { base: { kind: 'preset', id: preset.id }, preset: preset.id },
      })
    }
    case 'markdown': {
      const text = adapted.markdown ?? ''
      notes.push('style.md 纯文本：仅用于调色板取色检查，不参与配色/版式设计（要改风格请传 { preset, colors, … } 对象）')
      const fallback = hasHighLevel ? (findPreset(DEFAULT_PRESET) as StylePreset) : null
      if (!fallback)
        return {
          spec: null,
          preset: null,
          provenance: emptyProvenance(),
          fonts: null,
          markdown: text,
          validation: EMPTY_VALIDATION,
          notes,
        }
      const resolved = finalizeStyle(fallback, {
        preset: fallback,
        notes,
        provenance: { base: { kind: 'preset', id: fallback.id }, preset: fallback.id },
      })
      return { ...resolved, markdown: text }
    }
    case 'spec':
      return resolveSpecAdapted(adapted, notes)
    case 'template':
      return resolveTemplateAdapted(adapted, notes)
    case 'style-template':
      return resolveStyleTemplateAdapted(adapted, hasHighLevel, notes)
    case 'template-ref':
      return errorResolution(
        'style.template 需要在 pptx.check / pptx.create 中解析（当前上下文读不到模板文件）',
        hasHighLevel,
        notes,
      )
    case 'deck-style':
      return resolveOverrideAdapted(adapted, hasHighLevel, notes, 'deck-style')
    case 'override':
    default:
      return resolveOverrideAdapted(adapted, hasHighLevel, notes, 'override')
  }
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
  /** 来源记录（独立于 StyleSpec；不参与渲染） */
  provenance: StyleProvenance
  /** 字体解析结果（check / create 共用） */
  fonts: ResolvedFonts | null
  /** 风格校验结果（errors 非空时 create 应拒绝） */
  validation: StyleValidation
  /** 参数化版式 page.params 校验错误（create 拒绝 / check 逐页报错） */
  layoutErrors: PageLayoutIssue[]
  /** Brand Kit：logo / 产品图已经随页面带给版式。 */
  brand?: BrandKit
  /** style.md 文本（没给预设时做调色板检查） */
  markdown?: string
  /** 有页面走了高层版式 */
  highLevel: boolean
  notes: string[]
  /** 只读结构遥测旁路（版式选择/容量/回退/参数校验错误；不含业务文案） */
  telemetry: DeckTelemetry
}

function telemetryRole(page: DesignPage, layout: string): string {
  const type = typeof page.type === 'string' ? page.type : ''
  if (type === 'cover' || layout.startsWith('cover_')) return 'cover'
  if (type === 'closing' || layout.startsWith('closing_')) return 'closing'
  if (layout === 'section_divider') return 'section'
  if (layout === 'agenda') return 'agenda'
  if (type === 'data') return 'data'
  return 'content'
}

/** 高层页面 → 低层 spec。低层页面（自带 elements）原样透传。 */
export function expandDeck(rawPages: unknown[], styleInput: unknown): ExpandedDeck {
  const pagesIn = rawPages as DesignPage[]
  const highLevel = pagesIn.some((page) => page && typeof page === 'object' && !Array.isArray(page.elements))
  const style = resolveStyle(styleInput, highLevel)
  const notes = [...style.notes]
  const layoutErrors: PageLayoutIssue[] = []
  const pages: Array<Record<string, unknown>> = []
  const telemetry = emptyDeckTelemetry()

  for (const [index, rawPage] of pagesIn.entries()) {
    const page = (rawPage && typeof rawPage === 'object' ? rawPage : {}) as DesignPage
    if (Array.isArray(page.elements)) {
      telemetry.layouts.push({ layout: 'elements', source: 'explicit', pageRole: telemetryRole(page, 'elements') })
      pages.push({ ...page, elements: page.elements })
      continue
    }
    const source: 'explicit' | 'auto' = page.layout === undefined ? 'auto' : 'explicit'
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
      telemetry.layouts.push({ layout: requested, source, pageRole: telemetryRole(page, requested) })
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

    // 参数化版式：schema 校验（check / create / outline 共用同一套）；错误带字段路径，不静默截断。
    const paramCheck = validateLayoutParams({ layout: requested, params: page.params })
    for (const issue of paramCheck.errors) {
      layoutErrors.push({ ...issue, page: index })
      telemetry.layoutValidationErrors.push({ layout: requested, path: issue.path, message: issue.message })
    }
    for (const issue of paramCheck.warnings)
      notes.push(`p${index}: warning ${issue.path}: ${issue.message}`)
    for (const note of paramCheck.notes) notes.push(`p${index}: ${note}`)
    if (paramCheck.errors.length > 0) {
      telemetry.layouts.push({ layout: requested, source, pageRole: telemetryRole(page, requested) })
      pages.push({
        ...pageWithBrand,
        title: pageWithBrand.title,
        type: pageWithBrand.type,
        layout: requested,
        background: page.background ?? backgroundFor(requested, preset),
        elements: [],
      })
      continue
    }
    const capacityWarning = fixedLayoutCapacityNote(pageWithBrand, requested, index)
    if (capacityWarning) notes.push(capacityWarning)
    const capacityInfo = fixedLayoutCapacityInfo(pageWithBrand, requested)
    if (capacityInfo)
      telemetry.capacityWarnings.push({
        layout: capacityInfo.layout,
        warningKind: 'capacity',
        capacity: capacityInfo.capacity,
        inputCount: capacityInfo.inputCount,
        droppedCount: capacityInfo.droppedCount,
      })

    const built = buildLayoutElements(
      { ...pageWithBrand, layout: requested, ...(imageRatio ? { imageRatio } : {}) },
      preset,
    )
    if (!built) {
      const fallbackLayout = autoLayout(page, index, pagesIn.length)
      notes.push(
        `p${index}: 未知版式「${requested}」，按「${fallbackLayout}」摆。可用：${LAYOUT_NAMES.join(' ')}`,
      )
      telemetry.layouts.push({
        layout: fallbackLayout,
        source: 'fallback',
        pageRole: telemetryRole(page, fallbackLayout),
      })
      telemetry.fallbacks.push({
        fromLayout: requested,
        toLayout: fallbackLayout,
        reason: 'unknown_layout',
      })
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
    telemetry.layouts.push({
      layout: built.layout,
      source: built.fallback ? 'fallback' : source,
      pageRole: telemetryRole(page, built.layout),
    })
    if (built.fallback)
      telemetry.fallbacks.push({
        fromLayout: built.fallback,
        toLayout: built.layout,
        reason: 'missing_image',
      })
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

  // 全局排版规范化（P0-A）：对展开后的所有 text run（高层/低层/参数化）统一规范化，
  // 只改 runs[].text，不改几何/字体/颜色；每条发生修改的页面写一条 notes（含示例）。
  for (const [index, page] of pages.entries()) {
    if (!Array.isArray(page['elements']) || page['elements'].length === 0) continue
    const normalized = normalizeElementsTypography(page['elements'] as unknown[])
    if (normalized.changes.length > 0) {
      page['elements'] = normalized.elements
      notes.push(
        `p${index}: 排版规范化 ${normalized.changes.length} 处（${summarizeTypographyChanges(normalized.changes)}）`,
      )
    }
  }

  return {
    pages,
    spec: style.spec,
    provenance: style.provenance,
    fonts: style.fonts,
    validation: style.validation,
    layoutErrors,
    ...(style.brand ? { brand: style.brand } : {}),
    ...(style.markdown !== undefined ? { markdown: style.markdown } : {}),
    highLevel,
    notes,
    telemetry,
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
