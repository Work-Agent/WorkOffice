import { useState, type ReactElement } from 'react'
import { useI18n, type StringKey } from '../i18n/locale'
import { useModalKeys } from './modal-keys'
import {
  LINE_WIDTHS,
  SIDES,
  SPACES,
  SWATCHES,
  type BorderSide,
  type BordersShadingValue,
} from '../borders-shading'

/**
 * Word's Borders and Shading dialog, paragraph scope.
 *
 * The paragraph model carries both a side list (`borders`, e.g. "tblr") and the
 * per-side line details (`borderLines`), so colour / width / gap are expressible
 * without engine changes; `../borders-shading.ts` owns that conversion. Line
 * *style* (dashed, double …) is only modelled for page borders, so this dialog
 * keeps the single line Word defaults to.
 */

const SIDE_LABEL: Record<BorderSide, StringKey> = {
  t: 'ribbonBorderTop',
  b: 'ribbonBorderBottom',
  l: 'ribbonBorderLeft',
  r: 'ribbonBorderRight',
}

export function BordersShadingDialog({
  initial,
  onApply,
  onClose,
}: {
  initial: BordersShadingValue
  onApply: (value: BordersShadingValue) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const keys = useModalKeys(onClose)
  const [value, setValue] = useState<BordersShadingValue>(initial)
  const patch = (next: Partial<BordersShadingValue>): void =>
    setValue((current) => ({ ...current, ...next }))

  /** Word's 设置 presets: none / box / custom (the last is whatever the sides already are) */
  const MODES: ReadonlyArray<[string, StringKey]> = [
    ['none', 'ribbonNoBorders'],
    ['box', 'ribbonBorderBox'],
    ['custom', 'ribbonPbCustom'],
  ]
  const mode =
    SIDES.every((side) => value.sides[side])
      ? 'box'
      : SIDES.every((side) => !value.sides[side])
        ? 'none'
        : 'custom'
  const pickMode = (next: string): void =>
    patch({
      sides: {
        t: next !== 'none',
        b: next !== 'none',
        l: next !== 'none',
        r: next !== 'none',
      },
    })

  const submit = (): void => {
    onApply(value)
    onClose()
  }

  /** one preview edge: clicking toggles that side, like Word's diagram */
  const edge = (side: BorderSide, vertical: boolean): ReactElement => (
    <button
      type="button"
      className={`bs-edge ${side}`}
      aria-pressed={value.sides[side]}
      aria-label={t(SIDE_LABEL[side])}
      data-tip={t(SIDE_LABEL[side])}
      onClick={() => patch({ sides: { ...value.sides, [side]: !value.sides[side] } })}
    >
      <span
        style={
          value.sides[side]
            ? vertical
              ? { borderLeft: `2px solid #${value.color}` }
              : { borderTop: `2px solid #${value.color}` }
            : undefined
        }
      />
    </button>
  )

  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <form
        className="modal gs-form bs-dialog"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <h2>{t('ribbonBordersShading')}</h2>
        <div className="bs-columns">
          <div className="bs-col">
            <fieldset className="bs-group">
              <legend>{t('ribbonPbSetting')}</legend>
              {MODES.map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={mode === key ? 'active' : ''}
                  onClick={() => pickMode(key)}
                >
                  {t(label)}
                </button>
              ))}
            </fieldset>

            <fieldset className="bs-group">
              <legend>{t('ribbonGroupBorders')}</legend>
              <label className="fld">
                {t('ribbonBorderColor')}
                <span className="bs-color-row">
                  <input
                    type="color"
                    value={`#${value.color}`}
                    aria-label={t('ribbonBorderColor')}
                    onChange={(e) => patch({ color: e.target.value.slice(1).toUpperCase() })}
                  />
                  <input
                    type="text"
                    className="bs-hex"
                    value={value.color}
                    aria-label={t('ribbonBorderColor')}
                    onChange={(e) =>
                      patch({ color: e.target.value.replace(/[^0-9a-fA-F]/g, '').slice(0, 6).toUpperCase() })
                    }
                  />
                </span>
              </label>
              <label className="fld">
                {t('ribbonBorderWidth')}
                <select
                  value={String(value.szPt)}
                  onChange={(e) => patch({ szPt: Number(e.target.value) })}
                >
                  {(LINE_WIDTHS.includes(value.szPt) ? LINE_WIDTHS : [...LINE_WIDTHS, value.szPt])
                    .sort((a, b) => a - b)
                    .map((width) => (
                      <option key={width} value={String(width)}>{`${width} pt`}</option>
                    ))}
                </select>
              </label>
              <label className="fld">
                {t('ribbonTcBalloonMargin')}
                <select
                  value={String(value.spacePt)}
                  onChange={(e) => patch({ spacePt: Number(e.target.value) })}
                >
                  {(SPACES.includes(value.spacePt) ? SPACES : [...SPACES, value.spacePt])
                    .sort((a, b) => a - b)
                    .map((space) => (
                      <option key={space} value={String(space)}>{`${space} pt`}</option>
                    ))}
                </select>
              </label>
            </fieldset>

            <fieldset className="bs-group">
              <legend>{t('ribbonParagraphShading')}</legend>
              <div className="bs-swatches">
                <button
                  type="button"
                  className={`bs-swatch none${value.shading === null ? ' active' : ''}`}
                  aria-label={t('ribbonNoColor')}
                  data-tip={t('ribbonNoColor')}
                  onClick={() => patch({ shading: null })}
                />
                {SWATCHES.map((hex) => (
                  <button
                    key={hex}
                    type="button"
                    className={`bs-swatch${value.shading === hex ? ' active' : ''}`}
                    style={{ background: `#${hex}` }}
                    aria-label={`#${hex}`}
                    data-tip={`#${hex}`}
                    onClick={() => patch({ shading: hex })}
                  />
                ))}
              </div>
              <label className="fld">
                {t('ribbonPbColor')}
                <span className="bs-color-row">
                  <input
                    type="color"
                    value={`#${value.shading ?? 'FFFFFF'}`}
                    aria-label={t('ribbonPbColor')}
                    onChange={(e) => patch({ shading: e.target.value.slice(1).toUpperCase() })}
                  />
                  <button
                    type="button"
                    className={`bs-auto${value.shading === null ? ' active' : ''}`}
                    onClick={() => patch({ shading: null })}
                  >
                    {t('ribbonNoColor')}
                  </button>
                </span>
              </label>
            </fieldset>
          </div>

          <fieldset className="bs-col bs-preview-col">
            <legend>{t('ribbonPbPreview')}</legend>
            <p className="modal-desc">{t('ribbonBsPreviewHint')}</p>
            <div className="bs-preview">
              <span />
              {edge('t', false)}
              <span />
              {edge('l', true)}
              <div
                className="bs-preview-page"
                style={value.shading ? { background: `#${value.shading}` } : undefined}
              >
                {t('ribbonBsPreviewText')}
              </div>
              {edge('r', true)}
              <span />
              {edge('b', false)}
              <span />
            </div>
          </fieldset>
        </div>
        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            {t('appCancel')}
          </button>
          <button type="submit" className="btn-primary">
            {t('appOk')}
          </button>
        </div>
      </form>
    </div>
  )
}
