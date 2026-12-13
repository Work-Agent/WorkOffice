import type { PDFDocumentProxy } from 'pdfjs-dist'
import { normalizeSearchText, searchSnippet } from '../../../../shared/search'
import { pageEntryOf } from '../shared/layout/page-entry'
import { foldRadicals } from '../shared/radicals'
import { searchPage } from '../shared/match'
import type { RawTextItem, Rect } from '../shared/text-types'
import type { PageEntry } from '../shared/vendor'

export { foldCase, isWordChar } from '../shared/text-fold'

export interface SearchMatch {
  pageIndex: number
  rects: Rect[]
  context: string
}

export type SearchIndex = (PageEntry | undefined)[]

export const MAX_MATCHES = 1000
export const MAX_INDEX_PAGES = 2000
export const MAX_INDEX_CHARS = 4_000_000

export interface SearchOptions {
  matchCase?: boolean
  wholeWord?: boolean
}

export async function buildSearchIndex(
  doc: PDFDocumentProxy,
  onProgress: (pageNumber: number, total: number) => boolean,
): Promise<SearchIndex> {
  const total = Math.min(doc.numPages, MAX_INDEX_PAGES)
  const entries: SearchIndex = []
  let chars = 0
  for (let n = 1; n <= total; n++) {
    try {
      const page = await doc.getPage(n)
      const content = await page.getTextContent()
      const entry = pageEntryOf(content.items as RawTextItem[])
      chars += entry.text.length
      entries.push(entry)
    } catch {
      entries.push(undefined)
    }
    if (!onProgress(n, total) || chars >= MAX_INDEX_CHARS) break
  }
  return entries
}

export function searchInIndex(
  index: SearchIndex,
  query: string,
  { matchCase = false, wholeWord = false }: SearchOptions = {},
): SearchMatch[] {
  const needle = normalizeSearchText(foldRadicals(query), matchCase)
  if (!needle) return []
  const matches: SearchMatch[] = []
  for (let pageIndex = 0; pageIndex < index.length; pageIndex++) {
    const entry = index[pageIndex]
    if (!entry) continue
    for (const hit of searchPage(entry, needle, matchCase, wholeWord)) {
      if (hit.rects.length === 0) continue
      matches.push({
        pageIndex,
        rects: hit.rects,
        context: searchSnippet(entry.text, hit.start, hit.end, 20, 20),
      })
      if (matches.length > MAX_MATCHES) return matches
    }
  }
  return matches
}
