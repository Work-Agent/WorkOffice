import { markdownTable } from '../shared/format'
// ─── pdf engine：WorkStudio SDK 入口 ──────────────────────────────────
//
// 只读文档：页面只 load / chunk / saveCopy；助手读走 resources.pdf + pdf.read。
// 没有页面租约、没有页面队列：PDF 的字节永远来自磁盘，页面不是权威模型。
//
// 该文件在宿主主进程求值：允许 Node 内置模块；不得 import viewer / React。

import { writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import {
  definePlugin,
  type PluginCommand,
  type PluginContext,
  type PluginScope,
} from '@work-studio/sdk'
import type { PdfDoc, PdfPageMeta } from '../shared/pdf-types'
import { MAX_SCAN_PAGES, type ExtractResult } from '../shared/text-types'
import { applyPdfEdits } from '../shared/edit/edit-apply'
import { applyTextEdits, applyTextInserts, validateTextEdits } from '@pdf/main/text-edit'
import {
  applyImageEdits,
  listPageImages as listPageImagesOf,
  renderImagePng,
  renderPagePreviewPng,
} from '@pdf/main/image-edit'
import { shrinkDocument } from '@pdf/main/pdf-shrink'
import { blankPdfBuffer } from '@pdf/main/blank-pdf'
import { imposePrintPdf } from '@pdf/main/print-imposition'
import { readFormFields } from '../shared/edit/form-detect'
import type { FormValue } from '../shared/edit/edit-state'
import type { PageOp } from '../shared/edit/page-ops'
import { DEFAULT_BATES, type BatesOptions } from '../shared/edit/bates'
import type { DocMetadata } from '../shared/edit/metadata'
import { PDFDocument } from 'pdf-lib'
import { extname } from 'node:path'
import { PdfLoadError } from '@genoffice/pdf2docx'
import { convertPdfBytes, type PdfConvertTarget } from './convert'
import { bytesCache } from './cache'
import { loadDoc } from './load'
import { summaryOf } from './meta'
import { pdfResource } from './resource'
import {
  CHUNK_BYTES,
  INLINE_BYTES,
  MAX_CHUNK_BYTES,
  MAX_PDF_BYTES,
  MAX_SAVE_BYTES,
  assertPdfFile,
  clampInt,
  fail,
  messageOf,
  pathOf,
  refOf,
  sha256Hex,
  textOf as strOf,
  toBytes,
} from './ref'
import {
  findInPdf,
  invalidateText,
  layoutOf,
  ocrFindInPdf,
  ocrLayoutOf,
  ocrTextOf,
  outlineOf,
  pageInfoOf,
  pagesText,
  probeOf,
  type OutlineItem,
  type PagesResult,
} from './text-client'
import { ocrAvailability } from './ocr'
import { hasOfflineOcr } from './ocr/assets'
import { configureOcrRenderOptions, setOcrDistRoot } from './ocr/meta'
import {
  DEFAULT_OCR_CACHE_SETTINGS,
  clearOcrCache,
  configureOcrStore,
  flushOcrStore,
  statsOcrCache,
  type OcrCacheSettings,
} from './ocr/store'
import { ocrCacheLookup, ocrCachePutForFile } from './ocr/service'
import {
  cancelOcrJob,
  type OcrJobBudgets,
  configureOcrJobs,
  listOcrJobs,
  pauseOcrJob,
  resumeOcrJob,
  shutdownOcrJobs,
  startOcrJob,
  statusOcrJob,
} from './ocr/job'

// ─── 状态 ───────────────────────────────────────────────────────────

let scope: PluginScope | null = null

function pageMetaOf(ref: string, name: string, doc: PdfDoc): PdfPageMeta {
  return {
    kind: 'pdf',
    name,
    ref,
    size: doc.size,
    version: doc.version,
    pageCount: doc.pageCount ?? null,
    encrypted: doc.encrypted ?? null,
    title: doc.title ?? null,
    author: doc.author ?? null,
    ...(doc.headerVersion ? { headerVersion: doc.headerVersion } : {}),
    ...(doc.metadataWarning ? { metadataWarning: doc.metadataWarning } : {}),
  }
}

function snippet(text: string, at: number, length: number): string {
  return text
    .slice(Math.max(0, at - 60), Math.min(text.length, at + length + 120))
    .replace(/\s+/g, ' ')
    .trim()
}

function formatOutline(items: OutlineItem[], depth = 0): string {
  if (items.length === 0) return '(no outline)'
  const lines: string[] = []
  for (const item of items) {
    lines.push(`${'  '.repeat(depth)}${item.title}${item.page ? `  → p.${item.page}` : ''}`)
    if (item.children.length > 0) lines.push(formatOutline(item.children, depth + 1))
  }
  return lines.join('\n')
}

function formatPages(result: PagesResult): string {
  const lines = [`pages=${result.pageCount}`]
  for (const page of result.pages) {
    lines.push(`p.${page.page}: ${page.width}×${page.height} pt rot=${page.rotate}`)
  }
  if (result.pages.length < result.pageCount) {
    lines.push(`(showing first ${result.pages.length}; use limit to read more)`)
  }
  return lines.join('\n')
}

async function safely<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    const message = messageOf(error)
    // worker 已映射成 command.* / pdf.* 的错误原样上抛
    if (/^(command|pdf)\./.test(message)) throw error
    if (/PasswordException|password|encrypt/i.test(message)) {
      fail('pdf.encrypted', 'PDF 受密码保护；可在 pdf.read 带 password 重试')
    }
    if (/InvalidPDF|FormatError|XRefParse|corrupt/i.test(message)) {
      fail('pdf.corrupt', message)
    }
    fail('command.failed', message)
  }
}

function cursorPageOf(input: Record<string, unknown>, docHash: string, what: string): number | null {
  const cursor = strOf(input['cursor']).trim()
  if (!cursor) return null
  const match = /^pdf:([0-9a-f]{12}):(\d+):([a-z]+)$/.exec(cursor)
  if (!match) fail('command.invalid', `cursor 格式错误：${cursor}`)
  if (match![1] !== docHash.slice(0, 12)) {
    fail('command.stale', 'PDF 已变化，请重新 read 后使用新的 cursor')
  }
  if (match![3] !== what) fail('command.invalid', `cursor 属于 ${match![3]}，不是 ${what}`)
  return Number(match![2])
}

function markdownOf(result: ExtractResult): string {
  const lines: string[] = []
  for (const page of result.pages) {
    lines.push(`## page ${page.page}${page.warnings?.length ? ` (${page.warnings.join(', ')})` : ''}`)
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
      } else {
        lines.push(block.text)
      }
    }
  }
  if (!result.complete) {
    lines.push(
      `_(scanned ${result.scanned}/${result.total} pages${result.nextCursor ? `; nextCursor=${result.nextCursor}` : ''})_`,
    )
  }
  return lines.join('\n\n')
}

function tablesOnly(result: ExtractResult): ExtractResult {
  return {
    ...result,
    pages: result.pages.map((page) => ({
      ...page,
      blocks: page.blocks.filter((block) => block.type === 'table'),
    })),
  }
}

/** 文件身份哈希：同一 ref 的 size:mtime 未变就复用，cursor 续读不再重读整份字节。 */
const hashCache = new Map<string, { key: string; hash: string }>()

async function hashOfRef(
  ctx: PluginContext,
  ref: string,
  file: { size: number; mtimeMs: number },
): Promise<string> {
  const key = `${file.size}:${file.mtimeMs}`
  const cached = hashCache.get(ref)
  if (cached?.key === key) return cached.hash
  const hash = sha256Hex(await ctx.fs.read(ref))
  hashCache.set(ref, { key, hash })
  while (hashCache.size > 8) {
    const first = hashCache.keys().next().value
    if (first === undefined) break
    hashCache.delete(first)
  }
  return hash
}

const distRoot = new URL('./', import.meta.url)
setOcrDistRoot(distRoot)

function storeSettingsOf(value: PluginScope): Partial<OcrCacheSettings> {
  let raw: unknown
  try {
    raw = value.settings.get<Record<string, unknown>>('ocr', {})
  } catch {
    raw = {}
  }
  const section =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const cache =
    section['cache'] && typeof section['cache'] === 'object'
      ? (section['cache'] as Record<string, unknown>)
      : section
  const out: Partial<OcrCacheSettings> = {}
  if (typeof cache['enabled'] === 'boolean') out.enabled = cache['enabled']
  if (Number.isFinite(Number(cache['maxBytes']))) {
    out.maxBytes = Math.max(0, Math.trunc(Number(cache['maxBytes'])))
  }
  if (Number.isFinite(Number(cache['maxEntryBytes']))) {
    out.maxEntryBytes = Math.max(1024, Math.trunc(Number(cache['maxEntryBytes'])))
  }
  if (Number.isFinite(Number(cache['ttlDays']))) {
    out.ttlMs = Math.max(0, Number(cache['ttlDays'])) * 24 * 60 * 60 * 1000
  } else if (Number.isFinite(Number(cache['ttlMs']))) {
    out.ttlMs = Math.max(0, Math.trunc(Number(cache['ttlMs'])))
  }
  if (Number.isFinite(Number(cache['memoryMaxBytes']))) {
    out.memoryMaxBytes = Math.max(1024, Math.trunc(Number(cache['memoryMaxBytes'])))
  }
  return out
}

function parseJsonInput(value: unknown, label: string): unknown {
  try {
    return JSON.parse(strOf(value))
  } catch {
    fail('command.invalid', `${label} 必须是合法 JSON`)
  }
}

function ocrRetainSetting(): boolean {
  if (!scope) return false
  try {
    const raw = scope.settings.get<Record<string, unknown>>('ocr', {})
    const section = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    return section['retainLowConfidence'] === true
  } catch {
    return false
  }
}

function jobSettingsOf(value: PluginScope): Partial<OcrJobBudgets> {
  try {
    const raw = value.settings.get<Record<string, unknown>>('ocr', {})
    const section = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const job =
      section['job'] && typeof section['job'] === 'object'
        ? (section['job'] as Record<string, unknown>)
        : section
    const out: Partial<OcrJobBudgets> = {}
    for (const key of [
      'maxPages',
      'maxRuntimeMs',
      'perPageTimeoutMs',
      'maxCacheWriteBytes',
      'maxMemoryBytes',
    ] as const) {
      const n = Number(job[key])
      if (Number.isFinite(n) && n > 0) out[key] = Math.trunc(n)
    }
    return out
  } catch {
    return {}
  }
}

function ocrRenderSettingsOf(value: PluginScope): { adaptiveDpi?: boolean; preprocess?: 'none' | 'binarize' } {
  try {
    const raw = value.settings.get<Record<string, unknown>>('ocr', {})
    const section = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    return {
      adaptiveDpi: section['adaptiveDpi'] === true,
      preprocess: section['preprocess'] === 'binarize' ? 'binarize' : 'none',
    }
  } catch {
    return {}
  }
}

function installedOcr() {
  return ocrAvailability(hasOfflineOcr(distRoot))
}

function requireOcr(): void {
  const availability = installedOcr()
  if (!availability.available) {
    fail(
      'pdf.ocr-unavailable',
      availability.reason ??
        '缺少离线 OCR 资源，请重新安装完整的 PDF 插件包',
    )
  }
}

async function readPdf(input: Record<string, unknown>, ctx: PluginContext): Promise<unknown> {
  const ref = refOf(input)
  const what = strOf(input['what']) || 'context'
  const file = await assertPdfFile(ref)
  const password = strOf(input['password']) || undefined
  const ocr = input['ocr'] === true
  const forceOcr = input['forceOcr'] === true
  const retainLowConfidence = ocrRetainSetting()

  switch (what) {
    case 'context': {
      const bytes = await ctx.fs.read(ref)
      const hash = sha256Hex(bytes)
      const doc = await loadDoc(ref, file.name, bytes, hash)
      const probe = await probeOf(file, password).catch(() => null)
      const ocr = installedOcr()
      return [
        summaryOf(doc),
        `hash=${hash}`,
        `textLayer=${probe?.textLayer ?? 'unknown'}`,
        `ocrAvailable=${ocr.available}`,
        ...(ocr.engine ? [`ocrEngine=${ocr.engine}`] : []),
      ].join('\n')
    }

    case 'outline': {
      const items = await safely(() => outlineOf(file, password))
      return formatOutline(items)
    }

    case 'pages': {
      const limit = clampInt(input['limit'], 100, 1, 2000)
      const result = await safely(() => pageInfoOf(file, limit, password))
      return formatPages(result)
    }

    case 'text': {
      const page = clampInt(input['page'], 0, 0, 1_000_000)
      if (page < 1) fail('command.invalid', 'text 需要 page（1-based）')
      const chars = clampInt(input['limit'], 20_000, 1, 200_000)
      if (ocr) {
        requireOcr()
        const result = await safely(() => ocrTextOf(file, page, { password, forceOcr, retainLowConfidence }))
        const found = result.pages[0]
        if (!found) return `(page ${page} not found; pages=${result.pageCount})`
        const conf = (result.confidence ?? 0).toFixed(2)
        const source = result.source === 'ocr' ? ` · ocr conf=${conf}` : ''
        const warning = result.warning ? `\n[${result.warning}]` : ''
        return `# ${file.name} · page ${page}/${result.pageCount}${source}\n${found.text.slice(0, chars) || '(no extractable text)'}${warning}`
      }
      const result = await safely(() => pagesText(file, [page], chars, password))
      const found = result.pages[0]
      if (!found) return `(page ${page} not found; pages=${result.pageCount})`
      return `# ${file.name} · page ${page}/${result.pageCount}\n${found.text || '(no extractable text)'}`
    }

    case 'blocks':
    case 'tables': {
      const docHash = await hashOfRef(ctx, ref, file)
      const fromCursor = cursorPageOf(input, docHash, what)
      const requested = clampInt(input['page'], 0, 0, 1_000_000)
      const fromPage = fromCursor ?? (requested >= 1 ? requested : clampInt(input['fromPage'], 1, 1, 1_000_000))
      const limit = ocr
        ? clampInt(input['limit'], 5, 1, 20)
        : clampInt(input['limit'], 10, 1, 200)
      const result = await safely(() =>
        ocr
          ? (requireOcr(),
            ocrLayoutOf(
              file,
              { ...(requested >= 1 ? { page: requested } : {}), fromPage, maxPages: limit },
              { password, docHash, what, forceOcr, retainLowConfidence },
            ))
          : layoutOf(
              file,
              { ...(requested >= 1 ? { page: requested } : {}), fromPage, maxPages: limit },
              { password, docHash, what },
            ),
      )
      const shaped = what === 'tables' ? tablesOnly(result) : result
      const format = strOf(input['format']) || 'json'
      if (format === 'md') return markdownOf(shaped)
      return shaped
    }

    case 'find': {
      const query = strOf(input['query']).trim()
      if (!query) fail('command.invalid', 'find 需要 query')
      const limit = clampInt(input['limit'], 50, 1, 200)
      const requested = clampInt(input['page'], 0, 0, 1_000_000)
      const fromPage = requested >= 1 ? requested : clampInt(input['fromPage'], 1, 1, 1_000_000)
      const requestedMode = strOf(input['mode'])
      const mode = requestedMode === 'field' || requestedMode === 'regex' ? requestedMode : 'literal'
      if (ocr) {
        requireOcr()
        if (requested < 1 && input['fromPage'] === undefined) {
          fail('pdf.ocr-budget', 'OCR 查找必须给页窗：page 或 fromPage（最多 20 页）')
        }
        const maxPages = requested >= 1 ? 1 : clampInt(input['limit'], 5, 1, 20)
        const result = await safely(() =>
          ocrFindInPdf(
            file,
            { ...(requested >= 1 ? { page: requested } : {}), fromPage, maxPages },
            {
              text: query,
              mode,
              caseSensitive: input['caseSensitive'] === true,
              wholeWord: input['wholeWord'] === true,
              maxPerPage: clampInt(input['maxPerPage'], 5, 1, 20),
              limit,
            },
            { password, forceOcr, retainLowConfidence },
          ),
        )
        return result
      }
      if (mode === 'field') fail('command.invalid', 'mode:field 需要 ocr:true')
      const maxPages = requested >= 1 ? 1 : MAX_SCAN_PAGES
      const result = await safely(() =>
        findInPdf(
          file,
          { ...(requested >= 1 ? { page: requested } : {}), fromPage, maxPages },
          {
            text: query,
            mode,
            caseSensitive: input['caseSensitive'] === true,
            wholeWord: input['wholeWord'] === true,
            maxPerPage: clampInt(input['maxPerPage'], limit, 1, limit),
            limit,
          },
          password,
        ),
      )
      return result
    }

    case 'forms': {
      const bytes = await ctx.fs.read(ref)
      const fields = await safely(() => readFormFields(bytes))
      if (fields.length === 0) return '(no form fields)'
      return [
        `fields=${fields.length}`,
        ...fields.map((field) => {
          const value = Array.isArray(field.value)
            ? field.value.join(' | ')
            : field.value === null
              ? ''
              : String(field.value)
          const widgets = field.widgets
            .map((widget) => `p.${widget.page}`)
            .join(',')
          return `${field.name}\t${field.type}\t${value}${widgets ? `\t[${widgets}]` : ''}`
        }),
      ].join('\n')
    }

    default:
      fail('command.invalid', `未知 what：${what}`)
  }
}

// ─── 编辑命令（助手） ────────────────────────────────────────────────

function jsonArg(input: Record<string, unknown>, key: string): unknown {
  const raw = strOf(input[key]).trim()
  if (!raw) return undefined
  try {
    return JSON.parse(raw)
  } catch (error) {
    fail(
      'command.invalid',
      `${key} 不是合法 JSON：${messageOf(error)}`,
    )
  }
}

function formValuesOf(raw: unknown): Record<string, FormValue> {
  if (raw === undefined) return {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('command.invalid', 'form 必须是 JSON 对象：{"字段": 值} 或 {"字段": {"type", "value"}}')
  }
  const out: Record<string, FormValue> = {}
  for (const [field, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const spec = value as { type?: unknown; value?: unknown }
      const type = spec.type === 'checkbox' || spec.type === 'radio' || spec.type === 'choice'
        ? spec.type
        : 'text'
      const rawValue = spec.value
      out[field] = {
        field,
        type,
        value: typeof rawValue === 'boolean' ? rawValue : Array.isArray(rawValue)
          ? rawValue.join('\n')
          : String(rawValue ?? ''),
      }
    } else if (typeof value === 'boolean') {
      out[field] = { field, type: 'checkbox', value }
    } else {
      out[field] = { field, type: 'text', value: String(value ?? '') }
    }
  }
  return out
}

function applyTargetOf(ref: string, input: Record<string, unknown>): string {
  const target = strOf(input['target']).trim() || ref
  pathOf(target)
  if (extname(target).toLowerCase() !== '.pdf') {
    fail('command.invalid', `target 必须是 .pdf：${target}`)
  }
  return target
}

/**
 * 修改 PDF：页操作 / 表单 / Bates / 属性。默认写回 ref；给 target 则另存。
 *
 * 复杂参数用 JSON 字符串（SDK 的 args 只声明基础类型）：
 *   ops: '[{"op":"rotate","pages":[2],"degrees":90}]'
 *   form: '{"name":"Ada"}'
 */
async function applyPdf(input: Record<string, unknown>, ctx: PluginContext): Promise<unknown> {
  const ref = refOf(input)
  const file = await assertPdfFile(ref)
  const bytes = await ctx.fs.read(ref)
  const baseHash = strOf(input['baseHash']).trim()
  const hash = sha256Hex(bytes)
  if (baseHash && baseHash !== hash) {
    fail('command.stale', 'PDF 已被外部修改，请重新读取后再 apply')
  }

  const ops = jsonArg(input, 'ops') as PageOp[] | undefined
  if (ops !== undefined && !Array.isArray(ops)) {
    fail('command.invalid', 'ops 必须是 JSON 数组')
  }
  const mergeRefs = jsonArg(input, 'merge') as string[] | undefined
  if (mergeRefs !== undefined && (!Array.isArray(mergeRefs) || mergeRefs.some((item) => typeof item !== 'string'))) {
    fail('command.invalid', 'merge 必须是 file:// ref 的 JSON 数组')
  }
  const extras: Uint8Array[] = []
  for (const extra of mergeRefs ?? []) {
    refOf({ ref: extra })
    await assertPdfFile(extra)
    extras.push(await ctx.fs.read(extra))
  }
  const metadata = jsonArg(input, 'metadata') as DocMetadata | undefined
  if (metadata !== undefined && (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))) {
    fail('command.invalid', 'metadata 必须是 JSON 对象')
  }
  const batesRaw = jsonArg(input, 'bates') as Partial<BatesOptions> | undefined
  if (batesRaw !== undefined && (!batesRaw || typeof batesRaw !== 'object' || Array.isArray(batesRaw))) {
    fail('command.invalid', 'bates 必须是 JSON 对象')
  }
  const bates: BatesOptions | undefined = batesRaw
    ? { ...DEFAULT_BATES, ...batesRaw }
    : undefined
  const form = formValuesOf(jsonArg(input, 'form'))
  const flattenForms = input['flattenForms'] === true
  const dryRun = input['dryRun'] === true

  const result = await safely(() =>
    applyPdfEdits(bytes, {
      ...(ops ? { pageOps: ops } : {}),
      ...(extras.length > 0 ? { extras } : {}),
      ...(Object.keys(form).length > 0 ? { form } : {}),
      ...(metadata ? { metadata } : {}),
      ...(bates ? { bates } : {}),
      flattenForms,
      now: new Date(),
    }),
  )
  const target = applyTargetOf(ref, input)
  const output = result.bytes
  if (output.byteLength > MAX_SAVE_BYTES) {
    fail('command.too-large', `结果超过 ${MAX_SAVE_BYTES / 1024 / 1024} MB 上限`)
  }
  if (!dryRun) {
    await ctx.fs.write(target, output)
    ctx.changed(target, target === ref ? 'content' : 'structure')
  }
  return {
    ref,
    target,
    dryRun,
    size: output.byteLength,
    hash: sha256Hex(output),
    pages: result.report.pages,
    drawn: result.report.drawn,
    forms: result.report.forms,
    bates: result.report.bates,
    warnings: result.report.warnings,
  }
}

/** 把 PDF 导出为 Office 文件（docx / pptx / xlsx），写到 target 或同目录同名文件。 */
async function convertPdf(input: Record<string, unknown>, ctx: PluginContext): Promise<unknown> {
  const ref = refOf(input)
  const requested = strOf(input['to']) || 'docx'
  if (requested !== 'docx' && requested !== 'pptx' && requested !== 'xlsx') {
    fail('command.invalid', `to 必须是 docx / pptx / xlsx：${requested}`)
  }
  const target: PdfConvertTarget = requested
  const file = await assertPdfFile(ref)
  const bytes = await ctx.fs.read(ref)
  if (bytes.byteLength === 0) fail('command.invalid', 'PDF 文件为空')
  const password = strOf(input['password']) || undefined
  let result
  try {
    result = await convertPdfBytes(bytes, target, password)
  } catch (error) {
    if (error instanceof PdfLoadError) {
      if (error.code === 'password-required') {
        fail('pdf.encrypted', 'PDF 受密码保护：请在 pdf.convert 带 password 重试')
      }
      fail('pdf.corrupt', error.message)
    }
    const message = messageOf(error)
    if (/^(command|pdf)\./.test(message)) throw error
    fail('command.failed', message)
  }
  const sourcePath = pathOf(ref)
  const targetInput = strOf(input['target']).trim()
  const targetPath = targetInput
    ? pathOf(targetInput)
    : sourcePath.replace(/\.pdf$/i, `.${target}`)
  const targetRef = targetInput || pathToFileURL(targetPath).href
  if (pathOf(targetRef) === sourcePath) {
    fail('command.invalid', '导出目标不能覆盖原 PDF：请给另一个 target')
  }
  if (extname(targetRef).toLowerCase() !== `.${target}`) {
    fail('command.invalid', `target 必须是 .${target} 文件：${targetRef}`)
  }
  if (result.bytes.byteLength > MAX_SAVE_BYTES) {
    fail(
      'command.too-large',
      `导出产物 ${result.bytes.byteLength} 字节超过 ${MAX_SAVE_BYTES / 1024 / 1024} MB 上限`,
    )
  }
  await ctx.fs.write(targetRef, result.bytes)
  ctx.changed(targetRef, 'structure')
  return {
    ref,
    target: targetRef,
    format: target,
    name: file.name,
    pages: result.pages,
    size: result.bytes.byteLength,
    hash: sha256Hex(result.bytes),
    warnings: result.warnings,
    scannedDocument: result.scannedDocument,
    pageResults: result.pageResults,
  }
}


function decodeBase64Bytes(input: unknown, label = 'base64'): Uint8Array {
  const text = strOf(input).trim()
  if (!text) fail('command.invalid', `缺少 ${label}`)
  const bytes = new Uint8Array(Buffer.from(text, 'base64'))
  if (bytes.byteLength === 0) fail('command.invalid', `${label} 解码为空`)
  return bytes
}

function parseJsonArray(input: unknown, label: string): unknown[] {
  try {
    const parsed = JSON.parse(strOf(input))
    if (Array.isArray(parsed)) return parsed
  } catch {
    /* fallthrough */
  }
  fail('command.invalid', `${label} 必须是 JSON 数组`)
}

// ─── 页面命令 ───────────────────────────────────────────────────────

const commands: Record<string, PluginCommand> = {
  'pdf.read': {
    summary:
      '读 PDF：context（元数据+textLayer）/ outline / pages / text / blocks / tables / forms / find。' +
      'blocks/tables 默认 JSON（可 format:"md"）；find 返回命中与扫描覆盖；只读，不写盘。' +
      '扫描件可用 ocr:true 按需离线 OCR；forceOcr:true 强制跳过文本层识别；find 须指定 page 或 fromPage。' +
      '找设备编号用 mode:field，query 填栏名，返回识别状态和可交给 open 的高亮位置。',
    args: {
      ref: { type: 'string', required: true },
      what: {
        enum: ['context', 'outline', 'pages', 'text', 'blocks', 'tables', 'find', 'forms'],
      },
      page: { type: 'number' },
      fromPage: { type: 'number' },
      query: { type: 'string' },
      mode: { enum: ['literal', 'regex', 'field'] },
      caseSensitive: { type: 'boolean' },
      wholeWord: { type: 'boolean' },
      maxPerPage: { type: 'number' },
      format: { enum: ['text', 'md', 'json'] },
      ocr: { type: 'boolean' },
      forceOcr: { type: 'boolean' },
      password: { type: 'string' },
      limit: { type: 'number' },
      cursor: { type: 'string' },
    },
    expose: { agent: true },
    run: (input, ctx) => readPdf(input as Record<string, unknown>, ctx),
  },

  'pdf.convert': {
    summary:
      '把 PDF 导出为 Office 文件：to = docx / pptx / xlsx；target 省略时写在同目录同名文件。' +
      '本地 pdf2docx 管线（pdfium 抽取 + 版面重建）；加密 PDF 用 password；扫描页会保留为整页图片并在 warnings 标注。',
    args: {
      ref: { type: 'string', required: true },
      to: { enum: ['docx', 'pptx', 'xlsx'] },
      target: { type: 'string' },
      password: { type: 'string' },
    },
    expose: { agent: true },
    run: (input, ctx) => convertPdf(input as Record<string, unknown>, ctx),
  },

  'pdf.load': {
    summary: '页面加载：元数据 + hash；≤16 MB 直接带字节',
    args: {
      ref: { type: 'string', required: true },
      base64: { type: 'boolean' },
      lite: { type: 'boolean' },
    },
    expose: { agent: false },
    run: async (input, ctx) => {
      const ref = refOf(input)
      const file = await assertPdfFile(ref)
      const bytes = await ctx.fs.read(ref)
      if (bytes.byteLength === 0) fail('command.invalid', 'PDF 文件为空')
      const hash = sha256Hex(bytes)
      // 页面路径用 lite 跳过 pdf-lib 元数据解析（查看器只需要 name/size/hash）；
      // 助手读仍走默认 enrich。
      const doc = await loadDoc(ref, file.name, bytes, hash, { enrich: input['lite'] !== true })
      const inline = bytes.byteLength <= INLINE_BYTES
      if (!inline) bytesCache.put(ref, hash, bytes)
      const meta = pageMetaOf(ref, file.name, doc)
      const base = { ref, name: file.name, size: bytes.byteLength, hash, meta, inline }
      if (input['base64'] === true) {
        return { ...base, data: Buffer.from(bytes).toString('base64') }
      }
      return inline ? { ...base, bytes } : base
    },
  },

  'pdf.chunk': {
    summary: '页面分块取字节（大文件）',
    args: {
      ref: { type: 'string', required: true },
      start: { type: 'number', required: true },
      length: { type: 'number', required: true },
      hash: { type: 'string' },
      base64: { type: 'boolean' },
    },
    expose: { agent: false },
    run: async (input, ctx) => {
      const ref = refOf(input)
      const start = clampInt(input['start'], 0, 0, MAX_PDF_BYTES)
      const length = clampInt(input['length'], CHUNK_BYTES, 1, MAX_CHUNK_BYTES)
      const requestedHash = strOf(input['hash'])

      let entry = bytesCache.get(ref)
      if (!entry || (requestedHash && entry.hash !== requestedHash)) {
        await assertPdfFile(ref)
        const bytes = await ctx.fs.read(ref)
        if (bytes.byteLength > MAX_PDF_BYTES) {
          fail('command.too-large', `PDF 超过 ${MAX_PDF_BYTES / 1024 / 1024} MB 上限`)
        }
        const hash = sha256Hex(bytes)
        if (requestedHash && hash !== requestedHash) {
          fail('command.stale', '文件已被外部修改，请重新打开')
        }
        bytesCache.put(ref, hash, bytes)
        entry = bytesCache.get(ref)
      }
      if (!entry) fail('command.failed', '字节缓存不可用')

      const size = entry.bytes.byteLength
      const from = Math.min(start, size)
      const to = Math.min(from + length, size)
      const slice = entry.bytes.subarray(from, to)
      const base = { ref, start: from, end: to, size, hash: entry.hash }
      if (input['base64'] === true) {
        return { ...base, data: Buffer.from(slice).toString('base64') }
      }
      return { ...base, bytes: slice }
    },
  },

  'pdf.saveCopy': {
    summary: '另存副本（宿主 save token + 页面当前字节）',
    args: {
      ref: { type: 'string', required: true },
      token: { type: 'string', required: true },
    },
    expose: { agent: false },
    run: async (input) => {
      refOf(input)
      if (!scope) fail('command.page-unavailable', '插件未激活')
      const token = strOf(input['token'])
      if (!token) fail('command.invalid', '缺少保存 token')
      const bytes = toBytes(input as Record<string, unknown>)
      if (bytes.byteLength === 0) fail('command.invalid', '副本没有内容')
      if (bytes.byteLength > MAX_SAVE_BYTES) {
        fail('command.too-large', `副本超过 ${MAX_SAVE_BYTES / 1024 / 1024} MB`)
      }
      let target: string
      try {
        target = scope.files.resolveSave(token)
      } catch (error) {
        fail('command.invalid', `保存目标无效：${messageOf(error)}`)
      }
      await writeFile(target, bytes)
      return { ok: true, size: bytes.byteLength }
    },
  },


  'pdf.editText': {
    summary: '页面文字编辑：按 rect + oldText 重写 pdfium 内容流；只返回新字节，不写盘。',
    args: {
      base64: { type: 'string', required: true },
      edits: { type: 'string', required: true },
    },
    expose: { agent: false },
    run: async (input) => {
      const bytes = Buffer.from(strOf(input['base64']), 'base64')
      if (bytes.byteLength === 0) fail('command.invalid', '缺少 PDF 字节')
      if (bytes.byteLength > MAX_SAVE_BYTES) {
        fail('command.too-large', `输入超过 ${MAX_SAVE_BYTES / 1024 / 1024} MB 上限`)
      }
      let edits: unknown[]
      try {
        const parsed = JSON.parse(strOf(input['edits']))
        edits = Array.isArray(parsed) ? parsed : []
      } catch {
        fail('command.invalid', 'edits 必须是 JSON 数组')
      }
      const result = await applyTextEdits(new Uint8Array(bytes), edits)
      return {
        bytes: Buffer.from(result.bytes).toString('base64'),
        skipped: result.skipped,
      }
    },
  },


  'pdf.validateTextEdits': {
    summary: '文字编辑预检：返回每条匹配结果 / bounds / reason。',
    args: { base64: { type: 'string', required: true }, edits: { type: 'string', required: true } },
    expose: { agent: false },
    run: async (input) => ({
      results: await validateTextEdits(
        decodeBase64Bytes(input['base64']),
        parseJsonArray(input['edits'], 'edits'),
      ),
    }),
  },


  'pdf.convertBytes': {
    summary: '把当前工作字节导出为 Office（docx / pptx / xlsx）；返回字节，不写盘。',
    args: { base64: { type: 'string', required: true }, to: { enum: ['docx', 'pptx', 'xlsx'] } },
    expose: { agent: false },
    run: async (input) => {
      const to = strOf(input['to']) || 'docx'
      if (to !== 'docx' && to !== 'pptx' && to !== 'xlsx') fail('command.invalid', 'to 必须是 docx / pptx / xlsx')
      const result = await convertPdfBytes(decodeBase64Bytes(input['base64']), to as PdfConvertTarget)
      return {
        bytes: Buffer.from(result.bytes).toString('base64'),
        pages: result.pages,
        warnings: result.warnings,
        scannedDocument: result.scannedDocument,
      }
    },
  },

  'pdf.editImages': {
    summary: '页面图片编辑：pdfium 内容流增删/替换/变换图片；只返回新字节。',
    args: { base64: { type: 'string', required: true }, edits: { type: 'string', required: true } },
    expose: { agent: false },
    run: async (input) => {
      const bytes = decodeBase64Bytes(input['base64'])
      const edits = parseJsonArray(input['edits'], 'edits')
      const result = await applyImageEdits(bytes, edits)
      return { bytes: Buffer.from(result.bytes).toString('base64'), skipped: result.skipped }
    },
  },

  'pdf.editTextInserts': {
    summary: '页面插入文本 / OCR 写回：pdfium 内容流 + 字体子集；只返回新字节。',
    args: { base64: { type: 'string', required: true }, inserts: { type: 'string', required: true } },
    expose: { agent: false },
    run: async (input) => {
      const bytes = decodeBase64Bytes(input['base64'])
      const inserts = parseJsonArray(input['inserts'], 'inserts')
      const result = await applyTextInserts(bytes, inserts)
      return { bytes: Buffer.from(result.bytes).toString('base64'), skipped: result.skipped }
    },
  },

  'pdf.listPageImages': {
    summary: '列出一页内的内容流图片（图片编辑模式用）。',
    args: { base64: { type: 'string', required: true } },
    expose: { agent: false },
    run: async (input) => ({ images: await listPageImagesOf(decodeBase64Bytes(input['base64'])) }),
  },

  'pdf.pageImagePng': {
    summary: '把一个已有图片对象渲染成 PNG（图片编辑 ghost 预览）。',
    args: {
      base64: { type: 'string', required: true },
      pageIndex: { type: 'number', required: true },
      rect: { type: 'string', required: true },
      scale: { type: 'number' },
    },
    expose: { agent: false },
    run: async (input) => {
      const rect = parseJsonArray(input['rect'], 'rect')
      const png = await renderImagePng(
        decodeBase64Bytes(input['base64']),
        Number(input['pageIndex']) || 0,
        rect as [number, number, number, number],
        Number(input['scale']) || 1,
      )
      return { png }
    },
  },

  'pdf.pagePreview': {
    summary: '渲染去掉指定图片 / 文字的页面区域预览（图片编辑覆盖层用）。',
    args: { base64: { type: 'string', required: true }, request: { type: 'string', required: true } },
    expose: { agent: false },
    run: async (input) => {
      let request: Record<string, unknown> = {}
      try {
        const parsed = JSON.parse(strOf(input['request']))
        if (parsed && typeof parsed === 'object') request = parsed as Record<string, unknown>
      } catch {
        fail('command.invalid', 'request 必须是 JSON 对象')
      }
      delete request['path']
      return { result: await renderPagePreviewPng(decodeBase64Bytes(input['base64']), request) }
    },
  },

  'pdf.shrink': {
    summary: '压缩 PDF：Flate 流重压 + 大图降采样；只返回新字节与统计。',
    args: { base64: { type: 'string', required: true } },
    expose: { agent: false },
    run: async (input) => {
      const bytes = decodeBase64Bytes(input['base64'])
      const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })
      const stats = shrinkDocument(doc)
      const out = new Uint8Array(await doc.save({ useObjectStreams: true }))
      return {
        bytes: Buffer.from(out).toString('base64'),
        bytesBefore: bytes.byteLength,
        bytesAfter: out.byteLength,
        ...stats,
      }
    },
  },

  'pdf.blank': {
    summary: '新建空白 A4 PDF，返回字节。',
    args: {},
    expose: { agent: false },
    run: async () => ({ bytes: (await blankPdfBuffer()).toString('base64') }),
  },

  'pdf.imposePrint': {
    summary: '按打印版式拼版（书册 / 海报 / 多页合一），返回矢量 PDF 字节。',
    args: {
      base64: { type: 'string', required: true },
      pages: { type: 'string' },
      layout: { type: 'string', required: true },
    },
    expose: { agent: false },
    run: async (input) => {
      const bytes = decodeBase64Bytes(input['base64'])
      let pages: number[] | undefined
      if (strOf(input['pages'])) {
        try {
          const parsed = JSON.parse(strOf(input['pages']))
          if (Array.isArray(parsed)) pages = parsed.map((n) => Number(n))
        } catch {
          /* ignore */
        }
      }
      let layout: Record<string, unknown> = {}
      try {
        const parsed = JSON.parse(strOf(input['layout']))
        if (parsed && typeof parsed === 'object') layout = parsed as Record<string, unknown>
      } catch {
        fail('command.invalid', 'layout 必须是 JSON 对象')
      }
      const out = await imposePrintPdf(bytes, pages, layout)
      return { bytes: Buffer.from(out).toString('base64') }
    },
  },
  'pdf.apply': {
    summary:
      '修改 PDF（页操作 / 表单 / Bates / 文档属性），默认写回 ref，给 target 则另存。' +
      'ops / merge / form / metadata / bates 均为 JSON 字符串；' +
      'ops 例：[{"op":"rotate","pages":[2],"degrees":90},{"op":"delete","pages":[5]},' +
      '{"op":"move","from":3,"to":1},{"op":"insertBlank","at":2},{"op":"extract","pages":[1,2]}]；' +
      'merge 例：["file:///…/a.pdf"]；form 例：{"name":"Ada","agree":true}。' +
      'baseHash 不一致会拒写；dryRun 只返回报告。',
    args: {
      ref: { type: 'string', required: true },
      target: { type: 'string' },
      baseHash: { type: 'string' },
      ops: { type: 'string' },
      merge: { type: 'string' },
      form: { type: 'string' },
      metadata: { type: 'string' },
      bates: { type: 'string' },
      flattenForms: { type: 'boolean' },
      dryRun: { type: 'boolean' },
    },
    expose: { agent: true },
    run: (input, ctx) => applyPdf(input as Record<string, unknown>, ctx),
  },
  'pdf.ocrCacheGet': {
    summary: '内部：OCR Result Store 查询（Exact / Compatible / Miss）。',
    args: { ref: { type: 'string' }, query: { type: 'string', required: true } },
    expose: { agent: false },
    run: async (input) => {
      if (strOf(input['ref'])) refOf(input)
      const query = parseJsonInput(input['query'], 'query') as Record<string, unknown>
      if (!query || typeof query !== 'object') fail('command.invalid', 'query 必须是对象')
      const identity = query['identity']
      if (!identity || typeof identity !== 'object') {
        fail('command.invalid', 'query.identity 缺失')
      }
      const requestedRaw = query['requested']
      const requested =
        requestedRaw && typeof requestedRaw === 'object'
          ? (requestedRaw as { engine: never; render?: never })
          : undefined
      const requirementRaw = query['requirement']
      const requirement =
        requirementRaw && typeof requirementRaw === 'object' ? requirementRaw : undefined
      const hit = await ocrCacheLookup({
        identity: identity as never,
        ...(requested ? { requested } : {}),
        ...(requirement ? { requirement: requirement as never } : {}),
      })
      return {
        hit: hit.mode,
        ...(hit.result ? { result: JSON.stringify(hit.result) } : {}),
      }
    },
  },
  'pdf.ocrCachePut': {
    summary: '内部：OCR Result Store 写入（Engine 校验文档指纹与加密策略）。',
    args: { ref: { type: 'string', required: true }, result: { type: 'string', required: true } },
    expose: { agent: false },
    run: async (input) => {
      const ref = refOf(input)
      const file = await assertPdfFile(ref)
      const result = parseJsonInput(input['result'], 'result') as {
        schemaVersion?: number
        identity?: { documentFingerprint?: string }
        status?: string
      }
      if (!result || typeof result !== 'object' || !result.identity?.documentFingerprint) {
        fail('command.invalid', 'result 缺少 identity')
      }
      return ocrCachePutForFile(file, result as never)
    },
  },
  'pdf.ocrCacheStats': {
    summary: '内部：OCR Result Store 统计（内存 / 磁盘 / 命中计数）。',
    args: {},
    expose: { agent: false },
    run: async () => statsOcrCache(),
  },
  'pdf.ocrCacheClear': {
    summary: '内部：清理 OCR Result Store（memory / disk / all）。',
    args: {
      scope: { enum: ['memory', 'disk', 'all'] },
      documentFingerprint: { type: 'string' },
    },
    expose: { agent: false },
    run: async (input) => {
      const scope = strOf(input['scope'])
      const normalized = scope === 'memory' || scope === 'disk' || scope === 'all' ? scope : 'all'
      const fingerprint = strOf(input['documentFingerprint']) || undefined
      return clearOcrCache({
        scope: normalized,
        ...(fingerprint ? { documentFingerprint: fingerprint } : {}),
      })
    },
  },
  'pdf.ocrJob': {
    summary:
      '内部：全文 OCR 后台任务（start / status / list / pause / resume / cancel）；' +
      'manifest 落 dataDir/ocr-jobs，结果逐页写入 Result Store，可断点恢复。',
    args: {
      ref: { type: 'string' },
      action: {
        enum: ['start', 'status', 'list', 'pause', 'resume', 'cancel'],
        required: true,
      },
      jobId: { type: 'string' },
      maxPages: { type: 'number' },
      maxRuntimeMs: { type: 'number' },
      perPageTimeoutMs: { type: 'number' },
      maxCacheWriteBytes: { type: 'number' },
      maxMemoryBytes: { type: 'number' },
      password: { type: 'string' },
      langs: { type: 'string' },
      forceOcr: { type: 'boolean' },
      wait: { type: 'boolean' },
    },
    expose: { agent: false },
    run: async (input) => {
      const action = strOf(input['action'])
      const jobId = strOf(input['jobId'])
      const langsRaw = strOf(input['langs']).trim()
      const langs = langsRaw ? langsRaw.split(/[,\s]+/).filter(Boolean) : undefined
      if (action === 'list') return { jobs: await listOcrJobs() }
      if (action === 'start') {
        const ref = refOf(input)
        const started = await startOcrJob({
          ref,
          ...(input['maxPages'] !== undefined ? { maxPages: Number(input['maxPages']) } : {}),
          ...(input['maxRuntimeMs'] !== undefined ? { maxRuntimeMs: Number(input['maxRuntimeMs']) } : {}),
          ...(input['perPageTimeoutMs'] !== undefined ? { perPageTimeoutMs: Number(input['perPageTimeoutMs']) } : {}),
          ...(input['maxCacheWriteBytes'] !== undefined ? { maxCacheWriteBytes: Number(input['maxCacheWriteBytes']) } : {}),
          ...(input['maxMemoryBytes'] !== undefined ? { maxMemoryBytes: Number(input['maxMemoryBytes']) } : {}),
          ...(strOf(input['password']) ? { password: strOf(input['password']) } : {}),
          ...(langs ? { langs } : {}),
          ...(input['forceOcr'] === true ? { forceOcr: true } : {}),
          ...(input['wait'] === true ? { wait: true } : {}),
        })
        const status = input['wait'] === true ? await statusOcrJob(started.jobId) : started
        return { job: status ?? started }
      }
      if (!jobId) fail('command.invalid', '需要 jobId')
      if (action === 'status') {
        const job = await statusOcrJob(jobId)
        if (!job) fail('command.not-found', `未找到 OCR 任务：${jobId}`)
        return { job }
      }
      if (action === 'pause') {
        const job = await pauseOcrJob(jobId)
        if (!job) fail('command.not-found', `未找到 OCR 任务：${jobId}`)
        return { job }
      }
      if (action === 'cancel') {
        const job = await cancelOcrJob(jobId)
        if (!job) fail('command.not-found', `未找到 OCR 任务：${jobId}`)
        return { job }
      }
      if (action === 'resume') {
        const job = await resumeOcrJob(jobId, {
          ...(strOf(input['password']) ? { password: strOf(input['password']) } : {}),
          ...(langs ? { langs } : {}),
          ...(input['forceOcr'] === true ? { forceOcr: true } : {}),
          ...(input['wait'] === true ? { wait: true } : {}),
        })
        if (!job) fail('command.not-found', `未找到 OCR 任务：${jobId}`)
        return { job }
      }
      fail('command.invalid', `未知 OCR 任务动作：${action}`)
    },
  },
}

// ─── 贡献 ───────────────────────────────────────────────────────────

export const workstudio = definePlugin({
  resources: { pdf: pdfResource },
  commands,
  // 只读插件没有页面队列，不开 events 通道。
  lifecycle: {
    activate(value: PluginScope): void {
      scope = value
      configureOcrStore({
        dataDir: value.dataDir,
        settings: storeSettingsOf(value),
      })
      configureOcrJobs({ dataDir: value.dataDir, budgets: jobSettingsOf(value) })
      configureOcrRenderOptions(ocrRenderSettingsOf(value))
      value.log.info('pdf: ready')
    },
    deactivate(): void {
      scope = null
      bytesCache.clear()
      invalidateText()
      void shutdownOcrJobs().catch(() => undefined)
      void clearOcrCache({ scope: 'memory' }).catch(() => undefined)
      void flushOcrStore().catch(() => undefined)
    },
  },
})

export default workstudio
