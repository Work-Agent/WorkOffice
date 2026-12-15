// ─── PDF 编辑：标注模型（纯函数，页面 / engine / 测试共用） ──────────
//
// 坐标一律是 PDF user space（y 向上、绝对坐标，含 CropBox 原点与
// /UserUnit 的反算结果）。这样：
//   - 覆盖层用 pdfRectToCss(displayGeom, rect, scale) 直接落 CSS；
//   - 页面 /Rotate 变化时标注跟着页面内容一起转，不需要重算；
//   - 保存时 pdf-lib 的绘制坐标系与存储坐标完全一致。
//
// 页面号是「当前工作文档」的 1-based 页号；页操作（删页 / 重排）后由
// remapEditPages 统一改名。

export type Rgb = [number, number, number]
export type Point = [number, number]
export type Rect = [number, number, number, number]

export type MarkupType = 'highlight' | 'underline' | 'strikeout' | 'squiggly'
export type ShapeType = 'rect' | 'ellipse' | 'arrow' | 'whiteout' | 'redact'
export type TextAlign = 'left' | 'center' | 'right'

export type ToolId =
  | 'select'
  | 'highlight'
  | 'underline'
  | 'strikeout'
  | 'squiggly'
  | 'ink'
  | 'rect'
  | 'ellipse'
  | 'arrow'
  | 'whiteout'
  | 'redact'
  | 'note'
  | 'text'
  | 'stamp'
  | 'signature'
  | 'image'
  | 'form'
  | 'measure'
  | 'link'
  | 'formfield'

export interface EditStyle {
  color: Rgb
  opacity: number
  strokeWidth: number
  fontSize: number
}

interface EditBase {
  id: string
  /** 1-based 当前工作文档页号。 */
  page: number
  author: string
  createdAt: number
  style: EditStyle
  /** 任意标附带的评论（不改变标注外观）。 */
  note?: string
  /** 回复某条便签/注释（本地线程；保存时仍是独立内容）。 */
  replyTo?: string
}

export interface MarkupEdit extends EditBase {
  kind: 'markup'
  markup: MarkupType
  rects: Rect[]
}

export interface InkEdit extends EditBase {
  kind: 'ink'
  strokes: Point[][]
}

export interface ShapeEdit extends EditBase {
  kind: 'shape'
  shape: ShapeType
  rect: Rect
  /** false = 只描边；白块 / 脱敏固定填充。 */
  fill: boolean
  label?: string
}

export interface NoteEdit extends EditBase {
  kind: 'note'
  rect: Rect
  text: string
  /** 写真实 /Text 注释（保留线程 / 回复），而不是把便签扁平化进内容流。 */
  annotation?: boolean
  /** 回复文件中已有注释；按对象号 + rect + contents 重新定位，避免对象重编号后误挂。 */
  replyToSaved?: {
    objNum: number
    rect: Rect
    contents: string
    subtype?: string
  }
}

export interface TextEdit extends EditBase {
  kind: 'text'
  rect: Rect
  text: string
  align: TextAlign
}

export interface StampEdit extends EditBase {
  kind: 'stamp'
  rect: Rect
  text: string
  preset?: string
}

export interface SignatureEdit extends EditBase {
  kind: 'signature'
  rect: Rect
  strokes: Point[][]
  /** 键入式签名（与手写二选一）。 */
  text?: string
}

export interface ImageEdit extends EditBase {
  kind: 'image'
  rect: Rect
  /** data:image/png;base64,… 或 data:image/jpeg;base64,… */
  dataUrl: string
  name?: string
}

export interface LinkEdit extends EditBase {
  kind: 'link'
  rect: Rect
  /** 外部链接；与 destPage 二选一。 */
  url?: string
  /** 本文档内目标页（1-based）。 */
  destPage?: number
}

export type FormFieldKind = 'text' | 'checkbox' | 'dropdown' | 'radio' | 'signature'

export interface FormFieldSpec {
  fieldType: FormFieldKind
  name: string
  defaultValue?: string
  options?: string[]
  required?: boolean
  multiLine?: boolean
  maxLength?: number
  fontSize?: number
  align?: TextAlign
}

export interface FormFieldEdit extends EditBase {
  kind: 'formfield'
  rect: Rect
  spec: FormFieldSpec
}

export interface MeasureEdit extends EditBase {
  kind: 'measure'
  from: Point
  to: Point
  /** 1 用户单位（PDF pt）等于多少真实单位；默认 1 pt。 */
  scale: number
  unit: string
}

/** 静态表单（扫描件 / 已扁平化的表单）上叠写的文字。 */
export interface FormFillEdit extends EditBase {
  kind: 'formfill'
  rect: Rect
  text: string
  field?: string
}

export type PdfEdit =
  | MarkupEdit
  | InkEdit
  | ShapeEdit
  | NoteEdit
  | TextEdit
  | StampEdit
  | SignatureEdit
  | ImageEdit
  | MeasureEdit
  | FormFillEdit
  | LinkEdit
  | FormFieldEdit

export type EditKind = PdfEdit['kind']

export interface EditPatch {
  rect?: Rect
  text?: string
  note?: string
  style?: Partial<EditStyle>
  field?: string
  scale?: number
  unit?: string
}

/** 工具面板：kind 决定手势，default* 是切换到该工具时的初始样式。 */
export interface ToolSpec {
  id: ToolId
  labelKey: string
  gesture: 'select' | 'drag' | 'draw' | 'point' | 'panel'
  defaultOpacity?: number
  defaultWidth?: number
  defaultFontSize?: number
  defaultColor?: Rgb
}

const BLACK: Rgb = [0.1, 0.1, 0.1]

export const TOOL_SPECS: readonly ToolSpec[] = [
  { id: 'select', labelKey: 'editToolSelect', gesture: 'select' },
  { id: 'highlight', labelKey: 'editToolHighlight', gesture: 'drag', defaultColor: [1, 0.9, 0.2], defaultOpacity: 0.4 },
  { id: 'underline', labelKey: 'editToolUnderline', gesture: 'drag', defaultColor: [0.85, 0.1, 0.1], defaultOpacity: 0.9 },
  { id: 'strikeout', labelKey: 'editToolStrikeout', gesture: 'drag', defaultColor: [0.85, 0.1, 0.1], defaultOpacity: 0.9 },
  { id: 'squiggly', labelKey: 'editToolSquiggly', gesture: 'drag', defaultColor: [0.85, 0.1, 0.1], defaultOpacity: 0.9 },
  { id: 'ink', labelKey: 'editToolInk', gesture: 'draw', defaultWidth: 2 },
  { id: 'rect', labelKey: 'editToolRect', gesture: 'drag', defaultOpacity: 0.9, defaultWidth: 1.5 },
  { id: 'ellipse', labelKey: 'editToolEllipse', gesture: 'drag', defaultOpacity: 0.9, defaultWidth: 1.5 },
  { id: 'arrow', labelKey: 'editToolArrow', gesture: 'drag', defaultOpacity: 0.9, defaultWidth: 2 },
  { id: 'whiteout', labelKey: 'editToolWhiteout', gesture: 'drag', defaultColor: [1, 1, 1], defaultOpacity: 1 },
  { id: 'redact', labelKey: 'editToolRedact', gesture: 'drag', defaultColor: [0, 0, 0], defaultOpacity: 1 },
  { id: 'note', labelKey: 'editToolNote', gesture: 'point', defaultColor: [1, 0.92, 0.55], defaultFontSize: 10 },
  { id: 'text', labelKey: 'editToolText', gesture: 'drag', defaultFontSize: 12 },
  { id: 'stamp', labelKey: 'editToolStamp', gesture: 'point', defaultColor: [0.75, 0.1, 0.1], defaultFontSize: 16 },
  { id: 'signature', labelKey: 'editToolSignature', gesture: 'point', defaultColor: [0.05, 0.15, 0.45] },
  { id: 'image', labelKey: 'editToolImage', gesture: 'point' },
  { id: 'form', labelKey: 'editToolForm', gesture: 'panel', defaultFontSize: 11 },
  { id: 'measure', labelKey: 'editToolMeasure', gesture: 'drag', defaultColor: [0.1, 0.45, 0.9], defaultWidth: 1.5 },
  { id: 'link', labelKey: 'editToolLink', gesture: 'drag', defaultColor: [0.12, 0.4, 0.85], defaultWidth: 1.5 },
  { id: 'formfield', labelKey: 'editToolFormField', gesture: 'drag', defaultColor: [0.1, 0.45, 0.9], defaultWidth: 1.5 },
]

export const DEFAULT_STYLE: EditStyle = {
  color: BLACK,
  opacity: 0.9,
  strokeWidth: 1.5,
  fontSize: 12,
}

export const MIN_EDIT_SIZE = 2
/** PDF 规范的用户空间坐标上限。 */
export const MAX_COORD = 14_400

let sequence = 0

export function newEditId(prefix = 'e'): string {
  sequence += 1
  const random = Math.random().toString(36).slice(2, 8)
  return `${prefix}-${Date.now().toString(36)}-${sequence.toString(36)}-${random}`
}

export function rectFromPoints(a: Point, b: Point): Rect {
  return [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.max(a[0], b[0]),
    Math.max(a[1], b[1]),
  ]
}

export function normalizeRect(rect: Rect): Rect {
  return [
    Math.min(rect[0], rect[2]),
    Math.min(rect[1], rect[3]),
    Math.max(rect[0], rect[2]),
    Math.max(rect[1], rect[3]),
  ]
}

export function rectWidth(rect: Rect): number {
  return Math.abs(rect[2] - rect[0])
}

export function rectHeight(rect: Rect): number {
  return Math.abs(rect[3] - rect[1])
}

export function rectArea(rect: Rect): number {
  return rectWidth(rect) * rectHeight(rect)
}

export function inflateRect(rect: Rect, amount: number): Rect {
  return [rect[0] - amount, rect[1] - amount, rect[2] + amount, rect[3] + amount]
}

export function pointInRect(rect: Rect, x: number, y: number): boolean {
  const [x1, y1, x2, y2] = normalizeRect(rect)
  return x >= x1 && x <= x2 && y >= y1 && y <= y2
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  const [ax1, ay1, ax2, ay2] = normalizeRect(a)
  const [bx1, by1, bx2, by2] = normalizeRect(b)
  return ax1 <= bx2 && bx1 <= ax2 && ay1 <= by2 && by1 <= ay2
}

export function unionRects(rects: readonly Rect[]): Rect {
  if (rects.length === 0) return [0, 0, 0, 0]
  let [x1, y1, x2, y2] = normalizeRect(rects[0]!)
  for (const rect of rects.slice(1)) {
    const [a, b, c, d] = normalizeRect(rect)
    x1 = Math.min(x1, a)
    y1 = Math.min(y1, b)
    x2 = Math.max(x2, c)
    y2 = Math.max(y2, d)
  }
  return [x1, y1, x2, y2]
}

export function distance(a: Point, b: Point): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1])
}

/** 点到线段的距离（墨迹命中测试用）。 */
export function distanceToSegment(point: Point, start: Point, end: Point): number {
  const dx = end[0] - start[0]
  const dy = end[1] - start[1]
  const lengthSq = dx * dx + dy * dy
  if (lengthSq <= 1e-9) return distance(point, start)
  const t = Math.max(
    0,
    Math.min(1, ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / lengthSq),
  )
  return Math.hypot(point[0] - (start[0] + t * dx), point[1] - (start[1] + t * dy))
}

export function editBounds(edit: PdfEdit): Rect {
  switch (edit.kind) {
    case 'markup':
      return unionRects(edit.rects)
    case 'ink':
    case 'signature': {
      const points = edit.strokes.flat()
      if (edit.kind === 'signature' && points.length === 0) return edit.rect
      return points.length === 0
        ? [0, 0, 0, 0]
        : unionRects(points.map((p) => [p[0], p[1], p[0], p[1]] as Rect))
    }
    case 'measure':
      return rectFromPoints(edit.from, edit.to)
    default:
      return edit.rect
  }
}

function mapPoint(point: Point, from: Rect, to: Rect): Point {
  const sx = rectWidth(from) > 1e-9 ? rectWidth(to) / rectWidth(from) : 1
  const sy = rectHeight(from) > 1e-9 ? rectHeight(to) / rectHeight(from) : 1
  return [
    to[0] + (point[0] - from[0]) * sx,
    to[1] + (point[1] - from[1]) * sy,
  ]
}

export function translateEdit(edit: PdfEdit, dx: number, dy: number): PdfEdit {
  if (dx === 0 && dy === 0) return edit
  switch (edit.kind) {
    case 'markup':
      return {
        ...edit,
        rects: edit.rects.map((rect) => [
          rect[0] + dx,
          rect[1] + dy,
          rect[2] + dx,
          rect[3] + dy,
        ] as Rect),
      }
    case 'ink':
    case 'signature':
      return {
        ...edit,
        strokes: edit.strokes.map((stroke) =>
          stroke.map((point) => [point[0] + dx, point[1] + dy] as Point),
        ),
      }
    case 'measure':
      return {
        ...edit,
        from: [edit.from[0] + dx, edit.from[1] + dy],
        to: [edit.to[0] + dx, edit.to[1] + dy],
      }
    default:
      return {
        ...edit,
        rect: [edit.rect[0] + dx, edit.rect[1] + dy, edit.rect[2] + dx, edit.rect[3] + dy],
      }
  }
}

/** 把标注的包围盒改成 `next`（拖动缩放手柄）。 */
export function resizeEdit(edit: PdfEdit, next: Rect): PdfEdit {
  const target = normalizeRect(next)
  switch (edit.kind) {
    case 'markup': {
      const from = editBounds(edit)
      return { ...edit, rects: edit.rects.map((rect) => mapRect(rect, from, target)) }
    }
    case 'ink':
    case 'signature': {
      const from = editBounds(edit)
      return {
        ...edit,
        strokes: edit.strokes.map((stroke) => stroke.map((point) => mapPoint(point, from, target))),
      }
    }
    case 'measure': {
      const from = editBounds(edit)
      return {
        ...edit,
        from: mapPoint(edit.from, from, target),
        to: mapPoint(edit.to, from, target),
      }
    }
    default:
      return { ...edit, rect: target }
  }
}

function mapRect(rect: Rect, from: Rect, to: Rect): Rect {
  const a = mapPoint([rect[0], rect[1]], from, to)
  const b = mapPoint([rect[2], rect[3]], from, to)
  return rectFromPoints(a, b)
}

export function moveEdit(edit: PdfEdit, dx: number, dy: number): PdfEdit {
  return translateEdit(edit, dx, dy)
}

export function hitEdit(
  edits: readonly PdfEdit[],
  page: number,
  point: Point,
  tolerance = 3,
): PdfEdit | undefined {
  for (let index = edits.length - 1; index >= 0; index -= 1) {
    const edit = edits[index]!
    if (edit.page !== page) continue
    const bounds = editBounds(edit)
    if (!pointInRect(inflateRect(bounds, tolerance), point[0], point[1])) continue
    if (edit.kind === 'markup') {
      if (edit.rects.some((rect) => pointInRect(inflateRect(rect, tolerance), point[0], point[1]))) {
        return edit
      }
      continue
    }
    if (edit.kind === 'ink' || edit.kind === 'signature') {
      const reach = Math.max(tolerance, edit.style.strokeWidth / 2 + 1)
      const strokes = edit.strokes
      if (strokes.length === 0) {
        if (pointInRect(inflateRect(bounds, tolerance), point[0], point[1])) return edit
        continue
      }
      const hit = strokes.some((stroke) =>
        stroke.length === 1
          ? distance(point, stroke[0]!) <= reach
          : stroke.some(
              (p, i) => i > 0 && distanceToSegment(point, stroke[i - 1]!, p) <= reach,
            ),
      )
      if (hit) return edit
      continue
    }
    if (edit.kind === 'measure') {
      if (distanceToSegment(point, edit.from, edit.to) <= Math.max(tolerance, 3)) return edit
      continue
    }
    return edit
  }
  return undefined
}

/** 页操作后重排页号；mapping[old] = new | null（null = 该页被删除）。 */
export function remapEditPages(
  edits: readonly PdfEdit[],
  mapping: Readonly<Record<number, number | null | undefined>>,
): PdfEdit[] {
  const out: PdfEdit[] = []
  for (const edit of edits) {
    const next = mapping[edit.page] ?? null
    if (next === null) continue
    out.push(edit.page === next ? edit : { ...edit, page: next })
  }
  return out
}

export interface EditSummary {
  total: number
  markup: number
  ink: number
  shape: number
  note: number
  text: number
  stamp: number
  signature: number
  image: number
  measure: number
  formfill: number
  link: number
  formfield: number
  redact: number
}

export function summarizeEdits(edits: readonly PdfEdit[]): EditSummary {
  const summary: EditSummary = {
    total: edits.length,
    markup: 0,
    ink: 0,
    shape: 0,
    note: 0,
    text: 0,
    stamp: 0,
    signature: 0,
    image: 0,
    measure: 0,
    formfill: 0,
    link: 0,
    formfield: 0,
    redact: 0,
  }
  for (const edit of edits) {
    summary[edit.kind] += 1
    if (edit.kind === 'shape' && edit.shape === 'redact') summary.redact += 1
  }
  return summary
}

export interface EditComment {
  id: string
  page: number
  author: string
  createdAt: number
  text: string
  kind: EditKind
  replyTo?: string
}

/** 评论 = 便签 + 任意标注上的附注。 */
export function commentEdits(edits: readonly PdfEdit[]): EditComment[] {
  const out: EditComment[] = []
  for (const edit of edits) {
    const text = edit.kind === 'note' ? edit.text : (edit.note ?? '')
    if (!text.trim()) continue
    out.push({
      id: edit.id,
      page: edit.page,
      author: edit.author,
      createdAt: edit.createdAt,
      text,
      kind: edit.kind,
      ...(edit.replyTo ? { replyTo: edit.replyTo } : {}),
    })
  }
  return out.sort((a, b) => a.page - b.page || a.createdAt - b.createdAt)
}

function stampDate(value: number): string {
  const date = new Date(value)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function flattenCommentThreads(edits: readonly PdfEdit[]): Array<{ comment: EditComment; depth: number }> {
  const comments = commentEdits(edits)
  const byId = new Map(comments.map((comment) => [comment.id, comment]))
  const children = new Map<string, EditComment[]>()
  const roots: EditComment[] = []
  for (const comment of comments) {
    const parent = comment.replyTo && byId.get(comment.replyTo)
    if (!parent || parent.id === comment.id) {
      roots.push(comment)
      continue
    }
    const list = children.get(parent.id) ?? []
    list.push(comment)
    children.set(parent.id, list)
  }
  const out: Array<{ comment: EditComment; depth: number }> = []
  const seen = new Set<string>()
  const visit = (comment: EditComment, depth: number): void => {
    if (seen.has(comment.id)) return
    seen.add(comment.id)
    out.push({ comment, depth })
    for (const child of children.get(comment.id) ?? []) visit(child, depth + 1)
  }
  for (const root of roots) visit(root, 0)
  // /IRT 成环的异常数据：把未访问到的节点按根处理，别让评论消失。
  for (const comment of comments) if (!seen.has(comment.id)) visit(comment, 0)
  return out
}

export function exportComments(
  edits: readonly PdfEdit[],
  format: 'md' | 'txt',
  title = 'PDF comments',
): string {
  const comments = commentEdits(edits)
  if (format === 'txt') {
    return [
      title,
      '',
      ...comments.map(
        (comment) =>
          `[p.${comment.page}] ${comment.author} · ${stampDate(comment.createdAt)}\n${comment.text}`,
      ),
    ]
      .join('\n\n')
      .trim()
  }
  return [
    `# ${title}`,
    '',
    ...comments.map(
      (comment) =>
        `## p.${comment.page} · ${comment.author} · ${stampDate(comment.createdAt)}\n\n${comment.text}`,
    ),
  ]
    .join('\n\n')
    .trim()
}

/** 拖拽类工具产生的标注构造器（页面层只负责给坐标与样式）。 */
export function dragEdit(
  tool: ToolId,
  page: number,
  rect: Rect,
  style: EditStyle,
  options: { author: string; at?: number; scale?: number; unit?: string; text?: string },
): PdfEdit | null {
  const normalized = normalizeRect(rect)
  if (rectWidth(normalized) < MIN_EDIT_SIZE && rectHeight(normalized) < MIN_EDIT_SIZE) return null
  const base = {
    id: newEditId(),
    page,
    author: options.author,
    createdAt: options.at ?? Date.now(),
    style,
  }
  const markup: MarkupType | null =
    tool === 'highlight' || tool === 'underline' || tool === 'strikeout' || tool === 'squiggly'
      ? tool
      : null
  if (markup) return { ...base, kind: 'markup', markup, rects: [normalized] }
  switch (tool) {
    case 'rect':
    case 'ellipse':
    case 'arrow':
    case 'whiteout':
    case 'redact':
      return {
        ...base,
        kind: 'shape',
        shape: tool,
        rect: normalized,
        fill: tool === 'whiteout' || tool === 'redact',
      }
    case 'text':
      return {
        ...base,
        kind: 'text',
        rect: normalized,
        text: options.text ?? '',
        align: 'left',
      }
    case 'measure':
      return {
        ...base,
        kind: 'measure',
        from: [normalized[0], normalized[1]],
        to: [normalized[2], normalized[3]],
        scale: options.scale ?? 1,
        unit: options.unit ?? 'pt',
      }
    default:
      return null
  }
}

/** 点按类工具（便签 / 图章 / 签名 / 图片）的默认尺寸（PDF pt）。 */
export function defaultEditRect(tool: ToolId, at: Point): Rect {
  const width = tool === 'note' ? 150 : tool === 'stamp' ? 150 : tool === 'signature' ? 180 : tool === 'image' ? 220 : 200
  const height = tool === 'note' ? 90 : tool === 'stamp' ? 56 : tool === 'signature' ? 64 : tool === 'image' ? 140 : 80
  return [at[0], at[1] - height, at[0] + width, at[1]]
}

/**
 * 签名板坐标（0..1，左上原点、y 向下）→ 页面矩形里的 PDF 点。
 * 签名板与落点保持同一长宽比时形状不变。
 */
export function placeSignatureStrokes(strokes: readonly Point[][], rect: Rect): Point[][] {
  const [x1, y1, x2, y2] = normalizeRect(rect)
  const width = x2 - x1
  const height = y2 - y1
  return strokes.map((stroke) =>
    stroke.map((point) => [x1 + point[0] * width, y2 - point[1] * height] as Point),
  )
}
