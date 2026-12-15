import { useState } from 'react'
import { useI18n, type StringKey } from '../i18n/locale'
import { SWATCHES } from '../borders-shading'
import {
  LEGACY_TEXT_EFFECTS,
  REFLECTION_PRESETS,
  reflectionDecl,
  sameReflection,
  type TextEffectsValue,
} from '../editor/text-effects'
import { useModalKeys } from './modal-keys'

/**
 * Word's 文字效果 dialog (开始 ▸ 字体组 ▸ 文字效果 ▸ 轮廓/发光/…).
 *
 * The editor already models and saves `w14:textOutline`, `w14:glow` and the
 * legacy `w:outline/w:emboss/w:imprint/w:shadow` on the docTextStyle mark
 * (`editor/text-effects.ts` renders them, `convert.ts` round-trips them), so
 * this dialog only collects values and hands back a mark patch.
 */

const EFFECT_LABEL: Record<string, StringKey> = {
  none: 'ribbonNone',
  outline: 'ribbonTfxOutline',
  shadow: 'ribbonPbShadow',
  emboss: 'ribbonTfxEmboss',
  imprint: 'ribbonTfxImprint',
  glow: 'ribbonTfxGlow',
  reflection: 'ribbonTfxReflection',
}

const REFLECT_LABEL: Record<string, StringKey> = {
  tight: 'ribbonTfxReflectTight',
  half: 'ribbonTfxReflectHalf',
  full: 'ribbonTfxReflectFull',
}

const ALPHAS = [1, 0.75, 0.5, 0.25]
const OUTLINE_WIDTHS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6]
const GLOW_RADII = [1, 2, 3, 4, 6, 8, 12, 18, 24]

export function TextEffectsDialog({
  initial,
  onApply,
  onClose,
}: {
  initial: TextEffectsValue
  onApply: (value: TextEffectsValue) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const keys = useModalKeys(onClose)
  const [value, setValue] = useState<TextEffectsValue>(initial)
  const patch = (next: Partial<TextEffectsValue>): void =>
    setValue((current) => ({ ...current, ...next }))

  const swatches = (current: string, pick: (hex: string) => void) => (
    <span className="txe-swatches">
      {SWATCHES.map((hex) => (
        <button
          key={hex}
          type="button"
          className={`txe-swatch${current === hex ? ' active' : ''}`}
          aria-label={`#${hex}`}
          data-hex={hex}
          style={{ background: `#${hex}` }}
          onClick={() => pick(hex)}
        />
      ))}
    </span>
  )

  const alphaRow = (valueNow: number, pick: (alpha: number) => void, id: string) => (
    <span className="txe-alphas">
      {ALPHAS.map((alpha) => (
        <button
          key={alpha}
          type="button"
          className={`txe-alpha${valueNow === alpha ? ' active' : ''}`}
          data-alpha={id}
          data-value={alpha}
          onClick={() => pick(alpha)}
        >
          {Math.round(alpha * 100)}%
        </button>
      ))}
    </span>
  )

  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <form
        className="modal gs-form txe-dialog"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          e.stopPropagation()
          onApply(value)
          onClose()
        }}
      >
        <h2>{t('ribbonTextEffects')}</h2>
        <p className="txe-preview" aria-hidden="true">
          <span
            style={{
              color: value.outline.on && value.effect === 'none' ? 'transparent' : undefined,
              WebkitTextStroke: value.outline.on
                ? `${value.outline.widthPt}pt #${value.outline.color}`
                : undefined,
              textShadow: value.glow.on
                ? `0 0 ${value.glow.radiusPt / 2}pt #${value.glow.color}, 0 0 ${value.glow.radiusPt}pt #${value.glow.color}`
                : undefined,
              WebkitBoxReflect: value.reflection.on
                ? reflectionDecl({
                    startAlpha: value.reflection.startAlpha,
                    endPos: value.reflection.endPos,
                    blurPt: value.reflection.blurPt,
                    distPt: value.reflection.distPt,
                  }).replace(/^-webkit-box-reflect:/, '')
                : undefined,
              opacity: 1,
            }}
          >
            AaBbCc 文字效果
          </span>
        </p>

        <fieldset className="txe-group">
          <legend>{t('ribbonTfxOutline')}</legend>
          <label className="tco-check">
            <input
              type="checkbox"
              name="outline-on"
              checked={value.outline.on}
              onChange={(e) => patch({ outline: { ...value.outline, on: e.target.checked } })}
            />
            {t('ribbonTfxOutline')}
          </label>
          <div className="txe-field">
            <span>{t('ribbonPbColor')}</span>
            {swatches(value.outline.color, (hex) =>
              patch({ outline: { ...value.outline, color: hex } }),
            )}
          </div>
          <label className="txe-field">
            {t('ribbonPbWidth')}
            <select
              name="outline-width"
              value={String(value.outline.widthPt)}
              onChange={(e) =>
                patch({ outline: { ...value.outline, widthPt: Number(e.target.value) } })
              }
            >
              {OUTLINE_WIDTHS.map((w) => (
                <option key={w} value={String(w)}>
                  {t('ribbonPtValue', { n: w })}
                </option>
              ))}
            </select>
          </label>
          <div className="txe-field">
            <span>{t('ribbonWatermarkTransparency')}</span>
            {alphaRow(value.outline.alpha, (alpha) =>
              patch({ outline: { ...value.outline, alpha } }),
              'outline-alpha',
            )}
          </div>
        </fieldset>

        <fieldset className="txe-group">
          <legend>{t('ribbonTfxGlow')}</legend>
          <label className="tco-check">
            <input
              type="checkbox"
              name="glow-on"
              checked={value.glow.on}
              onChange={(e) => patch({ glow: { ...value.glow, on: e.target.checked } })}
            />
            {t('ribbonTfxGlow')}
          </label>
          <div className="txe-field">
            <span>{t('ribbonPbColor')}</span>
            {swatches(value.glow.color, (hex) => patch({ glow: { ...value.glow, color: hex } }))}
          </div>
          <label className="txe-field">
            {t('ribbonPbWidth')}
            <select
              name="glow-radius"
              value={String(value.glow.radiusPt)}
              onChange={(e) => patch({ glow: { ...value.glow, radiusPt: Number(e.target.value) } })}
            >
              {GLOW_RADII.map((r) => (
                <option key={r} value={String(r)}>
                  {t('ribbonPtValue', { n: r })}
                </option>
              ))}
            </select>
          </label>
          <div className="txe-field">
            <span>{t('ribbonWatermarkTransparency')}</span>
            {alphaRow(value.glow.alpha, (alpha) => patch({ glow: { ...value.glow, alpha } }), 'glow-alpha')}
          </div>
        </fieldset>

        <fieldset className="txe-group">
          <legend>{t('ribbonTfxReflection')}</legend>
          <div className="txe-effects">
            <label className="tco-check">
              <input
                type="radio"
                name="reflection"
                value="none"
                checked={!value.reflection.on}
                onChange={() => patch({ reflection: { ...value.reflection, on: false } })}
              />
              {t('ribbonNone')}
            </label>
            {REFLECTION_PRESETS.map((preset) => (
              <label key={preset.id} className="tco-check">
                <input
                  type="radio"
                  name="reflection"
                  value={preset.id}
                  checked={
                    value.reflection.on && sameReflection(value.reflection, preset.reflection)
                  }
                  onChange={() =>
                    patch({ reflection: { on: true, ...preset.reflection } })
                  }
                />
                {t(REFLECT_LABEL[preset.id])}
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className="txe-group">
          <legend>{t('ribbonPbShadow')}</legend>
          <div className="txe-effects">
            {LEGACY_TEXT_EFFECTS.map((effect) => (
              <label key={effect} className="tco-check">
                <input
                  type="radio"
                  name="legacy-effect"
                  value={effect}
                  checked={value.effect === effect}
                  onChange={() => patch({ effect })}
                />
                {t(EFFECT_LABEL[effect])}
              </label>
            ))}
          </div>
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
