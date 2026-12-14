import type { PDFDocumentProxy } from 'pdfjs-dist'
import { AnnotationMode, TextLayer } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { memo, useEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import type { PageGeom } from '../shared/pdf-types'
import { geomDispSize, geomOfPage, pdfRectToCss } from './geometry'
import { scheduleAfterPaint } from './idle'
import { cacheKeyForDoc, getCachedPage, putCachedPage } from './page-cache'
import { LinkLayer } from './components/LinkLayer'
import { OcrTextLayer } from './components/OcrTextLayer'
import type { OcrPage } from '../shared/ocr-text'
import { MAX_PAGE_RENDER_PIXELS } from './view-config'

interface RenderHandle {
  cancel(): void
}

/**
 * 单页渲染。
 *
 * memo：`visible` / 搜索命中等状态变化只应重渲染受影响的页，否则几百页的文档
 * 每次滚动都会把整棵页面列表协调一遍。
 */
export const PdfPage = memo(function PdfPage({
  doc,
  pageNo,
  geom,
  scale,
  viewRotation,
  visible,
  highlights,
  ocr,
  overlay,
  onGeom,
  registerEl,
  onGoToDest,
  failedLabel,
}: {
  doc: PDFDocumentProxy
  pageNo: number
  geom: PageGeom
  scale: number
  viewRotation: number
  visible: boolean
  highlights?: [number, number, number, number][]
  ocr?: OcrPage | undefined
  overlay?: ReactNode
  onGeom: (pageNo: number, geom: PageGeom) => void
  registerEl: (pageNo: number, el: HTMLElement | null) => void
  onGoToDest: (dest: unknown) => void
  failedLabel: (pageNo: number) => string
}) {
  const contentRef = useRef<HTMLDivElement>(null)
  const [failed, setFailed] = useState(false)

  const size = geomDispSize(geom)
  const width = Math.max(1, Math.round(size.width * scale))
  const height = Math.max(1, Math.round(size.height * scale))

  useEffect(() => {
    const content = contentRef.current
    if (!content) return
    if (!visible) {
      // 上一次 cleanup 已经把完成渲染的 canvas 放进缓存。
      content.replaceChildren()
      return
    }
    const cacheKey = `${cacheKeyForDoc(doc)}:${pageNo}:${scale}:${viewRotation}`
    let cancelled = false
    let rendered = false
    let task: RenderHandle | null = null
    let textLayer: TextLayer | null = null
    let cancelText: (() => void) | null = null
    setFailed(false)
    void (async () => {
      try {
        const page = await doc.getPage(pageNo)
        if (cancelled) return
        // 页面自己 probe 几何：占位尺寸与真实尺寸不一致时由 App 修正。
        const probe = geomOfPage(page)
        if (cancelled) return
        onGeom(pageNo, probe)

        const rotation = ((page.rotate + viewRotation) % 360 + 360) % 360
        const viewport = page.getViewport({ scale, rotation })

        const mountTextLayer = (textDiv: HTMLDivElement): void => {
          // 文字层只影响选择/复制：放到空闲时段，不和首屏 canvas 抢 worker。
          cancelText = scheduleAfterPaint(() => {
            if (cancelled) return
            const layer = new TextLayer({
              textContentSource: page.streamTextContent(),
              container: textDiv,
              viewport,
            })
            textLayer = layer
            void layer.render().catch(() => {
              /* 文字层失败不影响 canvas；选择/复制降级 */
            })
          })
        }

        // 离屏缓存命中：直接挂回已经画好的 canvas，文字层按需重建。
        const cached = getCachedPage(cacheKey)
        if (cached) {
          rendered = true
          const textDiv = document.createElement('div')
          textDiv.className = 'textLayer'
          content.replaceChildren(cached, textDiv)
          mountTextLayer(textDiv)
          return
        }

        const dpr = Math.min(
          window.devicePixelRatio || 1,
          2,
          Math.sqrt(MAX_PAGE_RENDER_PIXELS / Math.max(1, viewport.width * viewport.height)),
        )
        const canvas = document.createElement('canvas')
        canvas.width = Math.floor(viewport.width * dpr)
        canvas.height = Math.floor(viewport.height * dpr)
        canvas.style.width = `${Math.floor(viewport.width)}px`
        canvas.style.height = `${Math.floor(viewport.height)}px`
        canvas.className = 'pdf-canvas'

        const renderTask = page.render({
          canvas,
          viewport,
          // 只读：画 /AP 外观（含已填写的表单值），不挂可交互 widget。
          annotationMode: AnnotationMode.ENABLE,
          ...(dpr !== 1
            ? { transform: [dpr, 0, 0, dpr, 0, 0] as [number, number, number, number, number, number] }
            : {}),
        })
        task = { cancel: () => renderTask.cancel() }
        await renderTask.promise
        if (cancelled) return
        rendered = true

        const textDiv = document.createElement('div')
        textDiv.className = 'textLayer'
        content.replaceChildren(canvas, textDiv)
        mountTextLayer(textDiv)
      } catch (error) {
        if (cancelled) return
        if (error instanceof Error && error.name === 'RenderingCancelledException') return
        setFailed(true)
        content.replaceChildren()
      }
    })()
    return () => {
      cancelled = true
      cancelText?.()
      task?.cancel()
      textLayer?.cancel()
      // 只缓存真正画完的 canvas；未完成/取消的渲染不进缓存。
      if (rendered) {
        const canvas = content.querySelector('canvas')
        if (canvas) putCachedPage(cacheKey, canvas)
      }
    }
  }, [doc, pageNo, scale, viewRotation, visible, onGeom])

  return (
    <div
      ref={(el) => {
        registerEl(pageNo, el)
      }}
      className="pdf-page"
      data-page={pageNo}
      data-ocr={ocr ? true : undefined}
      style={
        {
          width,
          height,
          '--scale-factor': String(scale),
          '--user-unit': String(geom.userUnit ?? 1),
          '--total-scale-factor': String(scale * (geom.userUnit ?? 1)),
        } as CSSProperties
      }
    >
      <div ref={contentRef} className="pdf-page-content" />
      {visible && ocr && <OcrTextLayer page={ocr} geom={geom} scale={scale} />}
      {visible && (
        <LinkLayer
          doc={doc}
          pageNo={pageNo}
          geom={geom}
          scale={scale}
          onGoToDest={onGoToDest}
        />
      )}
      {overlay}
      {highlights?.map((rect, index) => (
        <div
          key={index}
          className="pdf-search-hit"
          style={pdfRectToCss(geom, rect, scale) as CSSProperties}
        />
      ))}
      {failed && <div className="pdf-page-error">{failedLabel(pageNo)}</div>}
    </div>
  )
})
