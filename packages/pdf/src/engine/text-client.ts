// ─── 文本抽取客户端：worker + 缓存 ──────────────────────────────────
//
// 每个请求起一个短命 worker（dist/text.js），完成即退出；超时 terminate。
// 结构化版面 / 命中查找只回结果，不回整份文本；文本缓存按 ref + size:mtime，
// 避免 read → find 连续调用重复解析。
//
// 错误映射用 worker 回传的结构化 { name, code }，不再用 message 正则猜密码。

import { Worker } from 'node:worker_threads'
import { messageOf, type PdfFile } from './ref'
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

const TIMEOUT_MS = 20_000
const MAX_TEXT_PAGES = 2000
const MAX_TEXT_CHARS = 200_000
const PER_PAGE_CHARS = 20_000

interface WorkerError {
  name?: string
  code?: number
  message?: string
}

function errorOf(error: WorkerError | undefined): Error {
  const name = error?.name ?? ''
  const message = String(error?.message ?? 'PDF 文本抽取失败')
  if (/PasswordException/.test(name)) {
    // PDF.js PasswordResponses: 1 = NEED_PASSWORD, 2 = INCORRECT_PASSWORD
    return new Error(
      error?.code === 2
        ? `pdf.wrong-password: ${message}`
        : `pdf.encrypted: 需要打开密码（可在 pdf.read 带 password 重试）`,
    )
  }
  if (/InvalidPDF|FormatError|XRefParse|UnknownErrorException/.test(name)) {
    return new Error(`pdf.corrupt: ${message}`)
  }
  return new Error(`command.failed: ${message}`)
}

function runWorker<T>(task: TextTask, timeoutMs = TIMEOUT_MS): Promise<T> {
  const deadline = task.kind === 'ocr' ? 30_000 + 5_000 * task.maxPages : timeoutMs
  return new Promise<T>((resolve, reject) => {
    let worker: Worker
    try {
      worker = new Worker(new URL('./text.js', import.meta.url), {
        workerData: { task },
      })
    } catch (error) {
      reject(new Error(`command.failed: 文本 worker 启动失败：${messageOf(error)}`))
      return
    }

    let settled = false
    const finish = (run: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void worker.terminate().catch(() => undefined)
      run()
    }
    const timer = setTimeout(() => {
      finish(() => reject(new Error('command.timeout: PDF 文本抽取超时')))
    }, deadline)

    worker.once(
      'message',
      (message: { ok?: boolean; result?: unknown; error?: WorkerError }) => {
        finish(() => {
          if (message?.ok === true) resolve(message.result as T)
          else reject(errorOf(message?.error))
        })
      },
    )
    worker.once('error', (error) => {
      finish(() => reject(new Error(`command.failed: PDF 文本 worker 失败：${messageOf(error)}`)))
    })
    worker.once('exit', (code) => {
      if (code !== 0) {
        finish(() => reject(new Error(`command.failed: PDF 文本 worker 退出：${code}`)))
      }
    })
  })
}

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
  } = {},
): Promise<ExtractResult & { source?: 'ocr'; confidence?: number; warnings?: string[] }> {
  return runWorker({
    kind: 'ocr',
    path: file.path,
    what: 'layout',
    page: window.page,
    fromPage: window.fromPage,
    maxPages: window.maxPages,
    ...(options.password ? { password: options.password } : {}),
    ...(options.docHash ? { docHash: options.docHash } : {}),
    ...(options.langs ? { langs: options.langs } : {}),
    ...(options.what ? { cursorWhat: options.what } : {}),
  })
}

export function ocrTextOf(
  file: PdfFile,
  page: number,
  options: { password?: string; langs?: string[] } = {},
): Promise<TextResult> {
  return runWorker({
    kind: 'ocr',
    path: file.path,
    what: 'text',
    page,
    maxPages: 1,
    ...(options.password ? { password: options.password } : {}),
    ...(options.langs ? { langs: options.langs } : {}),
  })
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
  options: { password?: string; langs?: string[] } = {},
): Promise<FindResult & { warnings?: string[] }> {
  return runWorker({
    kind: 'ocr',
    path: file.path,
    what: 'find',
    page: window.page,
    fromPage: window.fromPage,
    maxPages: window.maxPages,
    query: query.text,
    findMode: query.mode,
    caseSensitive: query.caseSensitive,
    wholeWord: query.wholeWord,
    maxPerPage: query.maxPerPage,
    limit: query.limit,
    ...(options.password ? { password: options.password } : {}),
    ...(options.langs ? { langs: options.langs } : {}),
  })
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
