import type { PDFDocumentProxy, PDFPageProxy, PageViewport } from 'pdfjs-dist'
import { AnnotationMode } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { normRot } from './geometry'
import { type OcrPage, type OcrResult, OCR_LANGUAGES, ocrPageOf } from '../shared/ocr-text'
import { MIN_LINE_CONFIDENCE } from '../shared/ocr-policy'

const RASTER_SCALE = 2.5 // 180 dpi on a standard PDF page.
const MAX_OCR_PIXELS = 5_000_000
const MAX_OCR_EDGE = 4096
const OCR_TIMEOUT = 60_000

export type OcrOutcome =
  | { type: 'recognized'; data: OcrPage }
  | { type: 'native' | 'empty' | 'failed' }

export interface OcrImageWord {
  text: string
  confidence?: number
  /** normalized bottom-left rect [x0,y0,x1,y1] */
  box: [number, number, number, number]
  separatorBefore?: string
}

export interface OcrImageLine {
  text: string
  confidence: number
  /** normalized bottom-left rect [x0,y0,x1,y1] */
  box: [number, number, number, number]
  chars?: { text: string; box: [number, number, number, number] }[]
  words?: OcrImageWord[]
  needsReview?: boolean
}

export interface OcrRecognitionMeta {
  engine: 'tesseract.js'
  engineVersion?: string
  pageConfidence?: number
  languages: string[]
  render: {
    scale?: number
    maxEdge?: number
    maxPixels?: number
    grayscale?: boolean
    preprocess?: string
  }
}

export interface OcrRecognitionResult {
  lines: OcrImageLine[]
  meta: OcrRecognitionMeta
}

interface WorkerReply {
  jobId: string
  status: 'resolve' | 'reject' | 'progress'
  data?: unknown
}

// The pinned Tesseract.js browser worker accepts serial jobs with this envelope.
// Owning the Worker directly lets us terminate it during model loading as well as recognition.
function workerJob(
  worker: Worker,
  action: string,
  payload: Record<string, unknown>,
  signal: AbortSignal,
  transfer: Transferable[] = [],
): Promise<unknown> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const jobId = action
    const cleanup = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      worker.removeEventListener('message', onMessage)
      worker.removeEventListener('error', onError)
      worker.removeEventListener('messageerror', onError)
    }
    const onAbort = (): void => {
      cleanup()
      reject(signal.reason ?? new Error('OCR cancelled'))
    }
    const onError = (event: Event): void => {
      event.preventDefault()
      cleanup()
      reject(new Error('OCR worker unavailable'))
    }
    const onMessage = (event: MessageEvent<WorkerReply>): void => {
      const reply = event.data
      if (reply.jobId !== jobId || reply.status === 'progress') return
      cleanup()
      if (reply.status === 'resolve') resolve(reply.data)
      else reject(new Error('OCR worker rejected the job'))
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('OCR worker timed out'))
    }, OCR_TIMEOUT)
    signal.addEventListener('abort', onAbort, { once: true })
    worker.addEventListener('message', onMessage)
    worker.addEventListener('error', onError)
    worker.addEventListener('messageerror', onError)
    try {
      worker.postMessage({ workerId: 'pdf-ocr', jobId, action, payload }, transfer)
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}

async function startWorker(signal: AbortSignal): Promise<Worker> {
  const assets = new URL('assets/ocr/', document.baseURI)
  const worker = new Worker(new URL('worker.min.js', assets))
  try {
    await workerJob(worker, 'load', {
      options: { lstmOnly: true, corePath: new URL('tesseract-core-lstm.wasm.js', assets).href, logging: false },
    }, signal)
    await workerJob(worker, 'loadLanguage', {
      langs: OCR_LANGUAGES,
      options: { langPath: assets.href.replace(/\/$/, ''), gzip: true, lstmOnly: true, cacheMethod: 'none' },
    }, signal)
    await workerJob(worker, 'initialize', { langs: OCR_LANGUAGES, oem: 1, config: {} }, signal)
    return worker
  } catch (error) {
    worker.terminate()
    throw error
  }
}

async function rasterize(
  page: PDFPageProxy, rotation: number, signal: AbortSignal,
): Promise<{ png: ArrayBuffer; viewport: PageViewport }> {
  const unit = page.getViewport({ scale: 1, rotation })
  const scale = Math.min(
    RASTER_SCALE,
    MAX_OCR_EDGE / Math.max(1, unit.width, unit.height),
    Math.sqrt(MAX_OCR_PIXELS / Math.max(1, unit.width * unit.height)),
  )
  const viewport = page.getViewport({ scale, rotation })
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.floor(viewport.width))
  canvas.height = Math.max(1, Math.floor(viewport.height))
  const task = page.render({ canvas, viewport, annotationMode: AnnotationMode.DISABLE, background: '#fff' })
  const cancel = () => task.cancel()
  signal.addEventListener('abort', cancel, { once: true })
  try {
    await task.promise
    signal.throwIfAborted()
    const png = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('OCR raster unavailable')), 'image/png')
    })
    return { png: await png.arrayBuffer(), viewport }
  } finally {
    signal.removeEventListener('abort', cancel)
    canvas.width = 0
    canvas.height = 0
  }
}

function imageLinesOf(page: OcrPage): OcrImageLine[] {
  return (page.lines ?? []).map((line) => {
    const confidence = line.confidence ?? 1
    const words: OcrImageWord[] = line.words.map((word) => ({
      text: word.text,
      ...(word.confidence !== undefined ? { confidence: word.confidence } : {}),
      box: word.rect as [number, number, number, number],
      ...(word.separator ? { separatorBefore: word.separator } : {}),
    }))
    const chars: { text: string; box: [number, number, number, number] }[] = []
    for (const word of words) {
      if (word.separatorBefore) chars.push({ text: ' ', box: [0, 1, 0, 1] })
      chars.push({ text: word.text, box: word.box })
    }
    return {
      text: line.text,
      confidence,
      box: line.rect as [number, number, number, number],
      chars,
      words,
      ...(confidence < MIN_LINE_CONFIDENCE ? { needsReview: true } : {}),
    }
  })
}

/**
 * OCR-002：pass 级 Worker Session。
 *   - 懒启动：首次 recognize 才创建 Worker / 加载 core + 模型；
 *   - 页间复用：同一 pass 后续页面复用同一个 Worker；
 *   - setup 失败返回 null（调用方按 noEngine 结束 pass，不再逐页重试）；
 *   - 单页异常：销毁并清空 Worker，下一页按需重建；
 *   - abort / dispose：立即终止 Worker，停止当前页并阻止后续复用。
 */
export class OcrWorkerSession {
  private worker: Worker | undefined
  private starting: Promise<Worker> | undefined
  private disposed = false

  private async ensureWorker(signal: AbortSignal): Promise<Worker> {
    if (this.worker) return this.worker
    if (this.disposed) throw new Error('OCR session disposed')
    if (!this.starting) {
      this.starting = startWorker(signal).finally(() => {
        this.starting = undefined
      })
    }
    try {
      const worker = await this.starting
      if (this.disposed || signal.aborted) {
        try {
          worker.terminate()
        } catch {
          /* ignore */
        }
        if (signal.aborted) throw signal.reason ?? new Error('OCR cancelled')
        throw new Error('OCR session disposed')
      }
      this.worker = worker
      return worker
    } catch (error) {
      if (error instanceof OcrSetupError) throw error
      if (signal.aborted) throw error
      throw new OcrSetupError(error instanceof Error ? error.message : String(error))
    }
  }

  async recognizeImage(
    input: { data: Uint8Array; width: number; height: number },
    signal: AbortSignal,
  ): Promise<OcrRecognitionResult | null> {
    if (this.disposed) return null
    signal.throwIfAborted()
    let worker: Worker
    try {
      worker = await this.ensureWorker(signal)
    } catch (error) {
      if (signal.aborted) {
        this.dispose()
        throw signal.reason ?? error
      }
      if (error instanceof OcrSetupError) {
        this.dispose()
        return null
      }
      this.resetWorker()
      throw error
    }
    if (signal.aborted) {
      this.dispose()
      signal.throwIfAborted()
    }
    const onAbort = (): void => this.dispose()
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const source = input.data instanceof Uint8Array ? input.data : new Uint8Array(input.data)
      const transferable =
        source.byteOffset === 0 && source.byteLength === source.buffer.byteLength
          ? source
          : source.slice()
      const response = (await workerJob(
        worker,
        'recognize',
        { image: transferable, options: {}, output: { text: true, blocks: true } },
        signal,
        [transferable.buffer],
      )) as OcrResult
      signal.throwIfAborted()
      const page = ocrPageOf(response, 1, input.width, input.height, 0, (x, y) => [
        x / Math.max(1, input.width),
        1 - y / Math.max(1, input.height),
      ])
      if (!page) {
        return {
          lines: [],
          meta: {
            engine: 'tesseract.js',
            ...(typeof response.version === 'string' ? { engineVersion: response.version } : {}),
            languages: [...OCR_LANGUAGES],
            render: {},
          },
        }
      }
      return {
        lines: imageLinesOf(page),
        meta: {
          engine: 'tesseract.js',
          ...(page.engineVersion ? { engineVersion: page.engineVersion } : {}),
          ...(page.pageConfidence !== undefined ? { pageConfidence: page.pageConfidence } : {}),
          languages: [...OCR_LANGUAGES],
          render: {
            maxEdge: MAX_OCR_EDGE,
            maxPixels: MAX_OCR_PIXELS,
            grayscale: false,
          },
        },
      }
    } catch (error) {
      if (signal.aborted) {
        this.dispose()
        throw signal.reason ?? error
      }
      // 单页失败：丢弃当前 Worker；下一页按需重建（不把 setup 失败当作单页失败）
      this.resetWorker()
      throw error
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  private resetWorker(): void {
    const worker = this.worker
    this.worker = undefined
    try {
      worker?.terminate()
    } catch {
      /* ignore */
    }
  }

  dispose(): void {
    this.disposed = true
    this.resetWorker()
  }
}

export async function recognizePages(
  doc: PDFDocumentProxy,
  pages: number[],
  viewRotation: number,
  signal: AbortSignal,
  onPage: (page: number, outcome: OcrOutcome) => void,
): Promise<void> {
  let worker: Worker | undefined
  try {
    for (const pageNo of pages) {
      signal.throwIfAborted()
      let outcome: OcrOutcome
      try {
        const page = await doc.getPage(pageNo)
        const content = await page.getTextContent()
        signal.throwIfAborted()
        if (content.items.some((item) => 'str' in item && item.str.trim())) {
          onPage(pageNo, { type: 'native' })
          continue
        }
        const rotation = normRot(page.rotate + viewRotation)
        const { png, viewport } = await rasterize(page, rotation, signal)
        signal.throwIfAborted()
        if (!worker) {
          try {
            worker = await startWorker(signal)
          } catch (error) {
            signal.throwIfAborted()
            throw new OcrSetupError()
          }
        }
        const response = await workerJob(worker, 'recognize', {
          image: new Uint8Array(png), options: {}, output: { text: true, blocks: true },
        }, signal, [png]) as OcrResult
        const [x1, y1, x2, y2] = page.view as [number, number, number, number]
        const data = ocrPageOf(response, pageNo, x2 - x1, y2 - y1, rotation,
          (x, y) => viewport.convertToPdfPoint(x, y))
        outcome = data ? { type: 'recognized', data } : { type: 'empty' }
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof OcrSetupError) throw error
        worker?.terminate()
        worker = undefined
        outcome = { type: 'failed' }
      }
      onPage(pageNo, outcome)
    }
  } finally {
    worker?.terminate()
  }
}

class OcrSetupError extends Error {}

/** OCR a standalone rendered page image (GenOffice host API shape). */
export async function recognizeImageBase64(
  base64: string,
  width: number,
  height: number,
  signal: AbortSignal,
): Promise<OcrImageLine[] | null> {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  const session = new OcrWorkerSession()
  try {
    const result = await session.recognizeImage({ data: bytes, width, height }, signal)
    return result ? result.lines : null
  } catch (error) {
    signal.throwIfAborted()
    return []
  } finally {
    session.dispose()
  }
}
