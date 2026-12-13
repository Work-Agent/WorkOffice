import { useState } from 'react'
import { DEFAULT_MATH_BREAKS, type MathPr } from '@genoffice/docx-engine'
import { MATH_FONT_CANDIDATES, WORD_MATH_FONT } from '../editor/math-defaults'
import { useSystemFontFamilies } from '../system-fonts'
import { useI18n, type StringKey } from '../i18n/locale'
import { FormDialog } from './FormDialog'
import { LengthInput } from './LengthInput'

/** 上游 MenuDialogs 里的公式选项对话框（settings.xml 的 m:mathPr） */
const EQ_JC: Array<[MathPr['defJc'], StringKey]> = [
  ['centerGroup', 'ribbonEqOptJcGroup'],
  ['left', 'ribbonMarginLeft'],
  ['right', 'ribbonMarginRight'],
  ['center', 'ribbonPgCentered'],
]

const EQ_BRK: Array<[NonNullable<MathPr['brkBin']>, StringKey]> = [
  ['before', 'ribbonEqOptBrkBefore'],
  ['after', 'ribbonEqOptBrkAfter'],
  ['repeat', 'ribbonEqOptBrkRepeat'],
]

const EQ_BREAK_DEFAULTS: Partial<MathPr> = { ...DEFAULT_MATH_BREAKS, wrapRight: false }

const EQ_LIMITS: Array<['intLim' | 'naryLim', StringKey, StringKey]> = [
  ['intLim', 'ribbonEqOptIntSide', 'ribbonEqOptIntCenter'],
  ['naryLim', 'ribbonEqOptNarySide', 'ribbonEqOptNaryCenter'],
]

/** Word's Equation Options: the document's math settings (settings.xml m:mathPr) */
export function EquationOptionsDialog({
  current,
  onApply,
  onClose,
}: {
  current: MathPr
  onApply: (next: MathPr) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const [next, setNext] = useState(current)
  const set = (patch: Partial<MathPr>) => setNext((prev) => ({ ...prev, ...patch }))
  // an absent break child and Word's value for it are the same setting
  const valueOf = (pr: MathPr, k: keyof MathPr) => pr[k] ?? EQ_BREAK_DEFAULTS[k]
  const changed = (Object.keys(next) as Array<keyof MathPr>).some(
    (k) => valueOf(next, k) !== valueOf(current, k),
  )
  const { families, load: loadFonts } = useSystemFontFamilies()
  const mathFont = next.mathFont ?? WORD_MATH_FONT
  const brkBin = next.brkBin ?? DEFAULT_MATH_BREAKS.brkBin
  const mathFonts = [
    ...new Set([
      WORD_MATH_FONT,
      current.mathFont ?? WORD_MATH_FONT,
      ...MATH_FONT_CANDIDATES.filter((font) => families.includes(font)),
    ]),
  ]
  return (
    <FormDialog
      title={t('ribbonEqOptTitle')}
      name="equation-options-dialog"
      onClose={onClose}
      onSubmit={() => {
        onClose()
        if (changed) onApply(next)
      }}
    >
      <div className="tco-grid">
        <span>{t('ribbonEqOptFont')}</span>
        <select
          name="mathFont"
          value={mathFont}
          aria-label={t('ribbonEqOptFont')}
          onFocus={loadFonts}
          onChange={(e) => set({ mathFont: e.target.value })}
        >
          {mathFonts.map((font) => (
            <option key={font} value={font}>
              {font}
            </option>
          ))}
        </select>
        <span>{t('ribbonEqOptBrkBin')}</span>
        <select
          name="brkBin"
          value={brkBin}
          aria-label={t('ribbonEqOptBrkBin')}
          onChange={(e) => set({ brkBin: e.target.value as MathPr['brkBin'] })}
        >
          {EQ_BRK.map(([value, label]) => (
            <option key={value} value={value}>
              {t(label)}
            </option>
          ))}
        </select>
        <span>{t('ribbonEqOptBrkSub')}</span>
        <select
          name="brkBinSub"
          disabled={brkBin !== 'repeat'}
          value={next.brkBinSub ?? DEFAULT_MATH_BREAKS.brkBinSub}
          aria-label={t('ribbonEqOptBrkSub')}
          onChange={(e) => set({ brkBinSub: e.target.value as MathPr['brkBinSub'] })}
        >
          {['--', '-+', '+-'].map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
      </div>
      <label className="tco-check">
        <input
          type="checkbox"
          name="smallFrac"
          checked={next.smallFrac === true}
          onChange={(e) => set({ smallFrac: e.target.checked })}
        />
        {t('ribbonEqOptSmallFrac')}
      </label>
      <fieldset>
        <legend>{t('ribbonEqOptDisplay')}</legend>
        {EQ_LIMITS.map(([field, side, centered]) => (
          <div key={field} className="eq-opt-limits">
            {(
              [
                ['subSup', side],
                ['undOvr', centered],
              ] as const
            ).map(([value, label]) => (
              <label key={value} className="tco-check">
                <input
                  type="radio"
                  name={field}
                  value={value}
                  checked={next[field] === value}
                  onChange={() => set({ [field]: value })}
                />
                {t(label)}
              </label>
            ))}
          </div>
        ))}
        <label className="tco-check">
          <input
            type="checkbox"
            name="dispDef"
            checked={next.dispDef}
            onChange={(e) => set({ dispDef: e.target.checked })}
          />
          {t('ribbonEqOptDispDef')}
        </label>
        <div className="tco-grid">
          <span>{t('ribbonEqOptLeftMargin')}</span>
          <LengthInput
            value={next.lMarginTwips}
            max={31680}
            ariaLabel={t('ribbonEqOptLeftMargin')}
            disabled={!next.dispDef}
            live
            onCommit={(twips) => set({ lMarginTwips: twips ?? 0 })}
          />
          <span>{t('ribbonEqOptRightMargin')}</span>
          <LengthInput
            value={next.rMarginTwips}
            max={31680}
            ariaLabel={t('ribbonEqOptRightMargin')}
            disabled={!next.dispDef}
            live
            onCommit={(twips) => set({ rMarginTwips: twips ?? 0 })}
          />
          <span>{t('ribbonEqOptJc')}</span>
          <select
            name="defJc"
            aria-label={t('ribbonEqOptJc')}
            disabled={!next.dispDef}
            value={next.defJc}
            onChange={(e) => set({ defJc: e.target.value as MathPr['defJc'] })}
          >
            {EQ_JC.map(([value, label]) => (
              <option key={value} value={value}>
                {t(label)}
              </option>
            ))}
          </select>
        </div>
        <label className="tco-check">
          <input
            type="radio"
            name="wrap"
            value="indent"
            checked={next.wrapRight !== true}
            onChange={() => set({ wrapRight: false })}
          />
          {t('ribbonEqOptWrapIndent')}
          <LengthInput
            value={next.wrapIndentTwips ?? DEFAULT_MATH_BREAKS.wrapIndentTwips}
            max={31680}
            ariaLabel={t('ribbonEqOptWrapIndent')}
            disabled={next.wrapRight === true}
            live
            onCommit={(twips) => set({ wrapIndentTwips: twips ?? 0 })}
          />
        </label>
        <label className="tco-check">
          <input
            type="radio"
            name="wrap"
            value="right"
            checked={next.wrapRight === true}
            onChange={() => set({ wrapRight: true })}
          />
          {t('ribbonEqOptWrapRight')}
        </label>
      </fieldset>
    </FormDialog>
  )
}
