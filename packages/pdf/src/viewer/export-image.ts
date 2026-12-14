// ─── 导出当前页为图片（PNG / JPEG） ─────────────────────────────────
//
// 与打印共用页面栅格，不写 PDF；仅浏览器下载。标注外观走 PDF.js
// 的 annotationMode: ENABLE（画 /AP，不挂交互 widget）。

import type { PDFDocumentProxy } from 'pdfjs-dist'
import { AnnotationMode } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { downloadBytes } from './text-export'

export type ImageFormat = 'png' | 'jpeg'

function fileName(name: string, page: number, format: ImageFormat): string {
  const base = name.replace(/\.pdf$/i, '') || 'document'
  return `${base}-p${page}.${format === 'jpeg' ? 'jpg' : 'png'}`
}

export async function exportPageImage(
  doc: PDFDocumentProxy,
  pageNo: number,
  name: string,
  format: ImageFormat = 'png',
  scale = 2,
): Promise<void> {
  const page = await doc.getPage(pageNo)
  const viewport = page.getViewport({ scale })
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.floor(viewport.width))
  canvas.height = Math.max(1, Math.floor(viewport.height))
  const context = canvas.getContext('2d')
  if (!context) throw new Error('canvas unavailable')
  if (format === 'jpeg') {
    context.fillStyle = '#fff'
    context.fillRect(0, 0, canvas.width, canvas.height)
  }
  await page.render({
    canvas,
    viewport,
    annotationMode: AnnotationMode.ENABLE,
  }).promise
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob((value) => resolve(value), `image/${format}`, format === 'jpeg' ? 0.92 : undefined)
  })
  if (!blob) throw new Error('image encode failed')
  const bytes = new Uint8Array(await blob.arrayBuffer())
  downloadBytes(
    fileName(name, pageNo, format),
    bytes,
    format === 'jpeg' ? 'image/jpeg' : 'image/png',
  )
}

/** 批量导出；浏览器可能拦截连续下载，逐个 anchor 仍是最稳的页面侧方案。 */
export async function exportPageImages(
  doc: PDFDocumentProxy,
  pages: readonly number[],
  name: string,
  format: ImageFormat = 'png',
  scale = 2,
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  for (let index = 0; index < pages.length; index += 1) {
    await exportPageImage(doc, pages[index]!, name, format, scale)
    onProgress?.(index + 1, pages.length)
  }
}
