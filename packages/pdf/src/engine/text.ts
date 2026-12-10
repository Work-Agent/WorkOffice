// ─── PDF 文本抽取（worker 入口） ──────────────────────────────────────
//
// 主进程不直接 import 本文件；engine/text-client.ts 用 worker_threads
// 把整个抽取脚本放进 worker，避免 PDF.js 阻塞主进程。
//
// 产物：dist/text.js + dist/pdf.worker.mjs（构建脚本负责复制后者）。
//
// 三类任务：
//   - text   ：按页取人类可读文本（旧契约，补 scanned/total/complete）；
//   - layout ：文本项 → 行/段/表/页眉页脚（shared/layout，复用 GenOffice 聚类）；
//   - find   ：在页窗内逐页匹配，只回命中（不再吃整份文本字符预算）；
//   - probe  ：判断文件是否有文本层（context.textLayer）。

import { readFile } from 'node:fs/promises'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'
import { getDocument, type PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { buildDocumentLayout, buildPageLayout } from '../shared/layout'
import { pageEntryOf } from '../shared/layout/page-entry'
import { ocrPage } from './ocr'
import { foldCase } from '../shared/text-fold'
import type {
  ExtractResult,
  FindHit,
  PageLayout,
  Rect,
  RawTextItem,
} from '../shared/text-types'

export interface TextPage {
  page: number
  text: string
}

export interface TextResult {
  pageCount: number
  pages: TextPage[]
  scanned: number
  total: number
  complete: boolean
  truncated?: boolean
  warning?: string
  source?: 'text-layer' | 'ocr'
  confidence?: number
}

export interface OutlineItem {
  title: string
  page: number | null
  depth: number
  children: OutlineItem[]
}

export interface PageInfo {
  page: number
  width: number
  height: number
  rotate: number
}

export interface PagesResult {
  pageCount: number
  pages: PageInfo[]
}

export interface FindResult {
  pageCount: number
  hits: FindHit[]
  scanned: number
  total: number
  complete: boolean
}

export interface ProbeResult {
  pageCount: number
  /** any non-whitespace text on the pages probed */
  textLayer: 'present' | 'absent' | 'unknown'
  /** pages actually probed */
  probed: number
}

export type TextTask =
  | {
      kind: 'text'
      path: string
      pages: number[] | 'all'
      maxPages: number
      maxChars: number
      perPageChars: number
      fromPage?: number
      password?: string
    }
  | {
      kind: 'layout'
      path: string
      page?: number
      fromPage?: number
      maxPages: number
      password?: string
      docHash?: string
      what?: string
    }
  | {
      kind: 'find'
      path: string
      page?: number
      fromPage?: number
      maxPages: number
      query: string
      mode?: 'literal' | 'regex'
      caseSensitive?: boolean
      wholeWord?: boolean
      maxPerPage?: number
      limit: number
      password?: string
      docHash?: string
    }
  | {
      kind: 'ocr'
      path: string
      what: 'text' | 'layout' | 'find'
      page?: number
      fromPage?: number
      maxPages: number
      password?: string
      docHash?: string
      cursorWhat?: 'blocks' | 'tables'
      langs?: string[]
      query?: string
      findMode?: 'literal' | 'regex'
      caseSensitive?: boolean
      wholeWord?: boolean
      maxPerPage?: number
      limit?: number
    }
  | { kind: 'outline'; path: string; password?: string }
  | { kind: 'pages'; path: string; limit: number; password?: string }
  | { kind: 'probe'; path: string; pages?: number; password?: string }

const MAX_OUTLINE_NODES = 1500
const MAX_OUTLINE_DEPTH = 16
const MIN_TEXT_CHARS = 8
const CONTEXT_BEFORE = 60
const CONTEXT_AFTER = 120

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorPayload(error: unknown): {
  name?: string
  code?: number
  message: string
} {
  const value = error as { name?: unknown; code?: unknown; message?: unknown } | null
  return {
    ...(typeof value?.name === 'string' ? { name: value.name } : {}),
    ...(typeof value?.code === 'number' ? { code: value.code } : {}),
    message: messageOf(error),
  }
}

async function withDocument<T>(
  path: string,
  run: (doc: PDFDocumentProxy) => Promise<T>,
  password?: string,
): Promise<T> {
  const data = new Uint8Array(await readFile(path))
  const loading = getDocument({
    data,
    useSystemFonts: false,
    disableFontFace: true,
    enableXfa: false,
    verbosity: 0,
    ...(password ? { password } : {}),
  })
  try {
    const doc = await loading.promise
    return await run(doc)
  } finally {
    // 密码错误 / 结构损坏也必须销毁 loading task，否则 worker 池会泄漏 document
    await loading.destroy().catch(() => undefined)
  }
}

function pageTextOfItems(items: readonly RawTextItem[], limit: number): {
  text: string
  truncated: boolean
} {
  let text = ''
  for (const item of items) {
    if (typeof item.str !== 'string') continue
    text += item.str
    if (item.hasEOL) text += '\n'
    if (text.length >= limit) return { text: text.slice(0, limit), truncated: true }
  }
  return { text, truncated: false }
}

async function textItemsOf(
  doc: PDFDocumentProxy,
  pageNo: number,
): Promise<RawTextItem[]> {
  const page = await doc.getPage(pageNo)
  try {
    const content = await page.getTextContent()
    return content.items as unknown as RawTextItem[]
  } finally {
    page.cleanup()
  }
}

function pageCountOfPages(
  optionsPages: number[] | 'all',
  pageCount: number,
  maxPages: number,
  fromPage = 1,
): { pages: number[]; total: number; complete: boolean } {
  if (optionsPages === 'all') {
    const start = Math.max(1, Math.trunc(fromPage))
    const end = Math.min(pageCount, start + Math.max(1, maxPages) - 1)
    return {
      pages: Array.from({ length: Math.max(0, end - start + 1) }, (_, i) => start + i),
      total: Math.max(0, end - start + 1),
      complete: end >= pageCount,
    }
  }
  const pages = [...new Set(optionsPages)]
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= pageCount)
    .sort((a, b) => a - b)
    .slice(0, Math.max(1, maxPages))
  const wanted = optionsPages.filter((n) => Number.isInteger(n) && n >= 1 && n <= pageCount).length
  return { pages, total: wanted, complete: pages.length >= wanted }
}

async function extractText(
  path: string,
  options: {
    pages: number[] | 'all'
    maxPages: number
    maxChars: number
    perPageChars: number
    fromPage?: number
    password?: string
  },
): Promise<TextResult> {
  return withDocument(
    path,
    async (doc) => {
      const pageCount = doc.numPages
      const { pages: targets, total, complete } = pageCountOfPages(
        options.pages,
        pageCount,
        options.maxPages,
        options.fromPage,
      )
      const pages: TextPage[] = []
      let chars = 0
      let truncated = !complete
      for (const pageNo of targets) {
        if (chars >= options.maxChars) {
          truncated = true
          break
        }
        const remaining = Math.max(1, Math.min(options.perPageChars, options.maxChars - chars))
        const items = await textItemsOf(doc, pageNo)
        const result = pageTextOfItems(items, remaining)
        pages.push({ page: pageNo, text: result.text })
        chars += result.text.length
        if (result.truncated) truncated = true
      }
      return {
        pageCount,
        pages,
        scanned: pages.length,
        total,
        complete: complete && pages.length === targets.length && !truncated,
        ...(truncated ? { truncated: true } : {}),
      }
    },
    options.password,
  )
}

function targetPages(
  page: number | undefined,
  fromPage: number | undefined,
  maxPages: number,
  pageCount: number,
): { pages: number[]; total: number; complete: boolean } {
  const start = Math.max(1, Math.trunc(page ?? fromPage ?? 1))
  const end = Math.min(pageCount, start + Math.max(1, maxPages) - 1)
  const pages = Array.from({ length: Math.max(0, end - start + 1) }, (_, i) => start + i)
  return { pages, total: pages.length, complete: end >= pageCount }
}

function cursorOf(docHash: string | undefined, nextPage: number, what: string): string | undefined {
  return docHash ? `pdf:${docHash.slice(0, 12)}:${nextPage}:${what}` : undefined
}

async function extractLayout(
  path: string,
  options: {
    page?: number
    fromPage?: number
    maxPages: number
    password?: string
    docHash?: string
    what?: string
  },
): Promise<ExtractResult> {
  return withDocument(
    path,
    async (doc) => {
      const pageCount = doc.numPages
      const { pages: targets, total, complete } = targetPages(
        options.page,
        options.fromPage,
        options.maxPages,
        pageCount,
      )
      const layouts: PageLayout[] = []
      for (const pageNo of targets) {
        const page = await doc.getPage(pageNo)
        try {
          const view = page.view
          const width = Math.max(0, view[2]! - view[0]!)
          const height = Math.max(0, view[3]! - view[1]!)
          const content = await page.getTextContent()
          const entry = pageEntryOf(content.items as unknown as RawTextItem[])
          layouts.push(buildPageLayout(entry, pageNo, width, height))
        } finally {
          page.cleanup()
        }
      }
      // 跨页页眉页脚要在整段上判断：逐页建结构后统一装饰
      const decorated = buildDocumentLayout(layouts)
      const nextPage = targets.length > 0 ? targets[targets.length - 1]! + 1 : 1
      const nextCursor =
        !complete && nextPage <= pageCount
          ? cursorOf(options.docHash, nextPage, options.what ?? 'blocks')
          : undefined
      return {
        pageCount,
        pages: decorated,
        scanned: decorated.length,
        total,
        complete,
        ...(nextCursor ? { nextCursor } : {}),
        ...(!complete ? { reason: 'limit' as const } : {}),
      }
    },
    options.password,
  )
}

async function findInTask(
  path: string,
  options: {
    page?: number
    fromPage?: number
    maxPages: number
    query: string
    mode?: 'literal' | 'regex'
    caseSensitive?: boolean
    wholeWord?: boolean
    maxPerPage?: number
    limit: number
    password?: string
  },
): Promise<FindResult> {
  return withDocument(
    path,
    async (doc) => {
      const pageCount = doc.numPages
      const { pages: targets, total, complete } = targetPages(
        options.page,
        options.fromPage,
        options.maxPages,
        pageCount,
      )
      const hits: FindHit[] = []
      const perPage = Math.max(1, Math.min(options.maxPerPage ?? options.limit, options.limit))
      let scanned = 0
      for (const pageNo of targets) {
        if (hits.length >= options.limit) break
        scanned += 1
        const items = await textItemsOf(doc, pageNo)
        const entry = pageEntryOf(items)
        hits.push(
          ...findInEntry(entry, pageNo, options.query, {
            mode: options.mode,
            caseSensitive: options.caseSensitive,
            wholeWord: options.wholeWord,
            limit: Math.min(perPage, options.limit - hits.length),
          }),
        )
      }
      return {
        pageCount,
        hits,
        scanned,
        total,
        complete: complete && hits.length < options.limit,
      }
    },
    options.password,
  )
}

function findInEntry(
  entry: ReturnType<typeof pageEntryOf>,
  page: number,
  query: string,
  options: {
    mode?: 'literal' | 'regex'
    caseSensitive?: boolean
    wholeWord?: boolean
    limit: number
    source?: 'text-layer' | 'ocr'
    confidence?: number
  },
): FindHit[] {
  if (!query) return []
  const hits: FindHit[] = []
  const push = (start: number, end: number, match: string): void => {
    const overlapping = entry.items.filter((item) => item.end > start && item.start < end)
    const rects = overlapping
      .map((item): Rect => {
        const len = Math.max(1, item.end - item.start)
        const lo = (Math.max(start, item.start) - item.start) / len
        const hi = (Math.min(end, item.end) - item.start) / len
        return [item.x + item.w * lo, item.y, item.x + item.w * hi, item.y + item.h]
      })
      .filter((rect) => rect[2] - rect[0] > 0.01)
    const bbox = rects.length === 0 ? null : unionRect(rects)
    hits.push({
      page,
      bbox,
      bboxQuality: bbox ? (overlapping.length === 1 ? 'item' : 'approx') : null,
      before: entry.text.slice(Math.max(0, start - CONTEXT_BEFORE), start).replace(/\s+/g, ' '),
      after: entry.text.slice(end, end + CONTEXT_AFTER).replace(/\s+/g, ' '),
      match,
      source: options.source ?? 'text-layer',
      ...(options.confidence !== undefined ? { confidence: options.confidence } : {}),
    })
  }

  if (options.mode === 'regex') {
    let pattern: RegExp
    try {
      pattern = new RegExp(query, options.caseSensitive ? 'g' : 'gi')
    } catch {
      throw new Error('command.invalid: 正则表达式不合法')
    }
    for (const match of entry.text.matchAll(pattern)) {
      if (hits.length >= options.limit) break
      const start = match.index ?? 0
      const text = match[0] ?? ''
      if (!text) continue
      if (options.wholeWord && !wholeWordOk(entry.text, start, text.length)) continue
      push(start, start + text.length, text)
    }
    return hits
  }

  const hay = options.caseSensitive ? entry.text : entry.lower
  const needle = options.caseSensitive ? query : foldCase(query)
  if (!needle) return []
  let from = 0
  while (hits.length < options.limit) {
    const start = hay.indexOf(needle, from)
    if (start < 0) break
    if (options.wholeWord && !wholeWordOk(entry.text, start, needle.length)) {
      from = start + 1
      continue
    }
    push(start, start + needle.length, entry.text.slice(start, start + needle.length))
    from = start + Math.max(1, needle.length)
  }
  return hits
}

const CJK_RE =
  /[\u1100-\u11FF\u2E80-\u318F\u31A0-\u31BF\u3400-\u4DBF\u4E00-\u9FFF\uA960-\uA97F\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u{20000}-\u{2FA1F}]/u

function wholeWordOk(text: string, start: number, length: number): boolean {
  const wordChar = (ch: string | undefined): boolean =>
    !!ch && !CJK_RE.test(ch) && /[\p{L}\p{N}_]/u.test(ch)
  return (
    (!wordChar(text[start - 1]) || !wordChar(text[start])) &&
    (!wordChar(text[start + length]) || !wordChar(text[start + length - 1]))
  )
}

function unionRect(rects: readonly Rect[]): Rect {
  return [
    Math.min(...rects.map((rect) => rect[0])),
    Math.min(...rects.map((rect) => rect[1])),
    Math.max(...rects.map((rect) => rect[2])),
    Math.max(...rects.map((rect) => rect[3])),
  ]
}

async function probeTextLayer(
  path: string,
  options: { pages?: number; password?: string },
): Promise<ProbeResult> {
  return withDocument(
    path,
    async (doc) => {
      const probe = Math.max(1, Math.min(doc.numPages, options.pages ?? 5))
      let text = ''
      for (let pageNo = 1; pageNo <= probe; pageNo += 1) {
        const items = await textItemsOf(doc, pageNo)
        text += pageTextOfItems(items, 4000).text
        if (text.replace(/\s+/g, '').length >= MIN_TEXT_CHARS) break
      }
      const chars = text.replace(/\s+/g, '').length
      return {
        pageCount: doc.numPages,
        textLayer: chars >= MIN_TEXT_CHARS ? 'present' : 'absent',
        probed: probe,
      }
    },
    options.password,
  )
}

async function pageSizeOf(
  doc: PDFDocumentProxy,
  pageNo: number,
): Promise<{ width: number; height: number }> {
  const page = await doc.getPage(pageNo)
  try {
    const view = page.view
    return {
      width: Math.max(0, view[2]! - view[0]!),
      height: Math.max(0, view[3]! - view[1]!),
    }
  } finally {
    page.cleanup()
  }
}

async function runOcr(
  path: string,
  pageNo: number,
  width: number,
  height: number,
  options: { password?: string; langs?: string[] },
) {
  return ocrPage({
    pdfPath: path,
    page: pageNo,
    widthPt: width,
    heightPt: height,
    langs: options.langs ?? [],
    ...(options.password ? { password: options.password } : {}),
  })
}

async function ocrTask(task: Extract<TextTask, { kind: 'ocr' }>): Promise<unknown> {
  return withDocument(
    task.path,
    async (doc) => {
      const pageCount = doc.numPages
      const start = Math.max(1, Math.trunc(task.page ?? task.fromPage ?? 1))
      const maxPages = Math.max(1, task.maxPages)
      const end = Math.min(pageCount, start + maxPages - 1)
      const targets = Array.from({ length: Math.max(0, end - start + 1) }, (_, i) => start + i)
      const layouts: PageLayout[] = []
      let confidence = 0
      let confidenceWeight = 0
      const warnings: string[] = []

      if (task.what === 'text') {
        if (targets.length !== 1) {
          throw new Error('command.invalid: OCR text 只支持单页')
        }
        const pageNo = targets[0]!
        const size = await pageSizeOf(doc, pageNo)
        const ocr = await runOcr(task.path, pageNo, size.width, size.height, task)
        const text = ocr.layout.blocks
          .map((block) => block.text)
          .filter(Boolean)
          .join('\n')
        return {
          pageCount,
          pages: [{ page: pageNo, text }],
          scanned: 1,
          total: 1,
          complete: true,
          source: 'ocr',
          confidence: ocr.confidence,
          ...(ocr.warnings.length > 0 ? { warning: ocr.warnings.join(',') } : {}),
        }
      }

      const hits: FindHit[] = []
      for (const pageNo of targets) {
        const size = await pageSizeOf(doc, pageNo)
        let ocr
        try {
          ocr = await runOcr(task.path, pageNo, size.width, size.height, task)
        } catch (error) {
          if (task.what === 'find') {
            warnings.push(`ocr-failed:p${pageNo}`)
            continue
          }
          throw error
        }
        confidence += ocr.confidence
        confidenceWeight += 1
        layouts.push(ocr.layout)
        warnings.push(...ocr.warnings)
        if (task.what === 'find') {
          const entry = pageEntryOf(ocr.items)
          hits.push(
            ...findInEntry(entry, pageNo, task.query ?? '', {
              mode: task.findMode,
              caseSensitive: task.caseSensitive,
              wholeWord: task.wholeWord,
              limit: Math.min(task.maxPerPage ?? task.limit ?? 10, task.limit ?? 10),
              source: 'ocr',
              confidence: ocr.confidence,
            }),
          )
        }
      }

      if (task.what === 'find') {
        return {
          pageCount,
          hits,
          scanned: targets.length,
          total: targets.length,
          complete: end >= pageCount,
          warnings,
        }
      }

      const decorated = buildDocumentLayout(layouts)
      const nextPage = targets.length > 0 ? targets[targets.length - 1]! + 1 : 1
      const complete = end >= pageCount
      return {
        pageCount,
        pages: decorated,
        scanned: decorated.length,
        total: targets.length,
        complete,
        ...(complete
          ? {}
          : { nextCursor: task.docHash ? `pdf:${task.docHash.slice(0, 12)}:${nextPage}:${task.cursorWhat ?? 'blocks'}` : undefined }),
        ...(!complete ? { reason: 'limit' as const } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
        source: 'ocr',
        ...(confidenceWeight > 0 ? { confidence: confidence / confidenceWeight } : {}),
      } satisfies ExtractResult & { source: 'ocr'; confidence?: number }
    },
    task.password,
  )
}

async function pageOfDest(doc: PDFDocumentProxy, dest: unknown): Promise<number | null> {
  try {
    const target = typeof dest === 'string' ? await doc.getDestination(dest) : dest
    if (!Array.isArray(target) || target.length === 0) return null
    const first = target[0] as unknown
    if (typeof first === 'number' && Number.isFinite(first)) {
      return Math.max(1, Math.round(first) + 1)
    }
    if (first && typeof first === 'object') {
      const index = await doc.getPageIndex(
        first as Parameters<PDFDocumentProxy['getPageIndex']>[0],
      )
      return index + 1
    }
    return null
  } catch {
    return null
  }
}

async function extractOutline(path: string, password?: string): Promise<OutlineItem[]> {
  return withDocument(
    path,
    async (doc) => {
      const raw = (await doc.getOutline()) as
        | Array<{ title?: string; dest?: unknown; items?: unknown[] }>
        | null
      if (!raw || raw.length === 0) return []
      let count = 0

      const walk = async (
        items: Array<{ title?: string; dest?: unknown; items?: unknown[] }>,
        depth: number,
      ): Promise<OutlineItem[]> => {
        const out: OutlineItem[] = []
        for (const item of items) {
          if (count >= MAX_OUTLINE_NODES) break
          count += 1
          const children =
            depth < MAX_OUTLINE_DEPTH && Array.isArray(item.items)
              ? await walk(item.items as typeof items, depth + 1)
              : []
          out.push({
            title: (item.title ?? '').replace(/\s+/g, ' ').trim() || '—',
            page: await pageOfDest(doc, item.dest),
            depth,
            children,
          })
        }
        return out
      }

      return walk(raw, 0)
    },
    password,
  )
}

async function extractPages(path: string, limit: number, password?: string): Promise<PagesResult> {
  return withDocument(
    path,
    async (doc) => {
      const pageCount = doc.numPages
      const pages: PageInfo[] = []
      for (let pageNo = 1; pageNo <= Math.min(pageCount, limit); pageNo += 1) {
        const page = await doc.getPage(pageNo)
        try {
          const viewport = page.getViewport({ scale: 1 })
          pages.push({
            page: pageNo,
            width: Math.round(viewport.width * 100) / 100,
            height: Math.round(viewport.height * 100) / 100,
            rotate: page.rotate,
          })
        } finally {
          page.cleanup()
        }
      }
      return { pageCount, pages }
    },
    password,
  )
}

export async function handleTask(task: TextTask): Promise<unknown> {
  switch (task.kind) {
    case 'text':
      return extractText(task.path, {
        pages: task.pages,
        maxPages: task.maxPages,
        maxChars: task.maxChars,
        perPageChars: task.perPageChars,
        fromPage: task.fromPage,
        password: task.password,
      })
    case 'layout':
      return extractLayout(task.path, {
        page: task.page,
        fromPage: task.fromPage,
        maxPages: task.maxPages,
        password: task.password,
        docHash: task.docHash,
        what: task.what,
      })
    case 'find':
      return findInTask(task.path, task)
    case 'ocr':
      return ocrTask(task)
    case 'outline':
      return extractOutline(task.path, task.password)
    case 'pages':
      return extractPages(task.path, task.limit, task.password)
    case 'probe':
      return probeTextLayer(task.path, task)
  }
}

// ─── worker 入口 ────────────────────────────────────────────────────

if (!isMainThread && parentPort) {
  const port = parentPort
  const task = (workerData as { task?: TextTask } | undefined)?.task
  if (task) {
    handleTask(task).then(
      (result) => port.postMessage({ ok: true, result }),
      (error) => port.postMessage({ ok: false, error: errorPayload(error) }),
    )
  }
}
