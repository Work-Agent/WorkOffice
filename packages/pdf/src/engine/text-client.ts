import { messageOf, type PdfFile } from './ref'
import { runWorker } from './text-worker'
import {
  ocrLayoutOf as ocrLayoutOfService,
  ocrTextOf as ocrTextOfService,
  ocrFindInPdf as ocrFindInPdfService,
} from './ocr/service'
import type {
  FindHit,
  PageLayout,
  ExtractResult,
} from '../shared/text-types'
import type {
  FindResult,
  OutlineItem,
  PageInfo,
  PagesResult,
  ProbeResult,
  TextResult,
  TextTask,
} from './text'

const MAX_TEXT_PAGES = 2000
const MAX_TEXT_CHARS = 200_000
const PER_PAGE_CHARS = 20_000

export interface TextWindow {
  fromPage: number
  maxPages: number
}

/** 指定页/页窗文本（pdf.read text 用），不写缓存。 */
export function pagesText(
  file: PdfFile,
  pages: number[],
  chars = PER_PAGE_CHARS,
  password?: string,
): Promise<TextResult> {
  return runWorker<TextResult>({
    kind: 'text',
    path: file.path,
    pages,
    maxPages: Math.max(1, pages.length),
    maxChars: chars,
    perPageChars: chars,
    ...(password ? { password } : {}),
  })
}

/** 从 fromPage 起按页取文本；cursor 续读用它。 */
export function windowText(
  file: PdfFile,
  window: TextWindow,
  chars = PER_PAGE_CHARS,
  password?: string,
  withPositions = false,
): Promise<TextResult> {
  return runWorker<TextResult>({
    kind: 'text',
    path: file.path,
    pages: 'all',
    fromPage: window.fromPage,
    maxPages: window.maxPages,
    maxChars: chars,
    perPageChars: chars,
    withPositions,
    ...(password ? { password } : {}),
  })
}

/** 结构化版面（blocks / tables 用）。 */
export function layoutOf(
  file: PdfFile,
  window: { page?: number; fromPage?: number; maxPages: number },
  options: { password?: string; docHash?: string; what?: string } = {},
): Promise<ExtractResult> {
  return runWorker<ExtractResult>({
    kind: 'layout',
    path: file.path,
    page: window.page,
    fromPage: window.fromPage,
    maxPages: window.maxPages,
    ...(options.password ? { password: options.password } : {}),
    ...(options.docHash ? { docHash: options.docHash } : {}),
    ...(options.what ? { what: options.what } : {}),
  })
}

/** 页窗内查找：逐页匹配，只回命中。 */
export function findInPdf(
  file: PdfFile,
  window: { page?: number; fromPage?: number; maxPages: number },
  query: {
    text: string
    mode?: 'literal' | 'regex'
    caseSensitive?: boolean
    wholeWord?: boolean
    maxPerPage?: number
    limit: number
  },
  password?: string,
): Promise<FindResult> {
  return runWorker<FindResult>({
    kind: 'find',
    path: file.path,
    page: window.page,
    fromPage: window.fromPage,
    maxPages: window.maxPages,
    query: query.text,
    mode: query.mode,
    caseSensitive: query.caseSensitive,
    wholeWord: query.wholeWord,
    maxPerPage: query.maxPerPage,
    limit: query.limit,
    ...(password ? { password } : {}),
  })
}

export function ocrLayoutOf(
  file: PdfFile,
  window: { page?: number; fromPage?: number; maxPages: number },
  options: {
    password?: string
    docHash?: string
    langs?: string[]
    what?: 'blocks' | 'tables'
    forceOcr?: boolean
    retainLowConfidence?: boolean
  } = {},
): Promise<ExtractResult & { source?: 'ocr'; confidence?: number; warnings?: string[] }> {
  return ocrLayoutOfService(file, window, options)
}

export function ocrTextOf(
  file: PdfFile,
  page: number,
  options: {
    password?: string
    docHash?: string
    langs?: string[]
    forceOcr?: boolean
    retainLowConfidence?: boolean
  } = {},
): Promise<TextResult> {
  return ocrTextOfService(file, page, options)
}

export function ocrFindInPdf(
  file: PdfFile,
  window: { page?: number; fromPage?: number; maxPages: number },
  query: {
    text: string
    mode?: 'literal' | 'regex' | 'field'
    caseSensitive?: boolean
    wholeWord?: boolean
    maxPerPage?: number
    limit: number
  },
  options: {
    password?: string
    docHash?: string
    langs?: string[]
    forceOcr?: boolean
    retainLowConfidence?: boolean
  } = {},
): Promise<FindResult & { warnings?: string[] }> {
  return ocrFindInPdfService(file, window, query, options)
}

export function outlineOf(file: PdfFile, password?: string): Promise<OutlineItem[]> {
  return runWorker<OutlineItem[]>({
    kind: 'outline',
    path: file.path,
    ...(password ? { password } : {}),
  })
}

export function pageInfoOf(file: PdfFile, limit: number, password?: string): Promise<PagesResult> {
  return runWorker<PagesResult>({
    kind: 'pages',
    path: file.path,
    limit,
    ...(password ? { password } : {}),
  })
}

export function probeOf(file: PdfFile, password?: string): Promise<ProbeResult> {
  return runWorker<ProbeResult>({
    kind: 'probe',
    path: file.path,
    pages: 5,
    ...(password ? { password } : {}),
  })
}

// ─── 全文文本缓存（只给摘要 / 兼容路径；find 不再用它） ─────────────

interface CacheEntry {
  key: string
  result: TextResult
}

const textCache = new Map<string, CacheEntry>()

function keyOf(file: PdfFile): string {
  return `${file.size}:${file.mtimeMs}`
}

function remember(ref: string, key: string, result: TextResult): void {
  textCache.delete(ref)
  textCache.set(ref, { key, result })
  while (textCache.size > 2) {
    const first = textCache.keys().next().value
    if (first === undefined) break
    textCache.delete(first)
  }
}

/** 全文（兼容旧调用；grep 已改为页窗 find）。 */
export async function textOf(file: PdfFile): Promise<TextResult> {
  const key = keyOf(file)
  const cached = textCache.get(file.ref)
  if (cached?.key === key) return cached.result
  const result = await runWorker<TextResult>({
    kind: 'text',
    path: file.path,
    pages: 'all',
    maxPages: MAX_TEXT_PAGES,
    maxChars: MAX_TEXT_CHARS,
    perPageChars: PER_PAGE_CHARS,
  })
  remember(file.ref, key, result)
  return result
}

export function invalidateText(ref?: string): void {
  if (ref) textCache.delete(ref)
  else textCache.clear()
}

export type { FindHit, PageLayout, ExtractResult, OutlineItem, PageInfo, PagesResult, TextResult }
