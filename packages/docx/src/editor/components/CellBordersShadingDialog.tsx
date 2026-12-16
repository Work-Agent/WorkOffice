import { useState } from 'react'
import { useI18n, type StringKey } from '../i18n/locale'
import { LINE_WIDTHS, SWATCHES } from '../borders-shading'
import {
  CELL_BORDER_STYLES,
  CELL_SIDES,
  type CellBordersScope,
  type CellBordersShadingValue,
  type CellSide,
} from '../cell-borders-shading'
import { useModalKeys } from './modal-keys'

/**
 * Word's Borders and Shading dialog with 「应用于: 单元格」: per-side lines with
 * style / weight / colour plus a shading fill, applied to the selected cells
 * (or the whole table when only a caret sits in it).
 *
 * The paragraph scope lives in `BordersShadingDialog.tsx`; the ribbon's table
 * design tab already has the pen controls, so this dialog adds the per-side
 * checkboxes and a preview that the gallery cannot express.
 */

const SIDE_LABEL: Record<CellSide, StringKey> = {
  top: 'ribbonBorderTop',
  bottom: 'ribbonBorderBottom',
  left: 'ribbonBorderLeft',
  right: 'ribbonBorderRight',
}

const STYLE_GLYPH: Record<CellBordersShadingValue['style'], string> = {
  single: '─────────',
  dashed: '╌╌╌╌╌╌╌╌╌',
  double: '═════════',
}

const MODES: ReadonlyArray<[CellBordersShadingValue['mode'], StringKey]> = [
  ['none', 'ribbonNoBorders'],
  ['box', 'ribbonBorderBox'],
  ['custom', 'ribbonPbCustom'],
]

export function CellBordersShadingDialog({
  initial,
  onApply,
  onClose,
}: {
  initial: CellBordersShadingValue
  onApply: (value: CellBordersShadingValue) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const keys = useModalKeys(onClose)
  const [value, setValue] = useState<CellBordersShadingValue>(initial)
  const patch = (next: Partial<CellBordersShadingValue>): void =>
    setValue((current) => ({ ...current, ...next }))

  const toggleSide = (side: CellSide): void =>
    setValue((current) => ({
      ...current,
      mode: 'custom',
      sides: { ...current.sides, [side]: !current.sides[side] },
    }))

  const pickMode = (mode: CellBordersShadingValue['mode']): void => {
    if (mode === 'custom') {
      patch({ mode })
      return
    }
    const on = mode === 'box'
    patch({ mode, sides: { top: on, bottom: on, left: on, right: on } })
  }

  const drawn = (side: CellSide): boolean =>
    value.mode === 'box' || (value.mode === 'custom' && value.sides[side])

  const previewLine = (side: CellSide) =>
    drawn(side)
      ? `${Math.max(1, value.szPt * 1.5)}px ${
          value.style === 'single' ? 'solid' : value.style === 'dashed' ? 'dashed' : 'double'
        } #${value.color}`
      : 'none'

  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <form
        className="modal gs-form cell-bs-dialog"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          e.stopPropagation()
          onApply(value)
          onClose()
        }}
      >
        <h2>{t('ribbonBordersShading')}</h2>
        <div className="cell-bs-body">
          <fieldset className="cell-bs-preview-box">
            <legend>{t('ribbonPbPreview')}</legend>
            <div
              className="cell-bs-preview"
              data-style={value.style}
              style={{
                borderTop: previewLine('top'),
                borderBottom: previewLine('bottom'),
                borderLeft: previewLine('left'),
                borderRight: previewLine('right'),
                background: value.shading ? `#${value.shading}` : 'transparent',
              }}
            >
              {value.scope === 'table' ? t('ribbonTable') : t('ribbonTabCell')}
            </div>
          </fieldset>
          <fieldset className="cell-bs-settings">
            <legend>{t('ribbonPbSetting')}</legend>
            <label className="cell-bs-field">
              {t('ribbonPbApplyTo')}
              <select
                name="bs-scope"
                value={value.scope ?? 'cell'}
                onChange={(e) => patch({ scope: e.target.value as CellBordersScope })}
              >
                <option value="cell">{t('ribbonTabCell')}</option>
                <option value="table">{t('ribbonTable')}</option>
              </select>
            </label>
            <div className="cell-bs-modes">
              {MODES.map(([mode, label]) => (
                <label key={mode} className="tco-check">
                  <input
                    type="radio"
                    name="bs-mode"
                    value={mode}
                    checked={value.mode === mode}
                    onChange={() => pickMode(mode)}
                  />
                  {t(label)}
                </label>
              ))}
            </div>
            <div className="cell-bs-sides">
              {CELL_SIDES.map((side) => (
                <label key={side} className="tco-check">
                  <input
                    type="checkbox"
                    name={`side-${side}`}
                    checked={drawn(side)}
                    onChange={() => toggleSide(side)}
                  />
                  {t(SIDE_LABEL[side])}
                </label>
              ))}
            </div>
            <label className="cell-bs-field">
              {t('ribbonPbStyle')}
              <select
                name="bs-style"
                value={value.style}
                onChange={(e) =>
                  patch({ style: e.target.value as CellBordersShadingValue['style'] })
                }
              >
                {CELL_BORDER_STYLES.map((style) => (
                  <option key={style} value={style}>
                    {STYLE_GLYPH[style]}
                  </option>
                ))}
              </select>
            </label>
            <label className="cell-bs-field">
              {t('ribbonPbWidth')}
              <select
                name="bs-width"
                value={String(value.szPt)}
                onChange={(e) => patch({ szPt: Number(e.target.value) })}
              >
                {LINE_WIDTHS.map((pt) => (
                  <option key={pt} value={String(pt)}>
                    {t('ribbonPtValue', { n: pt })}
                  </option>
                ))}
              </select>
            </label>
            <div className="cell-bs-field">
              <span>{t('ribbonPbColor')}</span>
              <span className="cell-bs-swatches">
                {SWATCHES.map((hex) => (
                  <button
                    key={hex}
                    type="button"
                    className={`cell-bs-swatch${value.color === hex ? ' active' : ''}`}
                    aria-label={`#${hex}`}
                    data-hex={hex}
                    style={{ background: `#${hex}` }}
                    onClick={() => patch({ color: hex })}
                  />
                ))}
              </span>
            </div>
          </fieldset>
          <fieldset className="cell-bs-shading">
            <legend>{t('ribbonGroupShading')}</legend>
            <div className="cell-bs-field">
              <span>{t('ribbonPbColor')}</span>
              <span className="cell-bs-swatches">
                <button
                  type="button"
                  className={`cell-bs-swatch none${value.shading === null ? ' active' : ''}`}
                  aria-label={t('ribbonNoColor')}
                  data-hex="none"
                  onClick={() => patch({ shading: null })}
                />
                {SWATCHES.map((hex) => (
                  <button
                    key={hex}
                    type="button"
                    className={`cell-bs-swatch${value.shading === hex ? ' active' : ''}`}
                    aria-label={`#${hex}`}
                    data-hex={hex}
                    style={{ background: `#${hex}` }}
                    onClick={() => patch({ shading: hex })}
                  />
                ))}
              </span>
            </div>
          </fieldset>
        </div>
        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            {t('appCancel')}
          </button>
          <button type="submit" className="primary">
            {t('appOk')}
          </button>
        </div>
      </form>
    </div>
  )
}
