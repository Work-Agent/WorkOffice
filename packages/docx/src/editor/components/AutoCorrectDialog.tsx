/** Word's Tools ▸ AutoCorrect Options…: one switch per replace-as-you-type rule; applies immediately. */
import { useState } from 'react'
import {
  AUTOCORRECT_RULES,
  addCustomReplacement,
  autocorrectPrefs,
  customReplacements,
  removeCustomReplacement,
  resetAutocorrectPrefs,
  setAutocorrectPref,
  type AutocorrectRule,
} from '../autocorrect-pref'
import { defaultPasteMode, setDefaultPasteMode, type PasteMode } from '../editor/paste-options'
import { useI18n, type StringKey } from '../i18n/locale'
import { useModalKeys } from './modal-keys'

const PASTE_MODES: Array<[PasteMode, StringKey]> = [
  ['source', 'appPasteKeepSource'],
  ['merge', 'appPasteMergeFormat'],
  ['text', 'appPasteTextOnly'],
]

const LABELS: Record<AutocorrectRule, StringKey> = {
  smartQuotes: 'appAcSmartQuotes',
  dashes: 'appAcDashes',
  autoLists: 'appAcAutoLists',
  symbols: 'appAcSymbols',
  ordinals: 'appAcOrdinals',
  capitalize: 'appAcCapitalize',
  dateStyle: 'appAcDateStyle',
  defineStyles: 'appAcDefineStyles',
}

export function AutoCorrectDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n()
  const modalKeys = useModalKeys(onClose)
  const [prefs, setPrefs] = useState(autocorrectPrefs)
  const [pasteMode, setPasteMode] = useState(defaultPasteMode)
  const [replacements, setReplacements] = useState(customReplacements)
  const [newFrom, setNewFrom] = useState('')
  const [newTo, setNewTo] = useState('')

  const toggle = (rule: AutocorrectRule, on: boolean) => {
    setAutocorrectPref(rule, on)
    setPrefs(autocorrectPrefs())
  }
  const pickPasteMode = (mode: PasteMode) => {
    setDefaultPasteMode(mode)
    setPasteMode(mode)
  }
  const restore = () => {
    resetAutocorrectPrefs()
    setPrefs(autocorrectPrefs())
    pickPasteMode('source')
  }

  return (
    <div
      className="modal-backdrop"
      ref={modalKeys.ref}
      onKeyDown={modalKeys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="modal protect-dialog" role="dialog" aria-label={t('appAcTitle')}>
        <h2>{t('appAcTitle')}</h2>
        <p className="modal-desc">{t('appAcIntro')}</p>
        {AUTOCORRECT_RULES.map((rule) => (
          <label key={rule} className="protect-check">
            <input
              type="checkbox"
              checked={prefs[rule]}
              onChange={(e) => toggle(rule, e.target.checked)}
            />
            <span className="ctl" aria-hidden="true" />
            {t(LABELS[rule])}
          </label>
        ))}
        <p className="fld-hint">{t('appAcUndoHint')}</p>
        <h3 className="protect-section-title">{t('appAcReplaceText')}</h3>
        <div className="ac-replace-list">
          {replacements.length === 0 ? (
            <p className="fld-hint">{t('appAcAutoCompleteHint')}</p>
          ) : (
            replacements.map((r) => (
              <div key={r.from} className="ac-replace-row">
                <span className="ac-replace-from">{r.from}</span>
                <span className="ac-replace-to">{r.to}</span>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => setReplacements(removeCustomReplacement(r.from))}
                >
                  {t('ribbonGroupDelete')}
                </button>
              </div>
            ))
          )}
        </div>
        <form
          className="ac-replace-add"
          onSubmit={(e) => {
            e.preventDefault()
            setReplacements(addCustomReplacement(newFrom, newTo))
            setNewFrom('')
            setNewTo('')
          }}
        >
          <label>
            {t('appAcReplaceLabel')}
            <input value={newFrom} onChange={(e) => setNewFrom(e.target.value)} />
          </label>
          <label>
            {t('appAcWithLabel')}
            <input value={newTo} onChange={(e) => setNewTo(e.target.value)} />
          </label>
          <button type="submit" className="btn-primary" disabled={!newFrom.trim() || !newTo.trim()}>
            {t('ribbonAdd')}
          </button>
        </form>
        <h3 className="protect-section-title">{t('appAcPasteHeading')}</h3>
        <p className="modal-desc">{t('appAcPasteFromOther')}</p>
        {PASTE_MODES.map(([mode, key]) => (
          <label key={mode} className="protect-check">
            <input
              type="radio"
              name="default-paste-mode"
              checked={pasteMode === mode}
              onChange={() => pickPasteMode(mode)}
            />
            <span className="ctl" aria-hidden="true" />
            {t(key)}
          </label>
        ))}
        <div className="modal-actions">
          <button onClick={restore}>{t('appAcRestore')}</button>
          <button className="btn-primary" onClick={onClose}>
            {t('appClose')}
          </button>
        </div>
      </div>
    </div>
  )
}
