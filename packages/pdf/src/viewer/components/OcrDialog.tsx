import { useEffect, useRef, useState } from 'react'
import { MAX_OCR_PAGES, parseOcrRange } from '../../shared/ocr-text'

export function OcrDialog({ current, total, t, onClose, onStart }: {
  current: number
  total: number
  t: (key: string, vars?: Record<string, string | number>) => string
  onClose: () => void
  onStart: (pages: number[]) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [first, setFirst] = useState(String(current))
  const [last, setLast] = useState(String(current))
  const pages = parseOcrRange(first, last, total)

  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  return (
    <dialog ref={dialog} className="pdf-ocr-dialog" aria-labelledby="pdf-ocr-title" onCancel={(event) => {
      event.preventDefault()
      onClose()
    }}>
      <form onSubmit={(event) => {
        event.preventDefault()
        if (pages) onStart(pages)
      }}>
        <h2 id="pdf-ocr-title">{t('ocr')}</h2>
        <p>{t('ocrHint', { limit: MAX_OCR_PAGES })}</p>
        <div className="pdf-ocr-range">
          <label>
            {t('ocrFirstPage')}
            <input type="number" min={1} max={total} value={first} onChange={(event) => setFirst(event.target.value)} />
          </label>
          <label>
            {t('ocrLastPage')}
            <input type="number" min={1} max={total} value={last} onChange={(event) => setLast(event.target.value)} />
          </label>
        </div>
        {!pages && <p role="status">{t('ocrRangeInvalid', { total, limit: MAX_OCR_PAGES })}</p>}
        <div className="pdf-ocr-actions">
          <button className="pdf-btn pdf-btn-text" type="button" onClick={onClose}>{t('ocrCancel')}</button>
          <button className="pdf-btn pdf-btn-text is-active" type="submit" disabled={!pages}>{t('ocrStart')}</button>
        </div>
      </form>
    </dialog>
  )
}
