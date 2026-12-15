// ─── Word 大纲：.docx → 进大纲解析器的文本 ─────────────────────────────
//
// 只读 word/document.xml 与 word/styles.xml：标题样式（Heading 1..9 / 标题 1..9，
// 或段落自己的 w:outlineLvl）写成 `#` 行，其余段落原样保留。这样
// `parseOutline(text, 'markdown')` 就能把 Word 大纲变成一页页幻灯片。

import { strFromU8, unzipSync } from 'fflate'

const MAX_LEVEL = 6

function decodeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, '&')
}

/** a heading level from a style id or style name ("Heading 2", "标题 2", "heading2") */
function headingOf(value: string): number {
  const m = /(?:^|[^a-z])(?:heading|标题)\s*([1-9])/i.exec(value) ?? /^h([1-9])$/i.exec(value)
  if (!m) return 0
  return Math.min(MAX_LEVEL, Number(m[1]))
}

/** styleId → heading level from word/styles.xml */
function headingStyles(stylesXml: string): Map<string, number> {
  const out = new Map<string, number>()
  for (const m of stylesXml.matchAll(/<w:style\b[^>]*w:styleId="([^"]+)"[^>]*>([\s\S]*?)<\/w:style>/g)) {
    const id = m[1]!
    const body = m[2]!
    const name = /<w:name\b[^>]*w:val="([^"]*)"/.exec(body)?.[1] ?? ''
    const level = headingOf(name) || headingOf(id)
    const outline = /<w:outlineLvl\b[^>]*w:val="([0-9])"/.exec(body)?.[1]
    const fromOutline = outline !== undefined ? Math.min(MAX_LEVEL, Number(outline) + 1) : 0
    const final = level || fromOutline
    if (final) out.set(id, final)
  }
  return out
}

function paragraphText(body: string): string {
  let text = ''
  for (const m of body.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>/g)) {
    if (m[0].startsWith('<w:tab')) text += '\t'
    else if (m[0].startsWith('<w:br')) text += '\n'
    else text += decodeXml(m[1] ?? '')
  }
  return text
}

/** Flatten a .docx into outline text: headings as `#` lines, the rest as plain paragraphs. */
export function docxOutlineText(bytes: Uint8Array): string {
  const zip = unzipSync(bytes)
  const doc = zip['word/document.xml']
  if (!doc) return ''
  const xml = strFromU8(doc)
  const styles = zip['word/styles.xml'] ? headingStyles(strFromU8(zip['word/styles.xml'])) : null
  const lines: string[] = []
  for (const m of xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
    const body = m[1]!
    const text = paragraphText(body).trim()
    if (!text) continue
    const styleId = /<w:pStyle\b[^>]*w:val="([^"]*)"/.exec(body)?.[1] ?? ''
    const outline = /<w:outlineLvl\b[^>]*w:val="([0-9])"/.exec(body)?.[1]
    const level =
      (styleId ? (styles?.get(styleId) ?? headingOf(styleId)) : 0) ||
      (outline !== undefined ? Math.min(MAX_LEVEL, Number(outline) + 1) : 0)
    if (level > 0) lines.push(`${'#'.repeat(level)} ${text}`)
    else lines.push(text)
  }
  return lines.join('\n')
}
