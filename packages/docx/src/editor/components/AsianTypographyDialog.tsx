/** 中文版式 ▸ 排版选项（文档级，word/settings.xml）：标点压缩 / 严格禁则 / 自定义禁则表。 */
import { useState } from 'react'
import { useI18n } from '../i18n/locale'
import {
  DEFAULT_ASIAN_TYPOGRAPHY,
  type AsianTypography,
} from '../asian-typography'
import { useModalKeys } from './modal-keys'

export function AsianTypographyDialog({
  initial,
  onApply,
  onClose,
}: {
  initial: AsianTypography | null
  onApply: (value: AsianTypography) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const keys = useModalKeys(onClose)
  const [value, setValue] = useState<AsianTypography>(initial ?? DEFAULT_ASIAN_TYPOGRAPHY)
  const patch = (next: Partial<AsianTypography>): void =>
    setValue((current) => ({ ...current, ...next }))

  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <form
        className="modal gs-form asian-typo-dialog"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          e.stopPropagation()
          onApply(value)
          onClose()
        }}
      >
        <h2>{t('appAsianTitle')}</h2>

        <fieldset className="txe-group">
          <legend>{t('appAsianCompressPunct')}</legend>
          <label className="tco-check">
            <input
              type="checkbox"
              name="compress-punct"
              checked={value.compressPunctuation}
              onChange={(e) => patch({ compressPunctuation: e.target.checked })}
            />
            {t('appAsianCompressPunct')}
          </label>
          <label className="tco-check">
            <input
              type="checkbox"
              name="compress-kana"
              checked={value.compressKana}
              disabled={!value.compressPunctuation}
              onChange={(e) => patch({ compressKana: e.target.checked })}
            />
            {t('appAsianCompressKana')}
          </label>
        </fieldset>

        <fieldset className="txe-group">
          <legend>{t('appAsianStrictKinsoku')}</legend>
          <label className="tco-check">
            <input
              type="checkbox"
              name="strict-kinsoku"
              checked={value.strictKinsoku}
              onChange={(e) => patch({ strictKinsoku: e.target.checked })}
            />
            {t('appAsianStrictKinsoku')}
          </label>
        </fieldset>

        <fieldset className="txe-group">
          <legend>{t('appAsianCustomKinsoku')}</legend>
          <label className="tco-check">
            <input
              type="checkbox"
              name="custom-kinsoku"
              checked={value.customKinsoku}
              onChange={(e) => patch({ customKinsoku: e.target.checked })}
            />
            {t('appAsianCustomKinsoku')}
          </label>
          {value.customKinsoku && (
            <>
              <label className="txe-field">
                {t('appAsianBefore')}
                <input
                  type="text"
                  name="kinsoku-before"
                  value={value.before}
                  spellCheck={false}
                  onChange={(e) => patch({ before: e.target.value })}
                />
              </label>
              <label className="txe-field">
                {t('appAsianAfter')}
                <input
                  type="text"
                  name="kinsoku-after"
                  value={value.after}
                  spellCheck={false}
                  onChange={(e) => patch({ after: e.target.value })}
                />
              </label>
              <label className="txe-field">
                {t('appAsianLang')}
                <input
                  type="text"
                  name="kinsoku-lang"
                  value={value.lang}
                  spellCheck={false}
                  onChange={(e) => patch({ lang: e.target.value })}
                />
              </label>
            </>
          )}
        </fieldset>

        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            {t('ribbonCancel')}
          </button>
          <button type="submit" className="primary">
            {t('ribbonOk')}
          </button>
        </div>
      </form>
    </div>
  )
}
