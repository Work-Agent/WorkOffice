// ─── 评论侧栏：便签 / 标注附注的列表、跳转、编辑、导出 ──────────────

import { useState } from 'react'
import { commentEdits, type PdfEdit } from '../../shared/edit/annotations'
import { savedAnnotationLabelKey, type SavedAnnotation } from '../../shared/edit/saved-annotations'

type Translate = (key: string, vars?: Record<string, string | number>) => string

export function CommentsPanel({
  edits,
  saved,
  savedBusy,
  savedTruncated,
  t,
  onFocus,
  onFocusSavedPage,
  onUpdate,
  onDelete,
  onExport,
  onClose,
}: {
  edits: readonly PdfEdit[]
  saved: readonly SavedAnnotation[]
  savedBusy: boolean
  savedTruncated: boolean
  t: Translate
  onFocus: (page: number, id: string) => void
  onFocusSavedPage: (page: number) => void
  onUpdate: (id: string, text: string) => void
  onDelete: (id: string) => void
  onExport: (format: 'md' | 'txt') => void
  onClose: () => void
}) {
  const comments = commentEdits(edits)
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')

  return (
    <aside className="pdf-comments-panel" aria-label={t('editComments')}>
      <header>
        <h2>
          {t('editComments')} <small>{comments.length}</small>
        </h2>
        <button type="button" className="pdf-btn" onClick={onClose} aria-label={t('dismiss')}>
          ×
        </button>
      </header>
      <div className="pdf-comments-actions">
        <button type="button" className="pdf-btn" onClick={() => onExport('md')} disabled={comments.length === 0}>
          {t('editCommentsExportMd')}
        </button>
        <button type="button" className="pdf-btn" onClick={() => onExport('txt')} disabled={comments.length === 0}>
          {t('editCommentsExportTxt')}
        </button>
      </div>
      {comments.length === 0 ? (
        <p className="pdf-comments-empty">{t('editCommentsEmpty')}</p>
      ) : (
        <ul className="pdf-comments-list">
          {comments.map((comment) => (
            <li key={comment.id}>
              <button
                type="button"
                className="pdf-comment-jump"
                onClick={() => onFocus(comment.page, comment.id)}
              >
                <span className="pdf-comment-page">p.{comment.page}</span>
                <span className="pdf-comment-meta">
                  {comment.author} · {new Date(comment.createdAt).toLocaleString()}
                </span>
              </button>
              {editing === comment.id ? (
                <textarea
                  className="pdf-comment-editor"
                  value={draft}
                  autoFocus
                  onChange={(event) => setDraft(event.target.value)}
                  onBlur={() => {
                    onUpdate(comment.id, draft)
                    setEditing(null)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      setEditing(null)
                    } else if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault()
                      onUpdate(comment.id, draft)
                      setEditing(null)
                    }
                  }}
                />
              ) : (
                <p
                  className="pdf-comment-text"
                  onDoubleClick={() => {
                    setEditing(comment.id)
                    setDraft(comment.text)
                  }}
                >
                  {comment.text}
                </p>
              )}
              <div className="pdf-comment-actions">
                <button
                  type="button"
                  className="pdf-btn pdf-btn-text"
                  onClick={() => {
                    setEditing(comment.id)
                    setDraft(comment.text)
                  }}
                >
                  {t('editEdit')}
                </button>
                <button
                  type="button"
                  className="pdf-btn pdf-btn-text"
                  onClick={() => onDelete(comment.id)}
                >
                  {t('editDelete')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      <section className="pdf-saved-annots">
        <h3>
          {t('savedAnnotTitle')} <small>{saved.length}</small>
        </h3>
        {savedBusy ? (
          <p className="pdf-saved-annots-empty">{t('savedAnnotBusy')}</p>
        ) : saved.length === 0 ? (
          <p className="pdf-saved-annots-empty">{t('savedAnnotEmpty')}</p>
        ) : (
          <ul className="pdf-saved-annots-list">
            {saved.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  className="pdf-saved-annot"
                  onClick={() => onFocusSavedPage(item.page)}
                >
                  <span className="pdf-saved-annot-head">
                    <span className="pdf-comment-page">p.{item.page}</span>
                    <span className="pdf-saved-annot-kind">
                      {t(savedAnnotationLabelKey(item.kind))}
                    </span>
                    {item.author && <span className="pdf-comment-meta">{item.author}</span>}
                  </span>
                  <span className="pdf-saved-annot-text">
                    {item.text || t('savedAnnotNoText')}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {savedTruncated && <p className="pdf-saved-annots-empty">{t('savedAnnotTruncated')}</p>}
      </section>
    </aside>
  )
}
