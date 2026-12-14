// ─── 编辑工具栏：工具、样式、撤销/重做、面板入口、保存副本 ──────────

import type { ComponentType, SVGProps } from 'react'
import type { EditStyle, ToolId } from '../../shared/edit/annotations'
import { summarizeEdits } from '../../shared/edit/annotations'
import type { PdfEdit } from '../../shared/edit/annotations'
import { HIGHLIGHT_COLORS, rgbToCss } from '../../shared/edit/color-presets'
import {
  ArrowIcon,
  AttachIcon,
  BatesIcon,
  CommentsIcon,
  EllipseIcon,
  FormDesignIcon,
  FormIcon,
  HighlighterIcon,
  ImageIcon,
  InkIcon,
  LayersIcon,
  LinkIcon,
  MeasureIcon,
  NoteIcon,
  PropertiesIcon,
  RectIcon,
  RedactIcon,
  RedoIcon,
  SelectIcon,
  SignatureIcon,
  SquigglyIcon,
  StampIcon,
  StrikeIcon,
  TextToolIcon,
  TrashIcon,
  UnderlineIcon,
  UndoIcon,
  WhiteoutIcon,
} from '../components/icons'
import { ColorRow } from './EditDialogs'

type Translate = (key: string, vars?: Record<string, string | number>) => string
type Icon = ComponentType<SVGProps<SVGSVGElement>>

const TOOL_ICONS: Record<ToolId, Icon> = {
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
  form: FormIcon,
  measure: MeasureIcon,
  link: LinkIcon,
  formfield: FormIcon,
}

const TOOL_ORDER: ToolId[] = [
  'select',
  'highlight',
  'underline',
  'strikeout',
  'squiggly',
  'ink',
  'rect',
  'ellipse',
  'arrow',
  'whiteout',
  'redact',
  'note',
  'text',
  'stamp',
  'signature',
  'image',
  'measure',
  'link',
  'form',
]

export interface EditToolbarProps {
  tool: ToolId
  style: EditStyle
  edits: readonly PdfEdit[]
  canUndo: boolean
  canRedo: boolean
  selected: boolean
  formCount: number
  flattenForms: boolean
  busy: boolean
  commentCount: number
  attachmentCount: number
  t: Translate
  onTool: (tool: ToolId) => void
  onStyle: (patch: Partial<EditStyle>) => void
  onUndo: () => void
  onRedo: () => void
  onDelete: () => void
  onStamp: () => void
  onSignature: () => void
  onImage: () => void
  onForms: () => void
  onFormDesign: () => void
  onRedact: () => void
  onPages: () => void
  onProperties: () => void
  onBates: () => void
  onMeasureScale: () => void
  onComments: () => void
  onAttachments: () => void
  onFlatten: (value: boolean) => void
  onSave: () => void
  onExit: () => void
}

export function EditToolbar(props: EditToolbarProps) {
  const { t, tool, style, edits } = props
  const summary = summarizeEdits(edits)
  const showFont = tool === 'text' || tool === 'note' || tool === 'stamp' || tool === 'form'
  const showWidth = tool === 'ink' || tool === 'rect' || tool === 'ellipse' || tool === 'arrow' || tool === 'measure' || tool === 'signature'
  const highlight = tool === 'highlight'
  const colors = highlight ? HIGHLIGHT_COLORS : null

  return (
    <div className="pdf-edit-toolbar" role="toolbar" aria-label={t('editMode')}>
      <div className="pdf-edit-tools">
        {TOOL_ORDER.map((id) => {
          const Icon = TOOL_ICONS[id]
          const active = tool === id
          return (
            <button
              key={id}
              type="button"
              className={`pdf-btn${active ? ' is-active' : ''}`}
              title={t(`editTool${id.charAt(0).toUpperCase()}${id.slice(1)}`)}
              aria-label={t(`editTool${id.charAt(0).toUpperCase()}${id.slice(1)}`)}
              aria-pressed={active}
              onClick={() => {
                if (id === 'stamp') props.onStamp()
                else if (id === 'signature') props.onSignature()
                else if (id === 'image') props.onImage()
                else if (id === 'form') {
                  props.onForms()
                  props.onTool('form')
                } else props.onTool(id)
              }}
            >
              <Icon />
            </button>
          )
        })}
      </div>

      <span className="pdf-tool-sep" aria-hidden="true" />

      <div className="pdf-edit-style">
        {colors ? (
          <div className="pdf-edit-color-row">
            {colors.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={`pdf-edit-swatch${rgbToCss(preset.value) === rgbToCss(style.color) ? ' is-active' : ''}`}
                style={{ background: rgbToCss(preset.value) }}
                onClick={() => props.onStyle({ color: preset.value })}
                aria-label={preset.label}
              />
            ))}
          </div>
        ) : (
          <ColorRow color={style.color} onChange={(color) => props.onStyle({ color })} />
        )}
        <label className="pdf-edit-inline" title={t('editOpacity')}>
          <span>{Math.round(style.opacity * 100)}%</span>
          <input
            type="range"
            min="0.1"
            max="1"
            step="0.05"
            value={style.opacity}
            onChange={(event) => props.onStyle({ opacity: Number(event.target.value) })}
          />
        </label>
        {showWidth && (
          <label className="pdf-edit-inline" title={t('editStrokeWidth')}>
            <span>{style.strokeWidth}pt</span>
            <input
              type="range"
              min="0.5"
              max="12"
              step="0.5"
              value={style.strokeWidth}
              onChange={(event) => props.onStyle({ strokeWidth: Number(event.target.value) })}
            />
          </label>
        )}
        {showFont && (
          <label className="pdf-edit-inline" title={t('editFontSize')}>
            <span>{style.fontSize}pt</span>
            <input
              type="range"
              min="6"
              max="48"
              step="1"
              value={style.fontSize}
              onChange={(event) => props.onStyle({ fontSize: Number(event.target.value) })}
            />
          </label>
        )}
        {tool === 'measure' && (
          <button type="button" className="pdf-btn pdf-btn-text" onClick={props.onMeasureScale}>
            {t('editMeasureScale')}
          </button>
        )}
      </div>

      <div className="pdf-tool-spacer" />

      <div className="pdf-edit-actions">
        <button type="button" className="pdf-btn" onClick={props.onUndo} disabled={!props.canUndo} title={t('editUndo')} aria-label={t('editUndo')}>
          <UndoIcon />
        </button>
        <button type="button" className="pdf-btn" onClick={props.onRedo} disabled={!props.canRedo} title={t('editRedo')} aria-label={t('editRedo')}>
          <RedoIcon />
        </button>
        <button type="button" className="pdf-btn" onClick={props.onDelete} disabled={!props.selected} title={t('editDelete')} aria-label={t('editDelete')}>
          <TrashIcon />
        </button>
        <span className="pdf-edit-count" title={t('editCount')}>
          {summary.total}
        </span>
        <span className="pdf-tool-sep" aria-hidden="true" />
        <button type="button" className="pdf-btn" onClick={props.onComments} title={t('editComments')} aria-label={t('editComments')}>
          <CommentsIcon />
          {props.commentCount > 0 && <span className="pdf-edit-badge">{props.commentCount}</span>}
        </button>
        <button type="button" className="pdf-btn" onClick={props.onAttachments} title={t('attachmentsTitle')} aria-label={t('attachmentsTitle')}>
          <AttachIcon />
          {props.attachmentCount > 0 && <span className="pdf-edit-badge">{props.attachmentCount}</span>}
        </button>
        <button type="button" className="pdf-btn" onClick={props.onRedact} title={t('editRedactTitle')} aria-label={t('editRedactTitle')}>
          <RedactIcon />
        </button>
        <button type="button" className="pdf-btn" onClick={props.onForms} title={t('editFormTitle')} aria-label={t('editFormTitle')}>
          <FormIcon />
          {props.formCount > 0 && <span className="pdf-edit-badge">{props.formCount}</span>}
        </button>
        <button type="button" className="pdf-btn" onClick={props.onFormDesign} title={t('formDesignTitle')} aria-label={t('formDesignTitle')}>
          <FormDesignIcon />
        </button>
        <button type="button" className="pdf-btn" onClick={props.onPages} title={t('editPagesTitle')} aria-label={t('editPagesTitle')}>
          <LayersIcon />
        </button>
        <button type="button" className="pdf-btn" onClick={props.onProperties} title={t('editPropertiesTitle')} aria-label={t('editPropertiesTitle')}>
          <PropertiesIcon />
        </button>
        <button type="button" className="pdf-btn" onClick={props.onBates} title={t('editBatesTitle')} aria-label={t('editBatesTitle')}>
          <BatesIcon />
        </button>
        <label className="pdf-edit-flatten" title={t('editFlattenHint')}>
          <input
            type="checkbox"
            checked={props.flattenForms}
            onChange={(event) => props.onFlatten(event.target.checked)}
          />
          {t('editFlatten')}
        </label>
        <button type="button" className="pdf-btn pdf-btn-primary" onClick={props.onSave} disabled={props.busy}>
          {t('editSaveCopy')}
        </button>
        <button type="button" className="pdf-btn pdf-btn-text" onClick={props.onExit}>
          {t('editExit')}
        </button>
      </div>
    </div>
  )
}
