import { useState } from 'react'
import { useI18n, type StringKey } from '../i18n/locale'
import type { NoteKind } from '../note-format'
import type { NoteConversion } from '../review-actions'
import {
  NOTE_NUM_FORMATS,
  NOTE_RESTARTS,
  noteNumSample,
  notePosOptions,
  type NotePropsValue,
  type NotePos,
  type NoteRestart,
} from '../note-props'
import { useModalKeys } from './modal-keys'

/**
 * Word's 脚注和尾注 dialog (引用 ▸ 脚注 组 ▸ 对话框启动器), options page:
 * 位置 / 编号格式 / 起始编号 / 编号方式, 应用于整篇文档, plus Convert Notes (转换…).
 *
 * The dialog writes document-level settings only (per-section overrides would
 * need a sectPr save path the pinned engine does not expose).
 */

const POS_LABEL: Record<NotePos, StringKey> = {
  pageBottom: 'ribbonFnDlgBottomOfPage',
  beneathText: 'ribbonFnDlgBelowText',
  docEnd: 'ribbonFnDlgEndOfDocument',
  sectEnd: 'ribbonFnDlgEndOfSection',
}

const RESTART_LABEL: Record<NoteRestart, StringKey> = {
  continuous: 'ribbonBreakContinuous',
  eachSect: 'ribbonLnRestartSection',
  eachPage: 'ribbonLnRestartPage',
}

function ConvertNotesDialog({
  counts,
  onConvert,
  onClose,
}: {
  counts: Record<NoteKind, number>
  onConvert: (mode: NoteConversion) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const keys = useModalKeys(onClose)
  const available: Record<NoteConversion, boolean> = {
    toEndnotes: counts.footnote > 0,
    toFootnotes: counts.endnote > 0,
    swap: counts.footnote > 0 && counts.endnote > 0,
  }
  const [mode, setMode] = useState<NoteConversion>(
    available.toEndnotes ? 'toEndnotes' : 'toFootnotes',
  )
  const option = (value: NoteConversion, label: string) => (
    <label className="tco-check">
      <input
        type="radio"
        name="convert-notes"
        value={value}
        checked={mode === value}
        disabled={!available[value]}
        autoFocus={mode === value}
        onChange={() => setMode(value)}
      />
      {label}
    </label>
  )
  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <form
        className="modal gs-form tco-dialog hlc-dialog convert-notes-dialog"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          onConvert(mode)
        }}
      >
        <h2>{t('ribbonFnDlgConvertTitle')}</h2>
        {option('toEndnotes', t('ribbonFnDlgConvertToEndnotes'))}
        {option('toFootnotes', t('ribbonFnDlgConvertToFootnotes'))}
        {option('swap', t('ribbonFnDlgConvertSwap'))}
        <div className="modal-actions">
          <span />
          <div className="tco-actions-right">
            <button type="button" onClick={onClose}>
              {t('ribbonCancel')}
            </button>
            <button type="submit" className="primary">
              {t('ribbonOk')}
            </button>
          </div>
        </div>
      </form>
    </div>
  )
}

const TABS: ReadonlyArray<[NoteKind, StringKey]> = [
  ['footnote', 'ribbonFnDlgTitle'],
  ['endnote', 'ribbonFnDlgEndnotes'],
]

export function FootnoteOptionsDialog({
  initial,
  counts,
  multiSection,
  columns = null,
  columnsFixed = false,
  onApply,
  onConvert,
  onClose,
}: {
  initial: Record<NoteKind, NotePropsValue>
  counts?: Record<NoteKind, number>
  /** 多节文档时可以把更改只应用到光标所在节 */
  multiSection?: boolean
  /** 光标所在节的脚注栏数；null = 跟随节栏数 */
  columns?: number | null
  /** 兼容模式 < 15：脚注区始终单栏 */
  columnsFixed?: boolean
  onApply: (
    value: Record<NoteKind, NotePropsValue>,
    scope: 'document' | 'section',
    columns?: number | null,
  ) => void
  onConvert?: (mode: NoteConversion) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const keys = useModalKeys(onClose)
  const [tab, setTab] = useState<NoteKind>('footnote')
  const [value, setValue] = useState(initial)
  const [scope, setScope] = useState<'document' | 'section'>('document')
  const [converting, setConverting] = useState(false)
  const [cols, setCols] = useState<number | null>(columns)
  const current = value[tab]
  const patch = (next: Partial<NotePropsValue>): void =>
    setValue((all) => ({ ...all, [tab]: { ...all[tab], ...next } }))
  const startValid = Number.isInteger(current.numStart) && current.numStart >= 1

  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <form
        className="modal gs-form fn-dialog"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          e.stopPropagation()
          if (!startValid) return
          onApply(value, scope, cols !== columns ? cols : undefined)
          onClose()
        }}
      >
        <h2>{t('ribbonGroupFootnotes')}</h2>
        <div className="dlg-tabs" role="tablist">
          {TABS.map(([kind, label]) => (
            <button
              key={kind}
              type="button"
              role="tab"
              aria-selected={tab === kind}
              className={tab === kind ? 'active' : undefined}
              onClick={() => setTab(kind)}
            >
              {t(label)}
            </button>
          ))}
        </div>
        <div role="tabpanel" className="fn-body">
          <label className="fn-field">
            {t('ribbonBookmarkSortLocation')}
            <select
              name="fn-pos"
              value={current.pos}
              disabled={scope === 'section'}
              onChange={(e) => patch({ pos: e.target.value as NotePos })}
            >
              {notePosOptions(tab).map((pos) => (
                <option key={pos} value={pos}>
                  {t(POS_LABEL[pos])}
                </option>
              ))}
            </select>
          </label>
          <fieldset className="fn-format">
            <legend>{t('ribbonFnDlgFormat')}</legend>
            <label className="fn-field">
              {t('ribbonListFormatText')}
              <select
                name="fn-numfmt"
                value={current.numFmt}
                onChange={(e) => patch({ numFmt: e.target.value })}
              >
                {NOTE_NUM_FORMATS.map((fmt) => (
                  <option key={fmt} value={fmt}>
                    {noteNumSample(fmt, 3)} — {noteNumSample(fmt, 4)}
                  </option>
                ))}
              </select>
            </label>
            <label className="fn-field">
              {t('ribbonListStartAt')}
              <input
                type="number"
                name="fn-numstart"
                min={1}
                max={99999}
                step={1}
                value={Number.isNaN(current.numStart) ? '' : current.numStart}
                onChange={(e) => patch({ numStart: e.target.valueAsNumber })}
              />
            </label>
            <label className="fn-field">
              {t('ribbonLnNumbering')}
              <select
                name="fn-restart"
                value={current.numRestart}
                onChange={(e) => patch({ numRestart: e.target.value as NoteRestart })}
              >
                {NOTE_RESTARTS.map((restart) => (
                  <option key={restart} value={restart}>
                    {t(RESTART_LABEL[restart])}
                  </option>
                ))}
              </select>
            </label>
          </fieldset>
          <label className="fn-field">
            {t('ribbonFnDlgApplyTo')}
            <select
              name="fn-apply-to"
              value={scope}
              onChange={(e) => setScope(e.target.value as 'document' | 'section')}
            >
              <option value="document">{t('ribbonPbApplyWhole')}</option>
              <option value="section" disabled={!multiSection}>
                {t('ribbonPbApplySection')}
              </option>
            </select>
          </label>
          <label className="fn-field">
            {t('ribbonColumns')}
            <select
              name="fn-columns"
              disabled={tab !== 'footnote' || columnsFixed}
              value={cols ?? 'match'}
              onChange={(e) => setCols(e.target.value === 'match' ? null : parseInt(e.target.value, 10))}
            >
              <option value="match">{t('ribbonFnDlgMatchSection')}</option>
              {[1, 2, 3, 4].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          {onConvert && counts && (
            <div className="fn-dlg-convert">
              <button
                type="button"
                name="convert"
                disabled={(counts.footnote ?? 0) + (counts.endnote ?? 0) === 0}
                onClick={() => setConverting(true)}
              >
                {t('ribbonFnDlgConvert')}
              </button>
            </div>
          )}
        </div>
        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            {t('ribbonCancel')}
          </button>
          <button type="submit" className="primary" disabled={!startValid}>
            {t('ribbonOk')}
          </button>
        </div>
      </form>
      {converting && counts && onConvert && (
        <ConvertNotesDialog
          counts={counts}
          onConvert={(mode) => {
            setConverting(false)
            onConvert(mode)
          }}
          onClose={() => setConverting(false)}
        />
      )}
    </div>
  )
}
