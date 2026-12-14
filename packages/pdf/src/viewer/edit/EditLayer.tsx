// ─── 页面编辑覆盖层：手势 → 标注 ────────────────────────────────────
//
// 全部坐标在 PDF user space；显示用 pdfRectToCss / pdfToView(displayGeom)，
// 所以翻页旋转、双页、缩放都不需要重算标注。拖拽过程只在本组件里做
// 预览，pointerup 才提交到 reducer（撤销栈因此只记录最终结果）。

import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react'
import type { PageGeom } from '../../shared/pdf-types'
import {
  MIN_EDIT_SIZE,
  defaultEditRect,
  dragEdit,
  editBounds,
  hitEdit,
  newEditId,
  normalizeRect,
  placeSignatureStrokes,
  rectFromPoints,
  resizeEdit,
  translateEdit,
  type EditStyle,
  type FormFieldSpec,
  type NoteEdit,
  type PdfEdit,
  type Point,
  type Rect,
  type SignatureEdit,
  type StampEdit,
  type TextEdit,
  type ToolId,
} from '../../shared/edit/annotations'
import type { FormValue } from '../../shared/edit/edit-state'
import type { FormFieldInfo } from '../../shared/edit/form-detect'
import type { MeasureScale } from '../../shared/edit/measure'
import { stampText, type StampPreset } from '../../shared/edit/stamps'
import { rgbToCss } from '../../shared/edit/color-presets'
import { pdfRectToCss, pdfToView, viewToPdf } from '../geometry'
import { FormLayer } from './FormLayer'

export type PendingPlacement =
  | { kind: 'stamp'; preset: StampPreset }
  | { kind: 'signature'; strokes: Point[][]; text?: string }
  | { kind: 'image'; dataUrl: string; name: string; cover?: boolean }
  | { kind: 'formfield'; spec: FormFieldSpec }

type Translate = (key: string, vars?: Record<string, string | number>) => string

interface EditLayerProps {
  page: number
  geom: PageGeom
  scale: number
  width: number
  height: number
  tool: ToolId
  style: EditStyle
  author: string
  edits: readonly PdfEdit[]
  selectedId: string | null
  pending: PendingPlacement | null
  measureScale: MeasureScale
  formFields: readonly FormFieldInfo[]
  formValues: Readonly<Record<string, FormValue>>
  formActive: boolean
  onSelect: (id: string | null) => void
  onAdd: (edit: PdfEdit) => void
  onReplace: (edit: PdfEdit) => void
  onUpdate: (id: string, patch: { text?: string; note?: string }) => void
  onRemove: (id: string) => void
  onForm: (value: FormValue) => void
  onConsumePending: () => void
  onRequestLink: (rect: Rect) => void
  t: Translate
}

type Gesture =
  | { kind: 'drag'; tool: ToolId; start: Point }
  | { kind: 'ink'; strokes: Point[][] }
  | { kind: 'move'; edit: PdfEdit; start: Point }
  | { kind: 'resize'; edit: PdfEdit; origin: Rect; handle: Handle; start: Point }

type Draft =
  | { kind: 'rect'; tool: ToolId; rect: Rect }
  | { kind: 'ink'; strokes: Point[][] }
  | { kind: 'move'; edit: PdfEdit; dx: number; dy: number }
  | { kind: 'resize'; edit: PdfEdit; rect: Rect }

type Handle = 'nw' | 'ne' | 'sw' | 'se'

const DRAG_TOOLS = new Set<ToolId>([
  'highlight',
  'underline',
  'strikeout',
  'squiggly',
  'rect',
  'ellipse',
  'arrow',
  'whiteout',
  'redact',
  'text',
  'measure',
  'link',
  'formfield',
])

const POINT_TOOLS = new Set<ToolId>(['note', 'stamp', 'signature', 'image'])

const HANDLE_SIZE = 8

function handleRects(bounds: Rect): Array<{ handle: Handle; rect: Rect }> {
  const [x1, y1, x2, y2] = normalizeRect(bounds)
  return [
    { handle: 'sw', rect: [x1, y1, x1, y1] },
    { handle: 'se', rect: [x2, y1, x2, y1] },
    { handle: 'nw', rect: [x1, y2, x1, y2] },
    { handle: 'ne', rect: [x2, y2, x2, y2] },
  ]
}

function resizeTo(origin: Rect, handle: Handle, point: Point): Rect {
  const [x1, y1, x2, y2] = normalizeRect(origin)
  let left = x1
  let bottom = y1
  let right = x2
  let top = y2
  if (handle === 'nw' || handle === 'sw') left = point[0]
  if (handle === 'ne' || handle === 'se') right = point[0]
  if (handle === 'sw' || handle === 'se') bottom = point[1]
  if (handle === 'nw' || handle === 'ne') top = point[1]
  const rect = normalizeRect([left, bottom, right, top])
  if (rect[2] - rect[0] < MIN_EDIT_SIZE) {
    if (handle === 'nw' || handle === 'sw') rect[0] = rect[2] - MIN_EDIT_SIZE
    else rect[2] = rect[0] + MIN_EDIT_SIZE
  }
  if (rect[3] - rect[1] < MIN_EDIT_SIZE) {
    if (handle === 'sw' || handle === 'se') rect[1] = rect[3] - MIN_EDIT_SIZE
    else rect[3] = rect[1] + MIN_EDIT_SIZE
  }
  return rect
}

function sameStyle(style: EditStyle): EditStyle {
  return { ...style }
}

export function EditLayer(props: EditLayerProps) {
  const {
    page,
    geom,
    scale,
    width,
    height,
    tool,
    style,
    author,
    edits,
    selectedId,
    pending,
    measureScale,
    formFields,
    formValues,
    formActive,
    onSelect,
    onAdd,
    onReplace,
    onUpdate,
    onRemove,
    onForm,
    onConsumePending,
    onRequestLink,
    t,
  } = props
  const layerRef = useRef<HTMLDivElement>(null)
  const gestureRef = useRef<Gesture | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editorValue, setEditorValue] = useState('')
  const editorRef = useRef<HTMLTextAreaElement>(null)
  const cancelEditRef = useRef(false)

  const pageEdits = edits.filter((edit) => edit.page === page)
  const selected = pageEdits.find((edit) => edit.id === selectedId) ?? null

  const localPoint = useCallback(
    (event: { clientX: number; clientY: number }): Point => {
      const rect = layerRef.current?.getBoundingClientRect()
      if (!rect) return [0, 0]
      return [(event.clientX - rect.left) / scale, (event.clientY - rect.top) / scale]
    },
    [scale],
  )

  const pdfPoint = useCallback(
    (event: { clientX: number; clientY: number }): Point => {
      const [x, y] = localPoint(event)
      return viewToPdf(geom, x, y)
    },
    [geom, localPoint],
  )

  const editing =
    editingId === null ? null : pageEdits.find((edit) => edit.id === editingId) ?? null

  useEffect(() => {
    if (!editing) return
    const value = (('text' in editing ? editing.text : editing.note) ?? '') as string
    setEditorValue(value)
    window.setTimeout(() => {
      editorRef.current?.focus()
      editorRef.current?.select()
    }, 0)
  }, [editingId]) // eslint-disable-line react-hooks/exhaustive-deps

  const commitEditor = useCallback(() => {
    if (cancelEditRef.current) {
      cancelEditRef.current = false
      return
    }
    if (!editing) return
    const text = editorValue
    const kind = editing.kind
    if (!text.trim() && (kind === 'text' || kind === 'note' || kind === 'stamp' || kind === 'formfill')) {
      onRemove(editing.id)
    } else if (kind === 'text' || kind === 'note' || kind === 'stamp' || kind === 'formfill') {
      onUpdate(editing.id, { text })
    } else {
      onUpdate(editing.id, { note: text })
    }
    setEditingId(null)
  }, [editing, editorValue, onRemove, onUpdate])

  const addPlaced = useCallback(
    (edit: PdfEdit, editText = false): void => {
      onAdd(edit)
      onSelect(edit.id)
      if (editText) setEditingId(edit.id)
    },
    [onAdd, onSelect],
  )

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    if (event.target instanceof Element && event.target.closest('.pdf-form-field')) return
    event.preventDefault()
    layerRef.current?.setPointerCapture?.(event.pointerId)
    const point = pdfPoint(event)
    const now = Date.now()

    if (tool === 'select') {
      if (selected) {
        const handle = handleRects(editBounds(selected)).find(({ rect }) => {
          const css = pdfRectToCss(geom, rect, scale)
          const [lx, ly] = localPoint(event)
          const pad = HANDLE_SIZE / 2
          return (
            lx >= css.left - pad &&
            lx <= css.left + pad &&
            ly >= css.top - pad &&
            ly <= css.top + pad
          )
        })
        if (handle) {
          gestureRef.current = {
            kind: 'resize',
            edit: selected,
            origin: editBounds(selected),
            handle: handle.handle,
            start: point,
          }
          setDraft({ kind: 'resize', edit: selected, rect: editBounds(selected) })
          return
        }
      }
      const hit = hitEdit(pageEdits, page, point, 4 / Math.max(0.2, scale))
      if (hit) {
        onSelect(hit.id)
        gestureRef.current = { kind: 'move', edit: hit, start: point }
        setDraft({ kind: 'move', edit: hit, dx: 0, dy: 0 })
      } else {
        onSelect(null)
      }
      return
    }

    if (tool === 'form') return

    if (tool === 'ink') {
      const strokes: Point[][] = [[point]]
      gestureRef.current = { kind: 'ink', strokes }
      setDraft({ kind: 'ink', strokes })
      return
    }

    if (DRAG_TOOLS.has(tool)) {
      gestureRef.current = { kind: 'drag', tool, start: point }
      setDraft({ kind: 'rect', tool, rect: [point[0], point[1], point[0], point[1]] })
      return
    }

    if (!POINT_TOOLS.has(tool)) return
    const rect = defaultEditRect(tool, point)
    if (tool === 'note') {
      const edit: NoteEdit = {
        id: newEditId('note'),
        kind: 'note',
        page,
        author,
        createdAt: now,
        style: sameStyle({ ...style, color: [1, 0.92, 0.55], opacity: 1, fontSize: Math.min(10, style.fontSize) }),
        rect,
        text: '',
      }
      addPlaced(edit, true)
      return
    }
    if (tool === 'stamp' && pending?.kind === 'stamp') {
      const edit: StampEdit = {
        id: newEditId('stamp'),
        kind: 'stamp',
        page,
        author,
        createdAt: now,
        style: sameStyle({ ...style, color: pending.preset.color, fontSize: Math.max(12, style.fontSize) }),
        rect,
        text: stampText(pending.preset),
        preset: pending.preset.id,
      }
      addPlaced(edit, true)
      onConsumePending()
      return
    }
    if (tool === 'signature' && pending?.kind === 'signature') {
      const edit: SignatureEdit = {
        id: newEditId('sig'),
        kind: 'signature',
        page,
        author,
        createdAt: now,
        style: sameStyle({ ...style, strokeWidth: Math.max(1.8, style.strokeWidth) }),
        rect,
        strokes: placeSignatureStrokes(pending.strokes, rect),
        ...(pending.text ? { text: pending.text } : {}),
      }
      addPlaced(edit, Boolean(pending.text))
      onConsumePending()
      return
    }
    if (tool === 'image' && pending?.kind === 'image') {
      if (pending.cover) {
        onAdd({
          id: newEditId('whiteout'),
          kind: 'shape',
          shape: 'whiteout',
          page,
          author,
          createdAt: now,
          style: sameStyle({ ...style, color: [1, 1, 1], opacity: 1 }),
          rect,
          fill: true,
        })
      }
      addPlaced({
        id: newEditId('img'),
        kind: 'image',
        page,
        author,
        createdAt: now,
        style: sameStyle(style),
        rect,
        dataUrl: pending.dataUrl,
        name: pending.name,
      })
      onConsumePending()
    }
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const gesture = gestureRef.current
    if (!gesture) return
    const point = pdfPoint(event)
    if (gesture.kind === 'drag') {
      setDraft({ kind: 'rect', tool: gesture.tool, rect: rectFromPoints(gesture.start, point) })
      return
    }
    if (gesture.kind === 'ink') {
      const stroke = gesture.strokes[gesture.strokes.length - 1]!
      const last = stroke[stroke.length - 1]!
      const min = 1.2 / Math.max(0.2, scale)
      if (Math.hypot(point[0] - last[0], point[1] - last[1]) < min) return
      stroke.push(point)
      setDraft({ kind: 'ink', strokes: gesture.strokes.map((item) => item.slice()) })
      return
    }
    if (gesture.kind === 'move') {
      setDraft({
        kind: 'move',
        edit: gesture.edit,
        dx: point[0] - gesture.start[0],
        dy: point[1] - gesture.start[1],
      })
      return
    }
    setDraft({
      kind: 'resize',
      edit: gesture.edit,
      rect: resizeTo(gesture.origin, gesture.handle, point),
    })
  }

  const finish = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const gesture = gestureRef.current
    gestureRef.current = null
    if (!gesture) return
    layerRef.current?.releasePointerCapture?.(event.pointerId)
    if (gesture.kind === 'move' && draft?.kind === 'move') {
      if (Math.abs(draft.dx) > 0.5 || Math.abs(draft.dy) > 0.5) {
        onReplace(translateEdit(gesture.edit, draft.dx, draft.dy))
      }
      setDraft(null)
      return
    }
    if (gesture.kind === 'resize' && draft?.kind === 'resize') {
      onReplace(resizeEdit(gesture.edit, draft.rect))
      setDraft(null)
      return
    }
    if (gesture.kind === 'ink') {
      const strokes = gesture.strokes.filter((stroke) => stroke.length > 0)
      if (strokes.length > 0) {
        addPlaced({
          id: newEditId('ink'),
          kind: 'ink',
          page,
          author,
          createdAt: Date.now(),
          style: sameStyle(style),
          strokes,
        })
      }
      setDraft(null)
      return
    }
    if (gesture.kind === 'drag') {
      const rect = draft?.kind === 'rect' ? draft.rect : null
      if (!rect) {
        setDraft(null)
        return
      }
      let edit: PdfEdit | null
      if (gesture.tool === 'link') {
        onRequestLink(rect)
        setDraft(null)
        return
      }
      if (gesture.tool === 'formfield') {
        if (pending?.kind === 'formfield') {
          addPlaced({
            id: newEditId('field'),
            kind: 'formfield',
            page,
            author,
            createdAt: Date.now(),
            style: sameStyle(style),
            rect,
            spec: pending.spec,
          })
          onConsumePending()
        }
        setDraft(null)
        return
      }
      if (gesture.tool === 'text') {
        const tiny = Math.abs(rect[2] - rect[0]) < 20 || Math.abs(rect[3] - rect[1]) < 12
        const box = tiny
          ? ([rect[0], rect[1], rect[0] + 200, rect[1] + Math.max(28, style.fontSize * 2.4)] as Rect)
          : rect
        edit = dragEdit('text', page, box, style, { author, text: '' })
      } else if (gesture.tool === 'measure') {
        edit = dragEdit('measure', page, rect, style, {
          author,
          scale: measureScale.scale,
          unit: measureScale.unit,
        })
      } else {
        edit = dragEdit(gesture.tool, page, rect, style, { author })
      }
      if (edit) {
        const textEdit = edit.kind === 'text' || edit.kind === 'note'
        addPlaced(edit, textEdit)
      }
      setDraft(null)
      return
    }
    setDraft(null)
  }

  const onDoubleClick = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const point = pdfPoint(event)
    const hit = hitEdit(pageEdits, page, point, 4 / Math.max(0.2, scale))
    if (!hit) return
    if (hit.kind === 'text' || hit.kind === 'note' || hit.kind === 'stamp' || hit.kind === 'formfill') {
      onSelect(hit.id)
      setEditingId(hit.id)
    }
  }

  const rendered = pageEdits.map((edit) => {
    if (draft?.kind === 'move' && draft.edit.id === edit.id) {
      return translateEdit(edit, draft.dx, draft.dy)
    }
    if (draft?.kind === 'resize' && draft.edit.id === edit.id) {
      return resizeEdit(edit, draft.rect)
    }
    return edit
  })

  const bounds = selected ? editBounds(selected) : null

  return (
    <div
      ref={layerRef}
      className={`pdf-edit-layer${tool === 'select' ? ' is-select' : ''}`}
      style={{ width, height, cursor: tool === 'select' ? 'default' : 'crosshair' }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finish}
      onPointerCancel={finish}
      onDoubleClick={onDoubleClick}
      data-tool={tool}
    >
      <div className="pdf-edit-ink" aria-hidden="true">
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
          {rendered
            .filter((edit) => edit.kind === 'ink' || edit.kind === 'signature')
            .map((edit) => (
              <g key={edit.id}>
                {(edit.kind === 'ink' || edit.kind === 'signature'
                  ? edit.strokes
                  : []
                ).map((stroke, index) => (
                  <polyline
                    key={index}
                    points={stroke
                      .map(([x, y]) => {
                        const [vx, vy] = pdfToView(geom, x, y)
                        return `${vx * scale},${vy * scale}`
                      })
                      .join(' ')}
                    fill="none"
                    stroke={rgbToCss(edit.style.color)}
                    strokeOpacity={edit.style.opacity}
                    strokeWidth={Math.max(1, edit.style.strokeWidth * scale)}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                ))}
              </g>
            ))}
          {draft?.kind === 'ink' &&
            draft.strokes.map((stroke, index) => (
              <polyline
                key={`draft-${index}`}
                points={stroke
                  .map(([x, y]) => {
                    const [vx, vy] = pdfToView(geom, x, y)
                    return `${vx * scale},${vy * scale}`
                  })
                  .join(' ')}
                fill="none"
                stroke={rgbToCss(style.color)}
                strokeOpacity={style.opacity}
                strokeWidth={Math.max(1, style.strokeWidth * scale)}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}
          {rendered
            .filter((edit) => edit.kind === 'measure')
            .map((edit) => {
              if (edit.kind !== 'measure') return null
              const [ax, ay] = pdfToView(geom, edit.from[0], edit.from[1])
              const [bx, by] = pdfToView(geom, edit.to[0], edit.to[1])
              return (
                <g key={edit.id}>
                  <line
                    x1={ax * scale}
                    y1={ay * scale}
                    x2={bx * scale}
                    y2={by * scale}
                    stroke={rgbToCss(edit.style.color)}
                    strokeWidth={Math.max(1, edit.style.strokeWidth * scale)}
                  />
                </g>
              )
            })}
          {rendered
            .filter((edit) => edit.kind === 'shape' && edit.shape === 'arrow')
            .map((edit) => {
              if (edit.kind !== 'shape') return null
              const [x1, y1] = pdfToView(geom, edit.rect[0], edit.rect[1])
              const [x2, y2] = pdfToView(geom, edit.rect[2], edit.rect[3])
              const angle = Math.atan2(y2 - y1, x2 - x1)
              const head = Math.min(14, Math.max(8, Math.hypot(x2 - x1, y2 - y1) * 0.18))
              const points = [0, 1]
                .map((sign) => {
                  const theta = angle + Math.PI + sign * Math.PI * 0.2
                  return `${(x2 + head * Math.cos(theta)) * scale},${(y2 + head * Math.sin(theta)) * scale}`
                })
                .join(' ')
              return (
                <g key={edit.id}>
                  <line
                    x1={x1 * scale}
                    y1={y1 * scale}
                    x2={x2 * scale}
                    y2={y2 * scale}
                    stroke={rgbToCss(edit.style.color)}
                    strokeWidth={Math.max(1, edit.style.strokeWidth * scale)}
                  />
                  <polyline points={`${x2 * scale},${y2 * scale} ${points}`} fill={rgbToCss(edit.style.color)} />
                </g>
              )
            })}
          {rendered
            .filter((edit) => edit.kind === 'markup' && edit.markup === 'squiggly')
            .flatMap((edit) => {
              if (edit.kind !== 'markup') return []
              return edit.rects.map((rect, index) => {
                const [vx1, vy1] = pdfToView(geom, rect[0], rect[1])
                const [vx2, vy2] = pdfToView(geom, rect[2], rect[3])
                const left = Math.min(vx1, vx2)
                const bottom = Math.max(vy1, vy2)
                const w = Math.abs(vx2 - vx1)
                const step = 4
                const amplitude = 1.6
                let path = ''
                let x = 0
                let up = true
                while (x < w) {
                  const next = Math.min(x + step, w)
                  path += `${x === 0 ? 'M' : 'L'}${(left + x) * scale},${(bottom - (up ? -amplitude : amplitude)) * scale} `
                  x = next
                  up = !up
                }
                return (
                  <path
                    key={`${edit.id}-${index}`}
                    d={path}
                    fill="none"
                    stroke={rgbToCss(edit.style.color)}
                    strokeWidth={Math.max(1, edit.style.strokeWidth * scale)}
                  />
                )
              })
            })}
        </svg>
      </div>

      {rendered.map((edit) => (
        <EditView key={edit.id} edit={edit} geom={geom} scale={scale} />
      ))}

      {draft?.kind === 'rect' && (
        <div
          className="pdf-edit-preview"
          style={previewStyle(draft.tool, draft.rect, geom, scale, style)}
        />
      )}
      {draft?.kind === 'resize' && (
        <div
          className="pdf-edit-preview is-resize"
          style={pdfRectToCss(geom, draft.rect, scale) as CSSProperties}
        />
      )}

      {selected && bounds && !editing && (
        <div className="pdf-edit-selection" style={pdfRectToCss(geom, bounds, scale) as CSSProperties}>
          {handleRects(bounds).map(({ handle, rect }) => {
            const css = pdfRectToCss(geom, rect, scale)
            return (
              <span
                key={handle}
                className={`pdf-edit-handle is-${handle}`}
                style={{
                  left: css.left - HANDLE_SIZE / 2,
                  top: css.top - HANDLE_SIZE / 2,
                  width: HANDLE_SIZE,
                  height: HANDLE_SIZE,
                }}
              />
            )
          })}
        </div>
      )}

      {editing && (
        <textarea
          ref={editorRef}
          className="pdf-edit-textarea"
          style={{
            ...(pdfRectToCss(geom, editBounds(editing), scale) as CSSProperties),
            fontSize: `${Math.max(9, ('style' in editing ? editing.style.fontSize : 12) * scale)}px`,
          }}
          value={editorValue}
          onChange={(event) => setEditorValue(event.target.value)}
          onBlur={commitEditor}
          onPointerDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            event.stopPropagation()
            if (event.key === 'Escape') {
              event.preventDefault()
              cancelEditRef.current = true
              setEditingId(null)
            } else if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              commitEditor()
            }
          }}
        />
      )}

      <FormLayer
        geom={geom}
        scale={scale}
        page={page}
        fields={formFields}
        values={formValues}
        active={formActive}
        onValue={onForm}
        t={t}
      />
    </div>
  )
}

function previewStyle(
  tool: ToolId,
  rect: Rect,
  geom: PageGeom,
  scale: number,
  style: EditStyle,
): CSSProperties {
  const css = pdfRectToCss(geom, rect, scale) as CSSProperties
  const markup = tool === 'highlight' || tool === 'underline' || tool === 'strikeout'
  return {
    ...css,
    border: `1px dashed ${rgbToCss(style.color)}`,
    background: markup ? rgbToCss(style.color, 0.18) : 'transparent',
  }
}

function EditView({ edit, geom, scale }: { edit: PdfEdit; geom: PageGeom; scale: number }) {
  const bounds = editBounds(edit)
  const css = pdfRectToCss(geom, bounds, scale) as CSSProperties
  const color = rgbToCss(edit.style.color)
  const opacity = edit.style.opacity
  const base: CSSProperties = { ...css, color, opacity }

  if (edit.kind === 'markup') {
    return (
      <>
        {edit.rects.map((rect, index) => {
          const rectCss = pdfRectToCss(geom, rect, scale) as CSSProperties
          if (edit.markup === 'highlight') {
            return (
              <div
                key={index}
                className="pdf-edit-markup is-highlight"
                style={{ ...rectCss, background: rgbToCss(edit.style.color, edit.style.opacity) }}
              />
            )
          }
          if (edit.markup === 'underline' || edit.markup === 'strikeout') {
            return (
              <div
                key={index}
                className={`pdf-edit-markup is-${edit.markup}`}
                style={{ ...rectCss, borderBottomColor: color, color }}
              />
            )
          }
          return null
        })}
      </>
    )
  }
  if (edit.kind === 'shape') {
    if (edit.shape === 'arrow') return null
    return (
      <div
        className={`pdf-edit-shape is-${edit.shape}`}
        style={{
          ...base,
          background:
            edit.fill || edit.shape === 'whiteout' || edit.shape === 'redact'
              ? rgbToCss(
                  edit.shape === 'whiteout'
                    ? [1, 1, 1]
                    : edit.shape === 'redact'
                      ? [0, 0, 0]
                      : edit.style.color,
                  edit.shape === 'redact' || edit.shape === 'whiteout' ? 1 : edit.style.opacity,
                )
              : 'transparent',
          border:
            edit.shape === 'ellipse' || edit.shape === 'rect'
            ? `${Math.max(1, edit.style.strokeWidth * scale)}px solid ${color}`
            : 'none',
          borderRadius: edit.shape === 'ellipse' ? '50%' : 0,
        }}
      />
    )
  }
  if (edit.kind === 'note') {
    return (
      <div
        className="pdf-edit-note"
        style={{
          ...base,
          background: rgbToCss(edit.style.color, 0.95),
          color: '#2f2606',
          borderColor: 'rgba(120, 90, 20, .55)',
          fontSize: `${Math.max(8, edit.style.fontSize * scale)}px`,
        }}
      >
        {edit.text}
      </div>
    )
  }
  if (edit.kind === 'text' || edit.kind === 'formfill') {
    return (
      <div
        className={`pdf-edit-text${edit.kind === 'formfill' ? ' is-form-fill' : ''}`}
        style={{
          ...base,
          fontSize: `${Math.max(7, edit.style.fontSize * scale)}px`,
          textAlign: edit.kind === 'text' ? edit.align : 'left',
        }}
      >
        {edit.text}
      </div>
    )
  }
  if (edit.kind === 'stamp') {
    return (
      <div
        className="pdf-edit-stamp"
        style={{
          ...base,
          borderColor: color,
          fontSize: `${Math.max(7, edit.style.fontSize * scale)}px`,
        }}
      >
        {edit.text}
      </div>
    )
  }
  if (edit.kind === 'image') {
    return <img className="pdf-edit-image" src={edit.dataUrl} style={base} alt={edit.name ?? ''} />
  }
  if (edit.kind === 'formfield') {
    return (
      <div className="pdf-edit-formfield" style={base}>
        {edit.spec.name} · {edit.spec.fieldType}
      </div>
    )
  }
  if (edit.kind === 'link') {
    return (
      <div className="pdf-edit-link" style={base}>
        {edit.url ?? (edit.destPage ? `→ p.${edit.destPage}` : '')}
      </div>
    )
  }
  if (edit.kind === 'measure') {
    const [ax, ay] = pdfToView(geom, edit.from[0], edit.from[1])
    const [bx, by] = pdfToView(geom, edit.to[0], edit.to[1])
    return (
      <div
        className="pdf-edit-measure-label"
        style={{
          ...base,
          left: ((ax + bx) / 2) * scale + 6,
          top: ((ay + by) / 2) * scale - 8,
        }}
      >
        {measurePreview(edit)}
      </div>
    )
  }
  return null
}

function measurePreview(edit: Extract<PdfEdit, { kind: 'measure' }>): string {
  const length = Math.hypot(edit.to[0] - edit.from[0], edit.to[1] - edit.from[1])
  const unit = edit.unit || 'pt'
  const value = length * edit.scale
  const digits = Math.abs(value) >= 100 ? 0 : Math.abs(value) >= 10 ? 1 : 2
  return `${value.toFixed(digits).replace(/\.?0+$/, '')} ${unit}`
}

