import { Fragment } from 'react'
import type { PageGeom } from '../../shared/pdf-types'
import { normRot, pdfRectToCss } from '../geometry'
import type { OcrPage } from '../../shared/ocr-text'

let measure: CanvasRenderingContext2D | null = null

export function copyOcrSelection(event: ClipboardEvent): void {
  const selection = window.getSelection()
  if (!event.clipboardData || !selection?.rangeCount || selection.isCollapsed) return
  const range = selection.getRangeAt(0)
  const node = range.commonAncestorContainer
  const element = node instanceof Element ? node : node.parentElement
  if (!element?.closest('.pdf-ocr-text')) return
  event.clipboardData.setData('text/plain', range.cloneContents().textContent ?? '')
  event.preventDefault()
}

export function OcrTextLayer({ page, geom, scale }: { page: OcrPage; geom: PageGeom; scale: number }) {
  const rotation = normRot(geom.rot - page.rotation)
  const turned = rotation === 90 || rotation === 270
  measure ??= document.createElement('canvas').getContext('2d')

  return (
    <div className="pdf-ocr-text">
      {page.words.map(({ text, rect, separator }, index) => {
        const { left, top, width, height } = pdfRectToCss(geom, rect, scale)
        const fontSize = turned ? width : height
        const targetWidth = turned ? height : width
        let stretch = 1
        if (measure && fontSize > 0) {
          measure.font = `${fontSize}px sans-serif`
          const textWidth = measure.measureText(text).width
          if (textWidth > 0) stretch = targetWidth / textWidth
        }
        return (
          <Fragment key={index}>
            {separator}
            <span style={{
              left: left + width / 2,
              top: top + height / 2,
              fontSize,
              transform: `translate(-50%, -50%) rotate(${rotation}deg) scaleX(${stretch})`,
            }}>{text}</span>
          </Fragment>
        )
      })}
    </div>
  )
}
