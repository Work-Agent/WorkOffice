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
import { hasOfflineOcr, OFFLINE_OCR } from './ocr/assets'
import { resolveOcr } from './ocr/engine'
import { openOfflineOcr } from './ocr/offline'
import { normalizeSearchText, wholeWordAt } from '../../../../shared/search'
import { foldRadicals } from '../shared/radicals'
import { matchRects, searchPage } from '../shared/match'
import { searchLocator } from '../shared/locator'
import { findInEntry } from '../shared/find-entry'
import { isScannedText, MIN_TEXT_CHARS } from '../shared/ocr-policy'
import type {
  OcrPageGeometry,
  OcrPageResult,
  OcrResultIdentity,
  OcrBackend,
} from '../shared/ocr-contract'
import { engineMetaFor } from './ocr/meta'
import type {
  ExtractResult,
  FindHit,
  IdentifierField,
  PageLayout,
  Rect,
  RawTextItem,
} from '../shared/text-types'

export interface TextPage {
  page: number
  text: string
  positions?: ReturnType<typeof pageEntryOf>['items']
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
  failedPages?: number[]
  textlessPages?: number[]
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

export interface OcrInspectPage {
  page: number
  widthPt: number
  heightPt: number
  cropBox: [number, number, number, number]
  rotate: number
  userUnit: number
  text: string
  /** Present when native text is sufficient for text-layer output. */
  entry?: ReturnType<typeof pageEntryOf>
  layout?: PageLayout
}

export interface OcrInspectResult {
  pageCount: number
  targets: number[]
  pages: OcrInspectPage[]
}

export interface OcrRecognizeTarget {
  page: number
  identity: OcrResultIdentity
  geometry: OcrPageGeometry
}

export interface OcrRecognizePageOutcome {
  page: number
  result?: OcrPageResult
  error?: string
}

export interface OcrRecognizeResult {
  pages: OcrRecognizePageOutcome[]
}

export type TextTask =
  | {
      kind: 'text'
      path: string
      pages: number[] | 'all'
      maxPages: number
      maxChars: number
      perPageChars: number
      withPositions?: boolean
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
      findMode?: 'literal' | 'regex' | 'field'
      caseSensitive?: boolean
      wholeWord?: boolean
      maxPerPage?: number
      limit?: number
    }
  | {
      kind: 'ocrInspect'
      path: string
      pages?: number[]
      page?: number
      fromPage?: number
      maxPages?: number
      password?: string
    }
  | {
      kind: 'ocrRecognize'
      path: string
      targets: OcrRecognizeTarget[]
      languages: string[]
      backend: OcrBackend
      password?: string
      retainLowConfidence?: boolean
    }
  | { kind: 'outline'; path: string; password?: string }
  | { kind: 'pages'; path: string; limit: number; password?: string }
  | { kind: 'probe'; path: string; pages?: number; password?: string }

const MAX_OUTLINE_NODES = 1500
const MAX_OUTLINE_DEPTH = 16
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
  bytes?: Uint8Array,
): Promise<T> {
  // PDF.js may transfer its buffer. OCR renders the same immutable snapshot.
  const data = new Uint8Array(bytes ?? await readFile(path))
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
    withPositions?: boolean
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
        const entry = options.withPositions ? pageEntryOf(items) : undefined
        const result = entry
          ? { text: entry.text.slice(0, remaining), truncated: entry.text.length > remaining }
          : pageTextOfItems(items, remaining)
        pages.push({
          page: pageNo,
          text: result.text,
          ...(entry ? { positions: entry.items.filter((item) => item.start < remaining) } : {}),
        })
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
      const failedPages: number[] = []
      const textlessPages: number[] = []
      let scanned = 0
      for (const pageNo of targets) {
        if (hits.length >= options.limit) break
        let items: RawTextItem[]
        try {
          items = await textItemsOf(doc, pageNo)
        } catch {
          failedPages.push(pageNo)
          continue
        }
        scanned++
        const entry = pageEntryOf(items)
        if (!entry.text.trim()) textlessPages.push(pageNo)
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
        complete: complete && scanned === targets.length && hits.length < options.limit,
        ...(failedPages.length ? { failedPages } : {}),
        ...(textlessPages.length ? { textlessPages } : {}),
      }
    },
    options.password,
  )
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

async function ocrTask(task: Extract<TextTask, { kind: 'ocr' }>): Promise<unknown> {
  const dist = new URL('./', import.meta.url)
  const useOffline = resolveOcr(hasOfflineOcr(dist)).availability.engine === OFFLINE_OCR
  const bytes = useOffline ? await readFile(task.path) : undefined
  let session: Awaited<ReturnType<typeof openOfflineOcr>> | undefined
  const readPage = async (doc: PDFDocumentProxy, pageNo: number) => {
    const page = await doc.getPage(pageNo)
    try {
      const [x1, y1, x2, y2] = page.view as [number, number, number, number]
      const width = x2 - x1
      const height = y2 - y1
      if (!bytes) {
        return ocrPage({ pdfPath: task.path, page: pageNo, widthPt: width, heightPt: height,
          langs: task.langs ?? [], ...(task.password ? { password: task.password } : {}) })
      }
      const content = await page.getTextContent()
      const entry = pageEntryOf(content.items as unknown as RawTextItem[])
      if (entry.text.trim()) {
        return { entry, layout: buildPageLayout(entry, pageNo, width, height), confidence: undefined, warnings: [] }
      }
      try {
        session ??= await openOfflineOcr(dist, bytes, task.password)
        return session.recognize(pageNo, width, height)
      } catch (error) {
        throw new Error(`pdf.ocr-failed: ${messageOf(error)}`)
      }
    } finally {
      page.cleanup()
    }
  }
  try {
    return await withDocument(task.path, async (doc) => {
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
        const recognized = await readPage(doc, pageNo)
        const text = recognized.entry.text.trim()
        return {
          pageCount,
          pages: [{ page: pageNo, text }],
          scanned: 1,
          total: 1,
          complete: true,
          source: recognized.layout.source,
          confidence: recognized.confidence,
          ...(recognized.warnings.length > 0 ? { warning: recognized.warnings.join(',') } : {}),
        }
      }

      const hits: FindHit[] = []
      const hitLimit = task.limit ?? 10
      const failedPages: number[] = []
      for (const pageNo of targets) {
        if (task.what === 'find' && hits.length >= hitLimit) break
        let ocr
        try {
          ocr = await readPage(doc, pageNo)
        } catch (error) {
          if (task.what === 'find') {
            failedPages.push(pageNo)
            warnings.push(`ocr-failed:p${pageNo}`)
            continue
          }
          throw error
        }
        if (ocr.confidence !== undefined) {
          confidence += ocr.confidence
          confidenceWeight += 1
        }
        layouts.push(ocr.layout)
        warnings.push(...ocr.warnings)
        if (task.what === 'find') {
          hits.push(
            ...findInEntry(ocr.entry, pageNo, task.query ?? '', {
              mode: task.findMode,
              caseSensitive: task.caseSensitive,
              wholeWord: task.wholeWord,
              limit: Math.min(task.maxPerPage ?? hitLimit, hitLimit - hits.length),
              source: ocr.layout.source,
              ...(ocr.confidence !== undefined ? { confidence: ocr.confidence } : {}),
            }),
          )
        }
      }

      if (task.what === 'find') {
        return {
          pageCount,
          hits,
          scanned: layouts.length,
          total: targets.length,
          complete: end >= pageCount && layouts.length === targets.length && hits.length < hitLimit,
          ...(failedPages.length ? { failedPages } : {}),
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
    }, task.password, bytes)
  } finally {
    session?.close()
  }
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

async function ocrInspectTask(task: Extract<TextTask, { kind: 'ocrInspect' }>): Promise<OcrInspectResult> {
  return withDocument(task.path, async (doc) => {
    const pageCount = doc.numPages
    let targets: number[]
    if (task.pages) {
      targets = task.pages.filter((pageNo) => Number.isInteger(pageNo) && pageNo >= 1 && pageNo <= pageCount)
    } else {
      const start = Math.max(1, Math.trunc(task.page ?? task.fromPage ?? 1))
      const maxPages = Math.max(1, Math.trunc(task.maxPages ?? 1))
      const end = Math.min(pageCount, start + maxPages - 1)
      targets = Array.from({ length: Math.max(0, end - start + 1) }, (_, i) => start + i)
    }
    const pages: OcrInspectPage[] = []
    for (const pageNo of targets) {
      const page = await doc.getPage(pageNo)
      try {
        const view = page.view as [number, number, number, number]
        const [x1, y1, x2, y2] = view
        const widthPt = Math.max(0, x2 - x1)
        const heightPt = Math.max(0, y2 - y1)
        const rotate = typeof page.rotate === 'number' ? page.rotate : 0
        const userUnit =
          typeof (page as unknown as { userUnit?: unknown }).userUnit === 'number'
            ? Math.max(0.01, (page as unknown as { userUnit: number }).userUnit)
            : 1
        const content = await page.getTextContent()
        const items = content.items as unknown as RawTextItem[]
        const entry = pageEntryOf(items)
        const out: OcrInspectPage = {
          page: pageNo,
          widthPt,
          heightPt,
          cropBox: view,
          rotate,
          userUnit,
          text: entry.text,
        }
        if (!isScannedText(entry.text)) {
          out.entry = entry
          out.layout = buildPageLayout(entry, pageNo, widthPt, heightPt)
        }
        pages.push(out)
      } finally {
        page.cleanup()
      }
    }
    return { pageCount, targets, pages }
  }, task.password)
}

function resultFromOffline(
  target: OcrRecognizeTarget,
  recognized: unknown,
  languages: string[],
): OcrPageResult {
  const rec = recognized as {
    engine: string
    engineVersion?: string
    confidence: number
    warnings: string[]
    lines: OcrPageResult['lines']
    pageConfidence?: OcrPageResult['pageConfidence']
    quality?: OcrPageResult['quality']
    status?: 'completed' | 'empty'
    entry?: unknown
  }
  const meta = engineMetaFor('tesseract-wasm', languages, rec.engineVersion)
  return {
    schemaVersion: target.identity.schemaVersion,
    identity: target.identity,
    page: target.geometry,
    status: rec.status ?? (rec.lines.length ? 'completed' : 'empty'),
    source: 'ocr',
    engine: meta.engine,
    render: meta.render,
    pageConfidence: rec.pageConfidence ?? { source: 'unavailable' },
    quality: rec.quality ?? { status: 'needs-review', warnings: rec.warnings },
    lines: rec.lines,
    warnings: rec.warnings,
    createdAt: Date.now(),
    elapsedMs: 0,
  }
}

async function ocrRecognizeTask(
  task: Extract<TextTask, { kind: 'ocrRecognize' }>,
): Promise<OcrRecognizeResult> {
  const dist = new URL('./', import.meta.url)
  const useOffline = task.backend === 'tesseract-wasm'
  const bytes = useOffline ? await readFile(task.path) : undefined
  let session: Awaited<ReturnType<typeof import('./ocr/offline').openOfflineOcr>> | undefined
  const pages: OcrRecognizePageOutcome[] = []
  try {
    await withDocument(
      task.path,
      async (doc) => {
        for (const target of task.targets) {
          const started = Date.now()
          const page = await doc.getPage(target.page)
          try {
            const view = page.view as [number, number, number, number]
            const widthPt = Math.max(0, view[2] - view[0])
            const heightPt = Math.max(0, view[3] - view[1])
            if (useOffline) {
              try {
                session ??= await openOfflineOcr(dist, bytes!, task.password)
                const recognized = session.recognize(target.page, widthPt, heightPt)
                const result = resultFromOffline(target, recognized, task.languages)
                result.elapsedMs = Date.now() - started
                pages.push({ page: target.page, result })
              } catch (error) {
                pages.push({ page: target.page, error: messageOf(error) })
              }
              continue
            }
            try {
              const ocr = await ocrPage({
                pdfPath: task.path,
                page: target.page,
                widthPt,
                heightPt,
                pageView: target.geometry.cropBox,
                langs: task.languages,
                ...(task.password ? { password: task.password } : {}),
              }, { retainLowConfidence: task.retainLowConfidence === true })
              const meta =
                task.backend === 'external'
                  ? engineMetaFor('external', task.languages, ocr.engineVersion)
                  : engineMetaFor('system-cli', task.languages, ocr.engineVersion)
              const result: OcrPageResult = {
                schemaVersion: target.identity.schemaVersion,
                identity: target.identity,
                page: target.geometry,
                status: ocr.lines.length > 0 ? 'completed' : 'empty',
                source: 'ocr',
                engine: { ...meta.engine, id: ocr.engine === 'tesseract' ? meta.engine.id : meta.engine.id },
                render: meta.render,
                pageConfidence: ocr.pageConfidence,
                quality: ocr.quality,
                lines: ocr.lines,
                warnings: ocr.warnings,
                createdAt: Date.now(),
                elapsedMs: Date.now() - started,
              }
              pages.push({ page: target.page, result })
            } catch (error) {
              pages.push({ page: target.page, error: messageOf(error) })
            }
          } finally {
            page.cleanup()
          }
        }
      },
      task.password,
      bytes,
    )
    return { pages }
  } finally {
    session?.close()
  }
}

export async function handleTask(task: TextTask): Promise<unknown> {
  switch (task.kind) {
    case 'text':
      return extractText(task.path, task)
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
    case 'ocrInspect':
      return ocrInspectTask(task)
    case 'ocrRecognize':
      return ocrRecognizeTask(task)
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
