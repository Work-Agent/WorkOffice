/**
 * 中文版式 ▸ 排版选项（文档级，word/settings.xml）：
 *   w:characterSpacingControl            行尾标点压缩（可连带压缩日文假名）
 *   w:strictFirstAndLastChars            Word 的「严格」禁则（只影响日文）
 *   w:noLineBreaksBefore / After         自定义禁则表（含语言）
 *
 * 引擎 pin 能解析这些设置但本地保存面走 `partXml`（与断字/绘图网格同一手法），
 * 所以这里自己读写 settings.xml 的这几个元素。
 */
import { removeSettingsElement, writeSettingsBlock } from './settings-blocks'

export interface AsianTypography {
  /** 压缩行尾标点（w:characterSpacingControl = compressPunctuation*） */
  compressPunctuation: boolean
  /** 同时压缩日文假名（compressPunctuationAndJapaneseKana） */
  compressKana: boolean
  /** 严格首尾字符禁则（w:strictFirstAndLastChars，只影响日文） */
  strictKinsoku: boolean
  /** 自定义禁则表（w:noLineBreaksBefore / w:noLineBreaksAfter） */
  customKinsoku: boolean
  /** 不许出现在行首的字符 */
  before: string
  /** 不许出现在行尾的字符 */
  after: string
  /** 禁则表的语言（w:lang） */
  lang: string
}

export const DEFAULT_ASIAN_TYPOGRAPHY: AsianTypography = {
  compressPunctuation: false,
  compressKana: false,
  strictKinsoku: false,
  customKinsoku: false,
  before: '',
  after: '',
  lang: 'ja-JP',
}

// CT_Settings 顺序：设完的元素要插在它后面那些元素之前
const AFTER_CSC = [
  'printTwoOnOne',
  'strictFirstAndLastChars',
  'noLineBreaksAfter',
  'noLineBreaksBefore',
  'savePreviewPicture',
]
const AFTER_STRICT = ['noLineBreaksAfter', 'noLineBreaksBefore', 'savePreviewPicture']
const AFTER_AFTER = ['noLineBreaksBefore', 'savePreviewPicture']
const AFTER_BEFORE = ['savePreviewPicture']

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const decode = (s: string): string =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&')

const attrOf = (tag: string | undefined, name: string): string | undefined =>
  tag ? new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1] : undefined

/** settings.xml → 版式设置；文件哪一项都没写时 undefined */
export function parseAsianTypography(xml: string): AsianTypography | undefined {
  const cscTag = /<w:characterSpacingControl\b[^>]*\/?>/.exec(xml)?.[0]
  const strictTag = /<w:strictFirstAndLastChars\b[^>]*\/?>/.exec(xml)?.[0]
  const beforeTag = /<w:noLineBreaksBefore\b[^>]*\/?>/.exec(xml)?.[0]
  const afterTag = /<w:noLineBreaksAfter\b[^>]*\/?>/.exec(xml)?.[0]
  if (!cscTag && !strictTag && !beforeTag && !afterTag) return undefined
  const csc = decode(attrOf(cscTag, 'w:val') ?? '')
  const strictVal = attrOf(strictTag, 'w:val')
  const strict = !!strictTag && (strictVal === undefined || !/^(?:0|false|off)$/.test(strictVal))
  const custom = !!(beforeTag || afterTag)
  return {
    compressPunctuation:
      csc === 'compressPunctuation' || csc === 'compressPunctuationAndJapaneseKana',
    compressKana: csc === 'compressPunctuationAndJapaneseKana',
    strictKinsoku: strict,
    customKinsoku: custom,
    before: decode(attrOf(beforeTag, 'w:val') ?? ''),
    after: decode(attrOf(afterTag, 'w:val') ?? ''),
    lang: decode(attrOf(beforeTag, 'w:lang') ?? attrOf(afterTag, 'w:lang') ?? '') || 'ja-JP',
  }
}

/** 版式设置 → settings.xml；null / 关掉的项把元素删掉（回到 Word 默认） */
export function applyAsianTypography(xml: string, value: AsianTypography | null): string {
  let out = xml
  const csc =
    value && value.compressPunctuation
      ? `<w:characterSpacingControl w:val="${
          value.compressKana ? 'compressPunctuationAndJapaneseKana' : 'compressPunctuation'
        }"/>`
      : null
  out = writeSettingsBlock(out, 'characterSpacingControl', csc, AFTER_CSC)
  out = writeSettingsBlock(
    out,
    'strictFirstAndLastChars',
    value && value.strictKinsoku ? '<w:strictFirstAndLastChars/>' : null,
    AFTER_STRICT,
  )
  const custom =
    value && value.customKinsoku && (value.before.trim() !== '' || value.after.trim() !== '')
      ? value
      : null
  const lang = esc((custom?.lang ?? '').trim() || DEFAULT_ASIAN_TYPOGRAPHY.lang)
  out = writeSettingsBlock(
    out,
    'noLineBreaksAfter',
    custom ? `<w:noLineBreaksAfter w:lang="${lang}" w:val="${esc(custom!.after)}"/>` : null,
    AFTER_AFTER,
  )
  out = writeSettingsBlock(
    out,
    'noLineBreaksBefore',
    custom ? `<w:noLineBreaksBefore w:lang="${lang}" w:val="${esc(custom!.before)}"/>` : null,
    AFTER_BEFORE,
  )
  return out
}

/** 版式设置是否有内容可写（全是默认时保存可以跳过） */
export function isEmptyAsianTypography(value: AsianTypography | null | undefined): boolean {
  if (!value) return true
  return (
    !value.compressPunctuation &&
    !value.strictKinsoku &&
    !(value.customKinsoku && (value.before.trim() !== '' || value.after.trim() !== ''))
  )
}

export { removeSettingsElement }
