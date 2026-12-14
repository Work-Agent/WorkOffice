import { useEffect, useState } from 'react'
import type { FitMode } from '../view-config'
import {
  ChevronLeft,
  ChevronRight,
  CompareIcon,
  CopyTextIcon,
  DownloadIcon,
  EditIcon,
  ExportImageIcon,
  EyeIcon,
  FitPageIcon,
  FitWidthIcon,
  HandIcon,
  MarkdownFileIcon,
  MoonIcon,
  OutlineIcon,
  PrinterIcon,
  RotateIcon,
  SearchIcon,
  SinglePageIcon,
  SpreadIcon,
  TextFileIcon,
  ThumbsIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from './icons'

export interface ToolbarProps {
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
  editing: boolean
  t: (key: string, vars?: Record<string, string | number>) => string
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
  onSearch: () => void
  onCompare: () => void
  onOcr: () => void
  onPrint: () => void
  onToggleEdit: () => void
  onSaveCopy: () => void
  canSaveCopy: boolean
  onCopyText: () => void
  onExportText: () => void
  onExportMarkdown: () => void
  onExportImage: () => void
}

export function Toolbar(props: ToolbarProps) {
  const { t, current, numPages } = props
  const [pageText, setPageText] = useState(String(current))
  useEffect(() => setPageText(String(current)), [current])

  const commitPage = (): void => {
    const value = Number.parseInt(pageText, 10)
    if (Number.isFinite(value)) props.onGoTo(Math.min(numPages, Math.max(1, value)))
    else setPageText(String(current))
  }

  return (
    <header className="pdf-toolbar" role="toolbar" aria-label="PDF">
      <div className="pdf-brand" title={props.name}>
        <span className="pdf-brand-name">{props.name}</span>
      </div>

      <div className="pdf-tool-group">
        <button
          type="button"
          className="pdf-btn"
          onClick={() => props.onStep(-1)}
          disabled={current <= 1}
          aria-label={t('previousPage')}
          title={t('previousPage')}
        >
          <ChevronLeft />
        </button>
        <form
          className="pdf-page-form"
          onSubmit={(event) => {
            event.preventDefault()
            commitPage()
          }}
        >
          <input
            className="pdf-page-input"
            value={pageText}
            onChange={(event) => setPageText(event.target.value)}
            onBlur={commitPage}
            aria-label={t('pageInput')}
            inputMode="numeric"
          />
        </form>
        <span className="pdf-page-total">/ {numPages}</span>
        <button
          type="button"
          className="pdf-btn"
          onClick={() => props.onStep(1)}
          disabled={current >= numPages}
          aria-label={t('nextPage')}
          title={t('nextPage')}
        >
          <ChevronRight />
        </button>
      </div>

      <div className="pdf-tool-group">
        <button
          type="button"
          className="pdf-btn"
          onClick={props.onZoomOut}
          aria-label={t('zoomOut')}
          title={t('zoomOut')}
        >
          <ZoomOutIcon />
        </button>
        <span className="pdf-zoom-label" aria-label={t('zoomLevel')}>
          {Math.round(props.scale * 100)}%
        </span>
        <button
          type="button"
          className="pdf-btn"
          onClick={props.onZoomIn}
          aria-label={t('zoomIn')}
          title={t('zoomIn')}
        >
          <ZoomInIcon />
        </button>
        <button
          type="button"
          className={`pdf-btn${props.fit === 'width' ? ' is-active' : ''}`}
          onClick={() => props.onFit('width')}
          aria-label={t('fitWidth')}
          title={t('fitWidth')}
        >
          <FitWidthIcon />
        </button>
        <button
          type="button"
          className={`pdf-btn${props.fit === 'page' ? ' is-active' : ''}`}
          onClick={() => props.onFit('page')}
          aria-label={t('fitPage')}
          title={t('fitPage')}
        >
          <FitPageIcon />
        </button>
        <button
          type="button"
          className="pdf-btn"
          onClick={props.onRotate}
          aria-label={t('rotate')}
          title={t('rotate')}
        >
          <RotateIcon />
        </button>
        <button
          type="button"
          className={`pdf-btn${props.spread === 2 ? ' is-active' : ''}`}
          onClick={props.onToggleSpread}
          aria-label={props.spread === 2 ? t('singlePage') : t('twoPage')}
          aria-pressed={props.spread === 2}
          title={props.spread === 2 ? t('singlePage') : t('twoPage')}
        >
          {props.spread === 2 ? <SinglePageIcon /> : <SpreadIcon />}
        </button>
        <button
          type="button"
          className={`pdf-btn${props.nightMode ? ' is-active' : ''}`}
          onClick={props.onToggleNight}
          aria-label={t('nightMode')}
          aria-pressed={props.nightMode}
          title={t('nightMode')}
        >
          <MoonIcon />
        </button>
        <button
          type="button"
          className={`pdf-btn${props.handPan ? ' is-active' : ''}`}
          onClick={props.onToggleHand}
          aria-label={t('handTool')}
          aria-pressed={props.handPan}
          title={t('handTool')}
        >
          <HandIcon />
        </button>
      </div>

      <div className="pdf-tool-spacer" />

      <div className="pdf-tool-group">
        <button
          type="button"
          className={`pdf-btn${props.sidebar === 'thumbs' ? ' is-active' : ''}`}
          onClick={() => props.onSidebar('thumbs')}
          aria-label={t('thumbnails')}
          title={t('thumbnails')}
        >
          <ThumbsIcon />
        </button>
        <button
          type="button"
          className={`pdf-btn${props.sidebar === 'outline' ? ' is-active' : ''}`}
          onClick={() => props.onSidebar('outline')}
          aria-label={t('outline')}
          title={t('outline')}
        >
          <OutlineIcon />
        </button>
        <button
          type="button"
          className={`pdf-btn${props.searching ? ' is-active' : ''}`}
          onClick={props.onSearch}
          aria-label={t('search')}
          title={t('search')}
        >
          <SearchIcon />
        </button>
        <button
          type="button"
          className="pdf-btn"
          onClick={props.onCompare}
          aria-label={t('compareTitle')}
          title={t('compareTitle')}
        >
          <CompareIcon />
        </button>
        <button
          type="button"
          className="pdf-btn pdf-btn-text"
          onClick={props.onOcr}
          disabled={props.busy || props.ocrRunning}
          aria-label={t('ocr')}
          title={t('ocr')}
        >
          OCR
        </button>
        <button
          type="button"
          className="pdf-btn"
          onClick={props.onPrint}
          disabled={props.busy}
          aria-label={t('print')}
          title={t('print')}
        >
          <PrinterIcon />
        </button>
        <span className="pdf-tool-sep" aria-hidden="true" />
        <button
          type="button"
          className="pdf-btn"
          onClick={props.onCopyText}
          disabled={props.busy}
          aria-label={t('copyText')}
          title={t('copyText')}
        >
          <CopyTextIcon />
        </button>
        <button
          type="button"
          className="pdf-btn"
          onClick={props.onExportText}
          disabled={props.busy}
          aria-label={t('exportText')}
          title={t('exportText')}
        >
          <TextFileIcon />
        </button>
        <button
          type="button"
          className="pdf-btn"
          onClick={props.onExportMarkdown}
          disabled={props.busy}
          aria-label={t('exportMarkdown')}
          title={t('exportMarkdown')}
        >
          <MarkdownFileIcon />
        </button>
        <button
          type="button"
          className="pdf-btn"
          onClick={props.onExportImage}
          disabled={props.busy}
          aria-label={t('exportImage')}
          title={t('exportImage')}
        >
          <ExportImageIcon />
        </button>
        <span className="pdf-tool-sep" aria-hidden="true" />
        <button
          type="button"
          className={`pdf-btn${props.editing ? ' is-active' : ''}`}
          onClick={props.onToggleEdit}
          aria-label={props.editing ? t('editExit') : t('editMode')}
          aria-pressed={props.editing}
          title={props.editing ? t('editExit') : t('editMode')}
        >
          <EditIcon />
        </button>
        <button
          type="button"
          className="pdf-btn"
          onClick={props.onSaveCopy}
          disabled={props.busy || !props.canSaveCopy}
          aria-label={t('saveCopy')}
          title={props.canSaveCopy ? t('saveCopy') : t('saveCopyLarge')}
        >
          <DownloadIcon />
        </button>
        <span className="pdf-readonly" title={props.editing ? t('editMode') : t('readOnly')}>
          <EyeIcon />
          {props.editing ? t('editMode') : t('readOnly')}
        </span>
      </div>
    </header>
  )
}
