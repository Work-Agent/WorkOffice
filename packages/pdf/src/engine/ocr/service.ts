// ─── OCR 主进程编排（OCR-003 / 004 / 005） ─────────────────────────
//
// 页面 / 文本层分类在 worker 中完成（不需要 pdfjs 进主进程）；主进程负责：
//   - 文档事实（sha256 / encrypted，按 path+size:mtime 缓存）
//   - identity / requested variant 计算与 Result Store 查询（Exact → Compatible → Miss）
//   - Miss 页面按页窗送回 worker 执行 OCR（离线 / 外部 / 系统），结果写 Store
//   - 把 OcrPageResult 适配成现有 pdf.read 输出（TextResult / ExtractResult / FindResult）
//   - 同 identity 并发请求 in-flight 去重

import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { probePdfMeta } from '../../shared/pdf-meta'
import type { RawTextItem, ExtractResult, FindHit, PageLayout } from '../../shared/text-types'
import type { PageEntry } from '../../shared/vendor'
import { buildPageLayout, buildDocumentLayout, layoutOfItems } from '../../shared/layout'
import { foldCase } from '../../shared/text-fold'
import { findInEntry } from '../../shared/find-entry'
import { OCR_LANGUAGES } from '../../shared/ocr-text'
import {
  buildOcrIdentity,
  identityKeyOf,
  normalizeLanguages,
  normalizePageGeometry,
  ocrResultToEntryData,
  isCompatibleOcrResult,
  type OcrBackend,
  type OcrEngineMeta,
  type OcrPageGeometry,
  type OcrPageResult,
  type OcrQualityRequirement,
  type OcrRenderMeta,
} from '../../shared/ocr-contract'
import { classifyPageText } from '../../shared/ocr-policy'
import { resolveOcr } from './engine'
import { hasOfflineOcr, OFFLINE_OCR } from './assets'
import { currentOcrRenderOptions, engineMetaFor, ocrDistRoot } from './meta'
import { runWorker } from '../text-worker'
import type {
  FindResult,
  OcrInspectPage,
  OcrInspectResult,
  OcrRecognizeResult,
  OcrRecognizeTarget,
  TextResult,
} from '../text'
import type { PdfFile } from '../ref'
import {
  listCachedOcrResultsForDocument,
  lookupOcrResult,
  putOcrResult,
  type OcrStoreHit,
} from './store'

export interface OcrServiceOptions {
  password?: string
  langs?: string[]
  docHash?: string
  forceOcr?: boolean
  retainLowConfidence?: boolean
}

export interface FileFacts {
  key: string
  hash: string
  encrypted: boolean
}

const factsCache = new Map<string, FileFacts>()
const knownVersions = new Map<string, string>()

async function fileFacts(file: PdfFile): Promise<FileFacts> {
  const info = await stat(file.path).catch(() => null)
  const size = info?.size ?? file.size
  const mtimeMs = info?.mtimeMs ?? file.mtimeMs
  const key = `${size}:${mtimeMs}`
  const cached = factsCache.get(file.path)
  if (cached && cached.key === key) return cached
  const bytes = await readFile(file.path)
  const hash = createHash('sha256').update(bytes).digest('hex')
  const encrypted = probePdfMeta(bytes).encrypted === true
  const facts = { key, hash, encrypted }
  factsCache.set(file.path, facts)
  while (factsCache.size > 16) {
    const first = factsCache.keys().next().value
    if (first === undefined) break
    factsCache.delete(first)
  }
  return facts
}

interface BackendInfo {
  backend: OcrBackend
  languages: string[]
  engine: OcrEngineMeta
  render: OcrRenderMeta
}

function languagesFor(backend: OcrBackend, inputLangs?: string[]): string[] {
  if (backend === 'tesseract-wasm') return normalizeLanguages(OCR_LANGUAGES)
  const fromEnv = process.env['WORKSTUDIO_PDF_OCR_LANGS']?.trim()
  if (fromEnv) return normalizeLanguages(fromEnv.split(/\s+/))
  if (inputLangs && inputLangs.length > 0) return normalizeLanguages(inputLangs)
  if (backend === 'system-cli') return ['eng']
  return normalizeLanguages(['chi_sim', 'eng'])
}

function resolveBackend(inputLangs?: string[]): BackendInfo {
  const dist = ocrDistRoot()
  const resolution = resolveOcr(hasOfflineOcr(dist))
  if (!resolution.availability.available) {
    throw new Error(
      `pdf.ocr-unavailable: ${resolution.availability.reason ?? '缺少离线 OCR 资源，请重新安装完整的 PDF 插件包'}`,
    )
  }
  const id = resolution.availability.engine
  const backend: OcrBackend =
    id === OFFLINE_OCR
      ? 'tesseract-wasm'
      : id?.startsWith('external:')
        ? 'external'
        : 'system-cli'
  const languages = languagesFor(backend, inputLangs)
  const version = knownVersions.get(backend)
  const meta = engineMetaFor(backend, languages, version, currentOcrRenderOptions())
  return { backend, languages, engine: meta.engine, render: meta.render }
}

function rememberVersion(result: OcrPageResult): void {
  const version = result.engine.version
  if (version) knownVersions.set(result.engine.backend, version)
}

interface WindowInput {
  page?: number
  fromPage?: number
  maxPages: number
}

export interface PageOutcome {
  page: number
  kind: 'text-layer' | 'ocr'
  hit?: 'exact' | 'compatible'
  result?: OcrPageResult
  inspect?: OcrInspectPage
  error?: string
}

function asEntry(result: OcrPageResult): PageEntry {
  if (result.status === 'failed' || result.quality?.status === 'rejected') {
    return { text: '', lower: '', items: [] }
  }
  const data = ocrResultToEntryData(result)
  return {
    text: data.text,
    lower: foldCase(data.text),
    items: data.items as PageEntry['items'],
  }
}

function asLayout(result: OcrPageResult, pageNo: number): PageLayout {
  const warnings = [...new Set([...(result.warnings ?? []), ...(result.quality?.warnings ?? [])])]
  const width = result.page.widthPt
  const height = result.page.heightPt
  const confidence = result.pageConfidence?.value
  if (result.status === 'failed' || result.quality?.status === 'rejected') {
    return {
      page: pageNo,
      width,
      height,
      columns: 1,
      source: 'ocr',
      ...(confidence !== undefined ? { confidence } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      blocks: [{ type: 'figure', text: '', bbox: [0, 0, width, height] }],
    }
  }
  const items: RawTextItem[] = result.lines.map((line) => {
    const rect = line.bbox ?? [0, 0, 0, 0]
    const w = Math.max(0.1, rect[2] - rect[0])
    const h = Math.max(0.1, rect[3] - rect[1])
    return {
      str: line.text,
      transform: [w, 0, 0, h, rect[0], rect[1]],
      width: w,
      height: h,
      hasEOL: true,
      dir: 'ltr',
    }
  })
  const layout = layoutOfItems(items, pageNo, width, height)
  return {
    ...layout,
    source: 'ocr',
    ...(confidence !== undefined ? { confidence } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

function warningsOfOutcome(outcome: PageOutcome): string[] {
  if (outcome.result) {
    return [...new Set([...(outcome.result.warnings ?? []), ...(outcome.result.quality?.warnings ?? [])])]
  }
  if (outcome.inspect?.layout?.warnings) return [...outcome.inspect.layout.warnings]
  return []
}

function layoutOfOutcome(outcome: PageOutcome): PageLayout {
  if (outcome.kind === 'text-layer') {
    if (outcome.inspect?.layout) return outcome.inspect.layout
    const page = outcome.inspect
    const width = page?.widthPt ?? 0
    const height = page?.heightPt ?? 0
    return {
      page: outcome.page,
      width,
      height,
      columns: 1,
      source: 'text-layer',
      blocks: [{ type: 'figure', text: '', bbox: [0, 0, width, height] }],
    }
  }
  if (outcome.result) return asLayout(outcome.result, outcome.page)
  return {
    page: outcome.page,
    width: 0,
    height: 0,
    columns: 1,
    source: 'ocr',
    warnings: [outcome.error ? `ocr-failed:${outcome.error}` : 'ocr-failed'],
    blocks: [{ type: 'figure', text: '', bbox: [0, 0, 0, 0] }],
  }
}

function entryOfOutcome(outcome: PageOutcome): { entry: PageEntry; source: 'text-layer' | 'ocr'; confidence?: number } {
  if (outcome.kind === 'text-layer') {
    return {
      entry: outcome.inspect?.entry ?? { text: '', lower: '', items: [] },
      source: 'text-layer',
    }
  }
  const result = outcome.result
  if (!result) return { entry: { text: '', lower: '', items: [] }, source: 'ocr' }
  return {
    entry: asEntry(result),
    source: result.source,
    ...(result.pageConfidence?.value !== undefined ? { confidence: result.pageConfidence.value } : {}),
  }
}

interface InspectWindowResult {
  facts: FileFacts
  backend: BackendInfo
  pageCount: number
  targets: number[]
  outcomes: PageOutcome[]
}

const inflightPages = new Map<string, Promise<void>>()

async function runOcrWindow(
  file: PdfFile,
  window: { pages?: number[]; page?: number; fromPage?: number; maxPages?: number },
  options: OcrServiceOptions,
  recognizeTimeoutMs?: number,
): Promise<InspectWindowResult> {
  const facts = await fileFacts(file)
  const backend = resolveBackend(options.langs)
  const inspect = await runWorker<OcrInspectResult>({
    kind: 'ocrInspect',
    path: file.path,
    ...(window.pages ? { pages: window.pages } : {}),
    ...(window.page !== undefined ? { page: window.page } : {}),
    ...(window.fromPage !== undefined ? { fromPage: window.fromPage } : {}),
    ...(window.maxPages !== undefined ? { maxPages: window.maxPages } : {}),
    ...(options.password ? { password: options.password } : {}),
  })
  const byPage = new Map(inspect.pages.map((page) => [page.page, page]))
  const outcomes: PageOutcome[] = []
  const misses: Array<{
    pageNo: number
    inspect: OcrInspectPage
    target: OcrRecognizeTarget
    identityKey: string
    promise?: Promise<void>
  }> = []

  const requirement: OcrQualityRequirement = {
    acceptLowConfidence: true,
    acceptNeedsReview: true,
  }

  for (const pageNo of inspect.targets) {
    const page = byPage.get(pageNo)
    if (!page) {
      outcomes.push({ page: pageNo, kind: 'ocr', error: '页面不可用' })
      continue
    }
    const geometry = normalizePageGeometry({
      widthPt: page.widthPt,
      heightPt: page.heightPt,
      rotate: page.rotate,
      cropBox: page.cropBox,
      userUnit: page.userUnit,
    })
    const identity = buildOcrIdentity({
      documentFingerprint: facts.hash,
      pageIndex: pageNo - 1,
      page: geometry,
      languages: backend.languages,
    })
    const decision = classifyPageText(page.text, {
      pageIndex: pageNo - 1,
      forceOcr: options.forceOcr === true,
    })
    if (decision.decision === 'use-text-layer' || decision.decision === 'skip-blank') {
      outcomes.push({
        page: pageNo,
        kind: 'text-layer',
        ...(decision.decision === 'use-text-layer' ? { inspect: page } : { inspect: page }),
      })
      continue
    }
    const hit = await lookupOcrResult({
      identity,
      requested: { engine: backend.engine, render: backend.render },
      requirement,
    })
    if (hit.result) {
      rememberVersion(hit.result)
      outcomes.push({
        page: pageNo,
        kind: 'ocr',
        result: hit.result,
        ...(hit.mode !== 'miss' ? { hit: hit.mode } : {}),
      })
      continue
    }
    misses.push({
      pageNo,
      inspect: page,
      target: { page: pageNo, identity, geometry },
      identityKey: identityKeyOf(identity),
    })
    outcomes.push({ page: pageNo, kind: 'ocr' })
  }

  // in-flight 去重：同 identity 的另一请求已经在识别时，等待后重新查询 Store
  const toRecognize: typeof misses = []
  for (const miss of misses) {
    const existing = inflightPages.get(miss.identityKey)
    if (existing) {
      await existing.catch(() => undefined)
      const again = await lookupOcrResult({
        identity: miss.target.identity,
        requested: { engine: backend.engine, render: backend.render },
        requirement,
      })
      if (again.result) {
        rememberVersion(again.result)
        const slot = outcomes.findIndex((item) => item.page === miss.pageNo && item.kind === 'ocr' && !item.result)
        if (slot >= 0) {
          outcomes[slot] = {
            page: miss.pageNo,
            kind: 'ocr',
            result: again.result,
            ...(again.mode !== 'miss' ? { hit: again.mode } : {}),
          }
        }
        continue
      }
    }
    let resolveDeferred: () => void = () => undefined
    const promise = new Promise<void>((resolve) => {
      resolveDeferred = resolve
    })
    miss.promise = promise
    inflightPages.set(miss.identityKey, promise)
    toRecognize.push({ ...miss, promise })
    // 把 resolve 挂在对象上（非枚举字段）
    ;(miss as { resolve?: () => void }).resolve = resolveDeferred
  }

  if (toRecognize.length > 0) {
    let recognized: OcrRecognizeResult | undefined
    let fatal: string | undefined
    try {
      recognized = await runWorker<OcrRecognizeResult>(
        {
          kind: 'ocrRecognize',
          path: file.path,
          targets: toRecognize.map((item) => item.target),
          languages: backend.languages,
          backend: backend.backend,
          ...(options.password ? { password: options.password } : {}),
          retainLowConfidence:
            options.retainLowConfidence ??
            process.env['WORKSTUDIO_PDF_OCR_RETAIN_LOW_CONFIDENCE'] === '1',
          renderOptions: currentOcrRenderOptions(),
        },
        recognizeTimeoutMs,
      )
    } catch (error) {
      fatal = error instanceof Error ? error.message : String(error)
    }
    const byRecognized = new Map(
      (recognized?.pages ?? []).map((item) => [item.page, item]),
    )
    for (const miss of toRecognize) {
      const slot = outcomes.findIndex(
        (item) => item.page === miss.pageNo && item.kind === 'ocr' && !item.result,
      )
      const item = byRecognized.get(miss.pageNo)
      let outcome: PageOutcome
      if (item?.result) {
        rememberVersion(item.result)
        await putOcrResult(item.result, { encrypted: facts.encrypted }).catch(() => undefined)
        outcome = { page: miss.pageNo, kind: 'ocr', result: item.result }
      } else {
        outcome = {
          page: miss.pageNo,
          kind: 'ocr',
          error: item?.error ?? fatal ?? 'ocr-failed',
        }
      }
      if (slot >= 0) outcomes[slot] = outcome
      else outcomes.push(outcome)
      const resolve = (miss as { resolve?: () => void }).resolve
      resolve?.()
      if (inflightPages.get(miss.identityKey) === miss.promise) {
        inflightPages.delete(miss.identityKey)
      }
    }
  }

  return {
    facts,
    backend,
    pageCount: inspect.pageCount,
    targets: inspect.targets,
    outcomes,
  }
}

// ─── 对现有命令输出形状的适配 ──────────────────────────────────────

export async function ocrTextOf(
  file: PdfFile,
  page: number,
  options: OcrServiceOptions = {},
): Promise<TextResult> {
  const { pageCount, targets, outcomes } = await runOcrWindow(
    file,
    { pages: [page], maxPages: 1 },
    options,
  )
  if (targets.length === 0) {
    return { pageCount, pages: [], scanned: 0, total: 0, complete: true }
  }
  const outcome = outcomes[0]
  if (!outcome || outcome.error) {
    throw new Error(`pdf.ocr-failed: ${outcome?.error ?? 'OCR 失败'}`)
  }
  const entryData = entryOfOutcome(outcome)
  const text = entryData.entry.text.trim()
  const warnings = warningsOfOutcome(outcome)
  return {
    pageCount,
    pages: [{ page, text }],
    scanned: 1,
    total: 1,
    complete: true,
    source: entryData.source,
    ...(entryData.confidence !== undefined ? { confidence: entryData.confidence } : {}),
    ...(warnings.length > 0 ? { warning: warnings.join(',') } : {}),
  }
}

export async function ocrLayoutOf(
  file: PdfFile,
  window: WindowInput,
  options: OcrServiceOptions & { what?: 'blocks' | 'tables' } = {},
): Promise<ExtractResult & { source?: 'ocr'; confidence?: number; warnings?: string[] }> {
  const { facts, pageCount, targets, outcomes } = await runOcrWindow(
    file,
    {
      ...(window.page !== undefined ? { page: window.page } : {}),
      ...(window.fromPage !== undefined ? { fromPage: window.fromPage } : {}),
      maxPages: window.maxPages,
    },
    options,
  )
  const start = Math.max(1, Math.trunc(window.page ?? window.fromPage ?? 1))
  const end = Math.min(pageCount, start + Math.max(1, window.maxPages) - 1)
  const layouts: PageLayout[] = []
  let confidenceSum = 0
  let confidenceWeight = 0
  const warnings: string[] = []
  for (const outcome of outcomes) {
    if (outcome.error) {
      throw new Error(`pdf.ocr-failed: ${outcome.error}`)
    }
    layouts.push(layoutOfOutcome(outcome))
    if (outcome.result?.pageConfidence?.value !== undefined) {
      confidenceSum += outcome.result.pageConfidence.value
      confidenceWeight += 1
    }
    warnings.push(...warningsOfOutcome(outcome))
  }
  const decorated = buildDocumentLayout(layouts)
  const nextPage = targets.length > 0 ? targets[targets.length - 1]! + 1 : start
  const complete = end >= pageCount
  const nextCursor =
    !complete && nextPage <= pageCount
      ? `pdf:${facts.hash.slice(0, 12)}:${nextPage}:${options.what ?? 'blocks'}`
      : undefined
  const uniqueWarnings = [...new Set(warnings)]
  return {
    pageCount,
    pages: decorated,
    scanned: decorated.length,
    total: targets.length,
    complete,
    ...(nextCursor ? { nextCursor } : {}),
    ...(!complete ? { reason: 'limit' as const } : {}),
    ...(uniqueWarnings.length > 0 ? { warnings: uniqueWarnings } : {}),
    source: 'ocr',
    ...(confidenceWeight > 0 ? { confidence: confidenceSum / confidenceWeight } : {}),
  }
}

export async function ocrFindInPdf(
  file: PdfFile,
  window: WindowInput,
  query: {
    text: string
    mode?: 'literal' | 'regex' | 'field'
    caseSensitive?: boolean
    wholeWord?: boolean
    maxPerPage?: number
    limit: number
  },
  options: OcrServiceOptions = {},
): Promise<FindResult & { warnings?: string[] }> {
  const { pageCount, targets, outcomes } = await runOcrWindow(
    file,
    {
      ...(window.page !== undefined ? { page: window.page } : {}),
      ...(window.fromPage !== undefined ? { fromPage: window.fromPage } : {}),
      maxPages: window.maxPages,
    },
    options,
  )
  const start = Math.max(1, Math.trunc(window.page ?? window.fromPage ?? 1))
  const end = Math.min(pageCount, start + Math.max(1, window.maxPages) - 1)
  const hitLimit = query.limit
  const perPage = Math.max(1, Math.min(query.maxPerPage ?? query.limit, query.limit))
  const hits: FindHit[] = []
  const failedPages: number[] = []
  const warnings: string[] = []
  let processed = 0
  for (const outcome of outcomes) {
    if (hits.length >= hitLimit) break
    processed += 1
    if (outcome.error) {
      failedPages.push(outcome.page)
      warnings.push(`ocr-failed:p${outcome.page}`)
      continue
    }
    const entry = entryOfOutcome(outcome)
    warnings.push(...warningsOfOutcome(outcome))
    hits.push(
      ...findInEntry(entry.entry, outcome.page, query.text, {
        mode: query.mode,
        caseSensitive: query.caseSensitive,
        wholeWord: query.wholeWord,
        limit: Math.min(perPage, hitLimit - hits.length),
        source: entry.source,
        ...(entry.confidence !== undefined ? { confidence: entry.confidence } : {}),
      }),
    )
  }
  const uniqueWarnings = [...new Set(warnings)]
  const succeeded = processed - failedPages.length
  return {
    pageCount,
    hits,
    scanned: succeeded,
    total: targets.length,
    complete: end >= pageCount && succeeded === targets.length && hits.length < hitLimit,
    ...(failedPages.length > 0 ? { failedPages } : {}),
    ...(uniqueWarnings.length > 0 ? { warnings: uniqueWarnings } : {}),
  }
}

export async function ocrCacheLookup(input: {
  identity: ReturnType<typeof buildOcrIdentity>
  requested?: { engine: OcrEngineMeta; render?: OcrRenderMeta }
  requirement?: OcrQualityRequirement
}) : Promise<OcrStoreHit> {
  return lookupOcrResult(input)
}

export async function ocrCachePutForFile(
  file: PdfFile,
  result: OcrPageResult,
  options: OcrServiceOptions = {},
): Promise<{ stored: 'l1' | 'l1+l2' | 'skipped'; reason?: string; fingerprintMatch: boolean }> {
  const facts = await fileFacts(file)
  const fingerprintMatch = result.identity.documentFingerprint === facts.hash
  if (!fingerprintMatch) {
    return { stored: 'skipped', reason: 'stale-document-fingerprint', fingerprintMatch: false }
  }
  const stored = await putOcrResult(result, { encrypted: facts.encrypted })
  return { ...stored, fingerprintMatch }
}

export async function fileFactsOf(file: PdfFile): Promise<FileFacts> {
  return fileFacts(file)
}

export function resetOcrServiceForTests(): void {
  factsCache.clear()
  knownVersions.clear()
  inflightPages.clear()
}

export interface CachedOcrSearchSegment {
  page: number
  text: string
  positions: Array<{ start: number; end: number; x: number; y: number; w: number; h: number; wholeBox?: boolean }>
}

/**
 * FU-07：Search 插件投影用——只复用已持久化的 OCR 结果，不触发 OCR 执行。
 * 同一页多个 variant 时优先 accepted / 高置信度。
 */
export async function cachedOcrSearchSegments(file: PdfFile): Promise<CachedOcrSearchSegment[]> {
  const facts = await fileFacts(file)
  const results = await listCachedOcrResultsForDocument(facts.hash)
  const best = new Map<number, OcrPageResult>()
  const rank = (result: OcrPageResult): number => {
    const quality =
      result.quality?.status === 'accepted'
        ? 3
        : result.quality?.status === 'low-confidence' || result.quality?.status === 'needs-review'
          ? 2
          : 0
    return quality * 100 + (result.pageConfidence?.value ?? 0)
  }
  for (const result of results) {
    if (result.status === 'failed' || result.quality?.status === 'rejected') continue
    if (result.source !== 'ocr') continue
    const page = result.identity.pageIndex + 1
    const previous = best.get(page)
    if (!previous || rank(result) > rank(previous)) best.set(page, result)
  }
  const out: CachedOcrSearchSegment[] = []
  for (const [page, result] of [...best.entries()].sort((a, b) => a[0] - b[0])) {
    const data = ocrResultToEntryData(result)
    const text = data.text.trim()
    if (!text) continue
    out.push({
      page,
      text: data.text,
      positions: data.items as CachedOcrSearchSegment['positions'],
    })
  }
  return out
}

export async function ocrPagesCoverage(
  file: PdfFile,
  pages: number[],
  options: OcrServiceOptions = {},
): Promise<{ covered: number[]; missing: number[] }> {
  if (pages.length === 0) return { covered: [], missing: [] }
  const facts = await fileFacts(file)
  const backend = resolveBackend(options.langs)
  const inspect = await runWorker<OcrInspectResult>({
    kind: 'ocrInspect',
    path: file.path,
    pages,
    ...(options.password ? { password: options.password } : {}),
  })
  const byPage = new Map(inspect.pages.map((page) => [page.page, page]))
  const covered: number[] = []
  const missing: number[] = []
  const requirement: OcrQualityRequirement = {
    acceptLowConfidence: true,
    acceptNeedsReview: true,
  }
  for (const pageNo of pages) {
    const page = byPage.get(pageNo)
    if (!page) {
      missing.push(pageNo)
      continue
    }
    const geometry = normalizePageGeometry({
      widthPt: page.widthPt,
      heightPt: page.heightPt,
      rotate: page.rotate,
      cropBox: page.cropBox,
      userUnit: page.userUnit,
    })
    const decision = classifyPageText(page.text, {
      pageIndex: pageNo - 1,
      forceOcr: options.forceOcr === true,
    })
    if (decision.decision === 'use-text-layer' || decision.decision === 'skip-blank') {
      covered.push(pageNo)
      continue
    }
    const identity = buildOcrIdentity({
      documentFingerprint: facts.hash,
      pageIndex: pageNo - 1,
      page: geometry,
      languages: backend.languages,
    })
    const hit = await lookupOcrResult({
      identity,
      requested: { engine: backend.engine, render: backend.render },
      requirement,
    })
    if (hit.result) covered.push(pageNo)
    else missing.push(pageNo)
  }
  return { covered, missing }
}

export async function ocrPagesBatchForJob(
  file: PdfFile,
  pages: number[],
  options: OcrServiceOptions = {},
  timeoutMs?: number,
): Promise<{ pageCount: number; outcomes: PageOutcome[] }> {
  const result = await runOcrWindow(
    file,
    { pages, maxPages: pages.length },
    options,
    timeoutMs,
  )
  return { pageCount: result.pageCount, outcomes: result.outcomes }
}

export async function ocrDocumentInfoForJob(
  file: PdfFile,
  options: { password?: string; langs?: string[] } = {},
): Promise<{ pageCount: number; facts: FileFacts; backendSignature: string }> {
  const facts = await fileFacts(file)
  const backend = resolveBackend(options.langs)
  const inspect = await runWorker<OcrInspectResult>({
    kind: 'ocrInspect',
    path: file.path,
    page: 1,
    maxPages: 1,
    ...(options.password ? { password: options.password } : {}),
  })
  return {
    pageCount: inspect.pageCount,
    facts,
    backendSignature: `${backend.backend}:${backend.languages.join(',')}`,
  }
}

export async function ocrFileFactsForJob(file: PdfFile): Promise<FileFacts> {
  return fileFacts(file)
}

export function currentOcrBackendSignature(langs?: string[]): string {
  const backend = resolveBackend(langs)
  return `${backend.backend}:${backend.languages.join(',')}`
}

export { isCompatibleOcrResult }
