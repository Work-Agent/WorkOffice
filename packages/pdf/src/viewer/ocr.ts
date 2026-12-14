import type { PDFDocumentProxy, PDFPageProxy, PageViewport } from 'pdfjs-dist'
import { AnnotationMode } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { normRot } from './geometry'
import { type OcrPage, type OcrResult, OCR_LANGUAGES, ocrPageOf } from '../shared/ocr-text'

const RASTER_SCALE = 2.5 // 180 dpi on a standard PDF page.
const MAX_OCR_PIXELS = 5_000_000
const MAX_OCR_EDGE = 4096
const OCR_TIMEOUT = 60_000

export type OcrOutcome =
  | { type: 'recognized'; data: OcrPage }
  | { type: 'native' | 'empty' | 'failed' }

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
      reject(signal.reason)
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
export interface OcrImageLine {
  text: string
  confidence: number
  box: [number, number, number, number]
}

export async function recognizeImageBase64(
  base64: string,
  width: number,
  height: number,
  signal: AbortSignal,
): Promise<OcrImageLine[] | null> {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  let worker: Worker | undefined
  try {
    worker = await startWorker(signal)
    const response = (await workerJob(
      worker,
      'recognize',
      { image: bytes, options: {}, output: { text: true, blocks: true } },
      signal,
      [bytes.buffer],
    )) as OcrResult
    const page = ocrPageOf(response, 1, width, height, 0, (x, y) => [
      x / Math.max(1, width),
      1 - y / Math.max(1, height),
    ])
    return page
      ? page.words.map((word) => ({
          text: word.text,
          confidence: 1,
          box: word.rect,
        }))
      : []
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof OcrSetupError) return null
    return []
  } finally {
    worker?.terminate()
  }
}
