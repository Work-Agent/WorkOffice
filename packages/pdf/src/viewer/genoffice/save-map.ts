// ─── GenOffice SavePdfRequest → WorkStudio PdfEdit ───────────────────
//
// 上游 renderer 的保存请求是 main 进程的协议；这里把它翻译成
// shared/edit 的 PdfEdit，再交给 applyPdfEdits。Phase 1 先覆盖：
//   - 文本标注 markups
//   - 绘图 drawings（ink / rect / ellipse / line / arrow / note / link / image / measure）
//   - stamps → 图片
//   - formValues
// note 走真实 /Text annotation（带 /IRT 回复），不再扁平化。
//
// 未映射的字段会进 unsupported；host 拒绝整次保存，避免静默丢数据。

import type { FormValue, FormFieldType } from '../../shared/edit/edit-state'
import type {
  EditStyle,
  PdfEdit,
  Point,
  Rect,
  Rgb,
} from '../../shared/edit/annotations'
import type {
  AnnotDeleteSpec,
  NoteUpdateSpec,
} from '../../shared/edit/edit-apply'

export interface SaveMapping {
  edits: PdfEdit[]
  form?: Record<string, FormValue>
  deletes: AnnotDeleteSpec[]
  noteUpdates: NoteUpdateSpec[]
  unsupported: string[]
}

type AnyRecord = Record<string, unknown>

const isRecord = (value: unknown): value is AnyRecord =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

function nonEmpty(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) {
    return Object.keys(value).length > 0 || nonEmpty(value['add']) || nonEmpty(value['remove'])
  }
  return true
}

function colorOf(value: unknown, fallback: Rgb = [0.1, 0.1, 0.1]): Rgb {
  if (!Array.isArray(value) || value.length < 3) return fallback
  const out = value.slice(0, 3).map((item) => Number(item))
  return out.every((item) => Number.isFinite(item)) ? (out as Rgb) : fallback
}

function styleOf(
  color: unknown,
  width: unknown,
  opacity = 1,
  fontSize = 12,
): EditStyle {
  return {
    color: colorOf(color),
    opacity: Math.min(1, Math.max(0, Number(opacity) || 0)),
    strokeWidth: Math.max(0.1, Number(width) || 1.5),
    fontSize: Math.max(4, Number(fontSize) || 12),
  }
}

function rectOfQuad(quad: unknown): Rect | null {
  if (!Array.isArray(quad)) return null
  const values = quad.map((value) => Number(value))
  if (values.length === 4) return values as Rect
  if (values.length !== 8 || values.some((value) => !Number.isFinite(value))) return null
  const xs = [values[0]!, values[2]!, values[4]!, values[6]!]
  const ys = [values[1]!, values[3]!, values[5]!, values[7]!]
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

function rectOfPoints(points: readonly Point[]): Rect {
  const xs = points.map((point) => point[0])
  const ys = points.map((point) => point[1])
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

function pathOf(raw: unknown): Point[] {
  if (!Array.isArray(raw)) return []
  const values = raw.map((value) => Number(value))
  const points: Point[] = []
  for (let i = 0; i + 1 < values.length; i += 2) {
    if (Number.isFinite(values[i]) && Number.isFinite(values[i + 1])) {
      points.push([values[i]!, values[i + 1]!])
    }
  }
  return points
}

function formType(kind: unknown): FormFieldType {
  return kind === 'checkbox' || kind === 'radio' || kind === 'choice' ? kind : 'text'
}

function mapFormValues(raw: unknown): Record<string, FormValue> | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: Record<string, FormValue> = {}
  for (const item of raw) {
    if (!isRecord(item) || typeof item['name'] !== 'string') continue
    const type = formType(item['kind'])
    const name = item['name']
    out[name] = {
      field: name,
      type,
      value:
        type === 'checkbox' || type === 'radio'
          ? Boolean(item['checked'])
          : String(item['value'] ?? ''),
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function mapSaveRequest(request: AnyRecord, now = Date.now()): SaveMapping {
  const edits: PdfEdit[] = []
  const deletes: AnnotDeleteSpec[] = []
  const noteUpdates: NoteUpdateSpec[] = []
  const unsupported: string[] = []
  const author = typeof request['annotationAuthor'] === 'string' ? request['annotationAuthor'] : 'WorkStudio'
  let order = 0
  const nextTime = (): number => now + order++ / 1000

  for (const raw of Array.isArray(request['markups']) ? request['markups'] : []) {
    if (!isRecord(raw)) continue
    const page = Number(raw['pageIndex'])
    const quads = Array.isArray(raw['quads']) ? raw['quads'] : []
    const rects = quads.map(rectOfQuad).filter((rect): rect is Rect => rect !== null)
    if (!Number.isInteger(page) || rects.length === 0) continue
    edits.push({
      id: `genoffice-markup-${order++}`,
      kind: 'markup',
      page: page + 1,
      author,
      createdAt: nextTime(),
      style: styleOf(raw['color'], 1, 0.9),
      markup:
        raw['type'] === 'underline' ||
        raw['type'] === 'strikeout' ||
        raw['type'] === 'squiggly'
          ? raw['type']
          : 'highlight',
      rects,
    })
  }

  for (const raw of Array.isArray(request['drawings']) ? request['drawings'] : []) {
    if (!isRecord(raw)) continue
    const page = Number(raw['pageIndex'])
    if (!Number.isInteger(page)) continue
    const createdAt = Number.isFinite(Number(raw['createdMs'])) ? Number(raw['createdMs']) : nextTime()
    const color = raw['color']
    const width = raw['width']
    switch (raw['kind']) {
      case 'ink': {
        const paths = Array.isArray(raw['paths']) ? raw['paths'].map(pathOf).filter((path) => path.length > 0) : []
        if (paths.length === 0) break
        edits.push({
          id: `genoffice-ink-${order++}`,
          kind: 'ink',
          page: page + 1,
          author,
          createdAt,
          style: styleOf(color, width),
          strokes: paths,
        })
        break
      }
      case 'rect':
      case 'ellipse': {
        const rect = rectOfQuad(raw['rect'])
        if (!rect) break
        edits.push({
          id: `genoffice-shape-${order++}`,
          kind: 'shape',
          page: page + 1,
          author,
          createdAt,
          style: styleOf(color, width),
          shape: raw['kind'],
          rect,
          fill: false,
        })
        break
      }
      case 'line':
      case 'arrow': {
        const from = pathOf(raw['from'])
        const to = pathOf(raw['to'])
        if (from.length === 0 || to.length === 0) break
        edits.push({
          id: `genoffice-shape-${order++}`,
          kind: 'shape',
          page: page + 1,
          author,
          createdAt,
          style: styleOf(color, width),
          shape: 'arrow',
          rect: rectOfPoints([from[0]!, to[0]!]),
          fill: false,
        })
        break
      }
      case 'measure': {
        const from = pathOf(raw['from'])
        const to = pathOf(raw['to'])
        if (from.length === 0 || to.length === 0) break
        edits.push({
          id: `genoffice-measure-${order++}`,
          kind: 'measure',
          page: page + 1,
          author,
          createdAt,
          style: styleOf(color, width),
          from: from[0]!,
          to: to[0]!,
          scale: 1,
          unit: 'pt',
        })
        break
      }
      case 'note': {
        const at = pathOf(raw['at'])
        const contents = typeof raw['contents'] === 'string' ? raw['contents'] : ''
        if (at.length === 0 || !contents) break
        const [x, y] = at[0]!
        const localId = typeof raw['localId'] === 'string' ? raw['localId'] : `note-${order}`
        const saved = isRecord(raw['replyToSaved']) ? raw['replyToSaved'] : null
        edits.push({
          id: localId,
          kind: 'note',
          page: page + 1,
          author: typeof raw['author'] === 'string' ? raw['author'] : author,
          createdAt,
          style: styleOf(color, 1, 1, 10),
          rect: [x, y - 18, x + 18, y],
          text: contents,
          annotation: true,
          ...(typeof raw['replyToLocalId'] === 'string'
            ? { replyTo: raw['replyToLocalId'] }
            : {}),
          ...(saved
            ? {
                replyToSaved: {
                  objNum: Number(saved['objNum']) || 0,
                  rect: rectOfQuad(saved['rect']) ?? [x, y - 18, x + 18, y],
                  contents: typeof saved['contents'] === 'string' ? saved['contents'] : '',
                  ...(typeof saved['subtype'] === 'string' ? { subtype: saved['subtype'] } : {}),
                },
              }
            : {}),
        })
        break
      }
      case 'link': {
        const rect = rectOfQuad(raw['rect'])
        if (!rect) break
        edits.push({
          id: `genoffice-link-${order++}`,
          kind: 'link',
          page: page + 1,
          author,
          createdAt,
          style: styleOf(color, width),
          rect,
          ...(typeof raw['url'] === 'string' ? { url: raw['url'] } : {}),
          ...(Number.isInteger(Number(raw['destPage'])) ? { destPage: Number(raw['destPage']) } : {}),
        })
        break
      }
      case 'image': {
        const rect = rectOfQuad(raw['rect'])
        if (!rect || typeof raw['image'] !== 'string') break
        edits.push({
          id: `genoffice-image-${order++}`,
          kind: 'image',
          page: page + 1,
          author,
          createdAt,
          style: styleOf(color, width),
          rect,
          dataUrl: `data:image/png;base64,${raw['image']}`,
        })
        break
      }
      case 'caret':
      case 'polygon':
        unsupported.push(`drawings.${String(raw['kind'])}`)
        break
      default:
        break
    }
  }

  for (const raw of Array.isArray(request['stamps']) ? request['stamps'] : []) {
    if (!isRecord(raw)) continue
    const page = Number(raw['pageIndex'])
    const rect = rectOfQuad(raw['rect'])
    if (!Number.isInteger(page) || !rect || typeof raw['image'] !== 'string') continue
    edits.push({
      id: `genoffice-stamp-${order++}`,
      kind: 'image',
      page: page + 1,
      author,
      createdAt: nextTime(),
      style: styleOf([0, 0, 0], 1, Number(raw['opacity']) || 1),
      rect,
      dataUrl: `data:image/png;base64,${raw['image']}`,
    })
  }

  for (const raw of Array.isArray(request['annotDeletes']) ? request['annotDeletes'] : []) {
    if (!isRecord(raw)) continue
    const page = Number(raw['pageIndex'])
    const rect = rectOfQuad(raw['rect'])
    if (!Number.isInteger(page) || !rect) continue
    deletes.push({
      page: page + 1,
      subtype: typeof raw['subtype'] === 'string' ? raw['subtype'] : 'note',
      rect,
      ...(typeof raw['contents'] === 'string' ? { contents: raw['contents'] } : {}),
    })
  }

  for (const raw of Array.isArray(request['noteEdits']) ? request['noteEdits'] : []) {
    if (!isRecord(raw)) continue
    const page = Number(raw['pageIndex'])
    const rect = rectOfQuad(raw['rect'])
    if (!Number.isInteger(page) || !rect) continue
    if (typeof raw['contents'] !== 'string' || typeof raw['oldContents'] !== 'string') continue
    noteUpdates.push({
      page: page + 1,
      rect,
      oldContents: raw['oldContents'],
      contents: raw['contents'],
      ...(typeof raw['subtype'] === 'string' ? { subtype: raw['subtype'] } : {}),
    })
  }

  for (const key of [
    'textEdits',
    'textEdits',
    'textInserts',
    'imageEdits',
    'staticFormFills',
    'formFields',
    'blankPages',
    'formWidgetEdits',
    'rotations',
    'deletedPages',
    'pageOrder',
    'redactions',
    'attachments',
    'metadata',
    'outline',
    'encryption',
    'decryption',
    'protectionDirty',
  ]) {
    if (nonEmpty(request[key])) unsupported.push(key)
  }

  edits.sort((a, b) => a.createdAt - b.createdAt)
  const form = mapFormValues(request['formValues'])
  return {
    edits,
    ...(form ? { form } : {}),
    deletes,
    noteUpdates,
    unsupported: [...new Set(unsupported)],
  }
}
