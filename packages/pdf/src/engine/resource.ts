// ─── resources.pdf：单个 PDF 文件的资源适配器 ────────────────────────
//
// 只回答“这一个文件是什么”。ls / find 恒为空：没有目录、没有集合。
// read 只返回元数据（页面打开时会订阅 workspace/<ref>，snapshot 就是 read，
// 不能在这里抽全文）；文本检索走 grep 或 pdf.read。

import type { Item, ReadOptions, ResourceAdapter } from '@work-studio/sdk'
import type { SearchProjectionOptions } from '../../../../shared/search-projection'
import { formatSize } from '../shared/format'
import { MAX_SCAN_PAGES } from '../shared/text-types'
import { loadDoc } from './load'
import { summaryOf } from './meta'
import {
  INLINE_BYTES,
  assertPdfFile,
  readBytes,
  readHead,
  sha256Hex,
  type PdfFile,
} from './ref'
import { findInPdf, windowText } from './text-client'
import { cachedOcrSearchSegments } from './ocr/service'

const MAX_GREP_HITS = 50
const SNIPPET_BEFORE = 60
const SNIPPET_AFTER = 120

function headerVersionOf(head: Uint8Array): string | undefined {
  const text = String.fromCharCode(...head.subarray(0, Math.min(head.length, 1024)))
  return /%PDF-(\d+\.\d+)/.exec(text)?.[1]
}

async function docItem(ref: string, file: PdfFile): Promise<Item> {
  if (file.size > INLINE_BYTES) {
    const head = await readHead(file.path, 1024)
    const headerVersion = headerVersionOf(head)
    return {
      locator: 'pdf:doc',
      kind: 'pdf',
      ref,
      name: file.name,
      size: file.size,
      hash: null,
      version: `${file.size}:${file.mtimeMs}`,
      pageCount: null,
      encrypted: null,
      title: null,
      author: null,
      ...(headerVersion ? { headerVersion } : {}),
      metadataWarning: 'large-file-metadata-skipped',
      text: [
        `# ${file.name}`,
        `pages=? size=${formatSize(file.size)}`,
        ...(headerVersion ? [`pdf=${headerVersion}`] : []),
        'metadata: large-file-metadata-skipped',
      ].join('\n'),
    }
  }

  const bytes = await readBytes(file.path)
  const hash = sha256Hex(bytes)
  const doc = await loadDoc(ref, file.name, bytes, hash)
  return {
    locator: 'pdf:doc',
    kind: 'pdf',
    ref,
    name: file.name,
    size: file.size,
    hash,
    version: hash,
    pageCount: doc.pageCount ?? null,
    encrypted: doc.encrypted === true,
    title: doc.title ?? null,
    author: doc.author ?? null,
    ...(doc.headerVersion ? { headerVersion: doc.headerVersion } : {}),
    ...(doc.metadataWarning ? { metadataWarning: doc.metadataWarning } : {}),
    text: summaryOf(doc),
  }
}

function snippetAround(text: string, at: number, length: number): string {
  return text
    .slice(Math.max(0, at - SNIPPET_BEFORE), Math.min(text.length, at + length + SNIPPET_AFTER))
    .replace(/\s+/g, ' ')
    .trim()
}

async function grepPages(ref: string, query: string): Promise<Item[]> {
  const needle = query.trim()
  if (!needle) return []
  const file = await assertPdfFile(ref)

  // 加密 / 损坏 / 扫描件都走同一条降级路径：抽不出文本就回空。
  let result
  try {
    result = await findInPdf(
      file,
      { fromPage: 1, maxPages: MAX_SCAN_PAGES },
      { text: needle, limit: MAX_GREP_HITS, maxPerPage: 1 },
    )
  } catch {
    return []
  }

  const hits: Item[] = result.hits.map((hit) => ({
    ref,
    name: file.name,
    locator: 'pdf:page:' + hit.page,
    matchLocator: hit.locator,
    kind: 'page',
    page: hit.page,
    title: `${file.name} · 第 ${hit.page} 页`,
    snippet: `${hit.before}${hit.match}${hit.after}`.replace(/\s+/g, ' ').trim(),
    ...(hit.bbox ? { bbox: hit.bbox, bboxQuality: hit.bboxQuality } : {}),
  }))
  // 不再静默截断：没扫完时把覆盖量作为一条诊断项还给 agent。
  if (!result.complete || result.textlessPages?.length) {
    hits.push({
      ref,
      name: file.name,
      locator: 'pdf:doc',
      kind: 'note',
      ...(result.failedPages ? { failedPages: result.failedPages } : {}),
      ...(result.textlessPages ? { textlessPages: result.textlessPages } : {}),
      text: `scanned ${result.scanned}/${result.pageCount} pages`,
    })
  }
  return hits
}

/** resources.read({fullText:true})：每页一条 pdf:page:N，供搜索插件做正文投影。 */
async function projectPages(
  ref: string,
  file: PdfFile,
  options: ReadOptions & { fullText?: boolean },
): Promise<Item[]> {
  const limit = Math.max(1, Math.min(400, Math.trunc(options.limit ?? 200)))
  const from = Math.max(1, Math.trunc(options.offset ?? 1))
  const result = await windowText(file, { fromPage: from, maxPages: limit }, 200_000)
  return result.pages.map((page) => ({
    ref,
    name: file.name,
    locator: `pdf:page:${page.page}`,
    kind: 'page',
    page: page.page,
    title: `${file.name} · 第 ${page.page} 页`,
    text: page.text,
    ...(!result.complete && page.page === result.pages[result.pages.length - 1]?.page
      ? { truncated: true }
      : {}),
  }))
}

export const pdfResource: ResourceAdapter = {
  ls: async () => [],
  find: async () => [],
  read: async (ref, options) => {
    const file = await assertPdfFile(ref)
    if ((options as SearchProjectionOptions | undefined)?.searchIndex) {
      const result = await windowText(file, { fromPage: 1, maxPages: MAX_SCAN_PAGES }, 2_000_000, undefined, true)
      const segments = result.pages.filter((page) => page.text.trim()).map((page) => ({
        text: page.text,
        locator: 'pdf:page:' + page.page,
        positions: page.positions,
      }))
      const coveredPages = new Set(
        result.pages.filter((page) => page.text.trim()).map((page) => page.page),
      )
      try {
        for (const cached of await cachedOcrSearchSegments(file)) {
          if (coveredPages.has(cached.page)) continue
          segments.push({
            text: cached.text,
            locator: 'pdf:page:' + cached.page,
            positions: cached.positions as never,
          })
          coveredPages.add(cached.page)
        }
      } catch {
        /* OCR 缓存不可用不影响文本层搜索投影 */
      }
      segments.sort((a, b) => {
        const pa = Number(/^pdf:page:(\d+)$/.exec(a.locator)?.[1] ?? 0)
        const pb = Number(/^pdf:page:(\d+)$/.exec(b.locator)?.[1] ?? 0)
        return pa - pb
      })
      return [{
        locator: 'pdf:doc', segments, partial: !result.complete,
        textlessPages: result.pages.length - segments.length,
      }]
    }
    // snapshot 路径（页面打开 / 资源面板）保持只读元数据，成本不变；
    // 搜索插件的 fullText 投影才走逐页文本。
    if (!(options as { fullText?: boolean } | undefined)?.fullText) return [await docItem(ref, file)]
    return projectPages(ref, file, options ?? {})
  },
  grep: (ref, query) => grepPages(ref, query),
  open: async (ref, locator) => ({ ref, ...(locator ? { locator } : {}) }),
  describe: () => ({
    root: 'file://',
    label: 'PDF 文档',
    summary:
      '单个 .pdf 文件：read 取元数据，grep 查页文本，pdf.read 读大纲/单页/全文，open 交给查看器。没有目录能力。',
    examples: [
      'read file:///w/报告.pdf',
      'grep file:///w/报告.pdf 收入',
      'command pdf/read {ref, what:"text", page:3}',
    ],
  }),
}
