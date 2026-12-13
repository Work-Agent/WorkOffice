/**
 * 断字（布局 ▸ 页面设置 ▸ 断字 ▸ 断字选项 / 自动断字）。
 *
 * 落盘是 `word/settings.xml` 的四项（引擎 pin 能解析 settings 文本，但保存面没有
 * 写入口，与 `drawing-grid.ts` 同一手法）：
 *   w:autoHyphenation        自动断字
 *   w:consecutiveHyphenLimit 连续断字次数上限（0 = 无限制）
 *   w:hyphenationZone        断字区（twips）
 *   w:doNotHyphenateCaps     不断开大写单词
 *
 * 屏幕效果交给 CSS（`hyphens:auto` + `hyphenate-limit-chars`）；浏览器的断字规则与
 * Word 不完全一致，所以这只是显示层，保存的是 Word 的原始设置。
 */
import { removeSettingsElement, writeSettingsBlock } from './settings-blocks'

export interface Hyphenation {
  /** w:autoHyphenation */
  auto: boolean
  /** w:consecutiveHyphenLimit: 0 = 无限制 */
  limit: number
  /** w:hyphenationZone (twips) */
  zoneTwips: number
  /** w:doNotHyphenateCaps → true 表示「断开大写单词」（Word 的 checkbox 是反向） */
  caps: boolean
}

export const DEFAULT_HYPHENATION: Hyphenation = {
  auto: false,
  limit: 0,
  zoneTwips: 360,
  caps: true,
}

/** 断字元素之后可能出现的元素（CT_Settings 顺序） */
const HYPHENATION_SUCCESSORS = [
  'showEnvelope',
  'summaryLength',
  'clickAndTypeStyle',
  'defaultTableStyle',
  'evenAndOddHeaders',
  'bookFoldRevPrinting',
  'bookFoldPrinting',
  'bookFoldPrintingSheets',
  'drawingGridHorizontalSpacing',
  'doNotShadeFormData',
  'compat',
  'rsids',
] as const

const numVal = (xml: string, name: string): number | undefined => {
  const val = new RegExp(`<w:${name}\\b[^>]*\\sw:val="(-?\\d+)"`).exec(xml)?.[1]
  return val === undefined ? undefined : parseInt(val, 10)
}

const flagOn = (xml: string, name: string): boolean => {
  for (const m of xml.matchAll(new RegExp(`<w:${name}(?=[\\s/>])[^>]*>`, 'g'))) {
    const val = /\sw:val="([^"]*)"/.exec(m[0])?.[1]
    if (val === undefined || !/^(?:0|false|off)$/.test(val)) return true
  }
  return false
}

/** settings.xml 里的断字设置；文件没声明任何一项时 undefined */
export function parseHyphenation(xml: string): Hyphenation | undefined {
  const declared = /<w:(?:autoHyphenation|consecutiveHyphenLimit|hyphenationZone|doNotHyphenateCaps)(?=[\s/>])/.test(
    xml,
  )
  if (!declared) return undefined
  const auto = flagOn(xml, 'autoHyphenation')
  const caps = !flagOn(xml, 'doNotHyphenateCaps')
  const limit = numVal(xml, 'consecutiveHyphenLimit')
  const zone = numVal(xml, 'hyphenationZone')
  return {
    auto,
    limit: limit ?? DEFAULT_HYPHENATION.limit,
    zoneTwips: zone ?? DEFAULT_HYPHENATION.zoneTwips,
    caps,
  }
}

/** 把设置写进 settings.xml；null 清掉四项（回到 Word 默认） */
export function applyHyphenation(xml: string, value: Hyphenation | null): string {
  // 四个元素是连续的一段：先整段删掉，再按 CT_Settings 顺序写回
  let out = xml
  for (const name of [
    'autoHyphenation',
    'consecutiveHyphenLimit',
    'hyphenationZone',
    'doNotHyphenateCaps',
  ]) {
    out = removeSettingsElement(out, name)
  }
  if (!value) return out
  return writeSettingsBlock(out, 'autoHyphenation', hyphenationXml(value), HYPHENATION_SUCCESSORS)
}

/** 四项 → settings.xml 的一段（只写非默认项，keep 文件精简） */
export function hyphenationXml(value: Hyphenation): string {
  const parts: string[] = []
  if (value.auto) parts.push('<w:autoHyphenation/>')
  else parts.push('<w:autoHyphenation w:val="0"/>')
  if (value.limit > 0) parts.push(`<w:consecutiveHyphenLimit w:val="${Math.round(value.limit)}"/>`)
  parts.push(`<w:hyphenationZone w:val="${Math.max(0, Math.round(value.zoneTwips))}"/>`)
  if (!value.caps) parts.push('<w:doNotHyphenateCaps/>')
  return parts.join('')
}

/** 屏幕上模拟自动断字的 CSS（关闭时为空串） */
export function hyphenationCss(value: Hyphenation | null | undefined): string {
  if (!value?.auto) return ''
  const zonePt = Math.max(0, value.zoneTwips / 20)
  // Word 的断字区是行尾留白：用 hyphenate-limit-zone 的百分比近似（1in = 72pt）
  const zone = Math.max(0, Math.min(100, Math.round((zonePt / 72) * 100)))
  return [
    'hyphens:auto',
    `hyphenate-limit-zone:${zone}%`,
    value.limit > 0 ? `hyphenate-limit-chars:6 2 ${Math.max(1, value.limit + 1)}` : 'hyphenate-limit-chars:6 2 3',
  ].join(';')
}
