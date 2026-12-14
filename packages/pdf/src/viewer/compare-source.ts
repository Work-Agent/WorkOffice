// ─── 对比用逐页文本抽取（PDF.js → 行文本） ──────────────────────────
//
// 与搜索共用 pageEntryOf：保留 hasEOL 带来的行边界，并折叠 CJK 部首码位。
// 只读，不触碰工作字节。

import type { PDFDocumentProxy } from 'pdfjs-dist'
import { pageEntryOf } from '../shared/layout/page-entry'
import type { RawTextItem } from '../shared/text-types'

export const COMPARE_MAX_PAGES = 2000

export async function pageTextsOf(
  doc: PDFDocumentProxy,
  maxPages = COMPARE_MAX_PAGES,
): Promise<string[]> {
  const total = Math.min(doc.numPages, maxPages)
  const out: string[] = []
  for (let pageNo = 1; pageNo <= total; pageNo += 1) {
    try {
      const page = await doc.getPage(pageNo)
      const content = await page.getTextContent()
      out.push(pageEntryOf(content.items as RawTextItem[]).text)
    } catch {
      out.push('')
    }
  }
  return out
}
