// ─── 链接目标对话框：URL 或文档内页码（二选一） ─────────────────────

import { useState } from 'react'
import { Modal } from './EditDialogs'

type Translate = (key: string, vars?: Record<string, string | number>) => string

export type LinkTarget = { url: string } | { destPage: number }

export function LinkDialog({
  pageCount,
  t,
  onApply,
  onClose,
}: {
  pageCount: number
  t: Translate
  onApply: (target: LinkTarget) => void
  onClose: () => void
}) {
  const [url, setUrl] = useState('')
  const [page, setPage] = useState('')
  const pageNumber = Number(page)
  const urlValid = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url.trim()) || url.trim().startsWith('www.')
  const pageValid =
    page.trim() !== '' &&
    Number.isInteger(pageNumber) &&
    pageNumber >= 1 &&
    pageNumber <= pageCount
  const target: LinkTarget | null =
    urlValid && !pageValid
      ? { url: url.trim().startsWith('www.') ? `https://${url.trim()}` : url.trim() }
      : pageValid && !urlValid
        ? { destPage: pageNumber }
        : null
  return (
    <Modal
      title={t('linkDialogTitle')}
      hint={t('linkDialogHint')}
      onClose={onClose}
      t={t}
      footer={
        <>
          <button type="button" className="pdf-btn" onClick={onClose}>
            {t('editCancel')}
          </button>
          <button
            type="button"
            className="pdf-btn pdf-btn-primary"
            disabled={!target}
            onClick={() => target && onApply(target)}
          >
            {t('editApply')}
          </button>
        </>
      }
    >
      <label className="pdf-edit-field">
        <span>{t('linkUrlLabel')}</span>
        <input
          autoFocus
          value={url}
          placeholder="https://…"
          onChange={(event) => {
            setUrl(event.target.value)
            if (event.target.value.trim() !== '') setPage('')
          }}
        />
      </label>
      <label className="pdf-edit-field">
        <span>{t('linkPageLabel', { n: pageCount })}</span>
        <input
          inputMode="numeric"
          value={page}
          placeholder={`1–${pageCount}`}
          onChange={(event) => {
            setPage(event.target.value.replace(/[^0-9]/g, ''))
            if (event.target.value !== '') setUrl('')
          }}
        />
      </label>
      {url.trim() && page.trim() && <p className="pdf-edit-error">{t('linkPickOne')}</p>}
    </Modal>
  )
}
