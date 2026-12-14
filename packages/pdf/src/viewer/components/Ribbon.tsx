// ─── GenOffice 风格 Ribbon：选项卡 + 80px 命令带 + 常驻页码/缩放 ──────
//
// 与 GenOffice PDF 的 ribbon 结构一致：左侧 QAT（保存/撤销/重做），
// 中间选项卡（开始 / 注释 / 编辑 / 页面 / 视图 / 填写表单 / 表单设计），
// 右侧常驻页码与缩放；命令带按 Option Group 分组，超宽时横向滚动。

import { useEffect, useState } from 'react'
import type { ComponentType, ReactNode, SVGProps } from 'react'
import type { EditStyle, ToolId } from '../../shared/edit/annotations'
import { rgbToCss } from '../../shared/edit/color-presets'
import type { FitMode } from '../view-config'
import { ColorRow } from '../edit/EditDialogs'
import {
  ArrowIcon,
  AttachIcon,
  BatesIcon,
  CommentsIcon,
  CompareIcon,
  CopyTextIcon,
  DownloadIcon,
  EditIcon,
  EllipseIcon,
  ExportImageIcon,
  EyeIcon,
  FitPageIcon,
  FitWidthIcon,
  FormDesignIcon,
  FormIcon,
  HandIcon,
  HighlighterIcon,
  ImageIcon,
  InkIcon,
  LayersIcon,
  LinkIcon,
  MarkdownFileIcon,
  MeasureIcon,
  MoonIcon,
  NoteIcon,
  OutlineIcon,
  PrinterIcon,
  PropertiesIcon,
  RectIcon,
  RedactIcon,
  RedoIcon,
  RotateIcon,
  SearchIcon,
  SelectIcon,
  SignatureIcon,
  SinglePageIcon,
  SpreadIcon,
  SquigglyIcon,
  StampIcon,
  StrikeIcon,
  TextFileIcon,
  TextToolIcon,
  ThumbsIcon,
  TrashIcon,
  UnderlineIcon,
  UndoIcon,
  WhiteoutIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from './icons'

type Translate = (key: string, vars?: Record<string, string | number>) => string
type Icon = ComponentType<SVGProps<SVGSVGElement>>

export type RibbonTab = 'home' | 'annotate' | 'edit' | 'page' | 'view' | 'fillForm' | 'formDesign'

const TABS: Array<{ id: RibbonTab; labelKey: string }> = [
  { id: 'home', labelKey: 'ribbonTabHome' },
  { id: 'annotate', labelKey: 'ribbonTabAnnotate' },
  { id: 'edit', labelKey: 'ribbonTabEdit' },
  { id: 'page', labelKey: 'ribbonTabPage' },
  { id: 'view', labelKey: 'ribbonTabView' },
  { id: 'fillForm', labelKey: 'ribbonTabFillForm' },
  { id: 'formDesign', labelKey: 'ribbonTabFormDesign' },
]

const TOOL_ICONS: Partial<Record<ToolId, Icon>> = {
  select: SelectIcon,
  highlight: HighlighterIcon,
  underline: UnderlineIcon,
  strikeout: StrikeIcon,
  squiggly: SquigglyIcon,
  ink: InkIcon,
  rect: RectIcon,
  ellipse: EllipseIcon,
  arrow: ArrowIcon,
  whiteout: WhiteoutIcon,
  redact: RedactIcon,
  note: NoteIcon,
  text: TextToolIcon,
  stamp: StampIcon,
  signature: SignatureIcon,
  image: ImageIcon,
  measure: MeasureIcon,
  link: LinkIcon,
  form: FormIcon,
  formfield: FormDesignIcon,
}

function Big({
  icon: Icon,
  label,
  onClick,
  disabled,
  active,
  title,
}: {
  icon: Icon
  label: string
  onClick: () => void
  disabled?: boolean
  active?: boolean
  title?: string
}) {
  return (
    <button
      type="button"
      className={`pdf-rb-big${active ? ' is-active' : ''}`}
      onClick={onClick}
      disabled={disabled}
      title={title ?? label}
      aria-label={title ?? label}
    >
      <span className="pdf-rb-big-icon">
        <Icon />
      </span>
      <span>{label}</span>
    </button>
  )
}

function Small({
  icon: Icon,
  label,
  onClick,
  disabled,
  active,
  title,
}: {
  icon?: Icon
  label: string
  onClick: () => void
  disabled?: boolean
  active?: boolean
  title?: string
}) {
  return (
    <button
      type="button"
      className={`pdf-rb-small${active ? ' is-active' : ''}`}
      onClick={onClick}
      disabled={disabled}
      title={title ?? label}
      aria-label={title ?? label}
    >
      {Icon && <Icon />}
      <span>{label}</span>
    </button>
  )
}

function Group({ children }: { children: ReactNode }) {
  return (
    <div className="pdf-rb-group">
      <div className="pdf-rb-items">{children}</div>
    </div>
  )
}

function Sep() {
  return <span className="pdf-ribbon-sep" aria-hidden="true" />
}

function Tool({
  tool,
  active,
  t,
  onTool,
}: {
  tool: ToolId
  active: boolean
  t: Translate
  onTool: (tool: ToolId) => void
}) {
  const Icon = TOOL_ICONS[tool]
  if (!Icon) return null
  const key = `editTool${tool.charAt(0).toUpperCase()}${tool.slice(1)}`
  return <Small icon={Icon} label={t(key)} active={active} onClick={() => onTool(tool)} />
}

export interface RibbonProps {
  name: string
  current: number
  numPages: number
  scale: number
  fit: FitMode
  sidebar: 'thumbs' | 'outline' | null
  spread: 1 | 2
  nightMode: boolean
  handPan: boolean
  searching: boolean
  ocrRunning: boolean
  busy: boolean
  canSaveCopy: boolean
  editing: boolean
  tab: RibbonTab
  tool: ToolId
  style: EditStyle
  canUndo: boolean
  canRedo: boolean
  selected: boolean
  editCount: number
  commentCount: number
  attachmentCount: number
  formCount: number
  flattenForms: boolean
  t: Translate
  onTab: (tab: RibbonTab) => void
  onSaveCopy: () => void
  onPrint: () => void
  onCopyText: () => void
  onExportText: () => void
  onExportMarkdown: () => void
  onExportImage: () => void
  onSearch: () => void
  onCompare: () => void
  onOcr: () => void
  onProperties: () => void
  onAttachments: () => void
  onComments: () => void
  onRedact: () => void
  onPages: () => void
  onBates: () => void
  onForms: () => void
  onFormDesign: () => void
  onMeasureScale: () => void
  onStamp: () => void
  onSignature: () => void
  onImage: () => void
  onTool: (tool: ToolId) => void
  onStyle: (patch: Partial<EditStyle>) => void
  onUndo: () => void
  onRedo: () => void
  onDelete: () => void
  onFlatten: (value: boolean) => void
  onGoTo: (page: number) => void
  onStep: (delta: number) => void
  onZoomIn: () => void
  onZoomOut: () => void
  onFit: (mode: Exclude<FitMode, null>) => void
  onRotate: () => void
  onToggleSpread: () => void
  onToggleNight: () => void
  onToggleHand: () => void
  onSidebar: (mode: 'thumbs' | 'outline') => void
}

export function Ribbon(props: RibbonProps) {
  const { t, tab, current, numPages, tool, style, editing } = props
  const [pageText, setPageText] = useState(String(current))
  useEffect(() => setPageText(String(current)), [current])

  const commitPage = (): void => {
    const value = Number.parseInt(pageText, 10)
    if (Number.isFinite(value)) props.onGoTo(Math.min(numPages, Math.max(1, value)))
    else setPageText(String(current))
  }

  const showFont = tab === 'annotate' || tab === 'fillForm' || tab === 'formDesign'
  const selectedTool = (id: ToolId): boolean => editing && tool === id

  return (
    <header className="pdf-ribbon" role="toolbar" aria-label={props.name}>
      <div className="pdf-ribbon-tabs">
        <button
          type="button"
          className="pdf-qa"
          onClick={props.onSaveCopy}
          disabled={props.busy || !props.canSaveCopy}
          title={t('saveCopy')}
          aria-label={t('saveCopy')}
        >
          <DownloadIcon />
        </button>
        <button
          type="button"
          className="pdf-qa"
          onClick={props.onUndo}
          disabled={!props.canUndo}
          title={t('editUndo')}
          aria-label={t('editUndo')}
        >
          <UndoIcon />
        </button>
        <button
          type="button"
          className="pdf-qa"
          onClick={props.onRedo}
          disabled={!props.canRedo}
          title={t('editRedo')}
          aria-label={t('editRedo')}
        >
          <RedoIcon />
        </button>
        <span className="pdf-qa-sep" />
        {TABS.map(({ id, labelKey }) => (
          <button
            key={id}
            type="button"
            className={`pdf-ribbon-tab${tab === id ? ' is-active' : ''}`}
            onClick={() => props.onTab(id)}
          >
            {t(labelKey)}
          </button>
        ))}
        <span className="pdf-ribbon-spacer" />

        <div className="pdf-ribbon-page">
          <button type="button" className="pdf-qa" onClick={() => props.onStep(-1)} disabled={current <= 1} aria-label={t('previousPage')}>
            ‹
          </button>
          <form
            onSubmit={(event) => {
              event.preventDefault()
              commitPage()
            }}
          >
            <input
              className="pdf-ribbon-page-input"
              value={pageText}
              onChange={(event) => setPageText(event.target.value)}
              onBlur={commitPage}
              aria-label={t('pageInput')}
              inputMode="numeric"
            />
          </form>
          <span className="pdf-ribbon-page-total">/ {numPages}</span>
          <button type="button" className="pdf-qa" onClick={() => props.onStep(1)} disabled={current >= numPages} aria-label={t('nextPage')}>
            ›
          </button>
        </div>
        <div className="pdf-ribbon-zoom">
          <button type="button" className="pdf-qa" onClick={props.onZoomOut} aria-label={t('zoomOut')} title={t('zoomOut')}>
            <ZoomOutIcon />
          </button>
          <span>{Math.round(props.scale * 100)}%</span>
          <button type="button" className="pdf-qa" onClick={props.onZoomIn} aria-label={t('zoomIn')} title={t('zoomIn')}>
            <ZoomInIcon />
          </button>
          <button type="button" className={`pdf-qa${props.fit === 'width' ? ' is-active' : ''}`} onClick={() => props.onFit('width')} aria-label={t('fitWidth')} title={t('fitWidth')}>
            <FitWidthIcon />
          </button>
          <button type="button" className={`pdf-qa${props.fit === 'page' ? ' is-active' : ''}`} onClick={() => props.onFit('page')} aria-label={t('fitPage')} title={t('fitPage')}>
            <FitPageIcon />
          </button>
        </div>
        <span className={`pdf-ribbon-status${editing ? ' is-edit' : ''}`}>
          {editing ? t('editMode') : t('readOnly')}
        </span>
      </div>

      <div className="pdf-ribbon-body">
        {tab === 'home' && (
          <>
            <Group>
              <Big icon={DownloadIcon} label={t('saveCopy')} onClick={props.onSaveCopy} disabled={props.busy || !props.canSaveCopy} />
              <Big icon={PrinterIcon} label={t('print')} onClick={props.onPrint} disabled={props.busy} />
              <Big icon={PropertiesIcon} label={t('editPropertiesTitle')} onClick={props.onProperties} />
            </Group>
            <Sep />
            <Group>
              <Big icon={CopyTextIcon} label={t('copyText')} onClick={props.onCopyText} disabled={props.busy} />
              <Big icon={TextFileIcon} label={t('exportText')} onClick={props.onExportText} disabled={props.busy} />
              <Big icon={MarkdownFileIcon} label={t('exportMarkdown')} onClick={props.onExportMarkdown} disabled={props.busy} />
              <Big icon={ExportImageIcon} label={t('exportImage')} onClick={props.onExportImage} disabled={props.busy} />
            </Group>
            <Sep />
            <Group>
              <Big icon={SearchIcon} label={t('search')} onClick={props.onSearch} active={props.searching} />
              <Big icon={CompareIcon} label={t('compareTitle')} onClick={props.onCompare} />
              <Big icon={EyeIcon} label="OCR" onClick={props.onOcr} disabled={props.busy || props.ocrRunning} />
            </Group>
            <Sep />
            <Group>
              <Small icon={AttachIcon} label={t('attachmentsTitle')} onClick={props.onAttachments} />
              <Small icon={CommentsIcon} label={t('editComments')} onClick={props.onComments} />
            </Group>
          </>
        )}

        {tab === 'annotate' && (
          <>
            <Group>
              <Tool tool="select" active={selectedTool('select')} t={t} onTool={props.onTool} />
              <Tool tool="highlight" active={selectedTool('highlight')} t={t} onTool={props.onTool} />
              <Tool tool="underline" active={selectedTool('underline')} t={t} onTool={props.onTool} />
              <Tool tool="squiggly" active={selectedTool('squiggly')} t={t} onTool={props.onTool} />
              <Tool tool="strikeout" active={selectedTool('strikeout')} t={t} onTool={props.onTool} />
              <Tool tool="ink" active={selectedTool('ink')} t={t} onTool={props.onTool} />
            </Group>
            <Sep />
            <Group>
              <Tool tool="note" active={selectedTool('note')} t={t} onTool={props.onTool} />
              <Tool tool="text" active={selectedTool('text')} t={t} onTool={props.onTool} />
              <Tool tool="stamp" active={selectedTool('stamp')} t={t} onTool={props.onTool} />
              <Tool tool="signature" active={selectedTool('signature')} t={t} onTool={props.onTool} />
              <Tool tool="image" active={selectedTool('image')} t={t} onTool={props.onTool} />
              <Tool tool="measure" active={selectedTool('measure')} t={t} onTool={props.onTool} />
            </Group>
            <Sep />
            <Group>
              <Tool tool="rect" active={selectedTool('rect')} t={t} onTool={props.onTool} />
              <Tool tool="ellipse" active={selectedTool('ellipse')} t={t} onTool={props.onTool} />
              <Tool tool="arrow" active={selectedTool('arrow')} t={t} onTool={props.onTool} />
              <Tool tool="whiteout" active={selectedTool('whiteout')} t={t} onTool={props.onTool} />
              <Tool tool="redact" active={selectedTool('redact')} t={t} onTool={props.onTool} />
              <Tool tool="link" active={selectedTool('link')} t={t} onTool={props.onTool} />
            </Group>
            <Sep />
            <Group>
              <div className="pdf-rb-style">
                <ColorRow color={style.color} onChange={(color) => props.onStyle({ color })} />
                <label className="pdf-edit-inline" title={t('editOpacity')}>
                  <span>{Math.round(style.opacity * 100)}%</span>
                  <input type="range" min="0.1" max="1" step="0.05" value={style.opacity} onChange={(event) => props.onStyle({ opacity: Number(event.target.value) })} />
                </label>
                <label className="pdf-edit-inline" title={t('editStrokeWidth')}>
                  <span>{style.strokeWidth}pt</span>
                  <input type="range" min="0.5" max="12" step="0.5" value={style.strokeWidth} onChange={(event) => props.onStyle({ strokeWidth: Number(event.target.value) })} />
                </label>
                {showFont && (
                  <label className="pdf-edit-inline" title={t('editFontSize')}>
                    <span>{style.fontSize}pt</span>
                    <input type="range" min="6" max="48" step="1" value={style.fontSize} onChange={(event) => props.onStyle({ fontSize: Number(event.target.value) })} />
                  </label>
                )}
              </div>
            </Group>
            <Sep />
            <Group>
              <Small icon={TrashIcon} label={t('editDelete')} onClick={props.onDelete} disabled={!props.selected} />
              <Small icon={CommentsIcon} label={t('editComments')} onClick={props.onComments} />
              <Small icon={AttachIcon} label={t('attachmentsTitle')} onClick={props.onAttachments} />
              <Small icon={RedactIcon} label={t('editRedactTitle')} onClick={props.onRedact} />
              {tool === 'measure' && <Small label={t('editMeasureScale')} onClick={props.onMeasureScale} />}
            </Group>
          </>
        )}

        {tab === 'edit' && (
          <>
            <Group>
              <Tool tool="select" active={selectedTool('select')} t={t} onTool={props.onTool} />
              <Small icon={UndoIcon} label={t('editUndo')} onClick={props.onUndo} disabled={!props.canUndo} />
              <Small icon={RedoIcon} label={t('editRedo')} onClick={props.onRedo} disabled={!props.canRedo} />
              <Small icon={TrashIcon} label={t('editDelete')} onClick={props.onDelete} disabled={!props.selected} />
            </Group>
            <Sep />
            <Group>
              <Tool tool="link" active={selectedTool('link')} t={t} onTool={props.onTool} />
              <Small icon={AttachIcon} label={t('attachmentsTitle')} onClick={props.onAttachments} />
              <Small icon={CommentsIcon} label={t('editComments')} onClick={props.onComments} />
              <Small icon={CompareIcon} label={t('compareTitle')} onClick={props.onCompare} />
            </Group>
            <Sep />
            <Group>
              <Small icon={FormIcon} label={t('editFormTitle')} onClick={props.onForms} />
              <Small icon={FormDesignIcon} label={t('formDesignTitle')} onClick={props.onFormDesign} />
            </Group>
          </>
        )}

        {tab === 'page' && (
          <>
            <Group>
              <Big icon={LayersIcon} label={t('editPagesTitle')} onClick={props.onPages} />
              <Big icon={PropertiesIcon} label={t('editPropertiesTitle')} onClick={props.onProperties} />
              <Big icon={BatesIcon} label={t('editBatesTitle')} onClick={props.onBates} />
            </Group>
            <Sep />
            <Group>
              <Small icon={RotateIcon} label={t('rotate')} onClick={props.onRotate} />
              <Small icon={SinglePageIcon} label={t('singlePage')} onClick={() => props.spread === 2 && props.onToggleSpread()} active={props.spread === 1} />
              <Small icon={SpreadIcon} label={t('twoPage')} onClick={() => props.spread === 1 && props.onToggleSpread()} active={props.spread === 2} />
            </Group>
          </>
        )}

        {tab === 'view' && (
          <>
            <Group>
              <Big icon={ThumbsIcon} label={t('thumbnails')} onClick={() => props.onSidebar('thumbs')} active={props.sidebar === 'thumbs'} />
              <Big icon={OutlineIcon} label={t('outline')} onClick={() => props.onSidebar('outline')} active={props.sidebar === 'outline'} />
            </Group>
            <Sep />
            <Group>
              <Small icon={SinglePageIcon} label={t('singlePage')} onClick={() => props.spread === 2 && props.onToggleSpread()} active={props.spread === 1} />
              <Small icon={SpreadIcon} label={t('twoPage')} onClick={() => props.spread === 1 && props.onToggleSpread()} active={props.spread === 2} />
              <Small icon={RotateIcon} label={t('rotate')} onClick={props.onRotate} />
              <Small icon={MoonIcon} label={t('nightMode')} onClick={props.onToggleNight} active={props.nightMode} />
              <Small icon={HandIcon} label={t('handTool')} onClick={props.onToggleHand} active={props.handPan} />
            </Group>
            <Sep />
            <Group>
              <Small icon={ZoomOutIcon} label={t('zoomOut')} onClick={props.onZoomOut} />
              <Small icon={ZoomInIcon} label={t('zoomIn')} onClick={props.onZoomIn} />
              <Small icon={FitWidthIcon} label={t('fitWidth')} onClick={() => props.onFit('width')} active={props.fit === 'width'} />
              <Small icon={FitPageIcon} label={t('fitPage')} onClick={() => props.onFit('page')} active={props.fit === 'page'} />
            </Group>
            <Sep />
            <Group>
              <Small icon={SearchIcon} label={t('search')} onClick={props.onSearch} active={props.searching} />
              <Small icon={PrinterIcon} label={t('print')} onClick={props.onPrint} />
              <Small icon={PropertiesIcon} label={t('editPropertiesTitle')} onClick={props.onProperties} />
            </Group>
          </>
        )}

        {tab === 'fillForm' && (
          <>
            <Group>
              <Big icon={FormIcon} label={t('editFormTitle')} onClick={props.onForms} />
              <Big icon={FormDesignIcon} label={t('formDesignTitle')} onClick={props.onFormDesign} />
            </Group>
            <Sep />
            <Group>
              <label className="pdf-rb-flatten">
                <input type="checkbox" checked={props.flattenForms} onChange={(event) => props.onFlatten(event.target.checked)} />
                <span>{t('editFlatten')}</span>
              </label>
              <span className="pdf-rb-count">{props.formCount} {t('editFormFieldCount')}</span>
            </Group>
          </>
        )}

        {tab === 'formDesign' && (
          <>
            <Group>
              <Big icon={FormDesignIcon} label={t('formDesignTitle')} onClick={props.onFormDesign} />
            </Group>
            <Sep />
            <Group>
              <div className="pdf-rb-style">
                <label className="pdf-edit-inline" title={t('editFontSize')}>
                  <span>{style.fontSize}pt</span>
                  <input type="range" min="6" max="48" step="1" value={style.fontSize} onChange={(event) => props.onStyle({ fontSize: Number(event.target.value) })} />
                </label>
              </div>
            </Group>
          </>
        )}
      </div>
    </header>
  )
}
