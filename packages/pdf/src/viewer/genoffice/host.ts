// ─── GenOffice PDF renderer ⇄ WorkStudio 页面会话 ───────────────────
//
// 上游 App 只认 window.pdfApi。这里用当前 `__pdfBoot` 实现最小闭环：
//   - consumePending / readFileChunk → 启动字节
//   - save → 另存副本（没有待落盘编辑时）
//   - theme / language / dirty / AI 设置 → WorkStudio 页面会话
//
// Phase 0 只保证打开、渲染、翻页和「无编辑另存副本」；上游编辑请求的
// 落盘映射（markups / drawings / textEdits / page ops …）在后续阶段接入。
// 未实现的 API 走 Proxy 统一报错，避免静默丢数据。

import { currentSettings } from '../../shared/settings-store'
import type { PdfBoot } from '../../shared/pdf-types'
import { rasterizeText } from '../edit/rasterize'
import { OcrWorkerSession, type OcrImageLine, type OcrRecognitionMeta } from '../ocr'
import {
  buildOcrIdentity,
  canonicalJson,
  displayNormBoxToPdfRect,
  normalizeLanguages,
  normalizePageGeometry,
  ocrResultToEntryData,
  sha256Hex,
  type OcrPageResult,
} from '../../shared/ocr-contract'
import { evaluateOcrQuality } from '../../shared/ocr-policy'
import { selectOcrScale } from '../../shared/ocr-dpi'
import { OCR_LANGUAGES } from '../../shared/ocr-text'
import { foldCase } from '../../shared/text-fold'
import { loadPdf } from '../pdf-document'
import { mapSaveRequest } from './save-map'
import {
  cropPagesBytes,
  mergePagesBytes,
  replacePagesBytes,
  setPageSizeBytes,
  splitPagesBytes,
} from '../../shared/edit/page-layout'

type AnyApi = Record<PropertyKey, unknown>
type Theme = 'light' | 'dark'

const VIRTUAL_PATH = 'workstudio://pdf'

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  }
  return btoa(binary)
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function readFileInput(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.style.display = 'none'
    document.body.append(input)
    const finish = (file: File | null): void => {
      input.remove()
      resolve(file)
    }
    input.addEventListener('change', () => finish(input.files?.[0] ?? null), { once: true })
    input.addEventListener('cancel', () => finish(null), { once: true })
    input.click()
  })
}

async function pageTextsOf(bytes: Uint8Array): Promise<{ pageCount: number; pages: string[] }> {
  const task = loadPdf(bytes.slice())
  try {
    const doc = await task.promise
    const pages: string[] = []
    for (let pageNo = 1; pageNo <= doc.numPages; pageNo += 1) {
      const page = await doc.getPage(pageNo)
      const content = await page.getTextContent()
      pages.push(
        content.items
          .map((item) => ('str' in item ? item.str : ''))
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim(),
      )
    }
    return { pageCount: doc.numPages, pages }
  } finally {
    await task.destroy()
  }
}

function downloadBase64(base64: string, name: string, mime: string): void {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

type HostGeom = {
  pw: number
  ph: number
  rot: number
  x0?: number
  y0?: number
  userUnit?: number
}

interface OcrPassImage {
  data: Uint8Array
  width: number
  height: number
}

function geomInfo(geom: HostGeom): {
  geometry: ReturnType<typeof normalizePageGeometry>
  render: { scale: number; maxEdge: number; maxPixels: number; grayscale: boolean; preprocess: string }
} {
  const unit = geom.userUnit && geom.userUnit > 0 ? geom.userUnit : 1
  const widthPt = geom.pw / unit
  const heightPt = geom.ph / unit
  const x0 = geom.x0 ?? 0
  const y0 = geom.y0 ?? 0
  const adaptive = currentSettings().ocr.adaptiveDpi === true
  const scale = adaptive
    ? selectOcrScale({ widthPt, heightPt, adaptive: true })
    : Math.round(Math.min(4, Math.max(1.5, 2048 / Math.max(geom.pw, geom.ph, 1))) * 1000) / 1000
  return {
    geometry: normalizePageGeometry({
      widthPt,
      heightPt,
      rotate: geom.rot,
      cropBox: [x0, y0, x0 + widthPt, y0 + heightPt],
      userUnit: unit,
    }),
    render: {
      scale,
      maxEdge: 4096,
      maxPixels: 5_000_000,
      grayscale: false,
      preprocess: adaptive ? 'renderer-adaptive-2048' : 'renderer-2048',
    },
  }
}

function rendererEngine(version?: string) {
  const languages = normalizeLanguages(OCR_LANGUAGES)
  return {
    id: 'tesseract.js',
    backend: 'tesseract.js' as const,
    ...(version ? { version } : {}),
    languages,
    configHash: sha256Hex(
      canonicalJson({ backend: 'tesseract.js', oem: 1, lstm: true, cacheMethod: 'none', languages }),
    ),
    capabilities: {
      wordConfidence: true,
      lineConfidence: true,
      pageConfidence: true,
      paperShare: false,
      version: true,
      configurableDpi: false,
    },
  }
}

function contractFromRenderer(
  lines: OcrImageLine[],
  meta: OcrRecognitionMeta,
  geom: HostGeom,
  origIdx: number,
  documentFingerprint: string,
): OcrPageResult {
  const info = geomInfo(geom)
  const languages = normalizeLanguages(OCR_LANGUAGES)
  const identity = buildOcrIdentity({
    documentFingerprint,
    pageIndex: origIdx,
    page: info.geometry,
    languages,
  })
  const contractLines = lines.map((line) => ({
    text: line.text,
    bbox: displayNormBoxToPdfRect(line.box, geom),
    confidence:
      typeof line.confidence === 'number'
        ? { value: line.confidence, source: 'engine' as const }
        : { source: 'unavailable' as const },
    ...(line.needsReview ? { needsReview: true } : {}),
    words: (line.words ?? []).map((word) => ({
      text: word.text,
      bbox: displayNormBoxToPdfRect(word.box, geom),
      confidence:
        typeof word.confidence === 'number'
          ? { value: word.confidence, source: 'engine' as const }
          : { source: 'unavailable' as const },
      ...(word.separatorBefore ? { separatorBefore: word.separatorBefore } : {}),
      ...(typeof word.confidence === 'number' && word.confidence < 0.3
        ? { needsReview: true }
        : {}),
    })),
  }))
  const gate = evaluateOcrQuality({
    lines: lines.map((line) => ({
      text: line.text,
      confidence: line.confidence,
    })),
    paperShare: 1,
    pageConfidence:
      meta.pageConfidence !== undefined
        ? { value: meta.pageConfidence, source: 'engine' }
        : { source: 'unavailable' },
    hasConfidence: true,
  })
  const status = contractLines.length > 0 ? ('completed' as const) : ('empty' as const)
  const warnings =
    contractLines.length === 0
      ? ['ocr-empty']
      : gate.warnings.filter((warning) => !warning.startsWith('ocr-rejected:'))
  const qualityStatus =
    contractLines.length === 0
      ? ('accepted' as const)
      : gate.qualityStatus === 'rejected'
        ? ('low-confidence' as const)
        : gate.qualityStatus
  const engine = rendererEngine(meta.engineVersion)
  return {
    schemaVersion: 1,
    identity,
    page: info.geometry,
    status,
    source: 'ocr',
    engine,
    render: info.render,
    pageConfidence:
      meta.pageConfidence !== undefined
        ? { value: meta.pageConfidence, source: 'engine' }
        : { source: 'unavailable' },
    quality: {
      status: qualityStatus,
      warnings,
      metrics: gate.metrics,
    },
    lines: contractLines,
    warnings,
    createdAt: Date.now(),
  }
}

function pageDataOfContract(result: OcrPageResult): {
  entry: { text: string; lower: string; items: unknown[] }
  words: Array<{ text: string; rect: [number, number, number, number]; spaceAfter: boolean }>
} {
  const data = ocrResultToEntryData(result)
  return {
    entry: {
      text: data.text,
      lower: foldCase(data.text),
      items: data.items,
    },
    words: data.words.map((word) => ({
      text: word.text,
      rect: word.rect,
      spaceAfter: word.spaceAfter,
    })),
  }
}

export function createPdfHost(boot: PdfBoot): AnyApi {
  let pendingConsumed = false
  let currentBytes = boot.bytes
  const virtualFiles = new Map<string, Uint8Array>()
  let knownRendererVersion: string | undefined

  const callEngine = async <T>(action: string, input: Record<string, unknown>): Promise<T> => {
    const response = await window.workStudio.command<T>('pdf', 'pdf', action, input)
    if (response.ok !== true) {
      throw new Error(response.error?.message ?? `pdf.${action} failed`)
    }
    return response.data
  }

  const applyAndSave = async (
    options: Record<string, unknown>,
    updateWorking = true,
  ): Promise<boolean> => {
    const { applyPdfEdits } = await import('../../shared/edit/edit-apply')
    const result = await applyPdfEdits(currentBytes, options as never)
    const saved = await boot.saveCopy(result.bytes)
    if (!saved) return false
    if (updateWorking) currentBytes = result.bytes
    if (result.report.warnings.length > 0) {
      console.warn('[pdf] genoffice save warnings', result.report.warnings)
    }
    return true
  }

  const theme = (): Theme =>
    document.documentElement.dataset.theme === 'dark' ||
    (!document.documentElement.dataset.theme &&
      window.matchMedia?.('(prefers-color-scheme: dark)').matches)
      ? 'dark'
      : 'light'

  const language = (): 'zh' | 'en' => {
    const setting = currentSettings().locale
    if (setting === 'zh' || setting === 'en') return setting
    return navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  }

  const core: AnyApi = {
    // 文档生命周期
    consumePending: async (): Promise<string | null> => {
      if (pendingConsumed) return null
      pendingConsumed = true
      return `${VIRTUAL_PATH}/${boot.ref}`
    },
    openSourcePath: async (): Promise<void> => undefined,
    readFile: async (path?: string): Promise<ArrayBuffer> => {
      const bytes = (path && virtualFiles.get(path)) || currentBytes
      return bytes.slice().buffer
    },
    readFileChunk: async (
      path: string,
      start: number,
      end: number,
    ): Promise<{ data: Uint8Array; fileSize: number }> => {
      const bytes = (path && virtualFiles.get(path)) || currentBytes
      return {
        data: bytes.subarray(start, Math.min(end, bytes.length)),
        fileSize: bytes.length,
      }
    },
    decryptPdf: async (bytes: Uint8Array) => ({
      ok: true as const,
      bytes,
      permissions: { modifying: true, copying: true, printing: 'high' as const },
      neededPassword: false,
      unlockedAs: 'owner' as const,
    }),
    isUntitled: async (): Promise<boolean> => false,
    autoRename: async (): Promise<{ renamed: boolean }> => ({ renamed: false }),
    setDirty: (): void => undefined,

    // 保存：把上游 SavePdfRequest 映射成 WorkStudio PdfEdit，再走 pdf-lib 另存副本。
    save: async (request: Record<string, unknown>) => {
      const mapped = mapSaveRequest(request)
      if (mapped.unsupported.length > 0) {
        return {
          ok: false as const,
          error: `GenOffice renderer fork：以下编辑尚未接入落盘：${mapped.unsupported.join(', ')}`,
        }
      }
      try {
        let workingBytes = currentBytes
        if (mapped.textEdits && mapped.textEdits.length > 0) {
          const response = await window.workStudio.command<{
            bytes: string
            skipped?: unknown[]
          }>('pdf', 'pdf', 'editText', {
            base64: bytesToBase64(workingBytes),
            edits: JSON.stringify(mapped.textEdits),
          })
          if (response.ok !== true) {
            return {
              ok: false as const,
              error: response.error?.message ?? '文字编辑失败',
            }
          }
          if (response.data.skipped && response.data.skipped.length > 0) {
            return {
              ok: false as const,
              error: `文字编辑有 ${response.data.skipped.length} 处无法匹配，未写入`,
            }
          }
          workingBytes = base64ToBytes(response.data.bytes)
        }
        if (mapped.textInserts && mapped.textInserts.length > 0) {
          const response = await window.workStudio.command<{ bytes: string; skipped?: unknown[] }>(
            'pdf', 'pdf', 'editTextInserts', {
              base64: bytesToBase64(workingBytes),
              inserts: JSON.stringify(mapped.textInserts),
            },
          )
          if (response.ok !== true) {
            return { ok: false as const, error: response.error?.message ?? '插入文本失败' }
          }
          if (response.data.skipped && response.data.skipped.length > 0) {
            return { ok: false as const, error: `插入文本有 ${response.data.skipped.length} 处未写入` }
          }
          workingBytes = base64ToBytes(response.data.bytes)
        }
        if (mapped.imageEdits && mapped.imageEdits.length > 0) {
          const response = await window.workStudio.command<{ bytes: string; skipped?: unknown[] }>(
            'pdf', 'pdf', 'editImages', {
              base64: bytesToBase64(workingBytes),
              edits: JSON.stringify(mapped.imageEdits),
            },
          )
          if (response.ok !== true) {
            return { ok: false as const, error: response.error?.message ?? '图片编辑失败' }
          }
          if (response.data.skipped && response.data.skipped.length > 0) {
            return { ok: false as const, error: `图片编辑有 ${response.data.skipped.length} 处未写入` }
          }
          workingBytes = base64ToBytes(response.data.bytes)
        }

        if (
          mapped.edits.length > 0 ||
          mapped.form ||
          mapped.deletes.length > 0 ||
          mapped.noteUpdates.length > 0 ||
          mapped.attachments ||
          mapped.metadata ||
          mapped.pageOps ||
          mapped.formWidgetEdits
        ) {
          const { applyPdfEdits } = await import('../../shared/edit/edit-apply')
          const result = await applyPdfEdits(workingBytes, {
            edits: mapped.edits,
            ...(mapped.form ? { form: mapped.form } : {}),
            ...(mapped.deletes.length > 0 ? { annotDeletes: mapped.deletes } : {}),
            ...(mapped.noteUpdates.length > 0 ? { noteUpdates: mapped.noteUpdates } : {}),
            ...(mapped.attachments ? { attachments: mapped.attachments } : {}),
            ...(mapped.metadata ? { metadata: mapped.metadata } : {}),
            ...(mapped.pageOps ? { pageOps: mapped.pageOps } : {}),
            ...(mapped.formWidgetEdits
              ? { formWidgetEdits: mapped.formWidgetEdits }
              : {}),
            rasterizeText,
            now: new Date(),
          })
          if (result.report.warnings.length > 0) {
            console.warn('[pdf] genoffice save warnings', result.report.warnings)
          }
          workingBytes = result.bytes
        }
        const saved = await boot.saveCopy(workingBytes)
        if (!saved) return { ok: false as const, error: '已取消保存' }
        currentBytes = workingBytes
        return { ok: true as const }
      } catch (error) {
        return {
          ok: false as const,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },
    requestRedactionCopy: async (): Promise<boolean> => false,

    // 主题 / 语言 / 用户
    getTheme: async (): Promise<Theme> => theme(),
    onThemeChanged: (handler: (next: Theme) => void): (() => void) => {
      const observer = new MutationObserver(() => handler(theme()))
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme'],
      })
      return () => observer.disconnect()
    },
    getLanguage: async (): Promise<'zh' | 'en'> => language(),
    onLanguageChanged: (): (() => void) => () => undefined,
    getUsername: async (): Promise<string> => '',
    onUsernameChanged: (): (() => void) => () => undefined,
    getDefaultZoom: async (): Promise<'width' | 'page' | 'last'> => {
      const zoom = currentSettings().view.defaultZoom
      return zoom === 'fitPage' ? 'page' : zoom === 'actual' ? 'last' : 'width'
    },

    // 字体 / 文本编辑探针：渲染层可以显示菜单，落盘仍由后续阶段接
    listEditFonts: async (): Promise<string[]> => [],
    listFontFamilies: async (): Promise<string[]> => [],
    canDrawText: async (): Promise<boolean> => true,
    validateTextEdits: async (request: Record<string, unknown>): Promise<unknown[]> => {
      try {
        const data = await callEngine<{ results: unknown[] }>('validateTextEdits', {
          base64: bytesToBase64(currentBytes),
          edits: JSON.stringify(request['edits'] ?? []),
        })
        return data.results
      } catch {
        return []
      }
    },

    // 对比：用 PDF.js 抽取两侧文本，关闭文件后仍只读当前字节。
    compareReadPdf: async () => {
      const file = await readFileInput('.pdf,application/pdf')
      if (!file) return { ok: false as const, canceled: true as const }
      try {
        const result = await pageTextsOf(new Uint8Array(await file.arrayBuffer()))
        return { ok: true as const, name: file.name.replace(/\.pdf$/i, ''), ...result }
      } catch (error) {
        return { ok: false as const, reason: error instanceof Error ? error.message : String(error) }
      }
    },
    compareReadOpen: async () => {
      try {
        const result = await pageTextsOf(currentBytes)
        return { ok: true as const, name: boot.data.name.replace(/\.pdf$/i, ''), ...result }
      } catch (error) {
        return { ok: false as const, reason: error instanceof Error ? error.message : String(error) }
      }
    },
    pickAttachmentFile: async () => {
      const file = await readFileInput('*/*')
      if (!file) return { ok: false as const, cancelled: true as const }
      const bytes = new Uint8Array(await file.arrayBuffer())
      let binary = ''
      for (let index = 0; index < bytes.length; index += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
      }
      return { ok: true as const, name: file.name, bytesBase64: btoa(binary) }
    },
    exportAttachment: async (_path: string, name: string, bytesBase64: string) => {
      downloadBase64(bytesBase64, name, 'application/octet-stream')
      return { ok: true as const, targetPath: name }
    },
    listPageImages: async (): Promise<unknown[]> => {
      try {
        const data = await callEngine<{ images: unknown[] }>('listPageImages', {
          base64: bytesToBase64(currentBytes),
        })
        return data.images
      } catch {
        return []
      }
    },
    listStaticFormFills: async (): Promise<unknown[]> => [],
    createOcrPass: () => {
      const session = new OcrWorkerSession()
      const call = async <T>(action: string, input: Record<string, unknown>): Promise<T> => {
        const response = await window.workStudio.command<T>('pdf', 'pdf', action, input)
        if (response.ok !== true) throw new Error(response.error?.message ?? `pdf.${action} failed`)
        return response.data
      }
      return {
        scaleFor: (geom: HostGeom) => geomInfo(geom).render.scale,
        loadCached: async (origIdx: number, geom: HostGeom) => {
          try {
            const info = geomInfo(geom)
            const languages = normalizeLanguages(OCR_LANGUAGES)
            const identity = buildOcrIdentity({
              documentFingerprint: boot.version,
              pageIndex: origIdx,
              page: info.geometry,
              languages,
            })
            const engine = rendererEngine(knownRendererVersion)
            const data = await call<{ hit: string; result?: string }>('ocrCacheGet', {
              ref: boot.ref,
              query: JSON.stringify({
                identity,
                requested: { engine, render: info.render },
                requirement: { acceptLowConfidence: true, acceptNeedsReview: true },
              }),
            })
            if (!data.result) return null
            const result = JSON.parse(data.result) as OcrPageResult
            if (result.engine.version) knownRendererVersion = result.engine.version
            return pageDataOfContract(result)
          } catch {
            return null
          }
        },
        recognize: async (
          image: OcrPassImage,
          geom: HostGeom,
          origIdx: number,
          signal: AbortSignal,
        ) => {
          const recognized = await session.recognizeImage(
            { data: image.data, width: image.width, height: image.height },
            signal,
          )
          if (signal.aborted) throw signal.reason ?? new Error('OCR cancelled')
          if (recognized === null) return null
          if (recognized.meta.engineVersion) knownRendererVersion = recognized.meta.engineVersion
          const result = contractFromRenderer(
            recognized.lines,
            recognized.meta,
            geom,
            origIdx,
            boot.version,
          )
          const data = pageDataOfContract(result)
          await call('ocrCachePut', {
            ref: boot.ref,
            result: JSON.stringify(result),
          }).catch(() => undefined)
          return data
        },
        dispose: () => {
          session.dispose()
          if (boot.data.encrypted === true) {
            void call('ocrCacheClear', {
              scope: 'memory',
              documentFingerprint: boot.version,
            }).catch(() => undefined)
          }
        },
      }
    },
    ocrPage: async (png: string, signal?: AbortSignal) => {
      const session = new OcrWorkerSession()
      try {
        const binary = atob(png)
        const bytes = new Uint8Array(binary.length)
        for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
        try {
          const result = await session.recognizeImage(
            { data: bytes, width: bitmap.width, height: bitmap.height },
            signal ?? new AbortController().signal,
          )
          if (result === null) return null
          return result.lines.map((line) => ({
            text: line.text,
            confidence: line.confidence,
            box: line.box,
            ...(line.chars ? { chars: line.chars } : {}),
          }))
        } finally {
          bitmap.close()
        }
      } catch {
        return null
      } finally {
        session.dispose()
      }
    },
    pageImagePng: async (request: Record<string, unknown>) => {
      try {
        const data = await callEngine<{ png: string | null }>('pageImagePng', {
          base64: bytesToBase64(currentBytes),
          pageIndex: Number(request['pageIndex']) || 0,
          rect: JSON.stringify(request['rect'] ?? []),
          scale: Number(request['scale']) || 1,
        })
        return data.png
      } catch {
        return null
      }
    },
    pagePreviewPng: async (request: Record<string, unknown>) => {
      try {
        const data = await callEngine<{ result: unknown }>('pagePreview', {
          base64: bytesToBase64(currentBytes),
          request: JSON.stringify(request),
        })
        return data.result
      } catch {
        return null
      }
    },
    extractPages: async (request: Record<string, unknown>) => {
      const pages = Array.isArray(request['pages']) ? request['pages'].map((page) => Number(page)) : []
      if (pages.length === 0) return { ok: false as const, error: '没有选择页面' }
      try {
        const saved = await applyAndSave({
          pageOps: [{ op: 'extract', pages: pages.map((page) => page + 1) }],
        }, false)
        if (!saved) return { ok: false as const, error: '已取消' }
        return { ok: true as const, savedPath: boot.data.name }
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
      }
    },
    insertPdf: async (request: Record<string, unknown>) => {
      const file = await readFileInput('.pdf,application/pdf')
      if (!file) return { ok: true as const, canceled: true as const }
      try {
        const bytes = new Uint8Array(await file.arrayBuffer())
        const { PDFDocument } = await import('pdf-lib')
        const extra = await PDFDocument.load(bytes, { ignoreEncryption: true })
        const at = Number(request['afterPageIndex']) >= 0 ? Number(request['afterPageIndex']) + 1 : 1
        const saved = await applyAndSave({
          pageOps: [{ op: 'insertAt', at, doc: 1 }],
          extras: [bytes],
        })
        if (!saved) return { ok: true as const, canceled: true as const }
        return { ok: true as const, insertedCount: extra.getPageCount() }
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
      }
    },
    insertBlankPage: async (request: Record<string, unknown>) => {
      const at = Number(request['afterPageIndex']) >= 0 ? Number(request['afterPageIndex']) + 1 : 1
      try {
        const saved = await applyAndSave({ pageOps: [{ op: 'insertBlank', at }] })
        return saved ? ({ ok: true as const } as const) : { ok: false as const, error: '已取消' }
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
      }
    },
    splitPdf: async () => ({ ok: false as const, error: '批量拆分需要宿主多文件写入' }),
    replacePages: async (request: Record<string, unknown>) => {
      const pages = Array.isArray(request['pages']) ? request['pages'].map((p) => Number(p)) : []
      const file = await readFileInput('.pdf,application/pdf')
      if (!file) return { ok: true as const, canceled: true as const }
      try {
        const result = await replacePagesBytes(currentBytes, new Uint8Array(await file.arrayBuffer()), pages)
        const saved = await boot.saveCopy(result.merged)
        if (!saved) return { ok: true as const, canceled: true as const }
        currentBytes = result.merged
        return { ok: true as const, removed: result.removed, inserted: result.inserted }
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
      }
    },
    setPageSize: async (request: Record<string, unknown>) => {
      const width = Number(request['width'])
      const height = Number(request['height'])
      if (!(width > 0 && height > 0)) return { ok: false as const, error: '页面尺寸无效' }
      try {
        const next = await setPageSizeBytes(currentBytes, width, height)
        const saved = await boot.saveCopy(next)
        if (!saved) return { ok: false as const, error: '已取消' }
        currentBytes = next
        return { ok: true as const }
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
      }
    },
    mergePdf: async (request: Record<string, unknown>) => {
      const file = await readFileInput('.pdf,application/pdf')
      if (!file) return { ok: true as const, canceled: true as const }
      try {
        const bytes = new Uint8Array(await file.arrayBuffer())
        const { PDFDocument } = await import('pdf-lib')
        const extra = await PDFDocument.load(bytes, { ignoreEncryption: true })
        const saved = await applyAndSave({ pageOps: [{ op: 'append', doc: 1 }], extras: [bytes] }, false)
        if (!saved) return { ok: true as const, canceled: true as const }
        return { ok: true as const, savedPath: String(request['suggestedName'] ?? boot.data.name), appendedCount: extra.getPageCount() }
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
      }
    },
    mergePages: async (request: Record<string, unknown>) => {
      try {
        const next = await mergePagesBytes(currentBytes, {
          perSheet: Number(request['perSheet']) || 2,
          direction: request['direction'] === 'vertical' ? 'vertical' : 'horizontal',
          separator: request['separator'] === true,
        })
        const saved = await boot.saveCopy(next)
        if (!saved) return { ok: true as const, canceled: true as const }
        currentBytes = next
        return { ok: true as const, savedPath: String(request['suggestedName'] ?? boot.data.name) }
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
      }
    },
    splitPages: async (request: Record<string, unknown>) => {
      try {
        const perPage = Number(request['perPage'])
        const next = await splitPagesBytes(
          currentBytes,
          perPage === 4 || perPage === 9 ? perPage : 2,
        )
        const saved = await boot.saveCopy(next)
        if (!saved) return { ok: false as const, error: '已取消' }
        currentBytes = next
        return { ok: true as const, savedPath: String(request['suggestedName'] ?? boot.data.name) }
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
      }
    },
    cropPages: async (request: Record<string, unknown>) => {
      const pages = Array.isArray(request['pages']) ? request['pages'].map((p) => Number(p)) : []
      const rect = request['rect'] as { l?: number; t?: number; r?: number; b?: number } | undefined
      if (!rect) return { ok: false as const, error: '缺少裁剪区域' }
      try {
        const next = await cropPagesBytes(currentBytes, pages, {
          l: Number(rect.l),
          t: Number(rect.t),
          r: Number(rect.r),
          b: Number(rect.b),
        })
        const saved = await boot.saveCopy(next)
        if (!saved) return { ok: false as const, error: '已取消' }
        currentBytes = next
        return { ok: true as const }
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
      }
    },
    restoreFile: async (request: Record<string, unknown>) => {
      const bytes = request['bytes']
      if (bytes instanceof ArrayBuffer) {
        currentBytes = new Uint8Array(bytes)
        const saved = await boot.saveCopy(currentBytes)
        return saved ? ({ ok: true as const } as const) : { ok: false as const, error: '已取消' }
      }
      return { ok: false as const, error: '恢复字节缺失' }
    },
    exportImages: async (request: Record<string, unknown>) => {
      const images = Array.isArray(request['images']) ? request['images'] : []
      const pageNumbers = Array.isArray(request['pageNumbers']) ? request['pageNumbers'] : []
      const baseName = typeof request['baseName'] === 'string' ? request['baseName'] : 'page'
      const format = request['format'] === 'jpg' ? 'jpg' : 'png'
      for (let index = 0; index < images.length; index += 1) {
        if (typeof images[index] !== 'string') continue
        const page = Number(pageNumbers[index]) || index + 1
        downloadBase64(images[index], `${baseName}-p${page}.${format}`, format === 'jpg' ? 'image/jpeg' : 'image/png')
      }
      return { ok: true as const, savedDir: '下载', count: images.length }
    },
    reduceFileSize: async () => {
      try {
        const data = await callEngine<{
          bytes: string
          bytesBefore: number
          bytesAfter: number
          streamsRecompressed: number
          imagesDownsampled: number
        }>('shrink', { base64: bytesToBase64(currentBytes) })
        const next = base64ToBytes(data.bytes)
        const saved = await boot.saveCopy(next)
        if (!saved) return { ok: false as const, canceled: true as const }
        currentBytes = next
        return {
          ok: true as const,
          targetPath: boot.data.name,
          bytesBefore: data.bytesBefore,
          bytesAfter: data.bytesAfter,
          streamsRecompressed: data.streamsRecompressed,
          imagesDownsampled: data.imagesDownsampled,
        }
      } catch (error) {
        return { ok: false as const, reason: error instanceof Error ? error.message : String(error) }
      }
    },
    convertOffice: async (format: string): Promise<void> => {
      try {
        let next: Uint8Array
        let to: string
        if (format === 'md' || format === 'html') {
          const { pages } = await pageTextsOf(currentBytes)
          const escape = (text: string): string =>
            text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
          const body =
            format === 'md'
              ? pages.map((text, index) => `## Page ${index + 1}\n\n${text}`).join('\n\n') + '\n'
              : '<!doctype html><html><body>' +
                pages
                  .map((text, index) => `<h2>Page ${index + 1}</h2><p>${escape(text).replace(/\n/g, '<br>')}</p>`)
                  .join('') +
                '</body></html>'
          next = new TextEncoder().encode(body)
          to = format
        } else {
          to = format === 'pptx' || format === 'xlsx' ? format : 'docx'
          const data = await callEngine<{ bytes: string; warnings?: string[] }>('convertBytes', {
            base64: bytesToBase64(currentBytes),
            to,
          })
          next = base64ToBytes(data.bytes)
        }
        const name = boot.data.name.replace(/\.pdf$/i, `.${to}`)
        const picked = await window.workStudio.command<{
          cancelled?: boolean
          token?: string
        }>('shell', 'native', 'saveFile', { name })
        if (!picked || picked.ok !== true || picked.data?.cancelled || !picked.data?.token) return
        const result = await window.workStudio.command('pdf', 'pdf', 'saveCopy', {
          ref: boot.ref,
          token: picked.data.token,
          bytes: next,
        })
        if (result?.ok !== true) throw new Error(result?.error?.message ?? '转换结果保存失败')
      } catch (error) {
        console.warn('[pdf] convertOffice failed', error)
        throw error
      }
    },
    createDocument: async (request: Record<string, unknown>) => {
      try {
        const data = await callEngine<{ bytes: string }>('blank', {})
        const next = base64ToBytes(data.bytes)
        const saved = await boot.saveCopy(next)
        if (!saved) return { ok: false as const, error: '已取消' }
        currentBytes = next
        return { ok: true as const, path: String(request['title'] ?? boot.data.name) }
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
      }
    },

    // 证书签名：本插件明确不做
    listDigitalSignatures: async (): Promise<unknown[]> => [],
    pickCertificate: async (): Promise<null> => null,
    listSystemCertificates: async () => ({ ok: true as const, certificates: [] }),
    releaseCertificate: (): void => undefined,
    inspectCertificate: async () => ({ ok: false as const, reason: '暂未接入' }),
    signWithCertificate: async () => ({ ok: false as const, error: '暂未接入' }),
    listSavedSignatures: async (): Promise<unknown[]> => [],
    addSavedSignature: async (): Promise<unknown[]> => [],
    removeSavedSignature: async (): Promise<unknown[]> => [],

    // 打印：宿主能力还没接，先明确失败
    onPrintRequest: (): (() => void) => () => undefined,
    // 普通打印：renderer 已把页面栅格化到打印根，这里交给系统对话框。
    // 拼版/书册仍需要宿主 print-to-pdf（工单 H7）。
    print: async () => {
      try {
        window.print()
        return { ok: true as const }
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
      }
    },
    printFile: async () => ({ ok: false as const, error: '命名打印机 / 原文件矢量打印暂未接入' }),
    printImposed: async () => ({ ok: false as const, error: '拼版打印需要宿主 print-to-pdf' }),
    imposePrint: async (request: Record<string, unknown>) => {
      try {
        const data = await callEngine<{ bytes: string }>('imposePrint', {
          base64: bytesToBase64(currentBytes),
          pages: request['pages'] ? JSON.stringify(request['pages']) : '',
          layout: JSON.stringify(request['layout'] ?? {}),
        })
        const path = `workstudio://imposed/${Date.now()}-${Math.random().toString(36).slice(2)}\.pdf`
        virtualFiles.set(path, base64ToBytes(data.bytes))
        return { ok: true as const, path }
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
      }
    },
    saveImposedPdf: async (request: Record<string, unknown>) => {
      try {
        const data = await callEngine<{ bytes: string }>('imposePrint', {
          base64: bytesToBase64(currentBytes),
          pages: request['pages'] ? JSON.stringify(request['pages']) : '',
          layout: JSON.stringify(request['layout'] ?? {}),
        })
        const next = base64ToBytes(data.bytes)
        const saved = await boot.saveCopy(next)
        if (!saved) return { ok: false as const, error: '已取消' }
        return { ok: true as const, savedPath: String(request['suggestedName'] ?? boot.data.name) }
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
      }
    },
    paperSizes: async () => ({ sizes: [] }),
    printerDuplex: async (): Promise<null> => null,
    listPrinters: async (): Promise<unknown[]> => [],
    printerOptions: async (): Promise<unknown[]> => [],

    // Shell 事件：页面内没有 Electron 菜单，保持空订阅
    onFileRenamed: (): (() => void) => () => undefined,
    onCloseSaveRequest: (): (() => void) => () => undefined,
    sendCloseSaveResult: (): void => undefined,
    onSaveAsRequest: (): (() => void) => () => undefined,
    sendSaveAsResult: (): void => undefined,
    onSaveAsFlow: (): (() => void) => () => undefined,
    onChromePressed: (): (() => void) => () => undefined,

    // AI 面板：Phase 0 不接 GenOffice AI，保留空偏好避免启动报错
    getAiPanelPrefs: async (): Promise<Record<string, unknown>> => ({}),
    setAiPanelPrefs: async (): Promise<Record<string, unknown>> => ({}),
    onAiPanelPrefsChanged: (): (() => void) => () => undefined,
    getAiSettings: async (): Promise<Record<string, unknown>> => ({}),
    setAiSettings: async (): Promise<void> => undefined,
    onAiSettingsChanged: (): (() => void) => () => undefined,
    openAiModelSettings: async (): Promise<void> => undefined,
    openSkillsSettings: async (): Promise<void> => undefined,
    skillsList: async (): Promise<unknown[]> => [],
    skillText: async (): Promise<string> => '',
    gskStatus: async () => ({ loggedIn: false }),
    aiStream: async (): Promise<void> => undefined,
    aiStreamCancel: async (): Promise<void> => undefined,
    onAiStream: (): (() => void) => () => undefined,
    imageSearch: async (): Promise<unknown[]> => [],
    fetchImage: async (): Promise<null> => null,
    generateImage: async () => ({ error: 'AI 未接入' }),
  }

  // 未列出的可选 API 统一失败：事件订阅返回空解绑函数，其余返回 rejected promise。
  return new Proxy(core, {
    get(target, prop, receiver) {
      if (prop in target) return Reflect.get(target, prop, receiver)
      if (typeof prop === 'string' && prop.startsWith('on')) return () => () => undefined
      return async () => {
        throw new Error(`pdfApi.${String(prop)} 尚未接入`)
      }
    },
  })
}

export function installPdfHost(boot: PdfBoot): void {
  ;(window as unknown as { pdfApi: unknown }).pdfApi = createPdfHost(boot)
}
