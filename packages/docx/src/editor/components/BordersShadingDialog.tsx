import { useEffect, useState, type ReactElement } from 'react'
import { useI18n, type StringKey } from '../i18n/locale'
import { SHADING_HATCHES, shadingHatchCss } from '../editor/shading-hatch'
import type { FontSubstitution } from '../font-check'
import { fontFamiliesFor, systemFamiliesBesidesCandidates } from '../font-list'
import { useSystemFontFamilies } from '../system-fonts'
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
  onHorizontalLine,
}: {
  initial: BordersShadingValue
  onApply: (value: BordersShadingValue) => void
  onClose: () => void
  onHorizontalLine?: () => void
}) {
  const { t } = useI18n()
  const keys = useModalKeys(onClose)
  const [value, setValue] = useState<BordersShadingValue>({
    ...initial,
    pattern: initial.pattern ?? null,
    patternColor: initial.patternColor ?? '000000',
  })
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
            <fieldset className="bs-col">
              <legend>{t('ribbonBsHatches')}</legend>
              <label className="fld">
                {t('ribbonBsHatches')}
                <select
                  value={value.pattern ?? ''}
                  onChange={(e) => patch({ pattern: e.target.value || null })}
                >
                  <option value="">{t('ribbonNoColor')}</option>
                  {SHADING_HATCHES.map((val) => (
                    <option key={val} value={val}>
                      {t(
                        val === 'horzStripe'
                          ? 'ribbonBsHatchHorz'
                          : val === 'vertStripe'
                            ? 'ribbonBsHatchVert'
                            : val === 'reverseDiagStripe'
                              ? 'ribbonBsHatchDownDiag'
                              : val === 'diagStripe'
                                ? 'ribbonBsHatchUpDiag'
                                : val === 'horzCross'
                                  ? 'ribbonBsHatchGrid'
                                  : val === 'diagCross'
                                    ? 'ribbonBsHatchTrellis'
                                    : val === 'thinHorzStripe'
                                      ? 'ribbonBsHatchThinHorz'
                                      : val === 'thinVertStripe'
                                        ? 'ribbonBsHatchThinVert'
                                        : val === 'thinReverseDiagStripe'
                                          ? 'ribbonBsHatchThinDownDiag'
                                          : val === 'thinDiagStripe'
                                            ? 'ribbonBsHatchThinUpDiag'
                                            : val === 'thinHorzCross'
                                              ? 'ribbonBsHatchThinGrid'
                                              : 'ribbonBsHatchThinTrellis',
                      )}
                    </option>
                  ))}
                </select>
              </label>
              <label className="fld">
                {t('ribbonPbColor')}
                <input
                  type="color"
                  value={`#${value.patternColor ?? '000000'}`}
                  disabled={!value.pattern}
                  onChange={(e) => patch({ patternColor: e.target.value.slice(1).toUpperCase() })}
                />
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
                style={{
                  ...(value.shading ? { background: `#${value.shading}` } : {}),
                  ...(value.pattern
                    ? { backgroundImage: shadingHatchCss(value.pattern, value.patternColor) ?? undefined }
                    : {}),
                }}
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
          <button
            type="button"
            name="horizontalLine"
            className="bs-horizontal-line"
            disabled={!onHorizontalLine}
            onClick={() => {
              onClose()
              onHorizontalLine?.()
            }}
          >
            {t('ribbonBsHorizontalLine')}
          </button>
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

/**
 * Word 的「字体替换…」（文件菜单）：本文档声明了、但这台电脑没有的字体，
 * 以及顶上去的字体。选过的替身记在本机（font-substitutes），
 * 「永久替换」把文档里这些字体名换成替身（存盘时连样式/页眉/脚注一起换）。
 *
 * 组件取上游 `components/BordersShadingDialog.tsx` 的同名导出；本地只改了两处：
 * `useEffect`/`FontSubstitution` 等 import 合到文件头，文案键沿用上游。
 */
export function FontSubstitutionDialog({
  fonts,
  onSubstitute,
  onConvert,
  onClose,
}: {
  fonts: FontSubstitution[]
  /** resolves false when the picked font cannot stand in; null hands the choice back to the app */
  onSubstitute: (name: string, substitute: string | null) => Promise<boolean>
  /** Convert Permanently: missing font -> the font the document names from now on */
  onConvert: (fonts: Record<string, string>) => void
  onClose: () => void
}) {
  const { t, lang } = useI18n()
  const keys = useModalKeys(onClose)
  const { families: systemFamilies, load: loadSystemFonts } = useSystemFontFamilies()
  useEffect(() => loadSystemFonts(), [loadSystemFonts])
  const candidates = fontFamiliesFor(lang)
  const families = [...candidates, ...systemFamiliesBesidesCandidates(candidates, systemFamilies)]
  // the picks made here, over what the dialog opened with: '' is the app's own choice
  const [picks, setPicks] = useState<Record<string, string>>({})
  const pickOf = (font: FontSubstitution) =>
    picks[font.name] ?? (font.chosen ? (font.substitute ?? '') : '')
  const standIn = (font: FontSubstitution) => pickOf(font) || (font.chosen ? null : font.substitute)
  const convertible = Object.fromEntries(
    fonts.flatMap((font) => {
      const to = standIn(font)
      return to ? [[font.name, to]] : []
    }),
  )
  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="modal gs-form tco-dialog doc-dialog font-substitution-dialog">
        <h2>{t('ribbonFontSubTitle')}</h2>
        {fonts.length === 0 ? (
          <p className="font-substitution-none">{t('ribbonFontSubNone')}</p>
        ) : (
          <div className="recipients-table">
            <table>
              <thead>
                <tr>
                  <th>{t('ribbonFontSubMissing')}</th>
                  <th>{t('ribbonFontSubSubstitute')}</th>
                </tr>
              </thead>
              <tbody>
                {fonts.map((font) => {
                  const pick = pickOf(font)
                  const auto = font.chosen ? null : font.substitute
                  return (
                    <tr key={font.name} data-font={font.name}>
                      <td>{font.name}</td>
                      <td>
                        <select
                          value={pick}
                          aria-label={`${t('ribbonFontSubSubstitute')}: ${font.name}`}
                          onChange={(e) => {
                            const value = e.target.value
                            void onSubstitute(font.name, value || null).then((ok) => {
                              if (ok) setPicks((now) => ({ ...now, [font.name]: value }))
                            })
                          }}
                        >
                          <option value="">
                            {auto
                              ? `${t('ribbonFontSubDefault')} (${auto})`
                              : t('ribbonFontSubDefault')}
                          </option>
                          {pick && !families.includes(pick) && <option value={pick}>{pick}</option>}
                          {families.map((family) => (
                            <option key={family} value={family}>
                              {family}
                            </option>
                          ))}
                        </select>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
        <div className="modal-actions">
          <button
            type="button"
            name="convert"
            disabled={Object.keys(convertible).length === 0}
            onClick={() => {
              onClose()
              onConvert(convertible)
            }}
          >
            {t('ribbonFontSubConvert')}
          </button>
          <div className="tco-actions-right">
            <button type="button" className="primary" onClick={onClose}>
              {t('ribbonClose')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
