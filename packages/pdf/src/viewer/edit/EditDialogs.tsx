// ─── 编辑相关对话框 ─────────────────────────────────────────────────
//
// 结构统一：原生 <dialog>（焦点 / Esc / backdrop 由浏览器处理）+
// 公共 Modal 外壳。所有对话框只收集输入，落盘逻辑在 App / edit-apply。

import type { PDFDocumentProxy } from 'pdfjs-dist'
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { EDIT_COLORS, parseHex, toHex, rgbToCss } from '../../shared/edit/color-presets'
import {
  DEFAULT_BATES,
  batesLabel,
  type BatesOptions,
  type BatesPosition,
} from '../../shared/edit/bates'
import {
  REDACT_PATTERNS,
  findRedactions,
} from '../../shared/edit/redact-patterns'
import type { FormValue } from '../../shared/edit/edit-state'
import type { FormFieldInfo } from '../../shared/edit/form-detect'
import { readImageFile, type DecodedImage } from '../../shared/edit/image-bake'
import {
  DEFAULT_MEASURE_SCALE,
  UNIT_LABELS,
  UNIT_PER_POINT,
  scaleFromReference,
  type MeasureScale,
  type MeasureUnit,
} from '../../shared/edit/measure'
import { splitKeywords, type MetadataFormState } from '../../shared/edit/metadata'
import { STAMP_PRESETS, type StampPreset } from '../../shared/edit/stamps'
import { newEditId, type EditStyle, type PdfEdit, type Point, type Rgb } from '../../shared/edit/annotations'
import { buildSearchIndex, searchInIndex } from '../search'

type Translate = (key: string, vars?: Record<string, string | number>) => string

export interface DialogBaseProps {
  t: Translate
  onClose: () => void
}

export function Modal({
  title,
  hint,
  children,
  footer,
  wide,
  onClose,
  t,
}: {
  title: string
  hint?: string
  children: ReactNode
  footer?: ReactNode
  wide?: boolean
  onClose: () => void
  t: Translate
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = dialog.current
    if (element && !element.open) element.showModal()
    return () => {
      if (element?.open) element.close()
    }
  }, [])
  return (
    <dialog
      ref={dialog}
      className={`pdf-edit-dialog${wide ? ' is-wide' : ''}`}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        if (event.target === dialog.current) onClose()
      }}
      aria-label={title}
    >
      <header className="pdf-edit-dialog-head">
        <h2>{title}</h2>
        <button type="button" className="pdf-btn" onClick={onClose} aria-label={t('dismiss')}>
          ×
        </button>
      </header>
      {hint && <p className="pdf-edit-dialog-hint">{hint}</p>}
      <div className="pdf-edit-dialog-body">{children}</div>
      {footer && <footer className="pdf-edit-dialog-actions">{footer}</footer>}
    </dialog>
  )
}

function swatch(color: Rgb, active: boolean, onPick: (color: Rgb) => void): ReactNode {
  return (
    <button
      key={toHex(color)}
      type="button"
      className={`pdf-edit-swatch${active ? ' is-active' : ''}`}
      style={{ background: rgbToCss(color) }}
      onClick={() => onPick(color)}
      aria-label={toHex(color)}
    />
  )
}

export function ColorRow({
  color,
  onChange,
}: {
  color: Rgb
  onChange: (color: Rgb) => void
}) {
  const [hex, setHex] = useState(toHex(color))
  useEffect(() => setHex(toHex(color)), [color])
  return (
    <div className="pdf-edit-color-row">
      {EDIT_COLORS.map((preset) => swatch(preset.value, toHex(preset.value) === toHex(color), onChange))}
      <input
        className="pdf-edit-hex"
        value={hex}
        onChange={(event) => {
          setHex(event.target.value)
          const parsed = parseHex(event.target.value)
          if (parsed) onChange(parsed)
        }}
        aria-label="Hex"
      />
    </div>
  )
}

export function ColorPickerDialog({
  style,
  onChange,
  onClose,
  t,
}: DialogBaseProps & { style: EditStyle; onChange: (style: EditStyle) => void }) {
  return (
    <Modal
      title={t('editColor')}
      onClose={onClose}
      t={t}
      footer={
        <button type="button" className="pdf-btn pdf-btn-primary" onClick={onClose}>
          {t('editDone')}
        </button>
      }
    >
      <ColorRow color={style.color} onChange={(color) => onChange({ ...style, color })} />
      <label className="pdf-edit-field">
        <span>{t('editOpacity')}</span>
        <input
          type="range"
          min="0.1"
          max="1"
          step="0.05"
          value={style.opacity}
          onChange={(event) => onChange({ ...style, opacity: Number(event.target.value) })}
        />
      </label>
      <label className="pdf-edit-field">
        <span>{t('editStrokeWidth')}</span>
        <input
          type="number"
          min="0.5"
          max="20"
          step="0.5"
          value={style.strokeWidth}
          onChange={(event) => onChange({ ...style, strokeWidth: Number(event.target.value) })}
        />
      </label>
      <label className="pdf-edit-field">
        <span>{t('editFontSize')}</span>
        <input
          type="number"
          min="6"
          max="72"
          step="1"
          value={style.fontSize}
          onChange={(event) => onChange({ ...style, fontSize: Number(event.target.value) })}
        />
      </label>
    </Modal>
  )
}

export function StampDialog({
  t,
  onPick,
  onClose,
}: DialogBaseProps & { onPick: (preset: StampPreset) => void }) {
  return (
    <Modal title={t('editStampTitle')} hint={t('editStampHint')} onClose={onClose} t={t}>
      <div className="pdf-edit-stamp-grid">
        {STAMP_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            className="pdf-edit-stamp-option"
            style={{ color: rgbToCss(preset.color), borderColor: rgbToCss(preset.color) }}
            onClick={() => onPick(preset)}
          >
            {preset.text}
            {preset.withDate && <small>{t('editStampWithDate')}</small>}
          </button>
        ))}
      </div>
    </Modal>
  )
}

export interface SignatureDraft {
  strokes: Point[][]
  text?: string
}

export function SignatureDialog({
  t,
  onApply,
  onClose,
}: DialogBaseProps & { onApply: (draft: SignatureDraft) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const strokesRef = useRef<Point[][]>([])
  const drawingRef = useRef(false)
  const [typed, setTyped] = useState('')
  const [hasInk, setHasInk] = useState(false)
  const [error, setError] = useState('')

  const redraw = (): void => {
    const canvas = canvasRef.current
    const context = canvas?.getContext('2d')
    if (!canvas || !context) return
    context.clearRect(0, 0, canvas.width, canvas.height)
    context.strokeStyle = '#16264a'
    context.lineWidth = 3
    context.lineCap = 'round'
    context.lineJoin = 'round'
    for (const stroke of strokesRef.current) {
      if (stroke.length === 0) continue
      context.beginPath()
      stroke.forEach(([x, y], index) => {
        const px = x * canvas.width
        const py = y * canvas.height
        if (index === 0) context.moveTo(px, py)
        else context.lineTo(px, py)
      })
      context.stroke()
    }
  }

  const localPoint = (event: React.PointerEvent<HTMLCanvasElement>): Point => {
    const canvas = canvasRef.current!
    const rect = canvas.getBoundingClientRect()
    return [
      Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
    ]
  }

  const apply = (): void => {
    const strokes = strokesRef.current.filter((stroke) => stroke.length > 0)
    if (strokes.length === 0 && !typed.trim()) {
      setError(t('editSignatureEmpty'))
      return
    }
    const typedValue = typed.trim()
    onApply({ strokes: typedValue ? [] : strokes, ...(typedValue ? { text: typedValue } : {}) })
  }

  return (
    <Modal
      title={t('editSignatureTitle')}
      hint={t('editSignatureHint')}
      onClose={onClose}
      t={t}
      footer={
        <>
          <button
            type="button"
            className="pdf-btn"
            onClick={() => {
              strokesRef.current = []
              setHasInk(false)
              redraw()
            }}
          >
            {t('editClear')}
          </button>
          <button type="button" className="pdf-btn" onClick={onClose}>
            {t('editCancel')}
          </button>
          <button type="button" className="pdf-btn pdf-btn-primary" onClick={apply}>
            {t('editPlace')}
          </button>
        </>
      }
    >
      <canvas
        ref={canvasRef}
        className="pdf-edit-signature-pad"
        width={640}
        height={200}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId)
          drawingRef.current = true
          strokesRef.current.push([localPoint(event)])
          setHasInk(true)
          redraw()
        }}
        onPointerMove={(event) => {
          if (!drawingRef.current) return
          const stroke = strokesRef.current[strokesRef.current.length - 1]!
          const point = localPoint(event)
          const last = stroke[stroke.length - 1]!
          if (Math.hypot(point[0] - last[0], point[1] - last[1]) < 0.003) return
          stroke.push(point)
          redraw()
        }}
        onPointerUp={(event) => {
          drawingRef.current = false
          event.currentTarget.releasePointerCapture(event.pointerId)
        }}
        onPointerCancel={() => {
          drawingRef.current = false
        }}
      />
      <label className="pdf-edit-field">
        <span>{t('editSignatureTyped')}</span>
        <input
          type="text"
          value={typed}
          onChange={(event) => {
            setTyped(event.target.value)
            setError('')
          }}
          placeholder={t('editSignatureTypedPlaceholder')}
        />
      </label>
      {error && <p className="pdf-edit-error">{error}</p>}
      {!hasInk && !typed.trim() && <p className="pdf-edit-hint">{t('editSignaturePadHint')}</p>}
      <p className="pdf-edit-hint">{t('editSignatureLegal')}</p>
    </Modal>
  )
}

export function ImageInsertDialog({
  t,
  onPick,
  onClose,
}: DialogBaseProps & { onPick: (image: DecodedImage, cover: boolean) => void }) {
  const [image, setImage] = useState<DecodedImage | null>(null)
  const [cover, setCover] = useState(true)
  const [error, setError] = useState('')
  return (
    <Modal
      title={t('editImageTitle')}
      hint={t('editImageHint')}
      onClose={onClose}
      t={t}
      footer={
        <>
          <button type="button" className="pdf-btn" onClick={onClose}>
            {t('editCancel')}
          </button>
          <button
            type="button"
            className="pdf-btn pdf-btn-primary"
            disabled={!image}
            onClick={() => image && onPick(image, cover)}
          >
            {t('editPlace')}
          </button>
        </>
      }
    >
      <input
        type="file"
        accept="image/png,image/jpeg"
        onChange={(event) => {
          const file = event.target.files?.[0]
          setError('')
          setImage(null)
          if (!file) return
          void readImageFile(file).then((decoded) => {
            if (!decoded) setError(t('editImageUnsupported'))
            else setImage(decoded)
          })
        }}
      />
      {image && <img className="pdf-edit-image-preview" src={image.dataUrl} alt="" />}
      <label className="pdf-edit-inline">
        <input type="checkbox" checked={cover} onChange={(event) => setCover(event.target.checked)} />
        {t('editImageCover')}
      </label>
      {error && <p className="pdf-edit-error">{error}</p>}
    </Modal>
  )
}

export function MeasureScaleDialog({
  scale,
  onApply,
  onClose,
  t,
}: DialogBaseProps & { scale: MeasureScale; onApply: (scale: MeasureScale) => void }) {
  const [unit, setUnit] = useState<MeasureUnit>(scale.unit)
  const [factor, setFactor] = useState(scale.scale)
  const [reference, setReference] = useState({ points: 100, units: 100 })
  const units = Object.keys(UNIT_LABELS) as MeasureUnit[]
  return (
    <Modal
      title={t('editMeasureTitle')}
      hint={t('editMeasureHint')}
      onClose={onClose}
      t={t}
      footer={
        <>
          <button type="button" className="pdf-btn" onClick={onClose}>
            {t('editCancel')}
          </button>
          <button
            type="button"
            className="pdf-btn pdf-btn-primary"
            onClick={() => onApply({ unit, scale: factor > 0 ? factor : UNIT_PER_POINT.mm })}
          >
            {t('editApply')}
          </button>
        </>
      }
    >
      <label className="pdf-edit-field">
        <span>{t('editMeasureUnit')}</span>
        <select
          value={unit}
          onChange={(event) => {
            const next = event.target.value as MeasureUnit
            setUnit(next)
            setFactor(next === 'pt' ? 1 : UNIT_PER_POINT[next])
          }}
        >
          {units.map((item) => (
            <option key={item} value={item}>
              {UNIT_LABELS[item]}
            </option>
          ))}
        </select>
      </label>
      <label className="pdf-edit-field">
        <span>{t('editMeasureFactor', { unit: UNIT_LABELS[unit] })}</span>
        <input
          type="number"
          min="0.0001"
          step="0.01"
          value={factor}
          onChange={(event) => setFactor(Number(event.target.value))}
        />
      </label>
      <div className="pdf-edit-reference">
        <span>{t('editMeasureReference')}</span>
        <input
          type="number"
          min="1"
          value={reference.points}
          onChange={(event) => setReference({ ...reference, points: Number(event.target.value) })}
          aria-label={t('editMeasureRefPoints')}
        />
        <span>pt =</span>
        <input
          type="number"
          min="0.001"
          value={reference.units}
          onChange={(event) => setReference({ ...reference, units: Number(event.target.value) })}
          aria-label={t('editMeasureRefUnits')}
        />
        <span>{UNIT_LABELS[unit]}</span>
        <button
          type="button"
          className="pdf-btn"
          onClick={() =>
            setFactor(scaleFromReference(reference.points, reference.units, unit).scale)
          }
        >
          {t('editMeasureUseReference')}
        </button>
      </div>
      <p className="pdf-edit-hint">
        {t('editMeasureStandard', {
          value: unit === 'pt' ? 1 : UNIT_PER_POINT[unit].toFixed(4),
          unit: UNIT_LABELS[unit],
        })}
      </p>
      <button
        type="button"
        className="pdf-btn"
        onClick={() => {
          setFactor(DEFAULT_MEASURE_SCALE.scale)
          setUnit(DEFAULT_MEASURE_SCALE.unit)
        }}
      >
        {t('editReset')}
      </button>
    </Modal>
  )
}

const BATES_POSITIONS: Array<[BatesPosition, string]> = [
  ['bottom-right', 'editBatesBottomRight'],
  ['bottom-center', 'editBatesBottomCenter'],
  ['bottom-left', 'editBatesBottomLeft'],
  ['top-right', 'editBatesTopRight'],
  ['top-center', 'editBatesTopCenter'],
  ['top-left', 'editBatesTopLeft'],
]

export function BatesDialog({
  initial,
  t,
  onApply,
  onClose,
}: DialogBaseProps & { initial: BatesOptions; onApply: (options: BatesOptions) => void }) {
  const [options, setOptions] = useState<BatesOptions>(initial)
  const patch = (next: Partial<BatesOptions>): void => setOptions({ ...options, ...next })
  return (
    <Modal
      title={t('editBatesTitle')}
      hint={t('editBatesHint')}
      onClose={onClose}
      t={t}
      footer={
        <>
          <button type="button" className="pdf-btn" onClick={onClose}>
            {t('editCancel')}
          </button>
          <button type="button" className="pdf-btn pdf-btn-primary" onClick={() => onApply(options)}>
            {t('editBatesApply')}
          </button>
        </>
      }
    >
      <div className="pdf-edit-grid">
        <label className="pdf-edit-field">
          <span>{t('editBatesPrefix')}</span>
          <input value={options.prefix} onChange={(event) => patch({ prefix: event.target.value })} />
        </label>
        <label className="pdf-edit-field">
          <span>{t('editBatesStart')}</span>
          <input
            type="number"
            min="0"
            value={options.start}
            onChange={(event) => patch({ start: Number(event.target.value) })}
          />
        </label>
        <label className="pdf-edit-field">
          <span>{t('editBatesDigits')}</span>
          <input
            type="number"
            min="1"
            max="12"
            value={options.digits}
            onChange={(event) => patch({ digits: Number(event.target.value) })}
          />
        </label>
        <label className="pdf-edit-field">
          <span>{t('editBatesPosition')}</span>
          <select
            value={options.position}
            onChange={(event) => patch({ position: event.target.value as BatesPosition })}
          >
            {BATES_POSITIONS.map(([value, key]) => (
              <option key={value} value={value}>
                {t(key)}
              </option>
            ))}
          </select>
        </label>
        <label className="pdf-edit-field">
          <span>{t('editBatesMargin')}</span>
          <input
            type="number"
            min="0"
            value={options.margin}
            onChange={(event) => patch({ margin: Number(event.target.value) })}
          />
        </label>
        <label className="pdf-edit-field">
          <span>{t('editFontSize')}</span>
          <input
            type="number"
            min="6"
            max="24"
            value={options.fontSize}
            onChange={(event) => patch({ fontSize: Number(event.target.value) })}
          />
        </label>
      </div>
      <ColorRow color={options.color} onChange={(color) => patch({ color })} />
      <p className="pdf-edit-hint">
        {t('editBatesPreview', { label: batesLabel(options, 0) })}
      </p>
      <label className="pdf-edit-field">
        <span>{t('editBatesPages')}</span>
        <input
          value={(options.pages ?? []).join(',')}
          placeholder={t('editBatesPagesPlaceholder')}
          onChange={(event) => {
            const pages = event.target.value
              .split(/[,;\s]+/)
              .map((value) => Number.parseInt(value, 10))
              .filter((value) => Number.isInteger(value) && value > 0)
            patch({ pages })
          }}
        />
      </label>
    </Modal>
  )
}

export function PropertiesDialog({
  initial,
  t,
  onApply,
  onClose,
}: DialogBaseProps & { initial: MetadataFormState; onApply: (form: MetadataFormState) => void }) {
  const [form, setForm] = useState(initial)
  const patch = (next: Partial<MetadataFormState>): void => setForm({ ...form, ...next })
  return (
    <Modal
      title={t('editPropertiesTitle')}
      hint={t('editPropertiesHint')}
      onClose={onClose}
      t={t}
      footer={
        <>
          <button type="button" className="pdf-btn" onClick={onClose}>
            {t('editCancel')}
          </button>
          <button type="button" className="pdf-btn pdf-btn-primary" onClick={() => onApply(form)}>
            {t('editApply')}
          </button>
        </>
      }
    >
      <label className="pdf-edit-field">
        <span>{t('editPropTitle')}</span>
        <input value={form.title} onChange={(event) => patch({ title: event.target.value })} />
      </label>
      <label className="pdf-edit-field">
        <span>{t('editPropAuthor')}</span>
        <input value={form.author} onChange={(event) => patch({ author: event.target.value })} />
      </label>
      <label className="pdf-edit-field">
        <span>{t('editPropSubject')}</span>
        <input value={form.subject} onChange={(event) => patch({ subject: event.target.value })} />
      </label>
      <label className="pdf-edit-field">
        <span>{t('editPropKeywords')}</span>
        <input
          value={form.keywords}
          placeholder={t('editPropKeywordsHint')}
          onChange={(event) => patch({ keywords: event.target.value })}
        />
      </label>
      <label className="pdf-edit-field">
        <span>{t('editPropCreator')}</span>
        <input value={form.creator} onChange={(event) => patch({ creator: event.target.value })} />
      </label>
      <p className="pdf-edit-hint">
        {t('editPropKeywordCount', { count: splitKeywords(form.keywords).length })}
      </p>
    </Modal>
  )
}

export function FormFieldsDialog({
  fields,
  values,
  onValue,
  onClose,
  t,
}: DialogBaseProps & {
  fields: readonly FormFieldInfo[]
  values: Readonly<Record<string, FormValue>>
  onValue: (value: FormValue) => void
}) {
  return (
    <Modal
      title={t('editFormTitle')}
      hint={fields.length === 0 ? t('editFormEmpty') : t('editFormHint')}
      onClose={onClose}
      t={t}
      wide
    >
      {fields.length === 0 ? null : (
        <div className="pdf-edit-form-list">
          {fields.map((field) => {
            const current = values[field.name]
            const label = (
              <span className="pdf-edit-form-name" title={field.name}>
                {field.name}
                <small>{field.type}</small>
              </span>
            )
            if (field.type === 'text') {
              return (
                <label key={field.name} className="pdf-edit-form-row">
                  {label}
                  <input
                    type="text"
                    value={String(current?.value ?? '')}
                    disabled={field.readOnly}
                    onChange={(event) =>
                      onValue({ field: field.name, type: 'text', value: event.target.value })
                    }
                  />
                </label>
              )
            }
            if (field.type === 'checkbox') {
              return (
                <label key={field.name} className="pdf-edit-form-row">
                  {label}
                  <input
                    type="checkbox"
                    checked={current?.value === true}
                    disabled={field.readOnly}
                    onChange={(event) =>
                      onValue({ field: field.name, type: 'checkbox', value: event.target.checked })
                    }
                  />
                </label>
              )
            }
            if (field.type === 'radio') {
              return (
                <label key={field.name} className="pdf-edit-form-row">
                  {label}
                  <select
                    value={String(current?.value ?? '')}
                    disabled={field.readOnly}
                    onChange={(event) =>
                      onValue({ field: field.name, type: 'radio', value: event.target.value })
                    }
                  >
                    <option value="">—</option>
                    {(field.options ?? []).map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                </label>
              )
            }
            if (field.type === 'dropdown' || field.type === 'optionlist') {
              return (
                <label key={field.name} className="pdf-edit-form-row">
                  {label}
                  <select
                    value={String(current?.value ?? '')}
                    disabled={field.readOnly}
                    onChange={(event) =>
                      onValue({ field: field.name, type: 'choice', value: event.target.value })
                    }
                  >
                    <option value="">—</option>
                    {(field.options ?? []).map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                </label>
              )
            }
            return (
              <div key={field.name} className="pdf-edit-form-row is-disabled">
                {label}
                <span>{t('editFormUnsupported')}</span>
              </div>
            )
          })}
        </div>
      )}
    </Modal>
  )
}

export function RedactDialog({
  doc,
  style,
  author,
  t,
  onApply,
  onClose,
}: DialogBaseProps & {
  doc: PDFDocumentProxy
  style: EditStyle
  author: string
  onApply: (edits: PdfEdit[]) => void
}) {
  const [selected, setSelected] = useState<Set<string>>(
    new Set(['email', 'mobile', 'id-card', 'bank-card']),
  )
  const [query, setQuery] = useState('')
  const [scanning, setScanning] = useState(false)
  const [progress, setProgress] = useState(0)
  const [results, setResults] = useState<Array<{ page: number; label: string; rects: Array<[number, number, number, number]> }>>([])
  const [error, setError] = useState('')
  const indexRef = useRef<Awaited<ReturnType<typeof buildSearchIndex>> | null>(null)

  const ensureIndex = async (): Promise<Awaited<ReturnType<typeof buildSearchIndex>>> => {
    if (indexRef.current) return indexRef.current
    const index = await buildSearchIndex(doc, (page, total) => {
      setProgress(Math.round((page / Math.max(1, total)) * 100))
      return true
    })
    indexRef.current = index
    return index
  }

  const scan = async (): Promise<void> => {
    setError('')
    setScanning(true)
    setProgress(0)
    try {
      const index = await ensureIndex()
      const patterns = REDACT_PATTERNS.filter((pattern) => selected.has(pattern.id))
      const found: typeof results = []
      index.forEach((entry, pageIndex) => {
        if (!entry) return
        for (const match of findRedactions(entry, patterns)) {
          found.push({ page: pageIndex + 1, label: match.label, rects: match.rects })
        }
      })
      if (query.trim()) {
        for (const hit of searchInIndex(index, query.trim())) {
          found.push({ page: hit.pageIndex + 1, label: query.trim(), rects: hit.rects })
        }
      }
      setResults(found)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setScanning(false)
    }
  }

  const apply = (): void => {
    const now = Date.now()
    const edits: PdfEdit[] = []
    for (const result of results) {
      for (const rect of result.rects) {
        edits.push({
          id: newEditId('redact'),
          kind: 'shape',
          shape: 'redact',
          page: result.page,
          author,
          createdAt: now,
          style: { ...style, color: [0, 0, 0], opacity: 1 },
          rect,
          fill: true,
        })
      }
    }
    onApply(edits)
  }

  return (
    <Modal
      title={t('editRedactTitle')}
      hint={t('editRedactHint')}
      onClose={onClose}
      t={t}
      wide
      footer={
        <>
          <button type="button" className="pdf-btn" onClick={onClose}>
            {t('editCancel')}
          </button>
          <button
            type="button"
            className="pdf-btn"
            onClick={() => void scan()}
            disabled={scanning || selected.size === 0}
          >
            {scanning ? t('editRedactScanning', { percent: progress }) : t('editRedactScan')}
          </button>
          <button
            type="button"
            className="pdf-btn pdf-btn-primary"
            onClick={apply}
            disabled={results.length === 0}
          >
            {t('editRedactApply', { count: results.reduce((sum, item) => sum + item.rects.length, 0) })}
          </button>
        </>
      }
    >
      <div className="pdf-edit-patterns">
        {REDACT_PATTERNS.map((pattern) => (
          <label key={pattern.id}>
            <input
              type="checkbox"
              checked={selected.has(pattern.id)}
              onChange={(event) => {
                const next = new Set(selected)
                if (event.target.checked) next.add(pattern.id)
                else next.delete(pattern.id)
                setSelected(next)
              }}
            />
            {pattern.label}
          </label>
        ))}
      </div>
      <label className="pdf-edit-field">
        <span>{t('editRedactQuery')}</span>
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t('editRedactQueryHint')}
        />
      </label>
      {error && <p className="pdf-edit-error">{error}</p>}
      {results.length > 0 && (
        <ul className="pdf-edit-redact-results">
          {results.slice(0, 200).map((result, index) => (
            <li key={`${result.page}-${index}`}>
              p.{result.page} · {result.label} · {result.rects.length}
            </li>
          ))}
        </ul>
      )}
      <p className="pdf-edit-hint">{t('editRedactWarn')}</p>
    </Modal>
  )
}

