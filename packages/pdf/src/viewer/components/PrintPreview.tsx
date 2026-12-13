// ─── 打印预览 ────────────────────────────────────────────────────────
//
// 只画当前一张纸：纸张白底 + 页面按版式坐标摆放。页面位图用 pdf.js
// 现场渲染（预览分辨率固定，不参与打印的 150–200 DPI 预算），
// 切张时释放旧 canvas。
//
// 不做「预览即真实输出」的向量拼版：那需要宿主 print-to-pdf（工单 H7）。

import type { PDFDocumentProxy } from 'pdfjs-dist'
import { useEffect, useRef } from 'react'
import type { PaperBox, PlannedSheet } from '../../shared/print'

/** 预览盒上限（CSS 像素） */
const BOX_WIDTH = 280
const BOX_HEIGHT = 340

function PreviewPage({
  doc,
  pageNo,
  width,
  height,
}: {
  doc: PDFDocumentProxy
  pageNo: number
  width: number
  height: number
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    let cancelled = false
    let task: { cancel(): void } | null = null
    void (async () => {
      try {
        const page = await doc.getPage(pageNo)
        if (cancelled) return
        const unit = page.getViewport({ scale: 1 })
        const scale = Math.max(1, width) / Math.max(1, unit.width)
        const viewport = page.getViewport({ scale })
        const dpr = Math.min(window.devicePixelRatio || 1, 2)
        canvas.width = Math.max(1, Math.floor(viewport.width * dpr))
        canvas.height = Math.max(1, Math.floor(viewport.height * dpr))
        canvas.style.width = `${Math.floor(viewport.width)}px`
        canvas.style.height = `${Math.floor(viewport.height)}px`
        const renderTask = page.render({
          canvas,
          viewport,
          ...(dpr !== 1
            ? { transform: [dpr, 0, 0, dpr, 0, 0] as [number, number, number, number, number, number] }
            : {}),
        })
        task = { cancel: () => renderTask.cancel() }
        await renderTask.promise
      } catch {
        /* 预览失败不影响打印 */
      }
    })()
    return () => {
      cancelled = true
      task?.cancel()
      canvas.width = 0
      canvas.height = 0
    }
  }, [doc, pageNo, width, height])

  return <canvas ref={canvasRef} className="pdf-print-preview-canvas" />
}

export function PrintPreview({
  doc,
  pages,
  boxes,
  sheets,
  index,
  onIndex,
  t,
}: {
  doc: PDFDocumentProxy
  /** 1-based 页码，与 boxes 同序 */
  pages: readonly number[]
  boxes: readonly PaperBox[]
  sheets: readonly PlannedSheet[]
  index: number
  onIndex: (next: number) => void
  t: (key: string, vars?: Record<string, string | number>) => string
}) {
  const sheet = sheets[Math.max(0, Math.min(index, sheets.length - 1))]
  const scale = sheet
    ? Math.min(BOX_WIDTH / Math.max(1, sheet.width), BOX_HEIGHT / Math.max(1, sheet.height))
    : 1
  const widthCss = sheet ? sheet.width * scale : BOX_WIDTH
  const heightCss = sheet ? sheet.height * scale : BOX_HEIGHT

  return (
    <div className="pdf-print-preview">
      <div className="pdf-print-preview-frame" style={{ width: widthCss, height: heightCss }}>
        {sheet?.items.map((item, itemIndex) => {
          const pageNo = pages[item.page]
          const box = boxes[item.page]
          if (pageNo === undefined || box === undefined) return null
          const itemWidth = box.width * item.scale * scale
          const itemHeight = box.height * item.scale * scale
          return (
            <div
              key={`${pageNo}-${itemIndex}`}
              className="pdf-print-preview-page"
              style={{
                left: item.x * scale,
                top: (sheet.height - item.y - box.height * item.scale) * scale,
                width: itemWidth,
                height: itemHeight,
              }}
            >
              <PreviewPage doc={doc} pageNo={pageNo} width={itemWidth} height={itemHeight} />
            </div>
          )
        })}
      </div>
      <div className="pdf-print-preview-nav">
        <button
          type="button"
          className="pdf-btn"
          onClick={() => onIndex(Math.max(0, index - 1))}
          disabled={index <= 0}
          aria-label={t('printPrevSheet')}
          title={t('printPrevSheet')}
        >
          ‹
        </button>
        <span className="pdf-print-preview-label">
          {sheets.length > 0
            ? t('printPreviewSheet', { i: Math.min(index, sheets.length - 1) + 1, n: sheets.length })
            : t('printPreviewNone')}
        </span>
        <button
          type="button"
          className="pdf-btn"
          onClick={() => onIndex(Math.min(sheets.length - 1, index + 1))}
          disabled={index >= sheets.length - 1}
          aria-label={t('printNextSheet')}
          title={t('printNextSheet')}
        >
          ›
        </button>
      </div>
    </div>
  )
}
