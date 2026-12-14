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
  FormWidgetEditSpec,
  NoteUpdateSpec,
} from '../../shared/edit/edit-apply'
import type { AttachmentOps } from '../../shared/edit/attachments'
import type { DocMetadata } from '../../shared/edit/metadata'
import type { PageOp } from '../../shared/edit/page-ops'
import type { OcrBakeLine } from '../../shared/edit/ocr-bake'

export interface SaveMapping {
  edits: PdfEdit[]
  form?: Record<string, FormValue>
  deletes: AnnotDeleteSpec[]
  noteUpdates: NoteUpdateSpec[]
  attachments?: AttachmentOps
  metadata?: DocMetadata
  pageOps?: PageOp[]
  formWidgetEdits?: FormWidgetEditSpec[]
  ocrTexts?: OcrBakeLine[]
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
  const attachmentAdds: NonNullable<AttachmentOps['add']> = []
  const attachmentRemoves: string[] = []
  const pageOps: PageOp[] = []
  const formWidgetEdits: FormWidgetEditSpec[] = []
  const ocrTexts: OcrBakeLine[] = []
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

  for (const raw of Array.isArray(request['imageEdits']) ? request['imageEdits'] : []) {
    if (!isRecord(raw) || raw['kind'] !== 'insertImage') {
      if (isRecord(raw)) unsupported.push(`imageEdits.${String(raw['kind'])}`)
      continue
    }
    const page = Number(raw['pageIndex'])
    const rect = rectOfQuad(raw['rect'])
    if (!Number.isInteger(page) || !rect || typeof raw['image'] !== 'string') continue
    edits.push({
      id: `genoffice-image-edit-${order++}`,
      kind: 'image',
      page: page + 1,
      author,
      createdAt: nextTime(),
      style: styleOf([0, 0, 0], 1, 1),
      rect,
      dataUrl: `data:image/png;base64,${raw['image']}`,
    })
  }

  for (const raw of Array.isArray(request['textEdits']) ? request['textEdits'] : []) {
    if (!isRecord(raw)) continue
    const page = Number(raw['pageIndex'])
    const rect = rectOfQuad(raw['rect'])
    const text = typeof raw['newText'] === 'string' ? raw['newText'] : ''
    if (!Number.isInteger(page) || !rect || !text) continue
    const size = Number(raw['newFontSize']) || Number(raw['fontSize']) || 12
    const color = Array.isArray(raw['newColor'])
      ? (raw['newColor'].slice(0, 3).map((item) => Number(item) / 255) as Rgb)
      : ([0.1, 0.1, 0.1] as Rgb)
    const at = nextTime()
    edits.push({
      id: `genoffice-text-cover-${order++}`,
      kind: 'shape',
      page: page + 1,
      author,
      createdAt: at,
      style: styleOf([1, 1, 1], 1, 1),
      shape: 'whiteout',
      rect,
      fill: true,
    })
    edits.push({
      id: `genoffice-text-${order++}`,
      kind: 'text',
      page: page + 1,
      author,
      createdAt: at + 0.0001,
      style: { color, opacity: 1, strokeWidth: 1, fontSize: size },
      rect,
      text,
      align: 'left',
    })
  }

  for (const raw of Array.isArray(request['textInserts']) ? request['textInserts'] : []) {
    if (!isRecord(raw)) continue
    const page = Number(raw['pageIndex'])
    const origin = pathOf(raw['origin'])
    const text = typeof raw['text'] === 'string' ? raw['text'] : ''
    const size = Number(raw['fontSize']) || 12
    if (!Number.isInteger(page) || origin.length === 0 || !text) continue
    const [x, y] = origin[0]!
    const width = Math.max(size, Math.min(600, text.length * size * 0.6))
    if (raw['invisible'] === true) {
      ocrTexts.push({ page: page + 1, text, rect: [x, y, x + width, y + size * 1.4], fontSize: size })
      continue
    }
    edits.push({
      id: `genoffice-text-insert-${order++}`,
      kind: 'text',
      page: page + 1,
      author,
      createdAt: nextTime(),
      style: {
        color: Array.isArray(raw['color'])
          ? (raw['color'].slice(0, 3).map((item) => Number(item)) as Rgb)
          : [0.1, 0.1, 0.1],
        opacity: 1,
        strokeWidth: 1,
        fontSize: size,
      },
      rect: [x, y, x + width, y + size * 1.5],
      text,
      align: raw['align'] === 'center' || raw['align'] === 'right' ? raw['align'] : 'left',
    })
  }

  const rawAttachments = request['attachments']
  if (isRecord(rawAttachments)) {
    for (const raw of Array.isArray(rawAttachments['add']) ? rawAttachments['add'] : []) {
      if (!isRecord(raw) || typeof raw['name'] !== 'string' || typeof raw['bytesBase64'] !== 'string') continue
      const binary = atob(raw['bytesBase64'])
      const bytes = new Uint8Array(binary.length)
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
      attachmentAdds.push({
        name: raw['name'],
        bytes,
        ...(typeof raw['description'] === 'string' ? { description: raw['description'] } : {}),
      })
    }
    for (const name of Array.isArray(rawAttachments['remove']) ? rawAttachments['remove'] : []) {
      if (typeof name === 'string') attachmentRemoves.push(name)
    }
  }

  const rawMetadata = request['metadata']
  const metadata = isRecord(rawMetadata)
    ? {
        ...(typeof rawMetadata['title'] === 'string' ? { title: rawMetadata['title'] } : {}),
        ...(typeof rawMetadata['author'] === 'string' ? { author: rawMetadata['author'] } : {}),
        ...(typeof rawMetadata['subject'] === 'string' ? { subject: rawMetadata['subject'] } : {}),
        ...(Array.isArray(rawMetadata['keywords'])
          ? { keywords: rawMetadata['keywords'].map((item) => String(item)) }
          : typeof rawMetadata['keywords'] === 'string'
            ? { keywords: rawMetadata['keywords'].split(/[,;，；\n]+/).map((item) => item.trim()).filter(Boolean) }
            : {}),
      }
    : undefined

  for (const raw of Array.isArray(request['formWidgetEdits']) ? request['formWidgetEdits'] : []) {
    if (!isRecord(raw) || typeof raw['fieldName'] !== 'string') continue
    const rect = rectOfQuad(raw['rect'])
    formWidgetEdits.push({
      fieldName: raw['fieldName'],
      ...(rect ? { rect } : {}),
      ...(raw['required'] === true ? { required: true } : {}),
      ...(raw['remove'] === true ? { remove: true } : {}),
    })
  }

  for (const raw of Array.isArray(request['formFields']) ? request['formFields'] : []) {
    if (!isRecord(raw)) continue
    const page = Number(raw['pageIndex'])
    const rect = rectOfQuad(raw['rect'])
    const name = typeof raw['name'] === 'string' ? raw['name'].trim() : ''
    const kind = raw['kind']
    if (!Number.isInteger(page) || !rect || !name) continue
    if (kind === 'signature') {
      unsupported.push('formFields.signature')
      continue
    }
    if (typeof raw['dateFormat'] === 'string' && raw['dateFormat']) {
      unsupported.push('formFields.dateFormat')
      continue
    }
    const fieldType =
      kind === 'checkbox' || kind === 'radio' || kind === 'choice' ? kind : 'text'
    const options = Array.isArray(raw['options'])
      ? raw['options'].map((item) => String(item))
      : typeof raw['exportValue'] === 'string'
        ? [raw['exportValue']]
        : undefined
    const checked = Boolean(raw['checked'])
    const value = typeof raw['value'] === 'string' ? raw['value'] : undefined
    edits.push({
      id: `genoffice-field-${order++}`,
      kind: 'formfield',
      page: page + 1,
      author,
      createdAt: nextTime(),
      style: styleOf([0.1, 0.45, 0.9], 1, 1, Number(raw['fontSize']) || 12),
      rect,
      spec: {
        fieldType: fieldType === 'choice' ? 'dropdown' : fieldType,
        name,
        ...(fieldType === 'checkbox'
          ? { defaultValue: checked ? 'true' : 'false' }
          : value !== undefined
            ? { defaultValue: value }
            : checked && typeof raw['exportValue'] === 'string' ? { defaultValue: raw['exportValue'] } : {}),
        ...(options && options.length > 0 ? { options } : {}),
        ...(raw['required'] === true ? { required: true } : {}),
        ...(raw['multiLine'] === true ? { multiLine: true } : {}),
        ...(Number(raw['maxLen']) > 0 ? { maxLength: Number(raw['maxLen']) } : {}),
        ...(Number(raw['fontSize']) > 0 ? { fontSize: Number(raw['fontSize']) } : {}),
        ...(raw['textAlignment'] === 'left' ||
        raw['textAlignment'] === 'center' ||
        raw['textAlignment'] === 'right'
          ? { align: raw['textAlignment'] }
          : {}),
      },
    })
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

  for (const raw of Array.isArray(request['rotations']) ? request['rotations'] : []) {
    if (!isRecord(raw)) continue
    const page = Number(raw['pageIndex'])
    const degrees = Number(raw['delta'])
    if (!Number.isInteger(page) || !Number.isFinite(degrees)) continue
    pageOps.push({ op: 'rotate', pages: [page + 1], degrees })
  }
  const deletedPages = Array.isArray(request['deletedPages'])
    ? request['deletedPages'].map((page) => Number(page)).filter((page) => Number.isInteger(page))
    : []
  if (deletedPages.length > 0) pageOps.push({ op: 'delete', pages: deletedPages.map((page) => page + 1) })
  if (Array.isArray(request['pageOrder']) && request['pageOrder'].length > 0) {
    pageOps.push({
      op: 'order',
      pages: request['pageOrder'].map((page) => Number(page) + 1).filter((page) => Number.isInteger(page)),
    })
  }
  for (const raw of Array.isArray(request['blankPages']) ? request['blankPages'] : []) {
    if (!isRecord(raw)) continue
    const page = Number(raw['pageIndex'])
    if (!Number.isInteger(page)) continue
    pageOps.push({
      op: 'insertBlank',
      at: page + 1,
      width: Number(raw['width']) || undefined,
      height: Number(raw['height']) || undefined,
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
    'staticFormFills',
    'redactions',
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
    ...(attachmentAdds.length > 0 || attachmentRemoves.length > 0
      ? { attachments: { add: attachmentAdds, remove: attachmentRemoves } }
      : {}),
    ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
    ...(pageOps.length > 0 ? { pageOps } : {}),
    ...(formWidgetEdits.length > 0 ? { formWidgetEdits } : {}),
    ...(ocrTexts.length > 0 ? { ocrTexts } : {}),
    unsupported: [...new Set(unsupported)],
  }
}
