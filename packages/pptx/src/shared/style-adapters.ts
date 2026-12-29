// ─── Style Input Adapters（P2-B） ──────────────────────────────────────
//
// 统一输入识别 + 归一化层：
//   - 识别规则（互斥，按顺序）：
//       1) 含 palette / v            → 完整 StyleSpec（parseStyleSpec）
//       2) 含 preset / name          → StyleOverride / legacy 兼容路径
//       3) 无 preset/palette 且含 DeckStyle 专属字段 → DeckStyle Adapter
//       4) 其余对象（仅 legacy 键）  → legacy override 路径（保持 P0/P1 行为）
//       5) 字符串：预设名 → preset；JSON 对象 → 递归；其余 → style.md 纯文本
//   - **不能仅凭“有 colors”就判为 DeckStyle**。
//   - Adapter 只做归一化与 warning/ignored 记录，不做最终校验（合并后统一 validate）。
//   - 旧输入的可观察行为不变（P0/P1 回归测试作为兼容基线）。

import { parseBrand, type BrandKit } from './brand'
import { findPreset, DEFAULT_PRESET } from './styles'
import {
  BACKGROUND_ROLES,
  normalizeHex,
  parseStyleSpec,
  type StyleSpec,
  type StyleValidation,
} from './style-spec'
import type { StyleOverride } from './style-override'
import type { StyleIgnoredField, StyleIssueWithOrigin } from './style-provenance'
import type {
  ExtractionConfidence,
  TemplateExtractionRecord,
} from './style-extract'
import type { StyleTemplateV1 } from './style-templates'

export type StyleInputKind =
  | 'empty'
  | 'preset'
  | 'override'
  | 'spec'
  | 'deck-style'
  | 'template'
  | 'template-ref'
  | 'style-template'
  | 'markdown'
  | 'invalid'

/** 引擎预处理后的模板提取结果标记（内部协议；不是对外输入格式）。 */
export const TEMPLATE_STYLE_MARKER = '$templateStyle'

export interface TemplateStylePayload {
  templateRef: string
  spec: StyleSpec
  confidence: ExtractionConfidence
  inferenceNotes: string[]
  record: TemplateExtractionRecord
  ignored?: StyleIgnoredField[]
}

/** 引擎预处理后的 StyleTemplate 引用标记（内部协议；style_template 参数解析结果）。 */
export const STYLE_TEMPLATE_MARKER = '$styleTemplate'

export interface StyleTemplatePayload {
  template: StyleTemplateV1
  /** 同批传入的显式 style 覆盖（待设计层按优先级合并） */
  styleInput?: unknown
  /** 迁移/兼容提示（追加到 notes） */
  notes?: string[]
}

/** DeckStyle 专属顶层字段（legacy override 使用 font/colors/preset…，没有这些） */
const DECKSTYLE_TOP_KEYS = new Set(['boxes', 'text', 'language', 'fonts'])
/** DeckStyle 专属 colors 键（legacy palette 槽位是 bg/bgContent/ink/…，没有这些） */
const DECKSTYLE_COLOR_KEYS = new Set([
  'background',
  'accent1',
  'accent2',
  'accent3',
  'accent4',
  'accent5',
  'accent6',
  'surface',
])
const DECKSTYLE_FONT_KEYS = new Set(['latin'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** 严格识别规则：只有明确 DeckStyle 专属字段才走 DeckStyle Adapter。 */
export function isDeckStyleInput(obj: Record<string, unknown>): boolean {
  if ('palette' in obj || 'v' in obj) return false
  if ('preset' in obj || 'name' in obj) return false
  for (const key of Object.keys(obj)) if (DECKSTYLE_TOP_KEYS.has(key)) return true
  const colors = obj['colors']
  if (isRecord(colors))
    for (const key of Object.keys(colors)) if (DECKSTYLE_COLOR_KEYS.has(key)) return true
  const fonts = obj['fonts']
  if (isRecord(fonts))
    for (const key of Object.keys(fonts)) if (DECKSTYLE_FONT_KEYS.has(key)) return true
  return false
}

export function classifyStyleInput(input: unknown): StyleInputKind {
  if (input === undefined || input === null || input === '') return 'empty'
  if (Array.isArray(input)) return 'invalid'
  if (typeof input === 'object') {
    const obj = input as Record<string, unknown>
    if (isRecord(obj[TEMPLATE_STYLE_MARKER])) return 'template'
    if (isRecord(obj[STYLE_TEMPLATE_MARKER])) return 'style-template'
    if ('palette' in obj || 'v' in obj) return 'spec'
    if ('preset' in obj || 'name' in obj) return 'override'
    if (typeof obj['template'] === 'string') return 'template-ref'
    if (isDeckStyleInput(obj)) return 'deck-style'
    return 'override'
  }
  if (typeof input !== 'string') return 'invalid'
  if (findPreset(input)) return 'preset'
  const trimmed = input.trim()
  if (/^[{[]/.test(trimmed)) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (isRecord(parsed)) return classifyStyleInput(parsed)
      return 'invalid'
    } catch {
      return 'markdown'
    }
  }
  return 'markdown'
}

export interface AdapterResult {
  kind: StyleInputKind
  /** 选择的 base 预设 id（preset 字符串 / override 的 preset/name / 默认） */
  presetId?: string
  /** 合并层要用的 override（不含 preset/name/brand；deck-style 为映射后的 override） */
  override?: Record<string, unknown>
  /** 完整 StyleSpec（spec 输入） */
  spec?: StyleSpec
  specValidation?: StyleValidation
  brand?: BrandKit | null
  /** brand 字段存在但解析为空/非法 */
  brandInvalid?: boolean
  /** brand.colors 存在但不是对象（legacy 提示） */
  brandRawColorsInvalid?: boolean
  /** style.md 纯文本 */
  markdown?: string
  /** 模板提取结果（kind='template'） */
  template?: TemplateStylePayload
  /** 风格模板引用（kind='style-template'） */
  styleTemplate?: StyleTemplatePayload
  /** 旧/显式 override 对象里声明的 preset/name（供 style_template 组合判定优先级警告） */
  explicitPreset?: string
  /** DeckStyle 兼容映射摘要行（进入 notes 的 `DeckStyle compatibility:`） */
  compatibility?: string[]
  warnings: StyleIssueWithOrigin[]
  errors: StyleIssueWithOrigin[]
  ignored: StyleIgnoredField[]
  /** invalid 时的错误消息（沿用旧文案） */
  errorMessage?: string
}

// ─── DeckStyle 映射（§5.1 冻结） ──────────────────────────────────────

function relativeLuminance(hex: string): number {
  const text = hex.replace(/^#/, '').slice(0, 6)
  const channel = (offset: number): number => {
    const v = parseInt(text.slice(offset, offset + 2), 16) / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4)
}

function isLightColor(hex: string): boolean {
  return relativeLuminance(hex) >= 0.5
}

export interface DeckStyleAdaptResult {
  override: StyleOverride
  compatibility: string[]
  ignored: StyleIgnoredField[]
}

/**
 * GenOffice DeckStyle → StyleOverride（映射 + 显式 ignored）。
 * 识别已由 isDeckStyleInput 判定；这里只做字段映射：
 *   - colors.background → palette.bgContent
 *   - colors.accent1 → palette.accent；accent2..6 ignored
 *   - colors.ink → palette.ink；colors.surface/card → palette.card；colors.border → palette.border
 *   - colors.text / colors.muted：按最终内容背景明暗选槽（浅底 → inkOnLight/mutedOnLight；
 *     深底 → ink/muted（深底槽）并同步内容页实际消费槽 inkOnLight/mutedOnLight），记录映射路径
 *   - fonts.title/body → font.title/body；fonts.latin ignored
 *   - backgrounds.* → backgrounds.*
 *   - text.* / boxes.* / language / 未知键 → ignored (unsupported)
 */
export function adaptDeckStyle(
  obj: Record<string, unknown>,
  base: StyleSpec,
): DeckStyleAdaptResult {
  const colors: Record<string, string> = {}
  const fonts: Record<string, string> = {}
  const backgrounds: Record<string, string> = {}
  const compatibility: string[] = []
  const ignored: StyleIgnoredField[] = []

  const ignore = (path: string, reason: string, label = 'unsupported'): void => {
    ignored.push({ layer: 'deck_style', path, reason })
    compatibility.push(`${path} → ignored (${label})`)
  }
  const mapColor = (dsPath: string, paletteKey: string, raw: unknown): boolean => {
    const hex = normalizeHex(raw)
    if (!hex) {
      ignore(dsPath, 'invalid color', 'invalid color')
      return false
    }
    colors[paletteKey] = hex
    compatibility.push(`${dsPath} → palette.${paletteKey}`)
    return true
  }

  let textRaw: unknown
  let mutedRaw: unknown
  let hasText = false
  let hasMuted = false

  for (const [key, value] of Object.entries(obj)) {
    if (key === 'colors') {
      if (!isRecord(value)) {
        ignore('colors', 'invalid', 'invalid')
        continue
      }
      for (const [colorKey, colorValue] of Object.entries(value)) {
        if (colorKey === 'background') {
          mapColor(`colors.${colorKey}`, 'bgContent', colorValue)
        } else if (colorKey === 'accent1') {
          mapColor(`colors.${colorKey}`, 'accent', colorValue)
        } else if (/^accent[2-6]$/.test(colorKey)) {
          ignore(`colors.${colorKey}`, 'unsupported')
        } else if (colorKey === 'ink') {
          mapColor(`colors.${colorKey}`, 'ink', colorValue)
        } else if (colorKey === 'surface' || colorKey === 'card') {
          mapColor(`colors.${colorKey}`, 'card', colorValue)
        } else if (colorKey === 'border') {
          mapColor(`colors.${colorKey}`, 'border', colorValue)
        } else if (colorKey === 'text') {
          textRaw = colorValue
          hasText = true
        } else if (colorKey === 'muted') {
          mutedRaw = colorValue
          hasMuted = true
        } else {
          ignore(`colors.${colorKey}`, 'unsupported')
        }
      }
    } else if (key === 'fonts') {
      if (!isRecord(value)) {
        ignore('fonts', 'invalid', 'invalid')
        continue
      }
      for (const [fontKey, fontValue] of Object.entries(value)) {
        if (fontKey === 'title' || fontKey === 'body') {
          if (typeof fontValue !== 'string' || !fontValue.trim()) {
            ignore(`fonts.${fontKey}`, 'invalid font', 'invalid font')
            continue
          }
          fonts[fontKey] = fontValue.trim()
          compatibility.push(`fonts.${fontKey} → font.${fontKey}`)
        } else if (fontKey === 'latin') {
          ignore(`fonts.${fontKey}`, 'latin/cjk split not supported')
        } else {
          ignore(`fonts.${fontKey}`, 'unsupported')
        }
      }
    } else if (key === 'backgrounds') {
      if (!isRecord(value)) {
        ignore('backgrounds', 'invalid', 'invalid')
        continue
      }
      for (const [role, roleValue] of Object.entries(value)) {
        if (!(BACKGROUND_ROLES as readonly string[]).includes(role)) {
          ignore(`backgrounds.${role}`, 'unsupported')
          continue
        }
        const hex = normalizeHex(roleValue)
        if (!hex) {
          ignore(`backgrounds.${role}`, 'invalid color', 'invalid color')
          continue
        }
        backgrounds[role] = hex
        compatibility.push(`backgrounds.${role} → backgrounds.${role}`)
      }
    } else if (key === 'boxes' || key === 'text') {
      if (isRecord(value)) {
        for (const sub of Object.keys(value)) ignore(`${key}.${sub}`, 'unsupported')
        if (Object.keys(value).length === 0) ignore(key, 'unsupported')
      } else {
        ignore(key, 'unsupported')
      }
    } else if (key === 'language') {
      ignore('language', 'long-form style text not used')
    } else if (key === 'brand' || key === 'name' || key === 'preset') {
      // 由 router 处理（DeckStyle 正常不带这些；保留给混合输入）
    } else {
      ignore(key, 'unsupported')
    }
  }

  // 目标内容背景（colors.background 映射后的 bgContent，或 base 预设的 bgContent）
  const contentBg = colors['bgContent'] ?? base.palette.bgContent
  const light = isLightColor(contentBg)

  if (hasText) {
    if (mapColor('colors.text', light ? 'inkOnLight' : 'ink', textRaw)) {
      // 把 mapColor 的标准映射行替换成带背景明暗说明的路径
      compatibility.pop()
      if (light) {
        compatibility.push(`colors.text → palette.inkOnLight (content bg ${contentBg} is light)`)
      } else {
        // 深底：深底文字槽 + 同步内容页实际消费槽，保证内容页可读且校验可过
        const hex = colors['ink']!
        colors['inkOnLight'] = hex
        compatibility.push(
          `colors.text → palette.ink + palette.inkOnLight (content bg ${contentBg} is dark)`,
        )
      }
    }
  }
  if (hasMuted) {
    if (mapColor('colors.muted', light ? 'mutedOnLight' : 'muted', mutedRaw)) {
      compatibility.pop()
      if (light) {
        compatibility.push(`colors.muted → palette.mutedOnLight (content bg ${contentBg} is light)`)
      } else {
        const hex = colors['muted']!
        colors['mutedOnLight'] = hex
        compatibility.push(
          `colors.muted → palette.muted + palette.mutedOnLight (content bg ${contentBg} is dark)`,
        )
      }
    }
  }

  const override: StyleOverride = {
    ...(Object.keys(colors).length > 0 ? { colors } : {}),
    ...(Object.keys(fonts).length > 0 ? { font: fonts } : {}),
    ...(Object.keys(backgrounds).length > 0 ? { backgrounds } : {}),
  } as StyleOverride
  return { override, compatibility, ignored }
}

// ─── 统一适配入口 ─────────────────────────────────────────────────────

export interface AdapterContext {
  defaultPresetId?: string
}

/**
 * 把未知 style 输入归一化成 AdapterResult（识别 → 提取 → 归一；不做最终校验/合并）。
 * 旧输入（预设名 / {preset,colors} / brand / 完整 StyleSpec / style.md / JSON 字符串）
 * 与 P0/P1 的语义保持一致。
 */
export function adaptStyleInput(input: unknown, ctx: AdapterContext = {}): AdapterResult {
  const defaultPresetId = ctx.defaultPresetId ?? DEFAULT_PRESET
  const base: AdapterResult = { kind: 'empty', warnings: [], errors: [], ignored: [] }

  if (input === undefined || input === null || input === '') return base

  if (Array.isArray(input)) {
    return {
      ...base,
      kind: 'invalid',
      errorMessage: 'style 需要对象或字符串，收到数组',
    }
  }

  if (typeof input === 'string') {
    const preset = findPreset(input)
    if (preset) return { ...base, kind: 'preset', presetId: preset.id }
    const text = input
    const trimmed = text.trim()
    if (/^[{[]/.test(trimmed)) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (isRecord(parsed)) return adaptStyleObject(parsed, defaultPresetId)
        return { ...base, kind: 'invalid', errorMessage: 'style JSON 需要对象（不要把数组/标量当风格）' }
      } catch {
        // 解析失败：仍按 style.md 纯文本处理（正文里可能贴了 JSON 片段）
      }
    }
    return { ...base, kind: 'markdown', markdown: text }
  }

  if (typeof input !== 'object') {
    return { ...base, kind: 'markdown', markdown: String(input) }
  }
  return adaptStyleObject(input as Record<string, unknown>, defaultPresetId)
}

function adaptStyleObject(obj: Record<string, unknown>, defaultPresetId: string): AdapterResult {
  const base: AdapterResult = { kind: 'override', warnings: [], errors: [], ignored: [] }

  // 0a) 引擎预处理后的 StyleTemplate 引用（内部标记）
  const templateMarker = obj[STYLE_TEMPLATE_MARKER]
  if (isRecord(templateMarker) && isRecord(templateMarker['template'])) {
    const payload = templateMarker as unknown as StyleTemplatePayload
    return {
      ...base,
      kind: 'style-template',
      spec: payload.template.style,
      styleTemplate: payload,
    }
  }
  // 0b) 引擎预处理后的模板提取结果（内部标记）
  const marker = obj[TEMPLATE_STYLE_MARKER]
  if (isRecord(marker) && isRecord(marker['spec']) && typeof marker['templateRef'] === 'string') {
    const payload = marker as unknown as TemplateStylePayload
    return {
      ...base,
      kind: 'template',
      spec: payload.spec,
      template: {
        templateRef: payload.templateRef,
        spec: payload.spec,
        confidence: payload.confidence,
        inferenceNotes: payload.inferenceNotes ?? [],
        record: payload.record,
        ignored: payload.ignored ?? [],
      },
      ignored: payload.ignored ?? [],
    }
  }
  if (typeof obj['template'] === 'string') {
    return { ...base, kind: 'template-ref' }
  }
  const brand = parseBrand(obj['brand'])
  const brandInvalid = obj['brand'] !== undefined && !brand
  const brandRawColorsInvalid =
    isRecord(obj['brand']) &&
    obj['brand']['colors'] !== undefined &&
    !isRecord(obj['brand']['colors'])

  // 1) 完整 StyleSpec
  if ('palette' in obj || 'v' in obj) {
    const { brand: _brand, ...rest } = obj
    const { spec, validation } = parseStyleSpec(rest)
    return {
      ...base,
      kind: 'spec',
      spec: spec ?? undefined,
      specValidation: validation,
      brand,
      brandInvalid,
      brandRawColorsInvalid,
    }
  }

  // 2) 含 preset/name → StyleOverride / legacy 兼容路径（不做 DeckStyle 识别）
  const hasPresetSelector = 'preset' in obj || 'name' in obj
  if (!hasPresetSelector && isDeckStyleInput(obj)) {
    const basePreset = findPreset(defaultPresetId) ?? findPreset(DEFAULT_PRESET)
    const adapted = adaptDeckStyle(obj, basePreset!)
    return {
      ...base,
      kind: 'deck-style',
      presetId: defaultPresetId,
      override: adapted.override as Record<string, unknown>,
      brand,
      brandInvalid,
      brandRawColorsInvalid,
      compatibility: adapted.compatibility,
      ignored: adapted.ignored,
    }
  }

  // 3) StyleOverride / legacy {preset, colors} 路径（保持 P0/P1 行为）
  const presetId =
    typeof obj['preset'] === 'string'
      ? obj['preset']
      : typeof obj['name'] === 'string'
        ? obj['name']
        : defaultPresetId
  const override: Record<string, unknown> = {}
  for (const key of Object.keys(obj)) {
    if (key === 'preset' || key === 'name' || key === 'brand') continue
    override[key] = obj[key]
  }
  return {
    ...base,
    kind: 'override',
    presetId,
    override,
    brand,
    brandInvalid,
    brandRawColorsInvalid,
    ...(typeof obj['preset'] === 'string'
      ? { explicitPreset: obj['preset'] }
      : typeof obj['name'] === 'string'
        ? { explicitPreset: obj['name'] }
        : {}),
  }
}

// ─── Adapter 注册表（统一接口，后续 Adapter 按此接入/迁移） ───────────

export interface StyleInputAdapter {
  name: string
  matches(input: unknown): boolean
  adapt(input: unknown, ctx?: AdapterContext): AdapterResult
}

/**
 * 注册顺序 = 识别优先级（互斥）：
 *   style-spec → deck-style → style-override → style-md
 * 字符串预设名 / JSON 包装在 adaptStyleInput 里先行处理；新增 Adapter（如 P2-C/D 的
 * template / style-template）沿用同一接口，迁移期与旧路径并行对照后切换。
 */
export const STYLE_INPUT_ADAPTERS: readonly StyleInputAdapter[] = [
  {
    name: 'style-spec',
    matches: (input) => isRecord(input) && ('palette' in input || 'v' in input),
    adapt: (input, ctx) =>
      adaptStyleObject(input as Record<string, unknown>, ctx?.defaultPresetId ?? DEFAULT_PRESET),
  },
  {
    name: 'deck-style',
    matches: (input) =>
      isRecord(input) &&
      !('palette' in input) &&
      !('v' in input) &&
      !('preset' in input) &&
      !('name' in input) &&
      isDeckStyleInput(input),
    adapt: (input, ctx) =>
      adaptStyleObject(input as Record<string, unknown>, ctx?.defaultPresetId ?? DEFAULT_PRESET),
  },
  {
    name: 'style-override',
    matches: (input) => isRecord(input),
    adapt: (input, ctx) =>
      adaptStyleObject(input as Record<string, unknown>, ctx?.defaultPresetId ?? DEFAULT_PRESET),
  },
  {
    name: 'style-md',
    matches: (input) => typeof input === 'string',
    adapt: (input) => adaptStyleInput(input),
  },
]
