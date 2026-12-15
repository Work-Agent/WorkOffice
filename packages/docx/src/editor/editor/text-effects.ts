import type { TextEffect, TextGlow, TextReflection } from '@genoffice/docx-engine'

/** w14 效果的「编辑者设定」包（Run.fxOwn）：只有它会被写进文件 */
export interface FxOwnPatch {
  outline?: { color: string; widthPt: number; alpha?: number } | null
  glow?: { color: string; radiusPt: number; alpha?: number } | null
  reflection?: TextReflection | null
}
import { parseTextOutlineAttr } from './text-outline'

const TEXT_EFFECTS: ReadonlySet<string> = new Set(['outline', 'emboss', 'imprint', 'shadow'])

export function parseTextEffectAttr(raw: unknown): TextEffect | undefined {
  return typeof raw === 'string' && TEXT_EFFECTS.has(raw) ? (raw as TextEffect) : undefined
}

/** Word draws embossed/engraved glyphs in the paper colour: only the offset shadow shows */
export function paperColorEffect(effect: TextEffect | undefined): boolean {
  return effect === 'emboss' || effect === 'imprint'
}

export function textEffectDecls(effect: TextEffect): string[] {
  switch (effect) {
    case 'outline':
      return ['-webkit-text-stroke:0.5px currentColor', '-webkit-text-fill-color:transparent']
    case 'emboss':
      return ['color:var(--docs-paper)', 'text-shadow:1px 1px 0 var(--docs-paper-ink-mid)']
    case 'imprint':
      return ['color:var(--docs-paper)', 'text-shadow:-1px -1px 0 var(--docs-paper-ink-mid)']
    case 'shadow':
      return ['text-shadow:1px 1px 0 var(--docs-paper-ink-soft)']
  }
}

function cssColor(hex: string, alpha: number | undefined): string {
  const n = parseInt(hex, 16)
  return alpha !== undefined && alpha < 1
    ? `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`
    : `#${hex}`
}

/** two blur layers: one Gaussian alone fades far below Word's dense halo */
export function glowDecl(glow: TextGlow): string {
  const c = cssColor(glow.color, glow.alpha)
  return `text-shadow:0 0 ${glow.radiusPt / 2}pt ${c},0 0 ${glow.radiusPt}pt ${c}`
}

/** w14:reflection 的映像：镜像在下方的渐变（Word 的「映像」） */
export function reflectionDecl(reflection: TextReflection): string {
  const clear = Math.round((1 - reflection.endPos) * 100)
  return (
    `-webkit-box-reflect:below ${reflection.distPt}pt ` +
    `linear-gradient(transparent ${clear}%,rgba(0,0,0,${reflection.startAlpha}))`
  )
}

export function parseReflectionAttr(raw: string): TextReflection | undefined {
  try {
    const r = JSON.parse(raw) as Partial<TextReflection>
    if (typeof r.startAlpha !== 'number' || typeof r.endPos !== 'number') return undefined
    return {
      startAlpha: r.startAlpha,
      endPos: r.endPos,
      blurPt: typeof r.blurPt === 'number' ? r.blurPt : 0,
      distPt: typeof r.distPt === 'number' ? r.distPt : 0,
    }
  } catch {
    return undefined
  }
}

/** Word 的三个映像预设：紧密 / 半 / 全（贴着文字的那一部分越来越长） */
export const REFLECTION_PRESETS: ReadonlyArray<{
  id: 'tight' | 'half' | 'full'
  reflection: TextReflection
}> = [
  { id: 'tight', reflection: { startAlpha: 0.52, endPos: 0.35, blurPt: 0.5, distPt: 0 } },
  { id: 'half', reflection: { startAlpha: 0.5, endPos: 0.55, blurPt: 0.5, distPt: 0 } },
  { id: 'full', reflection: { startAlpha: 0.5, endPos: 0.9, blurPt: 0.5, distPt: 0 } },
]

export function sameReflection(a: TextReflection, b: TextReflection): boolean {
  return (
    a.startAlpha === b.startAlpha &&
    a.endPos === b.endPos &&
    a.blurPt === b.blurPt &&
    a.distPt === b.distPt
  )
}

export function doubleStrikeDecl(): string {
  return 'text-decoration:line-through double'
}

export function parseGlowAttr(raw: string): TextGlow | undefined {
  try {
    const g = JSON.parse(raw) as Partial<TextGlow>
    if (typeof g.color !== 'string' || typeof g.radiusPt !== 'number') return undefined
    return {
      color: g.color,
      radiusPt: g.radiusPt,
      ...(g.alpha !== undefined ? { alpha: g.alpha } : {}),
    }
  } catch {
    return undefined
  }
}

export function positionDecl(halfPoints: number): string {
  return `vertical-align:${halfPoints / 2}pt`
}

/** w:w on a whitespace-free run: {s: scale factor, gapEm: estimated width change in em} */
export interface CharScaleX {
  s: number
  gapEm: number
}

export function charScaleXAttr(text: string, scalePct: number, perCharEm: number): string {
  const chars = [...text].length
  return JSON.stringify({
    s: scalePct / 100,
    gapEm: Math.round(perCharEm * chars * 1000) / 1000,
  })
}

/** glyphs compress like Word; the negative margin hands the saved width back to the line.
 *  text-indent:0 — the block would inherit a hanging indent and shrink-to-fit
 *  to zero width, piling every glyph onto one spot */
export function charScaleXDecls(json: string): string[] {
  let v: Partial<CharScaleX>
  try {
    v = JSON.parse(json) as Partial<CharScaleX>
  } catch {
    return []
  }
  if (typeof v.s !== 'number' || typeof v.gapEm !== 'number' || !(v.s > 0)) return []
  return [
    'display:inline-block',
    `transform:scaleX(${v.s})`,
    'transform-origin:0 50%',
    `margin-right:${v.gapEm}em`,
    'text-indent:0',
  ]
}

/** text-align for a paragraph w:jc; distribute spreads every line, the last one included */
export function textAlignDecl(align: string): string {
  return align === 'distribute'
    ? 'text-align:justify;text-align-last:justify;text-justify:distribute'
    : `text-align:${align}`
}

/** 「文字效果」对话框的值：w14 轮廓 / w14 发光 / 旧式效果（w:outline|emboss|imprint|shadow） */
export interface TextEffectsValue {
  outline: { on: boolean; color: string; widthPt: number; alpha: number }
  glow: { on: boolean; color: string; radiusPt: number; alpha: number }
  effect: TextEffect | 'none'
  /** w14:reflection（映像）：透明起点/露出比例/模糊/间距 */
  reflection: { on: boolean; startAlpha: number; endPos: number; blurPt: number; distPt: number }
}

export const DEFAULT_TEXT_EFFECTS: TextEffectsValue = {
  outline: { on: false, color: '000000', widthPt: 1, alpha: 1 },
  glow: { on: false, color: 'FFFF00', radiusPt: 4, alpha: 1 },
  effect: 'none',
  reflection: { on: false, startAlpha: 0.5, endPos: 0.55, blurPt: 0.5, distPt: 0 },
}

/** docTextStyle 的 attrs（mark 上存 JSON 字符串）→ 对话框值 */
export function textEffectsValue(attrs: Record<string, unknown>): TextEffectsValue {
  const outline = attrs.textOutline ? parseTextOutlineAttr(String(attrs.textOutline)) : undefined
  const glow = attrs.glow ? parseGlowAttr(String(attrs.glow)) : undefined
  const effect = parseTextEffectAttr(attrs.textEffect)
  const reflection = attrs.textReflection
    ? parseReflectionAttr(String(attrs.textReflection))
    : undefined
  return {
    outline: outline
      ? { on: true, color: outline.color, widthPt: outline.widthPt, alpha: outline.alpha ?? 1 }
      : DEFAULT_TEXT_EFFECTS.outline,
    glow: glow
      ? { on: true, color: glow.color, radiusPt: glow.radiusPt, alpha: glow.alpha ?? 1 }
      : DEFAULT_TEXT_EFFECTS.glow,
    effect: effect ?? 'none',
    reflection: reflection
      ? { on: true, ...reflection }
      : DEFAULT_TEXT_EFFECTS.reflection,
  }
}

/** 对话框值 → Run.fxOwn：引擎只把 fxOwn 里的效果写进 w:rPr（w14:glow / textOutline / reflection） */
export function fxOwnOf(value: TextEffectsValue): FxOwnPatch {
  const reflection = value.reflection ?? DEFAULT_TEXT_EFFECTS.reflection
  return {
    outline: value.outline.on
      ? {
          color: value.outline.color.replace(/^#/, '').toLowerCase(),
          widthPt: Math.max(0.25, value.outline.widthPt),
          ...(value.outline.alpha < 1 ? { alpha: value.outline.alpha } : {}),
        }
      : null,
    glow: value.glow.on
      ? {
          color: value.glow.color.replace(/^#/, '').toLowerCase(),
          radiusPt: Math.max(0.5, value.glow.radiusPt),
          ...(value.glow.alpha < 1 ? { alpha: value.glow.alpha } : {}),
        }
      : null,
    reflection: reflection.on
      ? {
          startAlpha: reflection.startAlpha,
          endPos: reflection.endPos,
          blurPt: Math.max(0, reflection.blurPt),
          distPt: Math.max(0, reflection.distPt),
        }
      : null,
  }
}

export function parseFxOwnAttr(raw: unknown): FxOwnPatch | undefined {
  if (typeof raw !== 'string' || !raw) return undefined
  try {
    const v = JSON.parse(raw) as FxOwnPatch
    if (!v || typeof v !== 'object') return undefined
    return v
  } catch {
    return undefined
  }
}

/** 对话框值 → setMark 的 patch（关掉的效果写 null，清掉文件里的值） */
export function textEffectsAttrs(value: TextEffectsValue): Record<string, unknown> {
  const reflection = value.reflection ?? DEFAULT_TEXT_EFFECTS.reflection
  return {
    fxOwn: JSON.stringify(fxOwnOf(value)),
    textOutline: value.outline.on
      ? JSON.stringify({
          color: value.outline.color.replace(/^#/, '').toLowerCase(),
          widthPt: Math.max(0.25, value.outline.widthPt),
          ...(value.outline.alpha < 1 ? { alpha: value.outline.alpha } : {}),
        })
      : null,
    glow: value.glow.on
      ? JSON.stringify({
          color: value.glow.color.replace(/^#/, '').toLowerCase(),
          radiusPt: Math.max(0.5, value.glow.radiusPt),
          ...(value.glow.alpha < 1 ? { alpha: value.glow.alpha } : {}),
        })
      : null,
    textEffect: value.effect === 'none' ? null : value.effect,
    textReflection: reflection.on
      ? JSON.stringify({
          startAlpha: reflection.startAlpha,
          endPos: reflection.endPos,
          blurPt: Math.max(0, reflection.blurPt),
          distPt: Math.max(0, reflection.distPt),
        })
      : null,
  }
}

/** 旧式效果的可选项（Word 的「文字效果」下拉） */
export const LEGACY_TEXT_EFFECTS: ReadonlyArray<TextEffect | 'none'> = [
  'none',
  'outline',
  'shadow',
  'emboss',
  'imprint',
]
