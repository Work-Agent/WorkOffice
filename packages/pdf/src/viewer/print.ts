// ─── 栅格打印 ────────────────────────────────────────────────────────
//
// 逐页渲染到离屏 canvas → JPEG → 打印根；canvas 即用即弃。
// 页面设置（纸张 / 方向 / 缩放 / 逆序 / 灰度）只影响打印根的 CSS 版式：
// 每张纸一个 `.pdf-print-sheet`，页面按 planSheets 的坐标绝对定位，
// `@page { size: …mm; margin: 0 }` 让每张纸正好一页。
//
// 文字不可选、矢量细节会损失；原文件向量打印需要宿主提供 print-to-pdf
// （工单 H7），这里不做。

import type { PDFDocumentProxy } from 'pdfjs-dist'
import {
  MAX_PRINT_PIXELS,
  PRINT_DIALOG_TIMEOUT_MS,
  PT_TO_MM,
  normalizePrintPages,
  planSheets,
  printScaleForAreas,
  type PaperBox,
  type PrintSetup,
} from '../shared/print'

export interface PrintOptions {
  pages?: number[]
  setup?: PrintSetup
  onProgress?: (done: number, total: number) => void
}

function waitForPrintDialog(): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const detach = (): void => {
      if (timer !== null) clearTimeout(timer)
      timer = null
      window.removeEventListener('afterprint', onAfterPrint)
    }
    function onAfterPrint(): void {
      detach()
      resolve()
    }
    timer = setTimeout(() => {
      detach()
      resolve()
    }, PRINT_DIALOG_TIMEOUT_MS)
    window.addEventListener('afterprint', onAfterPrint)
    try {
      window.print()
    } catch {
      detach()
      resolve()
    }
  })
}

/**
 * `@page` 只能有一份纸张尺寸：混合页面尺寸的文档统一到最大的一张纸，
 * 页面按比例居中缩放，避免大页被浏览器裁掉或拆成两页。
 */
function uniformSheets(
  pages: readonly PaperBox[],
  sheets: Array<{ width: number; height: number; items: Array<{ page: number; x: number; y: number; scale: number }> }>,
): typeof sheets {
  if (sheets.length <= 1) return sheets
  // 多页合一/拼版：纸张由 planSheets 统一，不能按第一项折叠成单页。
  if (sheets.some((sheet) => sheet.items.length > 1)) return sheets
  const width = Math.max(...sheets.map((sheet) => sheet.width))
  const height = Math.max(...sheets.map((sheet) => sheet.height))
  const uniform = sheets.every(
    (sheet) => Math.abs(sheet.width - width) < 0.5 && Math.abs(sheet.height - height) < 0.5,
  )
  if (uniform) return sheets
  return sheets.map((sheet) => {
    const page = pages[sheet.items[0]?.page ?? 0]
    if (!page) return sheet
    const scale = Math.min(
      width / Math.max(1, page.width),
      height / Math.max(1, page.height),
    )
    return {
      width,
      height,
      items: [
        {
          page: sheet.items[0]?.page ?? 0,
          x: (width - page.width * scale) / 2,
          y: (height - page.height * scale) / 2,
          scale,
        },
      ],
    }
  })
}

/** 打印专用样式：只对 `.pdf-print-root` 生效，打印结束即移除。 */
function mountPrintStyle(sheets: Array<{ width: number; height: number }>): () => void {
  const style = document.createElement('style')
  style.dataset['pdfPrint'] = '1'
  const mm = (points: number): string => `${(points * PT_TO_MM).toFixed(3)}mm`
  const first = sheets[0]
  const size = first ? `size: ${mm(first.width)} ${mm(first.height)};` : ''
  style.textContent = `
@page { ${size} margin: 0; }
.pdf-print-sheet {
  position: relative;
  width: ${mm(first?.width ?? 0)};
  height: ${mm(first?.height ?? 0)};
  overflow: hidden;
  background: #fff;
  break-after: page;
  page-break-after: always;
}
.pdf-print-sheet:last-child { break-after: auto; page-break-after: auto; }
.pdf-print-sheet img {
  position: absolute;
  display: block;
  transform-origin: top left;
}
.pdf-print-sheet.is-grayscale img { filter: grayscale(1); }
`
  document.head.append(style)
  return () => style.remove()
}

export async function printPdf(doc: PDFDocumentProxy, options: PrintOptions = {}): Promise<void> {
  const targets = normalizePrintPages(options.pages, doc.numPages)
  const setup = options.setup ?? {
    paper: 'document',
    orientation: 'auto',
    sizing: 'fit',
    scale: 100,
    reverse: false,
    grayscale: false,
    layout: 'single',
    perSheet: 2,
  }
  const total = targets.length
  let done = 0

  // 第一遍：量页面显示尺寸（含 /Rotate）并预算共享栅格 scale。逐页释放 PDFPageProxy。
  const boxes: PaperBox[] = []
  for (const n of targets) {
    const page = await doc.getPage(n)
    try {
      const viewport = page.getViewport({ scale: 1 })
      const width = Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : 0
      const height = Number.isFinite(viewport.height) && viewport.height > 0 ? viewport.height : 0
      boxes.push({ width, height })
    } finally {
      page.cleanup()
    }
  }
  const sheets = uniformSheets(boxes, planSheets(boxes, setup))
  // 栅格密度按纸张面积预算：小范围打印仍拿满 200 DPI。
  const rasterScale = printScaleForAreas(sheets.map((sheet) => sheet.width * sheet.height))

  const root = document.createElement('div')
  root.className = 'pdf-print-root'
  const unmountStyle = mountPrintStyle(sheets)
  const canvas = document.createElement('canvas')
  try {
    for (const sheet of sheets) {
      const sheetEl = document.createElement('div')
      sheetEl.className = `pdf-print-sheet${setup.grayscale ? ' is-grayscale' : ''}`
      sheetEl.style.width = `${sheet.width * PT_TO_MM}mm`
      sheetEl.style.height = `${sheet.height * PT_TO_MM}mm`
      for (const item of sheet.items) {
        const n = targets[item.page]
        const box = boxes[item.page]
        if (n === undefined || box === undefined) continue
        const page = await doc.getPage(n)
        try {
          const scale = rasterScale * item.scale
          let viewport = page.getViewport({ scale })
          let w = Math.floor(viewport.width)
          let h = Math.floor(viewport.height)
          if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) continue
          if (w * h > MAX_PRINT_PIXELS) {
            const pageScale = scale * Math.sqrt(MAX_PRINT_PIXELS / (w * h))
            viewport = page.getViewport({ scale: pageScale })
            w = Math.floor(viewport.width)
            h = Math.floor(viewport.height)
            if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) continue
          }
          canvas.width = w
          canvas.height = h
          await page.render({ canvas, viewport }).promise
          const img = document.createElement('img')
          img.src = canvas.toDataURL('image/jpeg', 0.92)
          img.alt = `page ${n}`
          img.style.left = `${item.x * PT_TO_MM}mm`
          // 版式 y 向上；CSS 左上原点。
          img.style.top = `${(sheet.height - item.y - box.height * item.scale) * PT_TO_MM}mm`
          img.style.width = `${box.width * item.scale * PT_TO_MM}mm`
          img.style.height = `${box.height * item.scale * PT_TO_MM}mm`
          sheetEl.appendChild(img)
        } finally {
          page.cleanup()
          done += 1
          options.onProgress?.(done, total)
        }
      }
      if (sheetEl.childElementCount > 0) root.appendChild(sheetEl)
    }
    canvas.width = 0
    canvas.height = 0
    document.body.appendChild(root)
    await Promise.all(
      [...root.querySelectorAll('img')].map((img) => img.decode().catch(() => {})),
    )
    await waitForPrintDialog()
  } finally {
    canvas.width = 0
    canvas.height = 0
    root.remove()
    unmountStyle()
  }
}
