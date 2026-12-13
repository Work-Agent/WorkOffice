import { useState } from 'react'
import { useI18n } from '../i18n/locale'
import { clampSpacing, type GridPrefs } from '../grid-prefs'
import { useModalDialog } from './modal-dialog'

/** FIT_WIDTH 视口：1280px = 13.33in → 96px/in = 2.54cm/in */
const PX_PER_CM = 96 / 2.54

/**
 * PowerPoint's 网格选项 dialog: grid spacing (as grids per cm, like PowerPoint),
 * plus snapping and the two guide switches. Per-user preferences, no file change.
 */
export function GridSettingsDialog({
  initial,
  guides,
  onApply,
  onGuides,
  onClose,
}: {
  initial: GridPrefs
  /** 绘图参考线是否显示（App 的既有开关） */
  guides: boolean
  onApply: (prefs: GridPrefs) => void
  onGuides: (on: boolean) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const { titleId, dialogProps } = useModalDialog(onClose)
  const [value, setValue] = useState<GridPrefs>(initial)
  const [guideOn, setGuideOn] = useState(guides)
  const perCm = Math.max(1, Math.round(PX_PER_CM / clampSpacing(value.spacingPx)))
  const patch = (next: Partial<GridPrefs>): void => setValue((cur) => ({ ...cur, ...next }))
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal grid-settings" {...dialogProps} onClick={(e) => e.stopPropagation()}>
        <h2 id={titleId}>{t('appGridDlgTitle')}</h2>
        <label className="grid-field">
          {t('appGridDlgSpacing')}
          <span className="grid-spacing">
            <input
              type="number"
              name="gridPerCm"
              min={1}
              max={40}
              step={1}
              value={perCm}
              onChange={(e) => {
                const n = Math.max(1, Math.min(40, Math.round(e.target.valueAsNumber || 1)))
                patch({ spacingPx: clampSpacing(Math.round(PX_PER_CM / n)) })
              }}
            />
            <span className="grid-hint">{t('appGridDlgPerCm', { n: perCm })}</span>
          </span>
        </label>
        <label className="tco-check">
          <input
            type="checkbox"
            name="showGrid"
            checked={value.show}
            onChange={(e) => patch({ show: e.target.checked })}
          />
          {t('appGridDlgShow')}
        </label>
        <label className="tco-check">
          <input
            type="checkbox"
            name="snapGrid"
            checked={value.snap}
            onChange={(e) => patch({ snap: e.target.checked })}
          />
          {t('appGridDlgSnap')}
        </label>
        <label className="tco-check">
          <input
            type="checkbox"
            name="showGuides"
            checked={guideOn}
            onChange={(e) => setGuideOn(e.target.checked)}
          />
          {t('appGridDlgShowGuides')}
        </label>
        <label className="tco-check">
          <input
            type="checkbox"
            name="snapObjects"
            checked={value.snapObjects}
            onChange={(e) => patch({ snapObjects: e.target.checked })}
          />
          {t('appGridDlgShowSmart')}
        </label>
        <div className="modal-actions">
          <button onClick={onClose}>{t('ribbonCancel')}</button>
          <button
            className="primary"
            onClick={() => {
              onApply(value)
              onGuides(guideOn)
              onClose()
            }}
          >
            {t('ribbonOk')}
          </button>
        </div>
      </div>
    </div>
  )
}
