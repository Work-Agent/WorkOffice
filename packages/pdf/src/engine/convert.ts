// ─── PDF → Office 导出（pdf2docx / pdf2pptx / pdf2xlsx） ──────────────
//
// 复用 GenOffice 的 `@genoffice/pdf2docx` 纯函数管线：本地 pdfium wasm 做
// 字符级抽取，几何分析后重建 DOCX / PPTX / XLSX。与上游 shell 的
// pdf2docx-local.ts 同一套初始化（wasm 字节自己读、thisProgram 固定 ASCII）。
//
// 这里只做「字节进、字节出」；落盘、覆盖策略与错误码由命令层处理。

import { readFileSync } from 'node:fs'

import { init } from '@embedpdf/pdfium'
import {
  convertPdfToDocx,
  convertPdfToPptx,
  convertPdfToXlsx,
  type ConvertOptions,
  type PageResult,
  type PdfiumModule,
} from '@genoffice/pdf2docx'

import { pdfiumWasmPath } from './wasm-path'

export type PdfConvertTarget = 'docx' | 'pptx' | 'xlsx'

export interface PdfConvertResult {
  bytes: Uint8Array
  pages: number
  warnings: string[]
  pageResults: PageResult[]
  scannedDocument: boolean
}

type PdfiumRuntime = PdfiumModule & {
  _PDFiumExt_Init?: () => void
  PDFiumExt_Init?: () => void
}

let pdfiumPromise: Promise<PdfiumModule> | null = null

/** 懒加载 pdfium wasm（与 OCR / 文字编辑共用同一份 dist/ocr/pdfium.wasm）。 */
export function ensurePdfium(): Promise<PdfiumModule> {
  pdfiumPromise ??= (async () => {
    const raw = readFileSync(pdfiumWasmPath())
    const wasmBinary = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)
    const wrapped = await (init as unknown as (overrides: object) => Promise<unknown>)({
      wasmBinary,
      thisProgram: 'workoffice-pdf',
    })
    const candidate =
      wrapped && typeof wrapped === 'object' && 'pdfium' in wrapped
        ? (wrapped as { pdfium: unknown }).pdfium
        : wrapped
    const module = candidate as PdfiumRuntime
    if (typeof module._PDFiumExt_Init === 'function') module._PDFiumExt_Init()
    else if (typeof module.PDFiumExt_Init === 'function') module.PDFiumExt_Init()
    return module as unknown as PdfiumModule
  })()
  pdfiumPromise.catch(() => {
    pdfiumPromise = null
  })
  return pdfiumPromise
}

export async function convertPdfBytes(
  bytes: Uint8Array,
  target: PdfConvertTarget,
  password?: string,
): Promise<PdfConvertResult> {
  const pdfium = await ensurePdfium()
  const opts: ConvertOptions = {
    pdfium,
    ...(password ? { password } : {}),
  }
  if (target === 'docx') {
    const result = await convertPdfToDocx(bytes, opts)
    return {
      bytes: result.docx,
      pages: result.pages,
      warnings: result.warnings,
      pageResults: result.pageResults,
      scannedDocument: result.scannedDocument,
    }
  }
  if (target === 'pptx') {
    const result = await convertPdfToPptx(bytes, opts)
    return {
      bytes: result.pptx,
      pages: result.pages,
      warnings: result.warnings,
      pageResults: result.pageResults,
      scannedDocument: result.scannedDocument,
    }
  }
  const result = await convertPdfToXlsx(bytes, opts)
  return {
    bytes: result.xlsx,
    pages: result.pages,
    warnings: result.warnings,
    pageResults: result.pageResults,
    scannedDocument: result.scannedDocument,
  }
}
