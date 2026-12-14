// ─── 附件侧栏：已有附件 + 待添加 / 待删除 ───────────────────────────
//
// 附件改动不立即写盘：保存副本时由 applyPdfEdits → applyAttachmentOps 合并。
// 导出走浏览器下载（不占用宿主 save token）。

import type { AttachmentMeta } from '../../shared/edit/attachments'

type Translate = (key: string, vars?: Record<string, string | number>) => string

export interface AttachmentRow extends AttachmentMeta {
  saved: boolean
  pendingAdd?: boolean
  pendingRemove?: boolean
}

export function humanBytes(size: number): string {
  if (!(size > 0)) return '—'
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}

export function AttachmentsPanel({
  rows,
  t,
  onAdd,
  onExport,
  onToggleRemove,
  onClose,
}: {
  rows: readonly AttachmentRow[]
  t: Translate
  onAdd: (files: FileList) => void
  onExport: (row: AttachmentRow) => void
  onToggleRemove: (row: AttachmentRow) => void
  onClose: () => void
}) {
  return (
    <aside className="pdf-attachments-panel" aria-label={t('attachmentsTitle')}>
      <header>
        <h2>
          {t('attachmentsTitle')} <small>{rows.length}</small>
        </h2>
        <button type="button" className="pdf-btn" onClick={onClose} aria-label={t('dismiss')}>
          ×
        </button>
      </header>
      <div className="pdf-attachments-actions">
        <label className="pdf-btn pdf-btn-primary pdf-attachments-add">
          {t('attachmentsAdd')}
          <input
            type="file"
            multiple
            onChange={(event) => {
              if (event.target.files && event.target.files.length > 0) onAdd(event.target.files)
              event.target.value = ''
            }}
          />
        </label>
      </div>
      {rows.length === 0 ? (
        <p className="pdf-attachments-empty">{t('attachmentsEmpty')}</p>
      ) : (
        <ul className="pdf-attachments-list">
          {rows.map((row) => (
            <li
              key={`${row.name}-${row.pendingAdd ? 'add' : 'saved'}`}
              className={`pdf-attachment${row.pendingRemove ? ' is-removing' : ''}`}
            >
              <div className="pdf-attachment-main">
                <span className="pdf-attachment-name" title={row.name}>
                  {row.name}
                </span>
                <span className="pdf-attachment-meta">
                  {humanBytes(row.size)}
                  {row.mimeType ? ` · ${row.mimeType}` : ''}
                </span>
                {row.pendingAdd && (
                  <span className="pdf-attachment-tag">{t('attachmentsPendingAdd')}</span>
                )}
                {row.pendingRemove && (
                  <span className="pdf-attachment-tag is-remove">
                    {t('attachmentsPendingRemove')}
                  </span>
                )}
                {row.description && (
                  <span className="pdf-attachment-desc">{row.description}</span>
                )}
              </div>
              <div className="pdf-attachment-actions">
                {!row.pendingRemove && (
                  <button
                    type="button"
                    className="pdf-btn pdf-btn-text"
                    onClick={() => onExport(row)}
                    title={t('attachmentsExport')}
                  >
                    ↓
                  </button>
                )}
                <button
                  type="button"
                  className="pdf-btn pdf-btn-text"
                  onClick={() => onToggleRemove(row)}
                >
                  {row.pendingRemove ? t('attachmentsRestore') : t('editDelete')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <p className="pdf-attachments-hint">{t('attachmentsHint')}</p>
    </aside>
  )
}
