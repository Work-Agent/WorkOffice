// ─── StyleSpec：生成设计的唯一视觉规范（v1） ──────────────────────────
//
// StyleSpec 只表达视觉规范，不依赖任何版式实现，也不依赖 OOXML：
//   - 11 个语义配色槽位（与版式 token 一致，不另造第二套命名）
//   - 可选的 backgrounds（封面/内容/章节/结尾各自的页面底色）
//   - 可选的 chart.series（图表配色，按顺序确定性地循环）
//   - 字体（title/body 两个角色；latin/cjk 拆分要等 Writer 确认字体区域后再开）
//   - 6 级字号阶梯 + 圆角 + 装饰 + 建议版式
//
// 这里只做「结构归一化 + 校验」：把输入变成可信的 StyleSpec，或者给出
// 可定位的错误（哪个槽位/哪条对比度）。不静默修改用户设计——超出范围或
// 顺序不对就报错，绝不运行时 clamp。

import { contrastRatio } from './color'
import { LAYOUT_NAMES } from './layouts'

export const STYLE_SPEC_VERSION = 1 as const

export const PALETTE_KEYS = [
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

export type PaletteKey = (typeof PALETTE_KEYS)[number]

export const SCALE_KEYS = ['cover', 'h1', 'number', 'h2', 'body', 'caption'] as const
export type ScaleKey = (typeof SCALE_KEYS)[number]

export const BACKGROUND_ROLES = ['cover', 'content', 'section', 'closing'] as const
export type BackgroundRole = (typeof BACKGROUND_ROLES)[number]

export const STYLE_SOURCES = ['builtin', 'derived', 'brand', 'custom'] as const
export type StyleSource = (typeof STYLE_SOURCES)[number]

export const STYLE_SCENES = [
  'business',
  'gov',
  'finance',
  'tech',
  'education',
  'creative',
  'health',
  'print',
] as const
export type StyleScene = (typeof STYLE_SCENES)[number]

export type StyleDecor = 'line' | 'block' | 'none'

export interface StylePalette {
  /** 页面主背景（封面/结尾） */
  bg: string
  /** 内容页背景 */
  bgContent: string
  /** 主文字色（在 bg 上） */
  ink: string
  /** 主文字色（在 bgContent 上） */
  inkOnLight: string
  /** 次级文字（注释、来源） */
  muted: string
  /** 次级文字（浅底上） */
  mutedOnLight: string
  /** 强调色：全篇只用一个 */
  accent: string
  /** 强调色的浅底（卡片/数字底色） */
  accentSoft: string
  /** 卡片底 */
  card: string
  /** 卡片描边 / 分隔线 */
  border: string
  /** 深底上的文字（强调块上） */
  onAccent: string
}

export interface StyleScale {
  /** 封面主标题 */
  cover: number
  /** 页标题 */
  h1: number
  /** 卡片主数字 */
  number: number
  /** 副标题 / 卡片标题 */
  h2: number
  /** 正文 */
  body: number
  /** 注释 / 来源 */
  caption: number
}

export interface StyleBackgrounds {
  cover?: string
  content?: string
  section?: string
  closing?: string
}

export interface StyleChart {
  /** 图表系列色：按系列顺序取，超出时取模循环（确定性，不随机取色） */
  series: string[]
}

export interface StyleSpec {
  v: 1
  id: string
  label: string
  source: StyleSource
  /** 场景标签：给 check 清单分组、给 Agent 选型用 */
  scenes?: StyleScene[]
  palette: StylePalette
  /** 分页型背景角色（可选；缺省回落到 bg / bgContent） */
  backgrounds?: StyleBackgrounds
  font: { title: string; body: string }
  scale: StyleScale
  /** 数据可视化配色（可选；缺省沿用单 accent 的旧行为） */
  chart?: StyleChart
  radius: number
  decor: StyleDecor
  /** 建议版式（advisory；名字必须存在于 LAYOUT_NAMES） */
  layouts: string[]
  /** 派生来源的置信度 / 推断说明（styleFromTemplate 用） */
  confidence?: 'high' | 'medium' | 'low'
  inferenceNotes?: string[]
  notes?: string
}

export interface StyleIssue {
  /** 可定位的路径：palette.ink / scale.h1 / chart.series[1] */
  path: string
  message: string
}

export interface StyleValidation {
  errors: StyleIssue[]
  warnings: StyleIssue[]
}

/** 对比度下限：正文 4.5；次级文字 3；强调块上的文字按大字/色块 3。 */
export const STYLE_CONTRAST = {
  ink: 4.5,
  muted: 3,
  onAccent: 3,
  chart: 3,
} as const

/** 字号范围（pt）。超出即报错，不 clamp。 */
export const SCALE_RANGE = { min: 10, max: 96 } as const

/** 图表相邻系列的最小 RGB 欧氏距离（0–441）；过近视为不可区分。 */
export const CHART_MIN_DISTANCE = 40

const HEX_RE = /^#(?:[0-9a-f]{6}|[0-9a-f]{6}(?:[0-9a-f]{2}))$/i
const DECOR_SET = new Set<string>(['line', 'block', 'none'])
const SOURCE_SET = new Set<string>(STYLE_SOURCES)
const SCENE_SET = new Set<string>(STYLE_SCENES)
const BACKGROUND_SET = new Set<string>(BACKGROUND_ROLES)

/** `#RRGGBB` / `RRGGBB` / 可选 `AA` → 大写 `#...`；非法返回 null。 */
export function normalizeHex(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!HEX_RE.test(text)) return null
  return (text.startsWith('#') ? text : `#${text}`).toUpperCase()
}

export function isHex(value: unknown): boolean {
  return normalizeHex(value) !== null
}

/** 是否是「不透明」的 hex（6 位，或 8 位且 alpha = FF）——只有不透明色才做对比度计算。 */
export function isOpaqueHex(hex: string): boolean {
  const text = hex.replace(/^#/, '')
  return text.length === 6 || (text.length === 8 && text.slice(6).toLowerCase() === 'ff')
}

function rgb(hex: string): { r: number; g: number; b: number } | null {
  const text = hex.replace(/^#/, '')
  if (text.length < 6) return null
  return {
    r: parseInt(text.slice(0, 2), 16),
    g: parseInt(text.slice(2, 4), 16),
    b: parseInt(text.slice(4, 6), 16),
  }
}

/** 两个不透明色之间的 RGB 欧氏距离（0–441）。 */
export function colorDistance(a: string, b: string): number {
  const ca = rgb(a)
  const cb = rgb(b)
  if (!ca || !cb) return Number.POSITIVE_INFINITY
  return Math.sqrt((ca.r - cb.r) ** 2 + (ca.g - cb.g) ** 2 + (ca.b - cb.b) ** 2)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export const STYLE_SPEC_KEYS = new Set<string>([
  'v',
  'id',
  'label',
  'source',
  'scenes',
  'palette',
  'backgrounds',
  'font',
  'scale',
  'chart',
  'radius',
  'decor',
  'layouts',
  'confidence',
  'inferenceNotes',
  'notes',
])

/**
 * 校验一份 StyleSpec：结构、hex、对比度、字号阶梯、版式名、图表配色。
 * 错误带 path，能直接指出哪个槽位不合法。
 */
export function validateStyleSpec(
  spec: StyleSpec,
  options: { layoutNames?: readonly string[]; knownKeys?: ReadonlySet<string> } = {},
): StyleValidation {
  const errors: StyleIssue[] = []
  const warnings: StyleIssue[] = []
  const layoutNames = options.layoutNames ?? LAYOUT_NAMES
  const layoutSet = new Set<string>(layoutNames)

  if (isRecord(spec)) {
    for (const key of Object.keys(spec)) {
      if (!(options.knownKeys ?? STYLE_SPEC_KEYS).has(key))
        warnings.push({ path: key, message: '未知字段，已忽略' })
    }
  }

  if (spec.v !== STYLE_SPEC_VERSION) errors.push({ path: 'v', message: `只支持 v: ${STYLE_SPEC_VERSION}` })
  if (typeof spec.id !== 'string' || !spec.id.trim()) errors.push({ path: 'id', message: '需要非空字符串' })
  if (typeof spec.label !== 'string' || !spec.label.trim())
    errors.push({ path: 'label', message: '需要非空字符串' })
  if (!SOURCE_SET.has(String(spec.source)))
    errors.push({ path: 'source', message: `需要 ${STYLE_SOURCES.join(' / ')}` })

  if (spec.scenes !== undefined) {
    if (!Array.isArray(spec.scenes)) warnings.push({ path: 'scenes', message: '需要数组，已忽略' })
    else
      for (const [index, scene] of spec.scenes.entries())
        if (!SCENE_SET.has(String(scene)))
          warnings.push({ path: `scenes[${index}]`, message: `未知场景「${String(scene)}」，已忽略` })
  }

  // palette：11 槽位齐全且 hex 合法
  const palette: Record<string, string> = {}
  if (!isRecord(spec.palette)) {
    errors.push({ path: 'palette', message: `需要包含 ${PALETTE_KEYS.join(' / ')}` })
  } else {
    for (const key of PALETTE_KEYS) {
      const raw = (spec.palette as unknown as Record<string, unknown>)[key]
      const hex = normalizeHex(raw)
      if (!hex) {
        errors.push({ path: `palette.${key}`, message: `需要 #RRGGBB（当前「${String(raw)}」）` })
        continue
      }
      palette[key] = hex
    }
    for (const key of Object.keys(spec.palette))
      if (!(PALETTE_KEYS as readonly string[]).includes(key))
        warnings.push({ path: `palette.${key}`, message: '未知配色槽位，已忽略' })
  }

  const contrast = (path: string, fg: string | undefined, bg: string | undefined, min: number) => {
    if (!fg || !bg) return
    if (!isOpaqueHex(fg) || !isOpaqueHex(bg)) {
      warnings.push({ path, message: '颜色带透明度，对比度未校验' })
      return
    }
    const ratio = contrastRatio(fg, bg)
    if (ratio === null) return
    if (ratio + 1e-9 < min)
      errors.push({
        path,
        message: `对比度 ${ratio.toFixed(2)} < ${min}（${fg} on ${bg}）`,
      })
  }

  contrast('palette.ink', palette['ink'], palette['bg'], STYLE_CONTRAST.ink)
  contrast('palette.inkOnLight', palette['inkOnLight'], palette['bgContent'], STYLE_CONTRAST.ink)
  contrast('palette.onAccent', palette['onAccent'], palette['accent'], STYLE_CONTRAST.onAccent)
  contrast('palette.muted', palette['muted'], palette['bg'], STYLE_CONTRAST.muted)
  contrast('palette.mutedOnLight', palette['mutedOnLight'], palette['bgContent'], STYLE_CONTRAST.muted)

  // backgrounds：可选的四个背景角色；显式给了就同样要可读
  if (spec.backgrounds !== undefined) {
    if (!isRecord(spec.backgrounds)) {
      errors.push({ path: 'backgrounds', message: '需要对象 { cover?, content?, section?, closing? }' })
    } else {
      for (const [role, raw] of Object.entries(spec.backgrounds)) {
        if (!BACKGROUND_SET.has(role)) {
          warnings.push({ path: `backgrounds.${role}`, message: '未知背景角色，已忽略' })
          continue
        }
        if (raw === undefined) continue
        const hex = normalizeHex(raw)
        if (!hex) {
          errors.push({ path: `backgrounds.${role}`, message: `需要 #RRGGBB（当前「${String(raw)}」）` })
          continue
        }
        const dark = role !== 'content'
        contrast(
          `backgrounds.${role}`,
          dark ? palette['ink'] : palette['inkOnLight'],
          hex,
          STYLE_CONTRAST.ink,
        )
        contrast(
          `backgrounds.${role}`,
          dark ? palette['muted'] : palette['mutedOnLight'],
          hex,
          STYLE_CONTRAST.muted,
        )
      }
    }
  }

  // font：两角色
  if (!isRecord(spec.font)) {
    errors.push({ path: 'font', message: '需要 { title, body }' })
  } else {
    for (const role of ['title', 'body'] as const) {
      const value = (spec.font as unknown as Record<string, unknown>)[role]
      if (typeof value !== 'string' || !value.trim())
        errors.push({ path: `font.${role}`, message: '需要非空字体名' })
    }
  }

  // scale：范围 + 阶梯顺序（报错，不 clamp）
  if (!isRecord(spec.scale)) {
    errors.push({ path: 'scale', message: `需要包含 ${SCALE_KEYS.join(' / ')}` })
  } else {
    const scale: Partial<Record<ScaleKey, number>> = {}
    for (const key of SCALE_KEYS) {
      const value = (spec.scale as unknown as Record<string, unknown>)[key]
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        errors.push({ path: `scale.${key}`, message: `需要数字（当前「${String(value)}」）` })
        continue
      }
      if (value < SCALE_RANGE.min || value > SCALE_RANGE.max) {
        errors.push({
          path: `scale.${key}`,
          message: `${value} 超出范围 [${SCALE_RANGE.min}, ${SCALE_RANGE.max}]`,
        })
        continue
      }
      scale[key] = value
    }
    const ordering: Array<[ScaleKey, ScaleKey]> = [
      ['cover', 'h1'],
      ['h1', 'h2'],
      ['h2', 'body'],
      ['body', 'caption'],
      ['number', 'h2'],
    ]
    for (const [high, low] of ordering) {
      const a = scale[high]
      const b = scale[low]
      if (a === undefined || b === undefined) continue
      if (a < b)
        errors.push({
          path: `scale.${high}`,
          message: `${high} (${a}) 不能小于 ${low} (${b})`,
        })
    }
  }

  // chart：系列色可区分 + 对内容页背景有足够对比
  if (spec.chart !== undefined) {
    if (!isRecord(spec.chart)) {
      errors.push({ path: 'chart', message: '需要 { series: string[] }' })
    } else if (!Array.isArray(spec.chart.series) || spec.chart.series.length === 0) {
      errors.push({ path: 'chart.series', message: '需要至少 1 个颜色' })
    } else {
      const series: string[] = []
      for (const [index, raw] of spec.chart.series.entries()) {
        const hex = normalizeHex(raw)
        if (!hex) {
          errors.push({ path: `chart.series[${index}]`, message: `需要 #RRGGBB（当前「${String(raw)}」）` })
          continue
        }
        series.push(hex)
      }
      const contentBg = normalizeHex(spec.backgrounds?.content) ?? palette['bgContent']
      for (const [index, hex] of series.entries())
        if (contentBg) contrast(`chart.series[${index}]`, hex, contentBg, STYLE_CONTRAST.chart)
      // 相邻系列（含首尾循环）可区分性
      if (series.length > 1) {
        for (let i = 0; i < series.length; i += 1) {
          const a = series[i]!
          const b = series[(i + 1) % series.length]!
          if (i === series.length - 1 && series.length === 2) break
          const distance = colorDistance(a, b)
          if (distance < CHART_MIN_DISTANCE)
            errors.push({
              path: `chart.series[${i}]`,
              message: `与下一个系列色 ${b} 太接近（距离 ${Math.round(distance)} < ${CHART_MIN_DISTANCE}）`,
            })
        }
      }
    }
  }

  // radius / decor / layouts
  if (typeof spec.radius !== 'number' || !Number.isFinite(spec.radius) || spec.radius < 0 || spec.radius > 64)
    errors.push({
      path: 'radius',
      message: `需要 0–64 的数字（当前「${String(spec.radius)}」）`,
    })
  if (!DECOR_SET.has(String(spec.decor)))
    errors.push({ path: 'decor', message: '需要 line / block / none' })
  if (!Array.isArray(spec.layouts)) {
    errors.push({ path: 'layouts', message: '需要版式名数组' })
  } else {
    for (const [index, layout] of spec.layouts.entries())
      if (typeof layout !== 'string' || !layoutSet.has(layout))
        errors.push({
          path: `layouts[${index}]`,
          message: `未知版式「${String(layout)}」`,
        })
    if (spec.layouts.length === 0) warnings.push({ path: 'layouts', message: '建议版式列表为空' })
  }

  if (spec.confidence !== undefined && !['high', 'medium', 'low'].includes(String(spec.confidence)))
    warnings.push({ path: 'confidence', message: '需要 high / medium / low，已忽略' })
  if (spec.inferenceNotes !== undefined && !Array.isArray(spec.inferenceNotes))
    warnings.push({ path: 'inferenceNotes', message: '需要字符串数组，已忽略' })

  return { errors, warnings }
}

/**
 * 把一份未知输入解析成 StyleSpec（结构归一化 → 校验）。
 * P0 主要供内部/预设测试使用；外部输入仍先走 design.ts 的兼容适配。
 */
export function parseStyleSpec(input: unknown): { spec: StyleSpec | null; validation: StyleValidation } {
  const errors: StyleIssue[] = []
  const warnings: StyleIssue[] = []
  if (!isRecord(input)) {
    return {
      spec: null,
      validation: { errors: [{ path: 'style', message: '需要 StyleSpec 对象' }], warnings },
    }
  }

  const v = input['v'] === undefined ? STYLE_SPEC_VERSION : input['v']
  if (v !== STYLE_SPEC_VERSION)
    errors.push({ path: 'v', message: `只支持 v: ${STYLE_SPEC_VERSION}（当前「${String(v)}」）` })

  const palette: Record<string, unknown> = {}
  if (isRecord(input['palette'])) {
    for (const key of PALETTE_KEYS) {
      const hex = normalizeHex((input['palette'] as Record<string, unknown>)[key])
      palette[key] = hex ?? (input['palette'] as Record<string, unknown>)[key]
    }
    for (const [key, value] of Object.entries(input['palette'] as Record<string, unknown>))
      if (!(PALETTE_KEYS as readonly string[]).includes(key)) palette[key] = value
  }

  let backgrounds: Record<string, unknown> | undefined
  if (input['backgrounds'] !== undefined) {
    if (!isRecord(input['backgrounds'])) backgrounds = input['backgrounds'] as Record<string, unknown>
    else {
      backgrounds = {}
      for (const [role, value] of Object.entries(input['backgrounds']))
        backgrounds[role] = normalizeHex(value) ?? value
    }
  }

  let chart: Record<string, unknown> | undefined
  if (input['chart'] !== undefined) {
    if (!isRecord(input['chart'])) chart = input['chart'] as Record<string, unknown>
    else if (Array.isArray(input['chart']['series']))
      chart = { ...input['chart'], series: (input['chart']['series'] as unknown[]).map((c) => normalizeHex(c) ?? c) }
    else chart = input['chart'] as Record<string, unknown>
  }

  const spec = {
    ...input,
    v,
    id: typeof input['id'] === 'string' ? input['id'] : 'custom',
    label: typeof input['label'] === 'string' ? input['label'] : '自定义风格',
    source: typeof input['source'] === 'string' ? input['source'] : 'custom',
    palette,
    ...(backgrounds !== undefined ? { backgrounds } : {}),
    ...(chart !== undefined ? { chart } : {}),
  } as unknown as StyleSpec

  const checked = validateStyleSpec(spec)
  // 即使校验有错也返回归一化后的 spec：调用方（check）能继续展示问题，
  // 由 create 负责在 errors 非空时拒绝。
  return {
    spec,
    validation: {
      errors: [...errors, ...checked.errors],
      warnings: [...warnings, ...checked.warnings],
    },
  }
}

/** 图表系列色：不足时按确定性规则循环补齐（不随机取色）。 */
export function chartSeriesColors(spec: Pick<StyleSpec, 'chart'> | null, count: number): string[] {
  const series = spec?.chart?.series ?? []
  if (series.length === 0 || count <= 0) return []
  return Array.from({ length: count }, (_, i) => series[i % series.length]!)
}
