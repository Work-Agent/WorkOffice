// ─── 模板风格提取（P2-C）：证据 → 角色推断（纯函数） ───────────────────
//
// 两阶段：
//   1. 证据收集（style-extract-collect.ts，读取层给出 theme/背景/形状/文本事实）；
//   2. 本文件：角色推断 → StyleSpec(derived) + 字段级证据 + 置信度 + fallback。
//
// 原则（P2 设计 §4 / C0 报告）：
//   - 不确定的角色不为填满 11 槽而假装确定：用 fallback 预设值，标 source='fallback' + fallbackPreset；
//   - accent 取实际使用证据（重复 shape fill / 文本色），theme.accent1 只作候选/交叉验证；
//   - 提取目标是保真：低对比等不合规提取值保留原值并交给 validateStyleSpec 报错，不自动改色；
//   - 整体 confidence = 关键角色（bgContent/inkOnLight/accent/bg）字段级置信度取最低；
//   - 确定性：同 evidence → 同 spec / record / inferenceNotes。

import { contrastRatio } from './color'
import { findPreset, type StylePreset } from './styles'
import {
  STYLE_SCENES,
  validateStyleSpec,
  type PaletteKey,
  type StylePalette,
  type StyleScale,
  type StyleSpec,
  type StyleValidation,
} from './style-spec'

export type ExtractionSource =
  | 'theme'
  | 'masterBackground'
  | 'layoutBackground'
  | 'slideBackground'
  | 'repeatedShape'
  | 'textStyle'
  | 'derived'
  | 'fallback'

export type ExtractionConfidence = 'high' | 'medium' | 'low'

export interface ExtractedField {
  value: string
  source: ExtractionSource
  confidence: ExtractionConfidence
  fallbackPreset?: string
  note?: string
}

export interface StyleExtractionEvidence {
  theme: {
    part: string | null
    colors: Record<string, string>
    majorFont: string | null
    minorFont: string | null
    majorEaFont: string | null
    minorEaFont: string | null
  }
  backgrounds: Array<{
    slide: number
    effective: string | null
    attribution: 'slide' | 'layout' | 'master' | 'none'
    bgOwn: boolean
  }>
  observedColors: Array<{ color: string; count: number; usage: 'fill' | 'text' | 'stroke' }>
  observedFonts: Array<{ name: string; count: number; implicit: number }>
  observedSizes: Array<{ pt: number; count: number }>
  slideCount: number
  unsupported: {
    gradientFills: number
    otherFills: number
    charts: number
    tables: number
    pictures: number
    alphaColors: number
  }
}

export interface TemplateExtractionRecord {
  templateRef?: string
  confidence: ExtractionConfidence
  inferenceNotes: string[]
  roles: Record<PaletteKey, ExtractedField>
  fonts: Record<'title' | 'body', ExtractedField>
  scale: {
    value: StyleScale
    source: 'observedSizes' | 'fallback'
    confidence: ExtractionConfidence
    fallbackPreset?: string
    note?: string
  }
  fallbackPreset: string
  unsupported: StyleExtractionEvidence['unsupported']
  evidence: StyleExtractionEvidence
}

export interface ExtractedStyle {
  spec: StyleSpec
  confidence: ExtractionConfidence
  inferenceNotes: string[]
  record: TemplateExtractionRecord
  validation: StyleValidation
}

// ─── 颜色小工具 ────────────────────────────────────────────────────────

interface RGB {
  r: number
  g: number
  b: number
}

function rgbOf(hex: string): RGB | null {
  const text = String(hex ?? '').replace(/^#/, '')
  if (!/^[0-9a-f]{6}$/i.test(text)) return null
  return {
    r: parseInt(text.slice(0, 2), 16),
    g: parseInt(text.slice(2, 4), 16),
    b: parseInt(text.slice(4, 6), 16),
  }
}

function toHex(c: RGB): string {
  const part = (v: number): string =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, '0')
      .toUpperCase()
  return `#${part(c.r)}${part(c.g)}${part(c.b)}`
}

function luminance(hex: string): number {
  const c = rgbOf(hex)
  if (!c) return 0
  const ch = (v: number): number => {
    const x = v / 255
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b)
}

function isLight(hex: string): boolean {
  return luminance(hex) >= 0.5
}

function isLowChroma(hex: string): boolean {
  const c = rgbOf(hex)
  if (!c) return true
  const max = Math.max(c.r, c.g, c.b)
  const min = Math.min(c.r, c.g, c.b)
  if (max === 0) return true
  return (max - min) / max <= 0.3
}

function mixWithWhite(hex: string, weight: number): string {
  const c = rgbOf(hex)
  if (!c) return '#F5F5F5'
  return toHex({
    r: c.r * weight + 255 * (1 - weight),
    g: c.g * weight + 255 * (1 - weight),
    b: c.b * weight + 255 * (1 - weight),
  })
}

function contrast(a: string, b: string): number {
  return contrastRatio(a, b) ?? 1
}

function normHex(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim().toUpperCase()
  if (/^#[0-9A-F]{6}$/.test(text)) return text
  return null
}

function attributionSource(attribution: 'slide' | 'layout' | 'master' | 'none'): ExtractionSource {
  if (attribution === 'slide') return 'slideBackground'
  if (attribution === 'layout') return 'layoutBackground'
  if (attribution === 'master') return 'masterBackground'
  return 'fallback'
}

const CONFIDENCE_RANK: Record<ExtractionConfidence, number> = { high: 3, medium: 2, low: 1 }
function minConfidence(values: readonly ExtractionConfidence[]): ExtractionConfidence {
  let min: ExtractionConfidence = 'high'
  for (const value of values) if (CONFIDENCE_RANK[value] < CONFIDENCE_RANK[min]) min = value
  return min
}

function countsOf(
  evidence: StyleExtractionEvidence,
  usage: 'fill' | 'text' | 'stroke',
): Array<{ color: string; count: number }> {
  return evidence.observedColors
    .filter((entry) => entry.usage === usage)
    .map((entry) => ({ color: normHex(entry.color) ?? entry.color, count: entry.count }))
}

/** 在候选里挑一个：count 高优先，其次 contrast 高，再其次颜色字典序（确定性）。 */
function pickColor(
  candidates: Array<{ color: string; count: number }>,
  options: { against?: string; preferLowChroma?: boolean } = {},
): { color: string; count: number } | null {
  if (candidates.length === 0) return null
  const sorted = [...candidates].sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count
    if (options.preferLowChroma) {
      const la = isLowChroma(a.color) ? 1 : 0
      const lb = isLowChroma(b.color) ? 1 : 0
      if (lb !== la) return lb - la
    }
    if (options.against) {
      const ca = contrast(a.color, options.against)
      const cb = contrast(b.color, options.against)
      if (Math.abs(cb - ca) > 0.01) return cb - ca
    }
    return a.color.localeCompare(b.color)
  })
  return sorted[0]!
}

/** fallback 文本色：保证对给定背景可读（只用于 fallback 来源，不改提取出的品牌色）。 */
function fallbackTextColor(
  background: string,
  kind: 'ink' | 'muted',
  presetValue: string,
): { value: string; adjusted: boolean } {
  const threshold = kind === 'ink' ? 4.5 : 3
  if (contrast(presetValue, background) >= threshold) return { value: presetValue, adjusted: false }
  const light = isLight(background)
  const safe =
    kind === 'ink' ? (light ? '#111111' : '#FFFFFF') : light ? '#5A5A5A' : '#C8C8C8'
  return { value: safe, adjusted: true }
}

// ─── 字号阶梯聚类（保守：不清晰就 fallback） ───────────────────────────

function clusterScale(
  observedSizes: Array<{ pt: number; count: number }>,
  fallback: StylePreset,
): { value: StyleScale; source: 'observedSizes' | 'fallback'; confidence: ExtractionConfidence; fallbackPreset?: string; note: string } {
  const valid = observedSizes
    .filter((s) => Number.isFinite(s.pt) && s.pt >= 10 && s.pt <= 96 && s.count > 0)
    .map((s) => ({ pt: Math.round(s.pt), count: s.count }))
  const distinct = [...new Map(valid.map((s) => [s.pt, s])).values()].sort((a, b) => a.pt - b.pt)
  const fallbackResult = (note: string) => ({
    value: { ...fallback.scale },
    source: 'fallback' as const,
    confidence: 'low' as const,
    fallbackPreset: fallback.id,
    note,
  })
  if (distinct.length < 4) return fallbackResult('字号样本不足（<4 种），用 fallback 预设阶梯')

  const pickIn = (min: number, max: number, exclude: Set<number>): { pt: number; count: number } | null => {
    const candidates = distinct.filter((s) => s.pt >= min && s.pt <= max && !exclude.has(s.pt))
    if (candidates.length === 0) return null
    return candidates.sort((a, b) => b.count - a.count || b.pt - a.pt)[0]!
  }

  const body = [...distinct].sort((a, b) => b.count - a.count || b.pt - a.pt)[0]!
  const used = new Set<number>([body.pt])
  const caption = pickIn(10, body.pt - 1, used)
  if (!caption) return fallbackResult('未观察到比正文更小的字号，用 fallback 预设阶梯')
  used.add(caption.pt)
  const h2 = pickIn(body.pt + 1, Math.floor(body.pt * 1.6), used)
  if (!h2) return fallbackResult('未观察到卡片/副标题字号，用 fallback 预设阶梯')
  used.add(h2.pt)
  const cover = distinct[distinct.length - 1]!
  used.add(cover.pt)
  const h1 = pickIn(Math.max(24, Math.round(body.pt * 1.6) + 1), cover.pt, used)
  if (!h1) return fallbackResult('未观察到页标题字号，用 fallback 预设阶梯')
  used.add(h1.pt)
  const number =
    pickIn(h2.pt, cover.pt, used) ?? { pt: Math.max(h2.pt, h1.pt), count: 0 }

  const scale: StyleScale = {
    cover: cover.pt,
    h1: h1.pt,
    number: number.pt,
    h2: h2.pt,
    body: body.pt,
    caption: caption.pt,
  }
  const ordering: Array<[keyof StyleScale, keyof StyleScale]> = [
    ['cover', 'h1'],
    ['h1', 'h2'],
    ['h2', 'body'],
    ['body', 'caption'],
    ['number', 'h2'],
  ]
  for (const [high, low] of ordering)
    if (scale[high] < scale[low])
      return fallbackResult(`字号聚类不满足阶梯顺序（${high}<${low}），用 fallback 预设阶梯`)
  return {
    value: scale,
    source: 'observedSizes',
    confidence: 'medium',
    note: `按观察到的字号频次聚类：${distinct.map((s) => `${s.pt}pt×${s.count}`).join(' / ')}`,
  }
}

// ─── 主入口：证据 → 提取结果 ───────────────────────────────────────────

export function extractStyleFromEvidence(
  evidence: StyleExtractionEvidence,
  options: { templateRef?: string } = {},
): ExtractedStyle {
  const fills = countsOf(evidence, 'fill').filter((entry) => rgbOf(entry.color))
  const strokes = countsOf(evidence, 'stroke').filter((entry) => rgbOf(entry.color))
  const texts = countsOf(evidence, 'text').filter((entry) => rgbOf(entry.color))
  const themeColors = Object.fromEntries(
    Object.entries(evidence.theme.colors ?? {}).map(([key, value]) => [key, normHex(value) ?? value]),
  )
  const themeAccent1 = normHex(themeColors['accent1'])

  const notes: string[] = []
  const note = (line: string): void => {
    notes.push(line)
  }

  // 1) 内容背景（bgContent）：slide 生效背景里的众数；平局优先出现在非首页（内容页）的颜色
  const bgCounts = new Map<string, { count: number; slides: number[]; attribution: 'slide' | 'layout' | 'master' | 'none' }>()
  for (const bg of evidence.backgrounds) {
    const color = normHex(bg.effective)
    if (!color) continue
    const entry = bgCounts.get(color) ?? { count: 0, slides: [], attribution: bg.attribution }
    entry.count += 1
    entry.slides.push(bg.slide)
    bgCounts.set(color, entry)
  }
  const bgCandidates = [...bgCounts.entries()].sort((a, b) => {
    if (b[1].count !== a[1].count) return b[1].count - a[1].count
    const aNonFirst = a[1].slides.some((index) => index > 0) ? 1 : 0
    const bNonFirst = b[1].slides.some((index) => index > 0) ? 1 : 0
    if (bNonFirst !== aNonFirst) return bNonFirst - aNonFirst
    if (isLight(b[0]) !== isLight(a[0])) return isLight(b[0]) ? 1 : -1
    return a[0].localeCompare(b[0])
  })
  const contentBgCandidate = bgCandidates[0] ?? null
  const contentBgLight = contentBgCandidate ? isLight(contentBgCandidate[0]) : true
  const fallbackPreset = (findPreset(contentBgLight ? 'corporate-light' : 'consulting-navy') ??
    findPreset('corporate-light')!) as StylePreset
  const fb = fallbackPreset

  const field = (
    value: string,
    source: ExtractionSource,
    confidence: ExtractionConfidence,
    extra: { fallbackPreset?: string; note?: string } = {},
  ): ExtractedField => ({ value, source, confidence, ...extra })
  const fallbackField = (path: string, value: string, extraNote?: string): ExtractedField => {
    note(`${path}: fallback to ${fb.id}（${extraNote ?? '证据不足'}）`)
    return field(value, 'fallback', 'low', { fallbackPreset: fb.id, ...(extraNote ? { note: extraNote } : {}) })
  }

  // bgContent
  let bgContent: ExtractedField
  if (contentBgCandidate) {
    const [color, info] = contentBgCandidate
    const share = info.count / Math.max(1, evidence.slideCount)
    const confidence: ExtractionConfidence = share >= 0.6 ? 'high' : 'medium'
    bgContent = field(color, attributionSource(info.attribution), confidence, {
      note: `slide 生效背景众数（${info.count}/${Math.max(1, evidence.slideCount)} 页）`,
    })
    note(`palette.bgContent: ${confidence} — slide background ${color}×${info.count} (${info.attribution})`)
  } else {
    bgContent = fallbackField('palette.bgContent', fb.palette.bgContent, '未发现明确背景')
  }

  // bg（封面/章节/结尾主背景）：优先首张 slide 的生效背景
  const firstBg = evidence.backgrounds[0]
  let bg: ExtractedField
  const firstColor = firstBg ? normHex(firstBg.effective) : null
  if (firstBg && firstColor) {
    bg = field(firstColor, attributionSource(firstBg.attribution), 'high', {
      note: `首张 slide 生效背景（${firstBg.attribution}）`,
    })
    note(`palette.bg: high — first slide background ${firstColor} (${firstBg.attribution})`)
  } else {
    bg = fallbackField('palette.bg', fb.palette.bg, '未发现明确首屏背景')
  }

  // 3) 正文文字色 inkOnLight：内容背景上的最高频文本色（保真优先：低对比也保留原值交给校验报错）
  const textMode = pickColor(texts, { against: bgContent.value })
  let inkOnLight: ExtractedField
  if (textMode) {
    const confidence: ExtractionConfidence = textMode.count >= 2 ? 'high' : 'medium'
    inkOnLight = field(textMode.color, 'textStyle', confidence, {
      note: `最高频文本色（×${textMode.count}），对内容背景对比 ${contrast(textMode.color, bgContent.value).toFixed(2)}`,
    })
    note(
      `palette.inkOnLight: ${confidence} — most frequent text color ${textMode.color}×${textMode.count} on ${bgContent.value}（对比 ${contrast(
        textMode.color,
        bgContent.value,
      ).toFixed(2)}；校验不达标时不自动改色）`,
    )
  } else {
    const safe = fallbackTextColor(bgContent.value, 'ink', fb.palette.inkOnLight)
    inkOnLight = fallbackField(
      'palette.inkOnLight',
      safe.value,
      `未观察到文本色${safe.adjusted ? '；fallback 值按背景明暗保证可读' : ''}`,
    )
  }

  // 4) 主背景文字色 ink：对 bg 有对比度的最高频文本色
  const inkCandidates = texts
    .filter((entry) => contrast(entry.color, bg.value) >= 4.5)
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count
      const diff = contrast(b.color, bg.value) - contrast(a.color, bg.value)
      if (Math.abs(diff) > 0.01) return diff
      return a.color.localeCompare(b.color)
    })
  let ink: ExtractedField
  const inkTop = inkCandidates[0] ?? null
  if (inkTop) {
    const confidence: ExtractionConfidence = inkTop.count >= 2 ? 'high' : 'medium'
    ink = field(inkTop.color, 'textStyle', confidence, {
      note: `对主背景可读的最高频文本色（×${inkTop.count}，对比 ${contrast(inkTop.color, bg.value).toFixed(2)}）`,
    })
    note(`palette.ink: ${confidence} — text color ${inkTop.color}×${inkTop.count} on ${bg.value}`)
  } else if (contrast(inkOnLight.value, bg.value) >= 4.5) {
    ink = field(inkOnLight.value, inkOnLight.source, 'low', {
      note: `无单独的主背景文本证据，沿用 inkOnLight ${inkOnLight.value}`,
    })
    note(`palette.ink: low — 沿用 inkOnLight（${inkOnLight.value} 对 bg ${bg.value} 可读）`)
  } else {
    const safe = fallbackTextColor(bg.value, 'ink', fb.palette.ink)
    ink = fallbackField('palette.ink', safe.value, `无对 bg ${bg.value} 可读的文本色`)
  }

  // 4.5) 强调色 accent：实际使用证据（重复 shape fill / 文本色）里的非中性主色；
  //      theme.accent1 只作候选/交叉验证；排除已确定的背景/主文字色；fill 权重更高。
  const usageMap = new Map<string, { count: number; fill: number; text: number }>()
  const excludedAccentColors = new Set([
    bgContent.value,
    bg.value,
    inkOnLight.value,
    ink.value,
  ])
  for (const entry of fills) {
    if (isLowChroma(entry.color)) continue
    if (excludedAccentColors.has(entry.color)) continue
    const item = usageMap.get(entry.color) ?? { count: 0, fill: 0, text: 0 }
    item.count += entry.count
    item.fill += entry.count
    usageMap.set(entry.color, item)
  }
  for (const entry of texts) {
    if (isLowChroma(entry.color)) continue
    if (excludedAccentColors.has(entry.color)) continue
    const item = usageMap.get(entry.color) ?? { count: 0, fill: 0, text: 0 }
    item.count += entry.count
    item.text += entry.count
    usageMap.set(entry.color, item)
  }
  const accentCandidates = [...usageMap.entries()]
    .map(([color, value]) => ({ color, ...value, score: value.fill * 2 + value.text }))
    .sort((a, b) => b.score - a.score || b.count - a.count || a.color.localeCompare(b.color))
  const accentTop = accentCandidates[0] ?? null
  let accent: ExtractedField
  if (accentTop && accentTop.count >= 2 && (accentTop.fill >= 1 || accentTop.text >= 2)) {
    const matchesTheme = themeAccent1 !== null && themeAccent1 === accentTop.color
    const confidence: ExtractionConfidence = matchesTheme ? 'high' : 'medium'
    const source: ExtractionSource = accentTop.fill > 0 ? 'repeatedShape' : 'textStyle'
    accent = field(accentTop.color, source, confidence, {
      note: `实际使用 ${accentTop.count} 次（fill×${accentTop.fill} / text×${accentTop.text}）${
        matchesTheme ? '；与 theme accent1 一致' : themeAccent1 ? `；theme accent1 为 ${themeAccent1}（未直接采用）` : ''
      }`,
    })
    note(
      `palette.accent: ${confidence} — observed usage ${accentTop.color}（fill×${accentTop.fill} / text×${accentTop.text}）` +
        (matchesTheme ? '，与 theme accent1 一致' : themeAccent1 ? `；theme accent1=${themeAccent1} 仅作候选` : ''),
    )
  } else {
    accent = fallbackField(
      'palette.accent',
      fb.palette.accent,
      accentTop
        ? `仅观察到 ${accentTop.color}×${accentTop.count}（低于重复使用阈值），theme accent1=${themeAccent1 ?? '无'} 不单独采用`
        : `无重复强调色证据${themeAccent1 ? `（theme accent1=${themeAccent1} 仅作候选）` : ''}`,
    )
  }

  // 5) mutedOnLight / muted：排除主文字色与强调色的次级文本（优先低彩度灰）
  const pickMuted = (
    background: string,
    main: string,
    excludeAccent: string,
  ): { color: string; count: number } | null => {
    const candidates = texts.filter(
      (entry) =>
        entry.color !== main &&
        entry.color !== excludeAccent &&
        contrast(entry.color, background) >= 3,
    )
    return pickColor(candidates, { against: background, preferLowChroma: true })
  }
  const mutedLightTop = pickMuted(bgContent.value, inkOnLight.value, accent.value)
  let mutedOnLight: ExtractedField
  if (mutedLightTop) {
    const confidence: ExtractionConfidence = mutedLightTop.count >= 2 ? 'high' : 'medium'
    mutedOnLight = field(mutedLightTop.color, 'textStyle', confidence, {
      note: `次级文本色（×${mutedLightTop.count}，对内容背景对比 ${contrast(mutedLightTop.color, bgContent.value).toFixed(2)}）`,
    })
    note(`palette.mutedOnLight: ${confidence} — ${mutedLightTop.color}×${mutedLightTop.count}`)
  } else {
    const safe = fallbackTextColor(bgContent.value, 'muted', fb.palette.mutedOnLight)
    mutedOnLight = fallbackField('palette.mutedOnLight', safe.value, '无次级文本证据')
  }
  const mutedTop = pickMuted(bg.value, ink.value, accent.value)
  let muted: ExtractedField
  if (mutedTop) {
    const confidence: ExtractionConfidence = mutedTop.count >= 2 ? 'high' : 'medium'
    muted = field(mutedTop.color, 'textStyle', confidence, {
      note: `主背景次级文本色（×${mutedTop.count}）`,
    })
    note(`palette.muted: ${confidence} — ${mutedTop.color}×${mutedTop.count}`)
  } else if (contrast(mutedOnLight.value, bg.value) >= 3) {
    muted = field(mutedOnLight.value, mutedOnLight.source, 'low', {
      note: `沿用 mutedOnLight ${mutedOnLight.value}`,
    })
    note(`palette.muted: low — 沿用 mutedOnLight（${mutedOnLight.value} 对 bg ${bg.value} ≥3）`)
  } else {
    const safe = fallbackTextColor(bg.value, 'muted', fb.palette.muted)
    muted = fallbackField('palette.muted', safe.value, `无对 bg ${bg.value} 可读的次级文本色`)
  }

  // 6) card：低彩度、接近内容背景的重复表面填充
  const cardCandidates = fills.filter(
    (entry) =>
      entry.color !== accent.value &&
      entry.color !== bg.value &&
      entry.color !== bgContent.value &&
      isLowChroma(entry.color) &&
      contrast(entry.color, bgContent.value) <= 1.6,
  )
  const cardTop = pickColor(cardCandidates, { against: bgContent.value })
  let card: ExtractedField
  if (cardTop) {
    const confidence: ExtractionConfidence = cardTop.count >= 2 ? 'high' : 'medium'
    card = field(cardTop.color, 'repeatedShape', confidence, {
      note: `重复表面填充（×${cardTop.count}，对内容背景对比 ${contrast(cardTop.color, bgContent.value).toFixed(2)}）`,
    })
    note(`palette.card: ${confidence} — repeated surface fill ${cardTop.color}×${cardTop.count}`)
  } else {
    card = fallbackField('palette.card', fb.palette.card, '无重复表面填充色')
  }

  // 7) border：描边（stroke）众数
  const strokeTop = pickColor(strokes)
  let border: ExtractedField
  if (strokeTop) {
    const confidence: ExtractionConfidence = strokeTop.count >= 2 ? 'high' : 'medium'
    border = field(strokeTop.color, 'repeatedShape', confidence, {
      note: `描边色（×${strokeTop.count}）`,
    })
    note(`palette.border: ${confidence} — stroke color ${strokeTop.color}×${strokeTop.count}`)
  } else {
    border = fallbackField('palette.border', fb.palette.border, '无描边证据')
  }

  // 8) accentSoft：从提取到的 accent 派生浅色；accent 是 fallback 时跟 fallback 预设
  let accentSoft: ExtractedField
  if (accent.source === 'fallback') {
    accentSoft = fallbackField('palette.accentSoft', fb.palette.accentSoft, 'accent 为 fallback')
  } else {
    const tinted = mixWithWhite(accent.value, 0.12)
    accentSoft = field(tinted, 'derived', 'medium', {
      note: `由 palette.accent ${accent.value} 派生浅色`,
    })
    note(`palette.accentSoft: medium — derived tint of ${accent.value} → ${tinted}`)
  }

  // 9) onAccent：强调色上的可读文字色（优先可读性 ≥4.5；observed → 黑白 → ≥3）
  const observedOnAccent = (minContrast: number): { color: string; count: number } | null => {
    const candidates = texts
      .filter((entry) => contrast(entry.color, accent.value) >= minContrast)
      .sort((a, b) => {
        if (b.count !== a.count) return b.count - a.count
        const diff = contrast(b.color, accent.value) - contrast(a.color, accent.value)
        if (Math.abs(diff) > 0.01) return diff
        return a.color.localeCompare(b.color)
      })
    return candidates[0] ?? null
  }
  let onAccent: ExtractedField
  const observedHigh = observedOnAccent(4.5)
  if (observedHigh) {
    const confidence: ExtractionConfidence = observedHigh.count >= 2 ? 'high' : 'medium'
    onAccent = field(observedHigh.color, 'textStyle', confidence, {
      note: `对 accent ${accent.value} 高可读文本色（×${observedHigh.count}，对比 ${contrast(observedHigh.color, accent.value).toFixed(2)}）`,
    })
    note(`palette.onAccent: ${confidence} — observed ${observedHigh.color}×${observedHigh.count} on ${accent.value}`)
  } else if (contrast('#FFFFFF', accent.value) >= 4.5) {
    onAccent = field('#FFFFFF', 'derived', 'medium', { note: `由对比度规则选择 #FFFFFF on ${accent.value}` })
    note(`palette.onAccent: medium — #FFFFFF on ${accent.value}（对比 ${contrast('#FFFFFF', accent.value).toFixed(2)}）`)
  } else if (contrast('#000000', accent.value) >= 4.5) {
    onAccent = field('#000000', 'derived', 'medium', { note: `由对比度规则选择 #000000 on ${accent.value}` })
    note(`palette.onAccent: medium — #000000 on ${accent.value}`)
  } else {
    const observedLow = observedOnAccent(3)
    if (observedLow) {
      onAccent = field(observedLow.color, 'textStyle', 'low', {
        note: `对 accent ${accent.value} 可读但对比仅 ${contrast(observedLow.color, accent.value).toFixed(2)} 的文本色（×${observedLow.count}）`,
      })
      note(`palette.onAccent: low — observed ${observedLow.color}×${observedLow.count} on ${accent.value}（对比 <4.5）`)
    } else if (contrast('#FFFFFF', accent.value) >= 3) {
      onAccent = field('#FFFFFF', 'derived', 'low', { note: `对比度规则选择 #FFFFFF on ${accent.value}（<4.5）` })
      note(`palette.onAccent: low — #FFFFFF on ${accent.value}（对比 ${contrast('#FFFFFF', accent.value).toFixed(2)}）`)
    } else if (contrast('#000000', accent.value) >= 3) {
      onAccent = field('#000000', 'derived', 'low', { note: `对比度规则选择 #000000 on ${accent.value}（<4.5）` })
      note(`palette.onAccent: low — #000000 on ${accent.value}`)
    } else {
      const safeFallback = contrast(fb.palette.onAccent, accent.value) >= 3 ? fb.palette.onAccent : '#FFFFFF'
      onAccent = fallbackField('palette.onAccent', safeFallback, `accent ${accent.value} 上无对比达标文本色`)
    }
  }

  // 10) 字体：实际 run 字体频次优先；theme 字体只作交叉验证/缺省
  const observedFonts = [...evidence.observedFonts]
    .map((entry) => ({ name: entry.name.trim(), count: entry.count, implicit: entry.implicit }))
    .filter((entry) => entry.name.length > 0)
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
  const themeMajor = evidence.theme.majorFont?.trim() || null
  const themeMinor = evidence.theme.minorFont?.trim() || null
  let fontBody: ExtractedField
  let fontTitle: ExtractedField
  if (observedFonts.length > 0) {
    const top = observedFonts[0]!
    const confidence: ExtractionConfidence = top.count >= 2 ? 'high' : 'medium'
    fontBody = field(top.name, 'textStyle', confidence, {
      note: `实际文本最高频字体（×${top.count}${top.implicit > 0 ? `，隐式主题字体×${top.implicit}` : ''}）`,
    })
    note(`font.body: ${confidence} — observed ${top.name}×${top.count}`)
    if (themeMajor && observedFonts.some((entry) => entry.name === themeMajor)) {
      fontTitle = field(themeMajor, 'theme', 'high', { note: 'theme majorFont，且在实际文本中出现' })
      note(`font.title: high — theme majorFont ${themeMajor}（observed）`)
    } else {
      const second = observedFonts.find((entry) => entry.name !== top.name)
      if (second) {
        fontTitle = field(second.name, 'textStyle', second.count >= 2 ? 'medium' : 'medium', {
          note: `实际文本次高频字体（×${second.count}）${
            themeMajor ? `；theme majorFont ${themeMajor} 未在文本中出现` : ''
          }`,
        })
        note(
          `font.title: medium — observed second font ${second.name}×${second.count}` +
            (themeMajor ? `（theme majorFont ${themeMajor} 未使用）` : ''),
        )
      } else {
        fontTitle = field(top.name, fontBody.source, 'medium', {
          note: `只观察到一种字体 ${top.name}，标题/正文同用`,
        })
        note(`font.title: medium — 与正文同字体 ${top.name}（只观察到一种）`)
      }
    }
  } else if (themeMinor || themeMajor) {
    fontBody = themeMinor
      ? field(themeMinor, 'theme', 'medium', { note: 'theme minorFont（无文本 run 证据）' })
      : fallbackField('font.body', fb.font.body, '无字体证据')
    fontTitle = themeMajor
      ? field(themeMajor, 'theme', 'medium', { note: 'theme majorFont（无文本 run 证据）' })
      : fallbackField('font.title', fb.font.title, '无字体证据')
    note(`font.body: ${fontBody.source} — ${fontBody.value}；font.title: ${fontTitle.source} — ${fontTitle.value}`)
  } else {
    fontBody = fallbackField('font.body', fb.font.body, '无字体证据')
    fontTitle = fallbackField('font.title', fb.font.title, '无标题字体证据')
  }

  // 11) scale：保守聚类，不清晰→fallback 预设
  const scalePick = clusterScale(evidence.observedSizes, fb)
  if (scalePick.source === 'fallback')
    note(`scale: fallback to ${fb.id}（${scalePick.note}）`)
  else note(`scale: ${scalePick.confidence} — ${scalePick.note}`)

  // 12) 汇总 spec（fallback 的 radius/decor/layouts 与缺省 chart）
  const roles: Record<PaletteKey, ExtractedField> = {
    bg,
    bgContent,
    ink,
    inkOnLight,
    muted,
    mutedOnLight,
    accent,
    accentSoft,
    card,
    border,
    onAccent,
  }
  const palette: StylePalette = {
    bg: bg.value,
    bgContent: bgContent.value,
    ink: ink.value,
    inkOnLight: inkOnLight.value,
    muted: muted.value,
    mutedOnLight: mutedOnLight.value,
    accent: accent.value,
    accentSoft: accentSoft.value,
    card: card.value,
    border: border.value,
    onAccent: onAccent.value,
  }
  note(`radius / decor / layouts: fallback to ${fb.id}（第一版不推断装饰与版式）`)
  if (evidence.unsupported.gradientFills || evidence.unsupported.otherFills)
    note(
      `unsupported fills ignored: gradient×${evidence.unsupported.gradientFills}` +
        `${evidence.unsupported.otherFills ? ` / other×${evidence.unsupported.otherFills}` : ''}`,
    )
  if (evidence.unsupported.charts || evidence.unsupported.tables || evidence.unsupported.pictures)
    note(
      `unsupported elements styles ignored: charts×${evidence.unsupported.charts}` +
        ` / tables×${evidence.unsupported.tables} / pictures×${evidence.unsupported.pictures}`,
    )
  if (evidence.unsupported.alphaColors > 0)
    note(`alpha colors recorded but not used for role inference ×${evidence.unsupported.alphaColors}`)

  const keyRoles: PaletteKey[] = ['bgContent', 'inkOnLight', 'accent', 'bg']
  const overall = minConfidence(keyRoles.map((key) => roles[key].confidence))

  const templateRef = options.templateRef
  const baseSpec: StyleSpec = {
    v: 1,
    id: 'derived-template',
    label: templateRef ? `模板派生（${templateRef.split(/[\\/]/).pop() || templateRef}）` : '模板派生',
    source: 'derived',
    scenes: STYLE_SCENES.filter((scene) => fb.scenes?.includes(scene)),
    palette,
    font: { title: fontTitle.value, body: fontBody.value },
    scale: { ...scalePick.value },
    radius: fb.radius,
    decor: fb.decor,
    layouts: [...fb.layouts],
    confidence: overall,
    inferenceNotes: notes,
  }

  // chart：只有 fallback 预设自带 chart 且对提取的内容背景通过校验时才带上
  let spec: StyleSpec = baseSpec
  if (fb.chart?.series?.length) {
    const withChart: StyleSpec = { ...baseSpec, chart: { series: [...fb.chart.series] } }
    const checked = validateStyleSpec(withChart)
    const chartErrors = checked.errors.filter((issue) => issue.path.startsWith('chart'))
    if (chartErrors.length === 0) {
      spec = withChart
      note(`chart.series: fallback to ${fb.id}（第一版不提取图表配色）`)
    } else {
      note(`chart.series: 未采用 ${fb.id} 的 fallback 配色（对提取的内容背景校验不通过），保持旧单 accent 回退`)
    }
  } else {
    note(`chart.series: 未设置（fallback 预设 ${fb.id} 无 chart 配色，保持旧单 accent 回退）`)
  }

  const validation = validateStyleSpec(spec)
  const record: TemplateExtractionRecord = {
    ...(templateRef ? { templateRef } : {}),
    confidence: overall,
    inferenceNotes: notes,
    roles,
    fonts: { title: fontTitle, body: fontBody },
    scale: {
      value: { ...scalePick.value },
      source: scalePick.source,
      confidence: scalePick.confidence,
      ...(scalePick.fallbackPreset ? { fallbackPreset: scalePick.fallbackPreset } : {}),
      note: scalePick.note,
    },
    fallbackPreset: fb.id,
    unsupported: { ...evidence.unsupported },
    evidence,
  }

  return {
    spec,
    confidence: overall,
    inferenceNotes: notes,
    record,
    validation,
  }
}
