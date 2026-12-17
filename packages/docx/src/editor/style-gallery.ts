import type { Node as PmNode } from '@tiptap/pm/model'
import type { CSSProperties } from 'react'
import type { DocDefaults, StyleInfo, StyleUpsert } from '@genoffice/docx-engine'
import type { StringKey, TFunc } from './i18n/locale'
import { cssFontFamily } from './font-seam'

export type StyleMap = ReadonlyMap<string, StyleInfo>

const byPriorityThenName = (a: StyleInfo, b: StyleInfo): number =>
  (a.uiPriority ?? 0) - (b.uiPriority ?? 0) ||
  a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })

const listable = (info: StyleInfo): boolean =>
  (info.type === 'paragraph' || info.type === 'character') && !info.linkedCharShell

interface CanonicalStyleSpec {
  id: string
  name: RegExp
  level?: number
  /** Word's built-in size (half-points): card preview, and the definition written on first apply */
  sizeHalfPoints: number
  /** Word's built-in w:spacing w:before (twips), same purpose */
  spaceBeforeTwips: number
}

/**
 * Minimum standard paragraph styles every .docx must expose: body text and
 * headings 1-4, in this order. Word's own Quick Style gallery starts with them,
 * and a user has to be able to set a heading without first creating a style —
 * so a document that does not define one still gets a card for it.
 */
const BASELINE_QUICK_STYLES: CanonicalStyleSpec[] = [
  { id: 'Normal', name: /^normal$/i, sizeHalfPoints: 22, spaceBeforeTwips: 0 },
  { id: 'Heading1', name: /^heading\s*1$/i, level: 1, sizeHalfPoints: 32, spaceBeforeTwips: 240 },
  { id: 'Heading2', name: /^heading\s*2$/i, level: 2, sizeHalfPoints: 28, spaceBeforeTwips: 240 },
  { id: 'Heading3', name: /^heading\s*3$/i, level: 3, sizeHalfPoints: 26, spaceBeforeTwips: 160 },
  { id: 'Heading4', name: /^heading\s*4$/i, level: 4, sizeHalfPoints: 24, spaceBeforeTwips: 160 },
]

/** Word's built-in definition of a baseline style, for a document that lacks it */
function builtInBaselineStyle(spec: CanonicalStyleSpec): StyleInfo {
  if (spec.level === undefined)
    return { styleId: spec.id, name: spec.id, type: 'paragraph', isDefault: true, qFormat: true }
  return {
    styleId: spec.id,
    name: `heading ${spec.level}`,
    type: 'paragraph',
    headingLevel: spec.level,
    qFormat: true,
    uiPriority: 9,
    display: {
      bold: true,
      sizeHalfPoints: spec.sizeHalfPoints,
      spaceBeforeTwips: spec.spaceBeforeTwips,
      spaceAfterTwips: 120,
    },
  }
}

/** What the gallery lists when no document styles are known (tests, no open document) */
export const FALLBACK_STYLES: StyleMap = new Map<string, StyleInfo>(
  BASELINE_QUICK_STYLES.map((spec) => [spec.id, builtInBaselineStyle(spec)]),
)

const isBaselineSemantic = (info: StyleInfo): boolean =>
  info.styleId === 'Normal' ||
  (info.type === 'paragraph' &&
    ((info.headingLevel !== undefined && info.headingLevel >= 1 && info.headingLevel <= 4) ||
      /^heading\s*[1-4]$/i.test(info.name)))

/**
 * The five styles that must show in every document, in a fixed order: the
 * document's own definition when it has one, Word's built-in card otherwise.
 * Everything else in the gallery comes from the document itself.
 */
export function canonicalStyleEntries(styles: StyleMap): StyleInfo[] {
  const out: StyleInfo[] = []
  const seen = new Set<string>()
  const push = (info: StyleInfo | undefined): void => {
    if (!info || seen.has(info.styleId)) return
    seen.add(info.styleId)
    out.push(info)
  }

  for (const spec of BASELINE_QUICK_STYLES) {
    let info: StyleInfo | undefined
    if (spec.level !== undefined) {
      const id = headingStyleId(styles, spec.level)
      if (id) info = styles.get(id)
    } else {
      info = styles.get(spec.id)
      if (!info)
        info = [...styles.values()].find(
          (candidate) => candidate.type === 'paragraph' && candidate.isDefault,
        )
    }
    push(info ?? builtInBaselineStyle(spec))
  }
  return out
}

/**
 * Definition to write to styles.xml when a card for a baseline style the
 * document does not define is applied. Applying the card then materializes the
 * style (Word's latent styles behave the same way) instead of leaving a heading
 * paragraph whose w:pStyle nothing resolves on the next open.
 *
 * Null for a style the document already defines, for a character style, and for
 * Normal — body text is applied by clearing w:pStyle, which is what it means.
 */
export function baselineStyleUpsert(
  info: StyleInfo,
  styles: StyleMap | undefined,
): StyleUpsert | null {
  const level = info.headingLevel
  if (info.type !== 'paragraph' || !level || styles?.has(info.styleId)) return null
  const parent = defaultParagraphStyleId(styles) ?? (styles?.has('Normal') ? 'Normal' : undefined)
  const size = info.display?.sizeHalfPoints ?? 22
  return {
    styleId: info.styleId,
    type: 'paragraph',
    name: info.name,
    ...(parent ? { basedOn: parent, next: parent } : {}),
    quickFormat: true,
    rPr: { bold: true, sizeHalfPoints: size },
    pPr: {
      outlineLevel: level,
      keepNext: true,
      spaceBeforeTwips: info.display?.spaceBeforeTwips ?? (level <= 2 ? 240 : 160),
      spaceAfterTwips: info.display?.spaceAfterTwips ?? 120,
    },
  }
}

export function quickStyleEntries(styles: StyleMap, used: ReadonlySet<string>): StyleInfo[] {
  const baseline = canonicalStyleEntries(styles)
  const baseIds = new Set(baseline.map((info) => info.styleId))
  const extras = [...styles.values()].filter(
    (info) =>
      listable(info) &&
      !baseIds.has(info.styleId) &&
      !isBaselineSemantic(info) &&
      (info.qFormat ||
        (info.type === 'paragraph' && info.isDefault) ||
        (info.semiHidden && info.unhideWhenUsed && used.has(info.styleId))),
  )
  extras.sort(byPriorityThenName)
  return [...baseline, ...extras]
}

/**
 * Styles pane "All styles": the baseline cards first, then every other
 * paragraph and character style (Word lists latent built-ins here too).
 */
export function allStyleEntries(styles: StyleMap): StyleInfo[] {
  const baseline = canonicalStyleEntries(styles)
  const baseIds = new Set(baseline.map((info) => info.styleId))
  const rest = [...styles.values()]
    .filter((info) => listable(info) && !baseIds.has(info.styleId))
    .sort(byPriorityThenName)
  return [...baseline, ...rest]
}

/** The paragraph style Word applies to unstyled paragraphs (w:default), by id */
export function defaultParagraphStyleId(styles: StyleMap | undefined): string | undefined {
  if (!styles) return undefined
  for (const info of styles.values())
    if (info.type === 'paragraph' && info.isDefault) return info.styleId
  return undefined
}

/** The document's own "heading N" style (its id varies: Heading1, "1", localized ids) */
export function headingStyleId(styles: StyleMap | undefined, level: number): string | undefined {
  if (!styles) return undefined
  let fallback: string | undefined
  for (const info of styles.values()) {
    if (info.type !== 'paragraph' || info.headingLevel !== level || info.headingLevelInherited)
      continue
    if (/^heading\s*[1-9]$/i.test(info.name) || info.styleId === `Heading${level}`)
      return info.styleId
    fallback ??= info.styleId
  }
  return fallback
}

/**
 * Style ids the document body uses, for the gallery's unhide-when-used rule.
 * Only the candidates that can change the gallery are looked for (semiHidden
 * quick styles), and runs are scanned only when one of them is a character style.
 */
function blockStyleId(node: PmNode, styles: StyleMap): string | undefined {
  if (typeof node.attrs.styleId === 'string') return node.attrs.styleId
  if (node.type.name === 'docHeading') {
    const level = Number(node.attrs.level) || 1
    return headingStyleId(styles, level) ?? `Heading${level}`
  }
  return defaultParagraphStyleId(styles)
}

/** Styles pane "In use": every paragraph / character style some block or run resolves to */
export function collectAllUsedStyleIds(doc: PmNode | null, styles: StyleMap): Set<string> {
  const used = new Set<string>()
  if (!doc) return used
  doc.descendants((node) => {
    if (!node.isTextblock) return true
    const id = blockStyleId(node, styles)
    if (id) used.add(id)
    node.forEach((child) => {
      for (const m of child.marks) {
        if (m.type.name === 'docTextStyle' && typeof m.attrs.styleId === 'string')
          used.add(m.attrs.styleId)
      }
    })
    return false
  })
  return used
}

export interface DocRange {
  readonly from: number
  readonly to: number
}

/** Word's "Select All N Instance(s)": text ranges carrying a style. */
export function styleInstanceRanges(doc: PmNode, info: StyleInfo, styles: StyleMap): DocRange[] {
  const out: DocRange[] = []
  const push = (from: number, to: number) => {
    const last = out[out.length - 1]
    if (last && last.to === from) out[out.length - 1] = { from: last.from, to }
    else out.push({ from, to })
  }
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true
    if (info.type === 'character') {
      node.forEach((child, offset) => {
        const hit = child.marks.some(
          (m) => m.type.name === 'docTextStyle' && m.attrs.styleId === info.styleId,
        )
        if (hit) push(pos + 1 + offset, pos + 1 + offset + child.nodeSize)
      })
    } else if (node.content.size > 0 && blockStyleId(node, styles) === info.styleId) {
      push(pos + 1, pos + 1 + node.content.size)
    }
    return false
  })
  return out
}

export function collectUsedStyleIds(doc: PmNode | null, styles: StyleMap | undefined): Set<string> {
  const used = new Set<string>()
  if (!doc || !styles) return used
  const candidates = new Set<string>()
  let needRuns = false
  for (const info of styles.values()) {
    if (info.qFormat && info.semiHidden && info.unhideWhenUsed && listable(info)) {
      candidates.add(info.styleId)
      if (info.type === 'character') needRuns = true
    }
  }
  if (candidates.size === 0) return used
  const headingIds = new Map<number, string | undefined>()
  doc.descendants((node) => {
    if (!node.isTextblock) return true
    let id = typeof node.attrs.styleId === 'string' ? node.attrs.styleId : null
    if (!id && node.type.name === 'docHeading') {
      const level = Number(node.attrs.level) || 1
      if (!headingIds.has(level)) headingIds.set(level, headingStyleId(styles, level))
      id = headingIds.get(level) ?? null
    }
    if (id && candidates.has(id)) used.add(id)
    if (needRuns) {
      node.forEach((child) => {
        for (const m of child.marks) {
          const sid = m.type.name === 'docTextStyle' ? m.attrs.styleId : null
          if (typeof sid === 'string' && candidates.has(sid)) used.add(sid)
        }
      })
    }
    return false
  })
  return used
}

/** gallery / pane highlight: the character style at the caret wins, else the paragraph's style */
export function activeStyleKey(
  fs: { charStyleId: string | null; paraStyleId: string | null; headingLevel: number | null },
  styles: StyleMap | undefined,
): string {
  if (fs.charStyleId) return `char:${fs.charStyleId}`
  const paraId =
    fs.paraStyleId ??
    (fs.headingLevel !== null
      ? (headingStyleId(styles, fs.headingLevel) ?? `Heading${fs.headingLevel}`)
      : (defaultParagraphStyleId(styles) ?? 'Normal'))
  return `para:${paraId}`
}

export const styleKeyOf = (info: StyleInfo): string =>
  `${info.type === 'character' ? 'char' : 'para'}:${info.styleId}`

/** Word's built-in style names, localized like Word does in its gallery */
const BUILT_IN_LABELS: Record<string, StringKey> = {
  normal: 'ribbonStyleNormal',
  'no spacing': 'ribbonStyleNoSpacing',
  'heading 1': 'ribbonStyleHeading1',
  'heading 2': 'ribbonStyleHeading2',
  'heading 3': 'ribbonStyleHeading3',
  title: 'ribbonStyleTitle',
  subtitle: 'ribbonStyleSubtitle',
  'subtle emphasis': 'ribbonStyleSubtleEmphasis',
  emphasis: 'ribbonStyleEmphasis',
  'intense emphasis': 'ribbonStyleIntenseEmphasis',
  strong: 'ribbonStyleStrong',
  quote: 'ribbonStyleQuote',
  'intense quote': 'ribbonStyleIntenseQuote',
  'subtle reference': 'ribbonStyleSubtleReference',
  'intense reference': 'ribbonStyleIntenseReference',
  'book title': 'ribbonStyleBookTitle',
  'list paragraph': 'ribbonStyleListParagraph',
}

export function styleLabel(info: Pick<StyleInfo, 'name'>, t: TFunc): string {
  const name = info.name.trim()
  const key = BUILT_IN_LABELS[name.toLowerCase()]
  if (key) return t(key)
  const heading = /^heading\s*([1-9])$/i.exec(name)
  if (heading) return t('ribbonStyleHeadingN', { n: heading[1] })
  return name.charAt(0).toUpperCase() + name.slice(1)
}

/** card preview: the style's resolved face, weight, slant, color and caps at gallery scale */
export function stylePreviewCss(info: StyleInfo, docDefaults?: DocDefaults): CSSProperties {
  const d = info.display ?? {}
  const css: CSSProperties = {}
  const face = d.fontAscii ?? d.font
  if (face) css.fontFamily = cssFontFamily(face)
  if (info.type === 'paragraph') {
    const pt = (d.sizeHalfPoints ?? docDefaults?.sizeHalfPoints ?? 22) / 2
    css.fontSize = `${Math.min(20, Math.max(11, Math.round((pt * 15) / 11)))}px`
  }
  if (d.bold ?? docDefaults?.bold) css.fontWeight = 700
  if (d.italic ?? docDefaults?.italic) css.fontStyle = 'italic'
  const deco = [d.underline ? 'underline' : '', d.strike ? 'line-through' : ''].filter(Boolean)
  if (deco.length) css.textDecoration = deco.join(' ')
  if (d.caps === 'small') css.fontVariant = 'small-caps'
  else if (d.caps === 'all') css.textTransform = 'uppercase'
  const color = d.color ?? docDefaults?.color
  if (color && color !== 'auto') css.color = `#${color}`
  return css
}


export function paragraphStyleLabel(
  styleId: string | null,
  styles: StyleMap | undefined,
  t: TFunc,
): string {
  const id = styleId ?? defaultParagraphStyleId(styles) ?? 'Normal'
  const info = styles?.get(id) ?? FALLBACK_STYLES.get(id)
  if (info) return styleLabel(info, t)
  return styleLabel({ name: id.replace(/([a-z])([A-Z0-9])|([A-Z])([0-9])/g, '$1$3 $2$4') }, t)
}
