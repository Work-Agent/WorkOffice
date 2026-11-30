/**
 * 新建文档默认版式：把插件设置里的纸张 / 方向 / 页边距写进 seed.docx。
 *
 * 只改 `word/document.xml` 的最后一组 `<w:sectPr>` 里的 `w:pgSz` / `w:pgMar`，
 * 其它条目原样回写（OOXML 是 zip 包，重打包保持顺序即可）。
 * 引擎在主进程运行，读写都用 fflate，不依赖编辑器模块。
 */

import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'

import {
  MARGIN_TWIPS,
  PAPER_TWIPS,
  normalizeSettings,
  type DocxSettings,
} from '../shared/settings'

function pageSize(settings: DocxSettings): { w: number; h: number; landscape: boolean } {
  const paper = PAPER_TWIPS[settings.newDocument.paper]
  const landscape = settings.newDocument.orientation === 'landscape'
  return landscape
    ? { w: paper.height, h: paper.width, landscape: true }
    : { w: paper.width, h: paper.height, landscape: false }
}

function rewrite(tag: string, attributes: Record<string, number | string>): string {
  let next = tag
  for (const [name, value] of Object.entries(attributes)) {
    const pattern = new RegExp(`\\bw:${name}="[^"]*"`)
    next = pattern.test(next)
      ? next.replace(pattern, `w:${name}="${value}"`)
      : next.replace(/\/>$/, ` w:${name}="${value}"/>`)
  }
  return next
}

/** 返回新的 docx 字节；没有 sectPr 时原样返回（损坏文档不在新建路径上）。 */
export function applyNewDocumentDefaults(bytes: Uint8Array, rawSettings: unknown): Uint8Array {
  const settings = normalizeSettings(rawSettings)
  const { w, h, landscape } = pageSize(settings)
  const margins = MARGIN_TWIPS[settings.newDocument.margins]

  const archive = unzipSync(bytes)
  const document = archive['word/document.xml']
  if (!document) return bytes

  let xml = strFromU8(document)
  let touched = false

  xml = xml.replace(/<w:pgSz\b[^>]*\/>/g, (tag) => {
    touched = true
    const next = rewrite(tag, { w, h })
    if (!landscape) return next.replace(/\sw:orient="[^"]*"/, '')
    return /w:orient=/.test(next) ? next.replace(/w:orient="[^"]*"/, 'w:orient="landscape"') : next.replace(/\/>$/, ' w:orient="landscape"/>')
  })

  xml = xml.replace(/<w:pgMar\b[^>]*\/>/g, (tag) =>
    rewrite(tag, {
      top: margins.top,
      right: margins.right,
      bottom: margins.bottom,
      left: margins.left,
    }),
  )

  if (!touched) return bytes

  const next: Record<string, Uint8Array> = {}
  for (const [name, data] of Object.entries(archive)) {
    next[name] = name === 'word/document.xml' ? strToU8(xml) : data
  }
  // `[Content_Types].xml` 放最前，Word / WPS 都更宽容。
  const ordered: Record<string, Uint8Array> = {}
  if (next['[Content_Types].xml']) ordered['[Content_Types].xml'] = next['[Content_Types].xml']!
  for (const [name, data] of Object.entries(next)) {
    if (name !== '[Content_Types].xml') ordered[name] = data
  }
  return zipSync(ordered)
}
