// ─── 查看器侧的文本导出 ──────────────────────────────────────────────
//
// 与 engine 的 pdf.read 共用同一套版面重建（shared/layout + GenOffice
// text-block），所以「复制/导出」与 agent 读到的段落/标题/表格口径一致。
// 只读：不写回 PDF，也不碰宿主文件 token。

import type { PDFDocumentProxy } from 'pdfjs-dist'
import { markdownTable } from '../shared/format'
import { buildDocumentLayout, buildPageLayout } from '../shared/layout'
import { pageEntryOf } from '../shared/layout/page-entry'
import type { PageLayout, RawTextItem } from '../shared/text-types'
import type { OcrPage } from '../shared/ocr-text'
import { countUnread } from '../shared/unread-chars'
import { extractPageRules } from './page-rules'
import type { PageRule } from '../shared/rule-geom'

const MAX_EXPORT_PAGES = 2000
/** 最多为多少页读一次 operator list（取真实表格线）；其余页用文本聚类。 */
const MAX_RULE_PAGES = 120
/** 文本项太少的页（封面、插图）不值得为表格线多跑一次 operator list。 */
const MIN_RULE_ITEMS = 24

export interface ExtractedDocument {
  pages: PageLayout[]
  text: string
  markdown: string
  truncated: boolean
  failedPages: number[]
  textless: number
  /** 文本里无法解码的字符数（字体缺 ToUnicode / 缺字形） */
  unread: number
}

function plainTextOf(pages: PageLayout[]): string {
  return pages
    .filter((page) => page.blocks.some((block) => block.text.trim()))
    .map((page) => {
      const body = page.blocks
        .map((block) => block.text)
        .filter(Boolean)
        .join('\n\n')
      return `--- Page ${page.page} ---\n\n${body}`
    })
    .join('\n\n')
    .trim()
}

function markdownOf(pages: PageLayout[]): string {
  const lines: string[] = []
  for (const page of pages) {
    lines.push(`## Page ${page.page}`)
    for (const block of page.blocks) {
      if (block.type === 'heading') {
        lines.push(`${'#'.repeat(Math.min(6, (block.level ?? 1) + 1))} ${block.text}`)
      } else if (block.type === 'list') {
        lines.push(`- ${block.text}`)
      } else if (block.type === 'table') {
        lines.push(markdownTable(block.text))
      } else if (block.type === 'header' || block.type === 'footer') {
        lines.push(`_${block.type}: ${block.text}_`)
      } else if (block.type === 'figure') {
        lines.push('_(image-only page)_')
      } else if (block.text) {
        lines.push(block.text)
      }
    }
  }
  return lines.join('\n\n').trim()
}

export async function extractDocument(
  doc: PDFDocumentProxy,
  ocrPages: ReadonlyMap<number, OcrPage>,
): Promise<ExtractedDocument> {
  const total = Math.min(doc.numPages, MAX_EXPORT_PAGES)
  const pages: PageLayout[] = []
  const failedPages: number[] = []
  let ruleBudget = MAX_RULE_PAGES
  for (let pageNo = 1; pageNo <= total; pageNo += 1) {
    const ocr = ocrPages.get(pageNo)
    if (ocr) {
      pages.push(ocr.layout)
      continue
    }
    try {
      const page = await doc.getPage(pageNo)
      try {
        const view = page.view
        const width = Math.max(0, view[2]! - view[0]!)
        const height = Math.max(0, view[3]! - view[1]!)
        const content = await page.getTextContent()
        let rules: PageRule[] | undefined
        if (ruleBudget > 0 && content.items.length >= MIN_RULE_ITEMS) {
          ruleBudget -= 1
          // 表格线只用来校正列边界；读不到就回退纯文本聚类。
          rules = await extractPageRules(page).catch(() => [])
        }
        pages.push(
          buildPageLayout(
            pageEntryOf(content.items as unknown as RawTextItem[]),
            pageNo,
            width,
            height,
            rules,
          ),
        )
      } finally {
        page.cleanup()
      }
    } catch {
      failedPages.push(pageNo)
    }
  }
  const decorated = buildDocumentLayout(pages)
  const text = plainTextOf(decorated)
  return {
    pages: decorated,
    text,
    markdown: markdownOf(decorated),
    truncated: doc.numPages > total || failedPages.length > 0,
    failedPages,
    textless: pages.filter((page) => !page.blocks.some((block) => block.text.trim())).length,
    unread: countUnread(text),
  }
}

/** 复制到剪贴板：优先 async clipboard，失败退回隐藏 textarea（旧宿主窗口）。 */
export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.append(area)
  area.select()
  try {
    if (!document.execCommand('copy')) throw new Error('copy command rejected')
  } finally {
    area.remove()
  }
}

export function downloadText(
  name: string,
  text: string,
  extension: 'txt' | 'md',
  mime: string,
  suffix = '',
): void {
  const base = name.replace(/\.pdf$/i, '') || 'document'
  const blob = new Blob([text], { type: `${mime};charset=utf-8` })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `${base}${suffix}.${extension}`
  anchor.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** 下载任意二进制（附件导出用）；不经过宿主 save token。 */
export function downloadBytes(name: string, bytes: Uint8Array, mime = 'application/octet-stream'): void {
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  const blob = new Blob([buffer], { type: mime })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name || 'attachment.bin'
  anchor.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
