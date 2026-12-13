import { useI18n, type StringKey } from '../i18n/locale'
import { useMeasurement } from '../use-measurement'
import { FALLBACK_STYLES } from '../style-gallery'
import type { RibbonFormatState } from './ribbon-format-state'
import { useModalKeys } from './modal-keys'

/**
 * Word's 显示格式 (Shift+F1): what font and paragraph formatting the text at the
 * caret carries, as label / value pairs.
 *
 * Ported from upstream `components/RevealFormattingDialog.tsx` (missing at the
 * pin); the formatting snapshot it reads (`RibbonFormatState`) already exists.
 */

const ALIGN_LABELS: Record<string, StringKey> = {
  left: 'appAlignLeft',
  center: 'appAlignCenter',
  right: 'appAlignRight',
  justify: 'appAlignJustify',
  distribute: 'ribbonDistributed',
}

/** 字体样式，按字体对话框的叫法 */
export function fontStyleKey(format: Pick<RibbonFormatState, 'bold' | 'italic'>): StringKey {
  if (format.bold && format.italic) return 'appFontBoldItalic'
  if (format.bold) return 'appFontBold'
  return format.italic ? 'appFontItalic' : 'appFontRegular'
}

/** 样式名：文件里的名字 → 内置名 → 样式 ID */
export function revealedStyleName(
  styleId: string | null | undefined,
  styles: ReadonlyMap<string, { name: string }> | null | undefined,
): string {
  if (!styleId) return ''
  return styles?.get(styleId)?.name ?? FALLBACK_STYLES.get(styleId)?.name ?? styleId
}

/** 光标处的格式，成对给出：先字体，再段落 */
export function revealedFormatting(
  format: RibbonFormatState,
  styleName: string,
  length: (twips: number) => string,
): {
  font: Array<[StringKey, string | StringKey[]]>
  paragraph: Array<[StringKey, string | StringKey[]]>
} {
  const align = format.align ?? (format.bidi ? 'right' : 'left')
  return {
    font: [
      ['appFontDialogTitle', format.fontFamily],
      ['appFontSizeLabel', `${format.fontSizePt} pt`],
      ['appFontStyleLabel', [fontStyleKey(format)]],
      ...(format.underline ? ([['appUnderline', '✓']] as Array<[StringKey, string]>) : []),
      ...(format.textColor
        ? ([['appFontColor', `#${format.textColor}`]] as Array<[StringKey, string]>)
        : []),
    ],
    paragraph: [
      ['ribbonPbStyle', styleName],
      ['appAlignment', [ALIGN_LABELS[align] ?? 'appAlignLeft']],
      ['appIndentLeft', length(format.indentLeft)],
      ['appIndentRight', length(format.indentRight)],
      ['appSpaceBefore', `${format.spaceBefore / 20} pt`],
      ['appSpaceAfter', `${format.spaceAfter / 20} pt`],
      ...(format.lineSpacing
        ? ([['appLineSpacingLabel', `${format.lineSpacing}`]] as Array<[StringKey, string]>)
        : []),
    ],
  }
}

export function RevealFormattingDialog({
  format,
  styleName,
  onClose,
}: {
  format: RibbonFormatState
  /** 段落样式的名字（样式库里的叫法） */
  styleName: string
  onClose: () => void
}) {
  const { t } = useI18n()
  const measure = useMeasurement()
  const keys = useModalKeys(onClose)
  const shown = revealedFormatting(format, styleName, measure.format)
  const rows = (list: Array<[StringKey, string | StringKey[]]>) =>
    list.map(([labelKey, value]) => (
      <div key={labelKey} className="reveal-formatting-row">
        <span>{t(labelKey)}</span>
        <span>{typeof value === 'string' ? value : value.map((k) => t(k)).join(' ')}</span>
      </div>
    ))
  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="modal gs-form reveal-formatting-dialog">
        <h2>{t('ribbonRevealFormatting')}</h2>
        <div className="doc-dialog-caption">{t('appFontDialogTitle')}</div>
        {rows(shown.font)}
        <div className="doc-dialog-caption">{t('appParagraph')}</div>
        {rows(shown.paragraph)}
        <div className="modal-actions">
          <button type="button" className="primary" onClick={onClose}>
            {t('ribbonClose')}
          </button>
        </div>
      </div>
    </div>
  )
}
