import { useEffect, useState } from 'react'
import type { StringKey } from '../i18n/locale'
import { useI18n } from '../i18n/locale'
import { originalPictureSizeOf } from '../editor/picture-bytes'
import type { PictureGeometry, PicturePreset } from '../editor/picture-props'
import { pxToTwips, twipsToPx } from '../units'
import { FormDialog } from './FormDialog'
import { LengthInput } from './LengthInput'

const asTitle = (label: string) => label.replace(/(?:\u2026|\.{3})$/, '')

const PICTURE_TWIPS_MIN = 14
const PICTURE_TWIPS_MAX = 31680
const OFFSET_TWIPS_MAX = 31680

const SCALE_MIN = 1
const SCALE_MAX = 10000
const PRESET_H: Array<{ value: PicturePreset['h']; label: StringKey }> = [
  { value: 'left', label: 'appAlignLeft' },
  { value: 'center', label: 'appAlignCenter' },
  { value: 'right', label: 'appAlignRight' },
]
const PRESET_V: Array<{ value: PicturePreset['v']; label: StringKey }> = [
  { value: 'top', label: 'ribbonMarginTop' },
  { value: 'center', label: 'ribbonPgCentered' },
  { value: 'bottom', label: 'ribbonMarginBottom' },
]

/** a size as a percentage of what it is scaled from, the way the field shows it */
const percentOf = (px: number, base: number) => String(Math.round((px / base) * 1000) / 10)

/** Word's Size and Position…: the selected picture's size, scale, turn and place */
export function SizePositionDialog({
  current,
  onApply,
  onClose,
}: {
  current: PictureGeometry
  onApply: (next: PictureGeometry) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const [size, setSize] = useState({ w: current.widthPx, h: current.heightPx })
  const [lock, setLock] = useState(true)
  const [rotation, setRotation] = useState(String(current.rotDeg))
  const [offset, setOffset] = useState(current.offsetPx)
  const [original, setOriginal] = useState<{ w: number; h: number } | null>(null)
  const [fromOriginal, setFromOriginal] = useState(true)
  // a percentage being typed stays as typed until it is a number the picture can take
  const [typed, setTyped] = useState<{ side: 'w' | 'h'; text: string } | null>(null)
  const opened = current.preset
  const [preset, setPreset] = useState<PicturePreset | null>(opened)
  const { w: shownW, h: shownH } = current.shownShare
  useEffect(() => {
    let live = true
    if (current.dataUrl)
      originalPictureSizeOf(current.dataUrl).then(
        (natural) => {
          if (live && natural.width > 0 && natural.height > 0)
            setOriginal({ w: natural.width * shownW, h: natural.height * shownH })
        },
        () => {},
      )
    return () => {
      live = false
    }
  }, [current.dataUrl, shownW, shownH])
  const turn = Number(rotation)
  const valid = rotation.trim() !== '' && Number.isFinite(turn) && turn >= -3600 && turn <= 3600
  // Word scales from the picture's own size, or from the size it had when the dialog opened
  const base = fromOriginal && original ? original : { w: current.widthPx, h: current.heightPx }
  const setSide = (side: 'w' | 'h', px: number) =>
    // locked: the other side follows at the ratio the picture has now
    setSize((was) =>
      side === 'w'
        ? { w: px, h: lock ? (px * was.h) / was.w : was.h }
        : { w: lock ? (px * was.w) / was.h : was.w, h: px },
    )
  const resize = (side: 'w' | 'h', twips: number | null) => {
    if (!twips) return
    setTyped(null)
    setSide(side, twipsToPx(twips))
  }
  const scale = (side: 'w' | 'h', text: string) => {
    setTyped({ side, text })
    const pct = Number(text)
    if (text.trim() === '' || !Number.isFinite(pct) || pct < SCALE_MIN || pct > SCALE_MAX) return
    const px = (base[side] * pct) / 100
    if (pxToTwips(px) >= PICTURE_TWIPS_MIN && pxToTwips(px) <= PICTURE_TWIPS_MAX) setSide(side, px)
  }
  const scaleField = (side: 'w' | 'h', label: string) => (
    <>
      <span>{label}</span>
      <span className="size-scale-field">
        <input
          name={side === 'w' ? 'scaleWidth' : 'scaleHeight'}
          inputMode="decimal"
          aria-label={`${t('ribbonSizeScale')}: ${label}`}
          value={typed?.side === side ? typed.text : percentOf(size[side], base[side])}
          onChange={(e) => scale(side, e.target.value)}
          onBlur={() => setTyped(null)}
        />
        %
      </span>
    </>
  )
  return (
    <FormDialog
      title={asTitle(t('appSizeAndPosition'))}
      name="size-position-dialog"
      okDisabled={!valid}
      onClose={onClose}
      onSubmit={() => {
        onClose()
        const moved = preset && (preset.h !== opened?.h || preset.v !== opened?.v)
        onApply({
          ...current,
          widthPx: size.w,
          heightPx: size.h,
          rotDeg: turn,
          offsetPx: preset ? null : offset,
          preset: moved ? preset : null,
        })
      }}
    >
      <fieldset>
        <legend>{t('ribbonGroupSize')}</legend>
        <div className="tco-grid">
          <span>{t('ribbonPicHeight')}</span>
          <LengthInput
            value={pxToTwips(size.h)}
            min={PICTURE_TWIPS_MIN}
            max={PICTURE_TWIPS_MAX}
            ariaLabel={t('ribbonPicHeight')}
            live
            onCommit={(twips) => resize('h', twips)}
          />
          <span>{t('ribbonPicWidth')}</span>
          <LengthInput
            value={pxToTwips(size.w)}
            min={PICTURE_TWIPS_MIN}
            max={PICTURE_TWIPS_MAX}
            ariaLabel={t('ribbonPicWidth')}
            live
            onCommit={(twips) => resize('w', twips)}
          />
          <span>{t('ribbonArrangeRotate')}</span>
          <input
            name="rotation"
            disabled={!current.canRotate}
            inputMode="numeric"
            aria-label={t('ribbonArrangeRotate')}
            value={rotation}
            onChange={(e) => setRotation(e.target.value)}
          />
        </div>
      </fieldset>
      <fieldset>
        <legend>{t('ribbonSizeScale')}</legend>
        <div className="tco-grid">
          {scaleField('h', t('ribbonPicHeight'))}
          {scaleField('w', t('ribbonPicWidth'))}
        </div>
        <label className="tco-check">
          <input
            type="checkbox"
            name="lock"
            checked={lock}
            onChange={(e) => setLock(e.target.checked)}
          />
          {t('ribbonLockAspectRatio')}
        </label>
        <label className="tco-check">
          <input
            type="checkbox"
            name="fromOriginal"
            disabled={!original}
            checked={fromOriginal && !!original}
            onChange={(e) => {
              setTyped(null)
              setFromOriginal(e.target.checked)
            }}
          />
          {t('ribbonSizeScaleFromOriginal')}
        </label>
      </fieldset>
      {(offset || current.canPreset) && (
        <fieldset>
          <legend>{t('ribbonPosition')}</legend>
          {current.canPreset && (
            <>
              <label className="tco-check">
                <input
                  type="radio"
                  name="place"
                  value="preset"
                  checked={!!preset}
                  onChange={() => setPreset(opened ?? { h: 'left', v: 'top' })}
                />
                {t('ribbonSizePosAlignment')}
              </label>
              <div className="tco-grid">
                <span>{t('ribbonWatermarkHorizontal')}</span>
                <select
                  name="presetH"
                  disabled={!preset}
                  aria-label={t('ribbonWatermarkHorizontal')}
                  value={preset?.h ?? 'left'}
                  onChange={(e) =>
                    setPreset((was) => was && { ...was, h: e.target.value as PicturePreset['h'] })
                  }
                >
                  {PRESET_H.map((o) => (
                    <option key={o.value} value={o.value}>
                      {t(o.label)}
                    </option>
                  ))}
                </select>
                <span>{t('ribbonDocVertical')}</span>
                <select
                  name="presetV"
                  disabled={!preset}
                  aria-label={t('ribbonDocVertical')}
                  value={preset?.v ?? 'top'}
                  onChange={(e) =>
                    setPreset((was) => was && { ...was, v: e.target.value as PicturePreset['v'] })
                  }
                >
                  {PRESET_V.map((o) => (
                    <option key={o.value} value={o.value}>
                      {t(o.label)}
                    </option>
                  ))}
                </select>
              </div>
              <label className="tco-check">
                <input
                  type="radio"
                  name="place"
                  value="offset"
                  // a picture at a preset place has no other place to go back to
                  disabled={!!opened && !offset}
                  checked={!preset}
                  onChange={() => setPreset(null)}
                />
                {t(offset || current.floating ? 'ribbonSizePosAbsolute' : 'appWrapInline')}
              </label>
            </>
          )}
          {offset && (
            <div className="tco-grid">
              <span>{t('ribbonWatermarkHorizontal')}</span>
              <LengthInput
                value={pxToTwips(offset.x)}
                min={-OFFSET_TWIPS_MAX}
                max={OFFSET_TWIPS_MAX}
                ariaLabel={t('ribbonWatermarkHorizontal')}
                live
                disabled={!!preset}
                onCommit={(twips) =>
                  twips !== null && setOffset((was) => was && { ...was, x: twipsToPx(twips) })
                }
              />
              <span>{t('ribbonDocVertical')}</span>
              <LengthInput
                value={pxToTwips(offset.y)}
                min={-OFFSET_TWIPS_MAX}
                max={OFFSET_TWIPS_MAX}
                ariaLabel={t('ribbonDocVertical')}
                live
                disabled={!!preset}
                onCommit={(twips) =>
                  twips !== null && setOffset((was) => was && { ...was, y: twipsToPx(twips) })
                }
              />
            </div>
          )}
        </fieldset>
      )}
    </FormDialog>
  )
}
