import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { init, type WrappedPdfiumModule } from '@embedpdf/pdfium'
import { ocrPageOf, type OcrResult } from '../../shared/ocr-text'
import type { OcrConfidence, OcrLineResult, OcrQuality } from '../../shared/ocr-contract'
import { offlineOcrAssets, OFFLINE_OCR } from './assets'
import { selectOcrScale } from '../../shared/ocr-dpi'
import type { OcrRenderOverrides } from './meta'
import type { OcrPageLayout } from './index'

const require = createRequire(import.meta.url)
const RASTER_SCALE = 2.5 // 180 dpi before the raster limits apply.
const MAX_PIXELS = 5_000_000
const MAX_EDGE = 4096
const GRAY_BITMAP = 1
const RENDER_GRAYSCALE = 8

interface TessApi {
  Init(dataPath: null, langs: string, oem: number): number
  SetImageFile(orientation: number, angle: number): number
  Recognize(monitor: null): number
  MeanTextConf(): number
  GetJSONText(): string
  Version?(): string
  End(): void
}

type TessCore = (options: { print: () => void; printErr: () => void; TesseractProgress: () => void }) => Promise<{
  FS: { writeFile(path: string, data: Uint8Array): void; unlink(path: string): void }
  TessBaseAPI: new () => TessApi
}>

type Pdfium = WrappedPdfiumModule & {
  pdfium: { HEAPU8: Uint8Array; HEAPF64: Float64Array }
}

function renderGray(pdf: Pdfium, page: number, renderOptions?: OcrRenderOverrides) {
  const widthPt = pdf.FPDF_GetPageWidthF(page)
  const heightPt = pdf.FPDF_GetPageHeightF(page)
  if (!Number.isFinite(widthPt) || !Number.isFinite(heightPt) || widthPt <= 0 || heightPt <= 0) {
    throw new Error('PDF 页面的尺寸无效')
  }
  const adaptive =
    renderOptions?.adaptiveDpi === true ||
    process.env['WORKSTUDIO_PDF_OCR_ADAPTIVE_DPI'] === '1'
  const scale = adaptive
    ? selectOcrScale({
        widthPt,
        heightPt,
        targetEdgePx: 2048,
        minScale: 1.5,
        maxScale: 3,
        maxEdgePx: MAX_EDGE,
        maxPixels: MAX_PIXELS,
        adaptive: true,
      })
    : Math.min(RASTER_SCALE, MAX_EDGE / Math.max(widthPt, heightPt),
        Math.sqrt(MAX_PIXELS / (widthPt * heightPt)))
  const width = Math.max(1, Math.floor(widthPt * scale))
  const height = Math.max(1, Math.floor(heightPt * scale))
  const bitmap = pdf.FPDFBitmap_CreateEx(width, height, GRAY_BITMAP, 0, 0)
  if (!bitmap) throw new Error('无法分配 OCR 位图')
  try {
    pdf.FPDFBitmap_FillRect(bitmap, 0, 0, width, height, 0xffffffff)
    pdf.FPDF_RenderPageBitmap(bitmap, page, 0, 0, width, height, 0, RENDER_GRAYSCALE)
    const start = pdf.FPDFBitmap_GetBuffer(bitmap)
    const stride = pdf.FPDFBitmap_GetStride(bitmap)
    const header = Buffer.from(`P5\n${width} ${height}\n255\n`)
    const image = new Uint8Array(header.length + width * height)
    image.set(header)
    const binarize =
      renderOptions?.preprocess === 'binarize' ||
      process.env['WORKSTUDIO_PDF_OCR_PREPROCESS']?.trim() === 'binarize'
    for (let y = 0; y < height; y++) {
      const row = start + y * stride
      const offset = header.length + y * width
      if (!binarize) {
        image.set(pdf.pdfium.HEAPU8.subarray(row, row + width), offset)
      } else {
        for (let x = 0; x < width; x++) {
          image[offset + x] = pdf.pdfium.HEAPU8[row + x]! < 160 ? 0 : 255
        }
      }
    }
    return { image, width, height }
  } finally {
    pdf.FPDFBitmap_Destroy(bitmap)
  }
}

function toPdfPoint(pdf: Pdfium, page: number, width: number, height: number) {
  const { malloc, free } = pdf.pdfium.wasmExports
  const point = malloc(16)
  if (!point) throw new Error('无法分配 OCR 坐标')
  try {
    const sample = (x: number, y: number) => {
      if (!pdf.FPDF_DeviceToPage(page, 0, 0, width, height, 0, x, y, point, point + 8)) {
        throw new Error('无法转换 OCR 坐标')
      }
      const heap = pdf.pdfium.HEAPF64
      return [heap[point / 8]!, heap[point / 8 + 1]!] as const
    }
    // Derive the affine transform once. PDFium accounts for the crop and intrinsic rotation.
    const [x0, y0] = sample(0, 0)
    const [rightX, rightY] = sample(width, 0)
    const [bottomX, bottomY] = sample(0, height)
    return (x: number, y: number): number[] => [
      x0 + (rightX - x0) * x / width + (bottomX - x0) * y / height,
      y0 + (rightY - y0) * x / width + (bottomY - y0) * y / height,
    ]
  } finally {
    free(point)
  }
}

export async function openOfflineOcr(
  dist: URL,
  bytes: Uint8Array,
  password?: string,
  renderOptions?: OcrRenderOverrides,
) {
  const assets = offlineOcrAssets(dist)
  const pdf = await init({
    wasmBinary: new Uint8Array(await readFile(assets.pdfium)).buffer,
    thisProgram: 'workoffice-pdf',
  }) as Pdfium
  pdf.PDFiumExt_Init()
  const { malloc, free } = pdf.pdfium.wasmExports
  const ptr = malloc(bytes.byteLength)
  if (!ptr) throw new Error('无法为离线 OCR 载入 PDF')
  let document = 0
  let api: TessApi | undefined
  const close = () => {
    try {
      api?.End()
    } finally {
      if (document) pdf.FPDF_CloseDocument(document)
      free(ptr)
    }
  }
  try {
    pdf.pdfium.HEAPU8.set(bytes, ptr)
    document = pdf.FPDF_LoadMemDocument(ptr, bytes.byteLength, password ?? '')
    if (!document) throw new Error('离线 OCR 无法打开 PDF')
    const loadCore = require(fileURLToPath(assets.core)) as TessCore
    const core = await loadCore({ print: () => {}, printErr: () => {}, TesseractProgress: () => {} })
    for (const { lang, path } of assets.languages) {
      core.FS.writeFile(`/${lang}.traineddata`, gunzipSync(await readFile(path)))
    }
    const tess = new core.TessBaseAPI()
    api = tess
    if (tess.Init(null, assets.languages.map(({ lang }) => lang).join('+'), 1) !== 0) {
      throw new Error('无法加载离线 OCR 语言模型')
    }
    return {
      close,
      recognize(pageNo: number, widthPt: number, heightPt: number): OcrPageLayout {
        const page = pdf.FPDF_LoadPage(document, pageNo - 1)
        if (!page) throw new Error('无法加载 OCR 页')
        try {
          const { image, width, height } = renderGray(pdf, page, renderOptions)
          core.FS.writeFile('/input', image) // SetImageFile reads the encoded image from this path.
          try {
            if (tess.SetImageFile(1, 0) !== 0 || tess.Recognize(null) !== 0) {
              throw new Error('离线 OCR 识别失败')
            }
            const data = JSON.parse(tess.GetJSONText()) as OcrResult
            let version: string | undefined
            try {
              const v = tess.Version?.()
              if (typeof v === 'string' && v.trim()) version = v.trim()
            } catch {
              /* version is optional */
            }
            data.version = version
            data.confidence = tess.MeanTextConf()
            const result = ocrPageOf(data, pageNo, widthPt, heightPt, 0, toPdfPoint(pdf, page, width, height))
            const confidence = Math.max(0, Math.min(1, tess.MeanTextConf() / 100))
            const warnings = !result ? ['ocr-empty'] : confidence < 0.55 ? ['ocr-low-confidence'] : []
            const lines: OcrLineResult[] = result?.lines?.map((line) => ({
              text: line.text,
              bbox: line.rect,
              confidence:
                line.confidence !== undefined
                  ? { value: line.confidence, source: 'engine' as const }
                  : { source: 'unavailable' as const },
              ...(line.confidence !== undefined && line.confidence < 0.3 ? { needsReview: true } : {}),
              words: line.words.map((word) => ({
                text: word.text,
                bbox: word.rect,
                ...(word.confidence !== undefined
                  ? { confidence: { value: word.confidence, source: 'engine' as const } }
                  : { confidence: { source: 'unavailable' as const } }),
                ...(word.separator ? { separatorBefore: word.separator } : {}),
                ...(word.confidence !== undefined && word.confidence < 0.3 ? { needsReview: true } : {}),
              })),
            })) ?? []
            const pageConfidence: OcrConfidence =
              Number.isFinite(confidence) && result
                ? { value: confidence, source: 'engine' }
                : { source: 'unavailable' }
            const hasLow = lines.some((line) => line.needsReview || line.words?.some((w) => w.needsReview))
            const qualityStatus: OcrQuality['status'] = !result
              ? 'low-confidence'
              : warnings.includes('ocr-low-confidence') || hasLow
                ? 'low-confidence'
                : 'accepted'
            const charCount = lines.map((line) => line.text).join('').replace(/\s+/g, '').length
            const quality: OcrQuality = {
              status: qualityStatus,
              warnings,
              metrics: {
                ...(Number.isFinite(confidence) && result ? { meanConfidence: confidence, weightedConfidence: confidence } : {}),
                ...(lines.length > 0 ? { lowConfidenceShare: hasLow ? 1 : 0 } : {}),
                charCount,
              },
            }
            return {
              engine: OFFLINE_OCR,
              ...(version ? { engineVersion: version } : {}),
              entry: result?.entry ?? { text: '', lower: '', items: [] },
              confidence,
              warnings,
              lines,
              pageConfidence,
              quality,
              status: result ? ('completed' as const) : ('empty' as const),
              layout: {
                page: pageNo, width: widthPt, height: heightPt, columns: 1, source: 'ocr',
                blocks: result?.layout.blocks ?? [{ type: 'figure', text: '', bbox: [0, 0, widthPt, heightPt] }],
                confidence,
                ...(warnings.length ? { warnings } : {}),
              },
            }
          } finally {
            core.FS.unlink('/input')
          }
        } finally {
          pdf.FPDF_ClosePage(page)
        }
      },
    }
  } catch (error) {
    close()
    throw error
  }
}
