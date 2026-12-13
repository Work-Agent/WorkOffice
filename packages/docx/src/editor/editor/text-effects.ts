import type { TextEffect, TextGlow } from '@genoffice/docx-engine'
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
}

export const DEFAULT_TEXT_EFFECTS: TextEffectsValue = {
  outline: { on: false, color: '000000', widthPt: 1, alpha: 1 },
  glow: { on: false, color: 'FFFF00', radiusPt: 4, alpha: 1 },
  effect: 'none',
}

/** docTextStyle 的 attrs（mark 上存 JSON 字符串）→ 对话框值 */
export function textEffectsValue(attrs: Record<string, unknown>): TextEffectsValue {
  const outline = attrs.textOutline ? parseTextOutlineAttr(String(attrs.textOutline)) : undefined
  const glow = attrs.glow ? parseGlowAttr(String(attrs.glow)) : undefined
  const effect = parseTextEffectAttr(attrs.textEffect)
  return {
    outline: outline
      ? { on: true, color: outline.color, widthPt: outline.widthPt, alpha: outline.alpha ?? 1 }
      : DEFAULT_TEXT_EFFECTS.outline,
    glow: glow
      ? { on: true, color: glow.color, radiusPt: glow.radiusPt, alpha: glow.alpha ?? 1 }
      : DEFAULT_TEXT_EFFECTS.glow,
    effect: effect ?? 'none',
  }
}

/** 对话框值 → setMark 的 patch（关掉的效果写 null，清掉文件里的值） */
export function textEffectsAttrs(value: TextEffectsValue): Record<string, unknown> {
  return {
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
