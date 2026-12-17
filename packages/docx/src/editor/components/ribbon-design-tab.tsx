import { useEffect, useState } from 'react'
import {
  type PictureWatermarkSpec,
  type SectionSettings,
  type ThemeColors,
  type ThemeFonts,
  type Watermark,
  type WatermarkSpec,
} from '@genoffice/docx-engine'
import { PageBorderDialog, type PageBorderScope } from './PageBorderDialog'
import { WatermarkDialog, type WatermarkPageBox } from './WatermarkDialog'
import { useI18n, type StringKey } from '../i18n/locale'
import {
  IconCaret,
  IconPageBorders,
  IconPageColor,
  IconTheme,
  IconThemeColors,
  IconThemeFonts,
  IconWatermark,
} from './icons'

/** icon size for the big icon-over-label ribbon buttons (slides ribbon parity) */
import { BIG, TabProps, toggleDropdown } from './ribbon-tabs'
import { RibbonColorPalette } from './ribbon-color-palette'
import {
  styleSetLineCss,
  styleSetPreviews,
  type StyleSetPreview,
  type StyleSetSource,
} from '../style-set-previews'
import { styleLabel } from '../style-gallery'
import type { StyleSetId } from '@genoffice/docx-engine'
import type { SavedTheme } from '../saved-themes'

const CUSTOM_STYLE_SET = 'custom:'
const STYLE_SET_NAMES: Record<StyleSetId, StringKey> = {
  distinctive: 'ribbonStyleSetDistinctive',
  elegant: 'ribbonStyleSetElegant',
  fancy: 'ribbonStyleSetFancy',
  formal: 'ribbonStyleSetFormal',
  manuscript: 'ribbonStyleSetManuscript',
  modern: 'ribbonStyleSetModern',
  newsprint: 'ribbonStyleSetNewsprint',
  perspective: 'ribbonStyleSetPerspective',
  simple: 'ribbonStyleSetSimple',
  thatch: 'ribbonStyleSetThatch',
  traditional: 'ribbonStyleSetTraditional',
  word2010: 'ribbonStyleSetWord2010',
}

function useStyleSetPreviews(source: StyleSetSource | null): StyleSetPreview[] {
  const [previews, setPreviews] = useState<StyleSetPreview[]>([])
  useEffect(() => {
    if (!source) return setPreviews([])
    let cancelled = false
    void styleSetPreviews(source).then((p) => {
      if (!cancelled) setPreviews(p)
    })
    return () => {
      cancelled = true
    }
  }, [source])
  return previews
}

/** Word-like theme presets: font pair + color scheme applied together */
const THEME_PRESETS: Array<{ nameKey: StringKey; fonts: ThemeFonts; colors: ThemeColors }> = [
  {
    nameKey: 'ribbonThemeOffice',
    fonts: { major: 'Calibri Light', minor: 'Calibri', eastAsia: '等线' },
    colors: {
      name: 'Office',
      dk2: '44546A',
      lt2: 'E7E6E6',
      accent1: '4472C4',
      accent2: 'ED7D31',
      accent3: 'A5A5A5',
      accent4: 'FFC000',
      accent5: '5B9BD5',
      accent6: '70AD47',
    },
  },
  {
    nameKey: 'ribbonThemeFacet',
    fonts: { major: 'Trebuchet MS', minor: 'Trebuchet MS', eastAsia: '微软雅黑' },
    colors: {
      name: 'Facet',
      dk2: '3E3D2D',
      lt2: 'E1DFDD',
      accent1: '90C226',
      accent2: '54A021',
      accent3: 'E6B91E',
      accent4: 'E76618',
      accent5: 'C42F1A',
      accent6: '918655',
    },
  },
  {
    nameKey: 'ribbonThemeIon',
    fonts: { major: 'Century Gothic', minor: 'Century Gothic', eastAsia: '黑体' },
    colors: {
      name: 'Ion',
      dk2: '1B587C',
      lt2: 'E8ECEE',
      accent1: '4E8542',
      accent2: '604878',
      accent3: 'C19859',
      accent4: 'CA7B4F',
      accent5: '415D6B',
      accent6: '8EA5AF',
    },
  },
  {
    nameKey: 'ribbonThemeRetrospect',
    fonts: { major: 'Calibri Light', minor: 'Calibri', eastAsia: '仿宋' },
    colors: {
      name: 'Retrospect',
      dk2: '637052',
      lt2: 'CCDDEA',
      accent1: 'E48312',
      accent2: 'BD582C',
      accent3: '865640',
      accent4: '9B8357',
      accent5: 'C2BC80',
      accent6: '94A088',
    },
  },
]

const THEME_FONT_PRESETS: Array<{ nameKey: StringKey; fonts: ThemeFonts }> = [
  {
    nameKey: 'ribbonThemeFontOffice',
    fonts: { major: 'Calibri Light', minor: 'Calibri', eastAsia: '等线' },
  },
  { nameKey: 'ribbonThemeFontSongti', fonts: { major: '黑体', minor: '宋体', eastAsia: '宋体' } },
  {
    nameKey: 'ribbonThemeFontYahei',
    fonts: { major: '微软雅黑', minor: '微软雅黑', eastAsia: '微软雅黑' },
  },
  { nameKey: 'ribbonThemeFontKaiti', fonts: { major: '楷体', minor: '楷体', eastAsia: '楷体' } },
  {
    nameKey: 'ribbonThemeFontTimes',
    fonts: { major: 'Times New Roman', minor: 'Times New Roman', eastAsia: '宋体' },
  },
  { nameKey: 'ribbonThemeFontArial', fonts: { major: 'Arial', minor: 'Arial', eastAsia: '黑体' } },
]

const THEME_COLOR_PRESETS: Array<{ nameKey: StringKey; colors: ThemeColors }> = [
  {
    nameKey: 'ribbonThemeOffice',
    colors: {
      name: 'Office',
      dk2: '44546A',
      lt2: 'E7E6E6',
      accent1: '4472C4',
      accent2: 'ED7D31',
      accent3: 'A5A5A5',
      accent4: 'FFC000',
      accent5: '5B9BD5',
      accent6: '70AD47',
    },
  },
  {
    nameKey: 'ribbonPaletteGrayscale',
    colors: {
      name: 'Grayscale',
      dk2: '3F3F3F',
      lt2: 'B3B3B3',
      accent1: '5B5B5B',
      accent2: '8C8C8C',
      accent3: 'A6A6A6',
      accent4: '737373',
      accent5: '404040',
      accent6: 'D9D9D9',
    },
  },
  {
    nameKey: 'ribbonColorBlue',
    colors: {
      name: 'Blue',
      dk2: '17406D',
      lt2: 'DBEFF9',
      accent1: '0F6FC6',
      accent2: '009DD9',
      accent3: '0BD0D9',
      accent4: '10CF9B',
      accent5: '7CCA62',
      accent6: 'A5C249',
    },
  },
  {
    nameKey: 'ribbonColorGreen',
    colors: {
      name: 'Green',
      dk2: '455F51',
      lt2: 'E3DED1',
      accent1: '549E39',
      accent2: '8AB833',
      accent3: 'C0CF3A',
      accent4: '029676',
      accent5: '4AB5C4',
      accent6: '0989B1',
    },
  },
  {
    nameKey: 'ribbonPaletteRedViolet',
    colors: {
      name: 'Red Violet',
      dk2: '5F5F5F',
      lt2: 'FFFDF7',
      accent1: 'A83D4C',
      accent2: 'D2554B',
      accent3: 'E1734C',
      accent4: '8D3B4B',
      accent5: '54387F',
      accent6: '7A99AC',
    },
  },
  {
    nameKey: 'ribbonColorOrange',
    colors: {
      name: 'Orange',
      dk2: '637052',
      lt2: 'CCDDEA',
      accent1: 'E48312',
      accent2: 'BD582C',
      accent3: '865640',
      accent4: '9B8357',
      accent5: 'C2BC80',
      accent6: '94A088',
    },
  },
]

const WATERMARK_KEYS: StringKey[] = [
  'ribbonWatermarkConfidential',
  'ribbonWatermarkNoCopy',
  'ribbonWatermarkDraft',
  'ribbonWatermarkSample',
]

interface DesignTabProps extends TabProps {
  pageColor: string | null
  onPageColor: (hex: string | null) => void
  section: SectionSettings | null
  onSection: (next: SectionSettings) => void
  watermark: string | null
  onWatermark: (text: string | null) => void
  watermarkStyle: Omit<WatermarkSpec, 'text'> | null
  watermarkPicture: PictureWatermarkSpec | null
  onApplyWatermark: (spec: WatermarkSpec | PictureWatermarkSpec | null) => void
  onPageBorderAll: (props: SectionSettings['pageBorderProps'] | null) => void
  themeFonts: ThemeFonts | null
  onThemeFonts: (fonts: ThemeFonts) => void
  onThemeColors: (colors: ThemeColors) => void
  styleSetSource?: StyleSetSource | null
  savedThemes?: readonly import('../saved-themes').SavedTheme[]
  onStyleSet?: (key: string) => void
  onStyleSetReset?: () => void
  onStyleSetSave?: (name: string) => void
  onStyleSetDelete?: (id: string) => void
}

export function DesignTab({
  hasDoc,
  dropdown,
  setDropdown,
  pageColor,
  onPageColor,
  section,
  onSection,
  watermark,
  onWatermark,
  watermarkStyle,
  watermarkPicture,
  onApplyWatermark,
  onPageBorderAll,
  themeFonts,
  onThemeFonts,
  onThemeColors,
  styleSetSource = null,
  savedThemes = [],
  onStyleSet,
  onStyleSetReset,
  onStyleSetSave,
  onStyleSetDelete,
}: DesignTabProps) {
  const { t, lang } = useI18n()
  const [pageBorderDialog, setPageBorderDialog] = useState(false)
  const [watermarkDialogOpen, setWatermarkDialogOpen] = useState(false)
  const watermarkPresets = [
    ...WATERMARK_KEYS.map((key) => t(key)),
    ...(lang !== 'en' ? ['CONFIDENTIAL', 'DRAFT'] : []),
  ]
  const watermarkPageBox: WatermarkPageBox | null = section
    ? {
        pageWidthPt: section.pageWidth / 20,
        pageHeightPt: section.pageHeight / 20,
        marginWidthPt: (section.pageWidth - section.marginLeft - section.marginRight) / 20,
        marginHeightPt: (section.pageHeight - section.marginTop - section.marginBottom) / 20,
      }
    : null
  const applyPageBorder = (
    props: SectionSettings['pageBorderProps'] | null,
    scope: PageBorderScope,
  ) => {
    if (scope === 'whole') return onPageBorderAll(props)
    if (!section) return
    const { pageBorderProps: _drop, ...rest } = section
    onSection(
      props
        ? { ...rest, pageBorder: true, pageBorderProps: props }
        : { ...rest, pageBorder: false },
    )
  }
  const styleSets = useStyleSetPreviews(hasDoc ? styleSetSource : null)
  const styleSetCard = (p: StyleSetPreview) => {
    const key = p.custom ? `${CUSTOM_STYLE_SET}${p.custom.id}` : (p.id ?? 'current')
    const name = p.custom?.name ?? t(p.id ? STYLE_SET_NAMES[p.id] : 'ribbonStyleSetThisDoc')
    const line = (info: StyleSetPreview['title'], builtIn: string) => (
      <span style={styleSetLineCss(info ?? p.body, p.docDefaults)}>
        {styleLabel(info ?? { name: builtIn }, t)}
      </span>
    )
    return (
      <button
        key={key}
        type="button"
        className={`style-set-card${key === 'current' ? ' active' : ''}`}
        data-testid={`style-set-${p.custom ? `custom-${p.custom.name}` : key}`}
        data-tip={name}
        aria-label={name}
        onClick={() => {
          if (key === 'current') return
          onStyleSet?.(key)
          setDropdown(() => null)
        }}
      >
        <span className="style-set-page" style={{ background: '#fff', color: '#000' }}>
          {line(p.title, 'Title')}
          {line(p.heading, 'heading 1')}
          <span style={styleSetLineCss(p.body, p.docDefaults)}>
            {t('ribbonStyleSetSample')}
          </span>
        </span>
      </button>
    )
  }
  const currentCard = styleSets.filter((p) => !p.id && !p.custom).map(styleSetCard)
  const customCards = styleSets.filter((p) => p.custom).map(styleSetCard)
  const builtInCards = styleSets.filter((p) => p.id).map(styleSetCard)
  const applyTheme = (preset: (typeof THEME_PRESETS)[number]) => {
    onThemeFonts(preset.fonts)
    onThemeColors(preset.colors)
    setDropdown(() => null)
  }
  const customWatermark = () => {
    setWatermarkDialogOpen(true)
    setDropdown(() => null)
  }
  return (
    <>
      {onStyleSet && (
        <>
          <div className="ribbon-group style-set-group">
            <div className="ribbon-group-items">
              <div className="rb-split-wrap">
                <button
                  className="rb-big"
                  disabled={!hasDoc}
                  data-tip={t('ribbonStyleSets')}
                  aria-label={t('ribbonStyleSets')}
                  onClick={() => toggleDropdown(setDropdown, 'stylesets')}
                >
                  <span className="rb-big-icon">
                    <IconTheme size={BIG} />
                    <IconCaret />
                  </span>
                  <span>{t('ribbonStyleSets')}</span>
                </button>
                {dropdown === 'stylesets' && (
                  <div data-rb-panel="" className="style-set-menu">
                    <div className="layout-menu-head">{t('ribbonStyleSetThisDoc')}</div>
                    <div className="style-set-grid">{currentCard}</div>
                    {customCards.length > 0 && (
                      <>
                        <div className="layout-menu-head">{t('ribbonStyleSetCustom')}</div>
                        <div className="style-set-grid">{customCards}</div>
                      </>
                    )}
                    <div className="layout-menu-head">{t('ribbonStyleSetBuiltIn')}</div>
                    <div className="style-set-grid">{builtInCards}</div>
                    <div className="rb-menu-sep" />
                    <div className="style-set-foot">
                      <button
                        data-testid="style-set-reset"
                        onClick={() => {
                          onStyleSetReset?.()
                          setDropdown(() => null)
                        }}
                      >
                        {t('ribbonStyleSetReset')}
                      </button>
                      <button
                        data-testid="style-set-save"
                        onClick={() => {
                          const name = window.prompt(t('ribbonStyleSetSave'))
                          if (name?.trim()) onStyleSetSave?.(name)
                          setDropdown(() => null)
                        }}
                      >
                        {t('ribbonStyleSetSave')}
                      </button>
                    </div>
                    {customCards.length > 0 && onStyleSetDelete && (
                      <div className="style-set-foot">
                        {styleSets
                          .filter((p) => p.custom)
                          .map((p) => (
                            <button
                              key={p.custom!.id}
                              onClick={() => onStyleSetDelete?.(p.custom!.id)}
                            >
                              {t('appNavDelete')} {p.custom!.name}
                            </button>
                          ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
            <div className="ribbon-group-label">{t('ribbonGroupStyles')}</div>
          </div>
          <div className="ribbon-sep" />
        </>
      )}
      <div className="ribbon-group">
        <div className="ribbon-group-items">
          <div className="rb-split-wrap">
            <button
              className="rb-big"
              disabled={!hasDoc}
              data-tip={t('ribbonThemesTip')}
              onClick={() => toggleDropdown(setDropdown, 'theme')}
            >
              <span className="rb-big-icon">
                <IconTheme size={BIG} />
                <IconCaret />
              </span>
              <span>{t('ribbonThemes')}</span>
            </button>
            {dropdown === 'theme' && (
              <div data-rb-panel="" className="layout-menu">
                {THEME_PRESETS.map((p) => (
                  <button key={p.nameKey} onClick={() => applyTheme(p)}>
                    <span className="theme-accent-row">
                      {['accent1', 'accent2', 'accent3', 'accent4'].map((k) => (
                        <span
                          key={k}
                          className="theme-accent-dot"
                          style={{ background: `#${p.colors[k as 'accent1']}` }}
                        />
                      ))}
                    </span>
                    {t(p.nameKey)}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="rb-split-wrap">
            <button
              className="rb-big"
              disabled={!hasDoc}
              data-tip={t('ribbonThemeFontsTip')}
              onClick={() => toggleDropdown(setDropdown, 'themefonts')}
            >
              <span className="rb-big-icon">
                <IconThemeFonts size={BIG} />
                <IconCaret />
              </span>
              <span>{t('ribbonFonts')}</span>
            </button>
            {dropdown === 'themefonts' && (
              <div data-rb-panel="" className="layout-menu">
                {THEME_FONT_PRESETS.map((p) => (
                  <button
                    key={p.nameKey}
                    className={
                      themeFonts?.minor === p.fonts.minor && themeFonts?.major === p.fonts.major
                        ? 'active'
                        : ''
                    }
                    onClick={() => {
                      onThemeFonts(p.fonts)
                      setDropdown(() => null)
                    }}
                  >
                    {t(p.nameKey)}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="rb-split-wrap">
            <button
              className="rb-big"
              disabled={!hasDoc}
              data-tip={t('ribbonThemeColorsTip')}
              onClick={() => toggleDropdown(setDropdown, 'themecolors')}
            >
              <span className="rb-big-icon">
                <IconThemeColors size={BIG} />
                <IconCaret />
              </span>
              <span>{t('ribbonColors')}</span>
            </button>
            {dropdown === 'themecolors' && (
              <div data-rb-panel="" className="layout-menu">
                {THEME_COLOR_PRESETS.map((p) => (
                  <button
                    key={p.nameKey}
                    onClick={() => {
                      onThemeColors(p.colors)
                      setDropdown(() => null)
                    }}
                  >
                    <span className="theme-accent-row">
                      {['accent1', 'accent2', 'accent3', 'accent4'].map((k) => (
                        <span
                          key={k}
                          className="theme-accent-dot"
                          style={{ background: `#${p.colors[k as 'accent1']}` }}
                        />
                      ))}
                    </span>
                    {t(p.nameKey)}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
        <div className="ribbon-group-label">{t('ribbonGroupDocFormatting')}</div>
      </div>

      <div className="ribbon-sep" />

      <div className="ribbon-group">
        <div className="ribbon-group-items">
          <div className="rb-split-wrap">
            <button
              className="rb-big"
              disabled={!hasDoc}
              data-tip={t('ribbonPageColorTip')}
              onClick={() => toggleDropdown(setDropdown, 'pagecolor')}
            >
              <span className="rb-big-icon rb-big-icon-colored">
                <IconPageColor size={BIG} />
                <span
                  className="rb-color-bar"
                  style={{ background: pageColor ? `#${pageColor}` : '#fff' }}
                />
                <IconCaret />
              </span>
              <span>{t('ribbonPageColor')}</span>
            </button>
            {dropdown === 'pagecolor' && (
              <RibbonColorPalette
                current={pageColor}
                noneLabel={t('ribbonNoColor')}
                onPick={(hex) => {
                  onPageColor(hex)
                  setDropdown(() => null)
                }}
              />
            )}
          </div>
          <div className="rb-split-wrap">
            <button
              className={`rb-big ${watermark ? 'active' : ''}`}
              disabled={!hasDoc}
              data-tip={t('ribbonWatermarkTip')}
              onClick={() => toggleDropdown(setDropdown, 'watermark')}
            >
              <span className="rb-big-icon">
                <IconWatermark size={BIG} />
                <IconCaret />
              </span>
              <span>{t('ribbonWatermark')}</span>
            </button>
            {dropdown === 'watermark' && (
              <div data-rb-panel="" className="layout-menu">
                {watermarkPresets.map((text) => (
                  <button
                    key={text}
                    className={watermark === text ? 'active' : ''}
                    onClick={() => {
                      onWatermark(text)
                      setDropdown(() => null)
                    }}
                  >
                    {text}
                  </button>
                ))}
                <button onClick={customWatermark}>{t('ribbonWatermarkCustom')}</button>
                <button
                  className={!watermark ? 'active' : ''}
                  onClick={() => {
                    onWatermark(null)
                    setDropdown(() => null)
                  }}
                >
                  {t('ribbonWatermarkRemove')}
                </button>
              </div>
            )}
          </div>
          <div className="rb-split-wrap">
            <button
              className={`rb-big ${section?.pageBorder ? 'active' : ''}`}
              disabled={!hasDoc || !section}
              data-tip={t('ribbonPageBordersTip')}
              onClick={() => toggleDropdown(setDropdown, 'pgborders')}
            >
              <span className="rb-big-icon">
                <IconPageBorders size={BIG} />
                <IconCaret />
              </span>
              <span>{t('ribbonPageBorders')}</span>
            </button>
            {dropdown === 'pgborders' && section && (
              <div data-rb-panel="" className="layout-menu">
                <button
                  className={section.pageBorder ? 'active' : ''}
                  onClick={() => {
                    onSection({ ...section, pageBorder: true })
                    setDropdown(() => null)
                  }}
                >
                  {t('ribbonPageBorderBox')}
                </button>
                <button
                  className={!section.pageBorder ? 'active' : ''}
                  onClick={() => {
                    onSection({ ...section, pageBorder: false })
                    setDropdown(() => null)
                  }}
                >
                  {t('ribbonNone')}
                </button>
                <button
                  onClick={() => {
                    setPageBorderDialog(true)
                    setDropdown(() => null)
                  }}
                >
                  {t('ribbonPageBorderDialog')}
                </button>
              </div>
            )}
          </div>
        </div>
        <div className="ribbon-group-label">{t('ribbonGroupPageBackground')}</div>
      </div>

      {pageBorderDialog && section && (
        <PageBorderDialog
          section={section}
          onApply={applyPageBorder}
          onClose={() => setPageBorderDialog(false)}
        />
      )}
      {watermarkDialogOpen && (
        <WatermarkDialog
          current={{
            text: watermark,
            style: watermarkStyle,
            picture: watermarkPicture,
            docImage: null,
          }}
          presets={watermarkPresets}
          pageBox={watermarkPageBox}
          onApply={(spec) => onApplyWatermark(typeof spec === 'string' ? { text: spec } : spec)}
          onClose={() => setWatermarkDialogOpen(false)}
        />
      )}
    </>
  )
}

/* ================= Layout ================= */
