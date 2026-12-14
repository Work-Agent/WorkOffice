// ─── 文件里已有注释的读取（PDF.js annotations → 评论侧栏） ───────────
//
// 只读：把 PDF 自带的 markup / note / freetext / stamp / ink 列出来，用于
// 查看与跳转。删除/修改已有注释需要 main（annot-delete），不在页面侧做。

import type { PDFDocumentProxy } from 'pdfjs-dist'
import { normalizeRect, type Rect, type Rgb } from '../../shared/edit/annotations'

export type SavedAnnotationKind =
  | 'highlight'
  | 'underline'
  | 'squiggly'
  | 'strikeout'
  | 'note'
  | 'text'
  | 'stamp'
  | 'ink'
  | 'unknown'

export interface SavedAnnotation {
  id: string
  /** 1-based */
  page: number
  kind: SavedAnnotationKind
  text: string
  author?: string
  modifiedAt?: number
  replyTo?: string
  rects: Rect[]
  color?: Rgb
}

const BY_ANNOTATION_TYPE: Record<number, SavedAnnotationKind> = {
  1: 'note',
  3: 'text',
  9: 'highlight',
  10: 'underline',
  11: 'squiggly',
  12: 'strikeout',
  13: 'stamp',
  15: 'ink',
}

const BY_SUBTYPE: Record<string, SavedAnnotationKind> = {
  Text: 'note',
  FreeText: 'text',
  Highlight: 'highlight',
  Underline: 'underline',
  Squiggly: 'squiggly',
  StrikeOut: 'strikeout',
  Stamp: 'stamp',
  Ink: 'ink',
}

const SKIP_ANNOTATION_TYPES = new Set([2, 19, 20]) // Link / Popup / Widget

interface RawAnnotation {
  id?: unknown
  annotationType?: unknown
  subtype?: unknown
  rect?: unknown
  quadPoints?: unknown
  contents?: unknown
  contentsObj?: { str?: unknown }
  titleObj?: { str?: unknown }
  title?: unknown
  modificationDate?: unknown
  color?: unknown
  inReplyTo?: unknown
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function numberOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function rectOf(value: unknown): Rect | null {
  if (!Array.isArray(value) && !(value instanceof Float32Array)) return null
  const array = Array.from(value as ArrayLike<number>)
  if (array.length < 4) return null
  return normalizeRect([array[0]!, array[1]!, array[2]!, array[3]!])
}

function quadRectsOf(value: unknown): Rect[] {
  if (!Array.isArray(value) && !(value instanceof Float32Array)) return []
  const flat = Array.from(value as ArrayLike<number>)
  const out: Rect[] = []
  for (let index = 0; index + 7 < flat.length; index += 8) {
    const xs = [flat[index]!, flat[index + 2]!, flat[index + 4]!, flat[index + 6]!]
    const ys = [flat[index + 1]!, flat[index + 3]!, flat[index + 5]!, flat[index + 7]!]
    out.push(normalizeRect([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]))
  }
  return out
}

function dateOf(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value) return undefined
  const match = /^D:(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?/.exec(value)
  if (match) {
    const [, year, month, day, hour = '00', minute = '00', second = '00'] = match
    const at = Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second),
    )
    return Number.isFinite(at) ? at : undefined
  }
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function colorOf(value: unknown): Rgb | undefined {
  if (!Array.isArray(value) && !(value instanceof Uint8ClampedArray)) return undefined
  const array = Array.from(value as ArrayLike<number>)
  if (array.length < 3) return undefined
  return [array[0]! / 255, array[1]! / 255, array[2]! / 255]
}

/** 把一条 PDF.js annotation 规约成侧栏条目；不支持的 subtype 返回 null。 */
export function savedAnnotationOf(raw: unknown, page: number, fallbackId = ''): SavedAnnotation | null {
  if (!raw || typeof raw !== 'object') return null
  const annotation = raw as RawAnnotation
  const type = Number(annotation.annotationType)
  if (SKIP_ANNOTATION_TYPES.has(type)) return null
  const subtype = textOf(annotation.subtype)
  const kind = BY_ANNOTATION_TYPE[type] ?? BY_SUBTYPE[subtype] ?? 'unknown'
  if (kind === 'unknown' && !textOf(annotation.contents) && !textOf(annotation.titleObj?.str)) {
    return null
  }
  const rects = quadRectsOf(annotation.quadPoints)
  const rect = rectOf(annotation.rect)
  if (rects.length === 0 && rect) rects.push(rect)
  const contents = textOf(annotation.contentsObj?.str) || textOf(annotation.contents)
  const author = textOf(annotation.titleObj?.str) || textOf(annotation.title) || undefined
  const modifiedAt = dateOf(annotation.modificationDate)
  const color = colorOf(annotation.color)
  const replyTo = textOf(annotation.inReplyTo) || undefined
  return {
    id: textOf(annotation.id) || fallbackId || `${page}-${kind}`,
    page,
    kind,
    text: contents,
    ...(author ? { author } : {}),
    ...(modifiedAt !== undefined ? { modifiedAt } : {}),
    ...(replyTo ? { replyTo } : {}),
    rects,
    ...(color ? { color } : {}),
  }
}

export interface SavedAnnotationsResult {
  items: SavedAnnotation[]
  truncated: boolean
}

/** 读取整份文档的已有注释；默认最多 200 页 / 2000 条。 */
export async function readSavedAnnotations(
  doc: PDFDocumentProxy,
  options: { maxPages?: number; maxItems?: number } = {},
): Promise<SavedAnnotationsResult> {
  const maxPages = Math.max(1, options.maxPages ?? 200)
  const maxItems = Math.max(1, options.maxItems ?? 2000)
  const total = Math.min(doc.numPages, maxPages)
  const items: SavedAnnotation[] = []
  let truncated = doc.numPages > maxPages
  for (let page = 1; page <= total; page += 1) {
    if (items.length >= maxItems) {
      truncated = true
      break
    }
    try {
      const proxy = await doc.getPage(page)
      const annotations = await proxy.getAnnotations({ intent: 'display' })
      annotations.forEach((annotation, index) => {
        if (items.length >= maxItems) {
          truncated = true
          return
        }
        const saved = savedAnnotationOf(annotation, page, `${page}-${index}`)
        if (saved) items.push(saved)
      })
    } catch {
      /* 单页注释读取失败不影响其它页 */
    }
  }
  return { items, truncated }
}

/** 把已有注释按 /IRT 展开成扁平列表（只做一层/多层缩进展示）。 */
export function flattenSavedAnnotationThreads(
  items: readonly SavedAnnotation[],
): Array<{ item: SavedAnnotation; depth: number }> {
  const byId = new Map(items.map((item) => [item.id, item]))
  const children = new Map<string, SavedAnnotation[]>()
  const roots: SavedAnnotation[] = []
  for (const item of items) {
    const parent = item.replyTo && byId.get(item.replyTo)
    if (!parent || parent.id === item.id) {
      roots.push(item)
      continue
    }
    const list = children.get(parent.id) ?? []
    list.push(item)
    children.set(parent.id, list)
  }
  const out: Array<{ item: SavedAnnotation; depth: number }> = []
  const seen = new Set<string>()
  const visit = (item: SavedAnnotation, depth: number): void => {
    if (seen.has(item.id)) return
    seen.add(item.id)
    out.push({ item, depth })
    for (const child of children.get(item.id) ?? []) visit(child, depth + 1)
  }
  for (const root of roots) visit(root, 0)
  for (const item of items) if (!seen.has(item.id)) visit(item, 0)
  return out
}

export function savedAnnotationLabelKey(kind: SavedAnnotationKind): string {
  return `savedAnnot${kind.charAt(0).toUpperCase()}${kind.slice(1)}`
}
