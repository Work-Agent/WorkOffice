// ─── 导出页面图片：当前页 / 全部页，PNG / JPEG，1–3× 栅格 ───────────

import { useState } from 'react'
import type { ImageFormat } from '../export-image'
import { Modal } from './EditDialogs'

type Translate = (key: string, vars?: Record<string, string | number>) => string

export interface ExportImagesRequest {
  format: ImageFormat
  allPages: boolean
  scale: number
}

export function ExportImagesDialog({
  current,
  total,
  t,
  onApply,
  onClose,
}: {
  current: number
  total: number
  t: Translate
  onApply: (request: ExportImagesRequest) => void
  onClose: () => void
}) {
  const [format, setFormat] = useState<ImageFormat>('png')
  const [allPages, setAllPages] = useState(false)
  const [scale, setScale] = useState(2)
  return (
    <Modal
      title={t('exportImagesTitle')}
      hint={t('exportImagesHint', { current, total })}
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
            onClick={() => onApply({ format, allPages, scale })}
          >
            {t('exportImagesStart')}
          </button>
        </>
      }
    >
      <label className="pdf-edit-field">
        <span>{t('exportImagesRange')}</span>
        <select value={allPages ? 'all' : 'current'} onChange={(event) => setAllPages(event.target.value === 'all')}>
          <option value="current">{t('exportImagesCurrent', { page: current })}</option>
          <option value="all">{t('exportImagesAll', { count: total })}</option>
        </select>
      </label>
      <label className="pdf-edit-field">
        <span>{t('exportImagesFormat')}</span>
        <select value={format} onChange={(event) => setFormat(event.target.value as ImageFormat)}>
          <option value="png">PNG</option>
          <option value="jpeg">JPEG</option>
        </select>
      </label>
      <label className="pdf-edit-field">
        <span>{t('exportImagesScale')}</span>
        <select value={scale} onChange={(event) => setScale(Number(event.target.value))}>
          <option value={1}>1×</option>
          <option value={2}>2×</option>
          <option value={3}>3×</option>
        </select>
      </label>
      {allPages && <p className="pdf-edit-hint">{t('exportImagesAllHint')}</p>}
    </Modal>
  )
}
