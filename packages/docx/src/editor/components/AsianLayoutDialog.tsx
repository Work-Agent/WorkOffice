/** 中文版式对话框：合并字符（双行合一，可选括号）与纵横混排（可压缩）。 */
import { useState } from 'react'
import { useI18n } from '../i18n/locale'
import {
  COMBINE_BRACKET_PAIRS,
  eaLayoutOf,
  setEaLayout,
  twoLinesWidthEm,
  type EaLayoutChoice,
} from '../editor/asian-layout'
import type { Editor } from '@tiptap/core'
import type { CombineBrackets } from '@genoffice/docx-engine'
import { useModalKeys } from './modal-keys'

const BRACKETS: Array<CombineBrackets | null> = [null, 'round', 'square', 'angle', 'curly']

export function AsianLayoutDialog({ editor, onClose }: { editor: Editor; onClose: () => void }) {
  const { t } = useI18n()
  const keys = useModalKeys(onClose)
  const current = eaLayoutOf(editor)
  const [kind, setKind] = useState<'combine' | 'vert' | 'none'>(
    current?.combine ? 'combine' : current?.vert ? 'vert' : 'none',
  )
  const [brackets, setBrackets] = useState<CombineBrackets | null>(current?.brackets ?? null)
  const [fit, setFit] = useState(!!current?.vertCompress)
  const { from, to, empty } = editor.state.selection
  const text = empty ? '' : editor.state.doc.textBetween(from, to)

  const apply = (): void => {
    const choice: EaLayoutChoice | null =
      kind === 'combine'
        ? { kind: 'combine', brackets }
        : kind === 'vert'
          ? { kind: 'vert', fit }
          : null
    setEaLayout(editor, choice)
    onClose()
  }

  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <form
        className="modal gs-form asian-layout-dialog"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          e.stopPropagation()
          apply()
        }}
      >
        <h2>{t('appEaTitle')}</h2>
        <fieldset className="txe-group">
          <label className="tco-check">
            <input
              type="radio"
              name="ea-kind"
              checked={kind === 'combine'}
              onChange={() => setKind('combine')}
            />
            {t('appEaCombine')}
          </label>
          {kind === 'combine' && (
            <>
              <label className="txe-field">
                {t('appEaBrackets')}
                <select
                  name="ea-brackets"
                  value={brackets ?? ''}
                  onChange={(e) =>
                    setBrackets((e.target.value || null) as CombineBrackets | null)
                  }
                >
                  {BRACKETS.map((b) => (
                    <option key={b ?? 'none'} value={b ?? ''}>
                      {b ? COMBINE_BRACKET_PAIRS[b].join(' ') : t('appEaBracketNone')}
                    </option>
                  ))}
                </select>
              </label>
              {text && (
                <p className="txe-preview" aria-hidden="true">
                  {brackets ? COMBINE_BRACKET_PAIRS[brackets][0] : ''}
                  <span
                    style={{
                      display: 'inline-block',
                      fontSize: '0.5em',
                      width: `${twoLinesWidthEm(text)}em`,
                      lineHeight: 1.1,
                      whiteSpace: 'normal',
                      wordBreak: 'break-all',
                      verticalAlign: 'middle',
                    }}
                  >
                    {text}
                  </span>
                  {brackets ? COMBINE_BRACKET_PAIRS[brackets][1] : ''}
                </p>
              )}
            </>
          )}
          <label className="tco-check">
            <input
              type="radio"
              name="ea-kind"
              checked={kind === 'vert'}
              onChange={() => setKind('vert')}
            />
            {t('appEaVert')}
          </label>
          {kind === 'vert' && (
            <label className="tco-check">
              <input
                type="checkbox"
                name="ea-fit"
                checked={fit}
                onChange={(e) => setFit(e.target.checked)}
              />
              {t('appEaVertFit')}
            </label>
          )}
          <label className="tco-check">
            <input
              type="radio"
              name="ea-kind"
              checked={kind === 'none'}
              onChange={() => setKind('none')}
            />
            {t('appEaRemove')}
          </label>
        </fieldset>
        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            {t('ribbonCancel')}
          </button>
          <button type="submit" className="primary" disabled={kind !== 'none' && !text}>
            {t('ribbonOk')}
          </button>
        </div>
      </form>
    </div>
  )
}
