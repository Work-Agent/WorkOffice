// ─── 页面操作对话框：旋转 / 删除 / 重排 / 插空白页 / 抽取 / 合并 ──────
//
// 操作按点击顺序累积成 PageOp[]；右侧预览用同一份 buildPagePlan 计算
// 新页序。应用后由 App 重建工作字节并重载查看器（原文件不动）。

import { useMemo, useState } from 'react'
import {
  buildPagePlan,
  summarizePlan,
  type PageOp,
} from '../../shared/edit/page-ops'
import { Modal } from './EditDialogs'

type Translate = (key: string, vars?: Record<string, string | number>) => string

export interface MergeSource {
  name: string
  bytes: Uint8Array
  pages: number
}

export function PageOpsDialog({
  numPages,
  t,
  onApply,
  onExtract,
  onClose,
}: {
  numPages: number
  t: Translate
  onApply: (ops: PageOp[], extras: MergeSource[]) => void
  onExtract: (pages: number[]) => void
  onClose: () => void
}) {
  const [ops, setOps] = useState<PageOp[]>([])
  const [extras, setExtras] = useState<MergeSource[]>([])
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [error, setError] = useState('')

  const plan = useMemo(() => {
    try {
      return { plan: buildPagePlan(numPages, ops, extras.map((item) => item.pages)), error: '' }
    } catch (cause) {
      return { plan: null, error: cause instanceof Error ? cause.message : String(cause) }
    }
  }, [numPages, ops, extras])

  const summary = plan.plan ? summarizePlan(plan.plan) : null

  const push = (op: PageOp): void => {
    setError('')
    setOps((previous) => [...previous, op])
  }

  const toggle = (page: number): void => {
    const next = new Set(selected)
    if (next.has(page)) next.delete(page)
    else next.add(page)
    setSelected(next)
  }

  const firstIndex = (): number => {
    if (!plan.plan) return -1
    return plan.plan.slots.findIndex((slot) => slot.doc === 0 && selected.has(slot.page))
  }

  const addFiles = async (files: FileList | null): Promise<void> => {
    if (!files || files.length === 0) return
    setError('')
    const added: MergeSource[] = []
    for (const file of Array.from(files)) {
      try {
        const bytes = new Uint8Array(await file.arrayBuffer())
        const { pdfPageCount } = await import('../../shared/edit/form-detect')
        const pages = await pdfPageCount(bytes)
        if (pages < 1) throw new Error('no pages')
        added.push({ name: file.name, bytes, pages })
      } catch (cause) {
        setError(`${file.name}: ${cause instanceof Error ? cause.message : String(cause)}`)
      }
    }
    if (added.length === 0) return
    const nextExtras = [...extras, ...added]
    setExtras(nextExtras)
    setOps((current) => [
      ...current,
      ...added.map((_item, index) => ({ op: 'append', doc: extras.length + index + 1 }) as PageOp),
    ])
  }

  return (
    <Modal
      title={t('editPagesTitle')}
      hint={t('editPagesHint')}
      onClose={onClose}
      t={t}
      wide
      footer={
        <>
          <button type="button" className="pdf-btn" onClick={() => onExtract([...selected].sort((a, b) => a - b))} disabled={selected.size === 0}>
            {t('editPagesExtract')}
          </button>
          <span className="pdf-tool-spacer" />
          <button type="button" className="pdf-btn" onClick={onClose}>
            {t('editCancel')}
          </button>
          <button
            type="button"
            className="pdf-btn pdf-btn-primary"
            disabled={!plan.plan || ops.length === 0}
            onClick={() => plan.plan && onApply(ops, extras)}
          >
            {t('editPagesApply')}
          </button>
        </>
      }
    >
      <div className="pdf-edit-page-tools">
        <button type="button" className="pdf-btn" disabled={selected.size === 0} onClick={() => push({ op: 'rotate', pages: [...selected], degrees: 90 })}>
          {t('editPagesRotateRight')}
        </button>
        <button type="button" className="pdf-btn" disabled={selected.size === 0} onClick={() => push({ op: 'rotate', pages: [...selected], degrees: 270 })}>
          {t('editPagesRotateLeft')}
        </button>
        <button type="button" className="pdf-btn" disabled={selected.size === 0} onClick={() => push({ op: 'delete', pages: [...selected] })}>
          {t('editPagesDelete')}
        </button>
        <button
          type="button"
          className="pdf-btn"
          disabled={selected.size !== 1}
          onClick={() => {
            const index = firstIndex()
            if (index > 0) push({ op: 'move', from: index + 1, to: index })
          }}
        >
          {t('editPagesMoveUp')}
        </button>
        <button
          type="button"
          className="pdf-btn"
          disabled={selected.size !== 1}
          onClick={() => {
            const index = firstIndex()
            if (plan.plan && index >= 0 && index < plan.plan.slots.length - 1) {
              push({ op: 'move', from: index + 1, to: index + 2 })
            }
          }}
        >
          {t('editPagesMoveDown')}
        </button>
        <button
          type="button"
          className="pdf-btn"
          onClick={() =>
            push({
              op: 'insertBlank',
              at: selected.size > 0 ? Math.max(1, firstIndex() + 1) : (plan.plan?.slots.length ?? numPages) + 1,
            })
          }
        >
          {t('editPagesInsertBlank')}
        </button>
        <label className="pdf-btn pdf-edit-file-button">
          {t('editPagesMerge')}
          <input
            type="file"
            accept="application/pdf,.pdf"
            multiple
            onChange={(event) => {
              void addFiles(event.target.files)
              event.target.value = ''
            }}
          />
        </label>
        <button type="button" className="pdf-btn" onClick={() => setOps([])} disabled={ops.length === 0}>
          {t('editReset')}
        </button>
      </div>

      {extras.length > 0 && (
        <ul className="pdf-edit-merge-list">
          {extras.map((item, index) => (
            <li key={`${item.name}-${index}`}>
              {item.name} · {item.pages} {t('editPagesPages')}
            </li>
          ))}
        </ul>
      )}

      {plan.error && <p className="pdf-edit-error">{plan.error}</p>}
      {summary && (
        <p className="pdf-edit-hint">
          {t('editPagesSummary', {
            pages: summary.pages,
            deleted: summary.deleted,
            inserted: summary.inserted,
            appended: summary.appended,
            rotated: summary.rotated,
          })}
        </p>
      )}

      <div className="pdf-edit-page-list">
        {plan.plan?.slots.map((slot, index) => {
          const original = slot.page
          const isBlank = slot.page === 0
          return (
            <div
              key={`${index}-${slot.doc}-${slot.page}`}
              className={`pdf-edit-page-row${selected.has(original) && !isBlank ? ' is-selected' : ''}`}
            >
              <input
                type="checkbox"
                checked={!isBlank && selected.has(original)}
                disabled={isBlank || slot.doc > 0}
                onChange={() => toggle(original)}
                aria-label={`p.${original}`}
              />
              <span className="pdf-edit-page-index">{index + 1}</span>
              <span className="pdf-edit-page-source">
                {isBlank
                  ? t('editPagesBlank')
                  : slot.doc > 0
                    ? `${extras[slot.doc - 1]?.name ?? `#${slot.doc}`} · p.${slot.page}`
                    : `p.${slot.page}`}
              </span>
              {slot.rotate % 360 !== 0 && <span className="pdf-edit-page-rot">{slot.rotate}°</span>}
            </div>
          )
        })}
      </div>
      <p className="pdf-edit-hint">{t('editPagesBookmarkWarn')}</p>
    </Modal>
  )
}
