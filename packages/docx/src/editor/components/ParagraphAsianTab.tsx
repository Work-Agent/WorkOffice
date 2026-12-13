import { Dropdown } from '@genoffice/ui'
import { useI18n, type StringKey } from '../i18n/locale'
import type { AsianTypographyState, TextAlignment } from './paragraph-asian-typography'

const TEXT_ALIGNMENTS: Array<{ value: TextAlignment; nameKey: StringKey }> = [
  { value: 'top', nameKey: 'ribbonMarginTop' },
  { value: 'center', nameKey: 'appScAlignCenter' },
  { value: 'baseline', nameKey: 'appParaAsianAlignBaseline' },
  { value: 'bottom', nameKey: 'ribbonMarginBottom' },
  { value: 'auto', nameKey: 'ribbonAuto' },
]

/** Word's Format > Paragraph > Asian Typography */
export function ParagraphAsianTab({
  state,
  onChange,
}: {
  state: AsianTypographyState
  onChange: (next: AsianTypographyState) => void
}) {
  const { t } = useI18n()
  const live = (key: Exclude<keyof AsianTypographyState, 'textAlignment'>, label: StringKey) => (
    <label className="font-check">
      <input
        type="checkbox"
        checked={state[key]}
        onChange={(e) => onChange({ ...state, [key]: e.target.checked })}
      />
      {t(label)}
    </label>
  )
  return (
    <>
      <h3 className="para-section-title">{t('appParaAsianLineBreak')}</h3>
      <div className="para-checks para-asian">
        {live('kinsoku', 'appParaAsianKinsoku')}
        {/* as in Word, w:wordWrap off lets hangul words split; Latin words stay whole */}
        {live('latinWrap', 'appParaAsianWordWrap')}
        {live('hangingPunct', 'appParaAsianHangPunct')}
      </div>
      <h3 className="para-section-title">{t('appParaAsianCharSpacing')}</h3>
      <div className="para-checks para-asian">
        {live('topLinePunct', 'appParaAsianTopLinePunct')}
        {live('autoSpaceLatin', 'appParaAsianAutoSpaceLatin')}
        {live('autoSpaceDigits', 'appParaAsianAutoSpaceDigits')}
      </div>
      <div className="font-dialog-row">
        <label>
          {t('appParaAsianTextAlign')}
          <Dropdown
            value={state.textAlignment}
            ariaLabel={t('appParaAsianTextAlign')}
            options={TEXT_ALIGNMENTS.map((a) => ({ value: a.value, label: t(a.nameKey) }))}
            onPick={(value) => onChange({ ...state, textAlignment: value })}
          />
        </label>
      </div>
    </>
  )
}
