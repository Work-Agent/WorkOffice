import { useState } from 'react'
import { useI18n } from '../i18n/locale'
import { DEFAULT_HYPHENATION, type Hyphenation } from '../hyphenation'
import { useModalKeys } from './modal-keys'

/**
 * Word's 断字 ▸ 断字选项: 自动断字 / 连续断字次数上限 / 断字区 / 断开大写单词.
 * 值写进 word/settings.xml（见 `hyphenation.ts`），屏幕上用 CSS 近似。
 */
export function HyphenationDialog({
  initial,
  onApply,
  onClose,
}: {
  initial: Hyphenation | null
  onApply: (value: Hyphenation) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const keys = useModalKeys(onClose)
  const [value, setValue] = useState<Hyphenation>(initial ?? DEFAULT_HYPHENATION)
  const patch = (next: Partial<Hyphenation>): void =>
    setValue((current) => ({ ...current, ...next }))
  const zonePt = value.zoneTwips / 20
  const valid =
    Number.isFinite(zonePt) &&
    zonePt >= 0 &&
    zonePt <= 1584 &&
    Number.isInteger(value.limit) &&
    value.limit >= 0 &&
    value.limit <= 99

  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <form
        className="modal gs-form hyph-dialog"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          e.stopPropagation()
          if (!valid) return
          onApply(value)
          onClose()
        }}
      >
        <h2>{t('ribbonHyphenation')}</h2>
        <label className="tco-check">
          <input
            type="checkbox"
            name="autoHyphenation"
            checked={value.auto}
            onChange={(e) => patch({ auto: e.target.checked })}
          />
          {t('ribbonHyphAuto')}
        </label>
        <label className="hyph-field">
          {t('ribbonHyphLimit')}
          <input
            type="number"
            name="limit"
            min={0}
            max={99}
            step={1}
            value={Number.isNaN(value.limit) ? '' : value.limit}
            onChange={(e) => patch({ limit: e.target.valueAsNumber })}
          />
          <span className="hyph-hint">{value.limit === 0 ? t('ribbonHyphNoLimit') : ''}</span>
        </label>
        <label className="hyph-field">
          {t('ribbonHyphZone')}
          <span className="hyph-zone">
            <input
              type="number"
              name="zone"
              min={0}
              max={1584 / 20}
              step={0.05}
              value={Number.isNaN(zonePt) ? '' : Math.round(zonePt * 100) / 100}
              onChange={(e) => patch({ zoneTwips: Math.round(e.target.valueAsNumber * 20) })}
            />
            <span>{t('appUnitPtAbbr')}</span>
          </span>
        </label>
        <label className="tco-check">
          <input
            type="checkbox"
            name="caps"
            checked={value.caps}
            onChange={(e) => patch({ caps: e.target.checked })}
          />
          {t('ribbonHyphCaps')}
        </label>
        <p className="hyph-hint">{t('ribbonHyphZoneUnused')}</p>
        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            {t('appCancel')}
          </button>
          <button type="submit" className="primary" disabled={!valid}>
            {t('appOk')}
          </button>
        </div>
      </form>
    </div>
  )
}
