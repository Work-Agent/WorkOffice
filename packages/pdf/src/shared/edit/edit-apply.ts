// ─── 把编辑落到 PDF 字节（pdf-lib；页面保存 / engine pdf.apply 共用） ──
//
// 顺序：页操作 → 标注（按创建时间）→ 表单值 → Bates 编号 → 文档属性。
//
// 标注全部扁平化到页面内容流里：另存副本不依赖阅读器对标注字典的支持，
// 打印 / 传阅 / 归档看到的都是同一份像素。表单可以保留可编辑（默认）或
// flatten 成静态内容。
//
// 文本绘制：拉丁字符用内嵌标准字体（可搜索、可复制）；CJK 等 WinAnsi
// 编不了的文字交给页面传入的 `rasterizeText` 画成位图，engine 侧没有
// 画布时替换成 '?' 并在 report 里给出警告。

import {
  LineCapStyle,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFString,
  StandardFonts,
  degrees,
  rgb,
  type PDFFont,
  type PDFImage,
  type PDFPage,
} from 'pdf-lib'
import {
  normalizeRect,
  remapEditPages,
  type EditStyle,
  type ImageEdit,
  type PdfEdit,
  type Point,
  type Rect,
  type Rgb,
  type TextAlign,
} from './annotations'
import { batesAnchor, batesLabel, pageSelection, type BatesOptions } from './bates'
import { decodeImageDataUrl, fitImageRect } from './image-bake'
import { fillFormOf, type FillReport } from './form-detect'
import type { PDFDocument as PdfDoc } from 'pdf-lib'
import type { FormValue } from './edit-state'
import { applyAttachmentOps, type AttachmentOps, type AttachmentReport } from './attachments'
import { createFormFields, type FormDesignReport } from './form-design'
import type { OcrBakeLine } from './ocr-bake'
import { formatLength } from './measure'
import type { DocMetadata } from './metadata'
import {
  buildPagePlan,
  isIdentityPlan,
  pageMapOf,
  type PageOp,
  type PagePlan,
} from './page-ops'
import { fitFontSize, layoutText, LINE_HEIGHT_RATIO } from './text-wrap'

export interface RasterTextInput {
  lines: string[]
  fontSize: number
  color: Rgb
  align: TextAlign
  /** 文本块在页面上的显示宽高（PDF pt）。 */
  width: number
  height: number
  bold?: boolean
}

/** 页面侧把一段文字画成 PNG（支持 CJK）；返回 null 表示放弃。 */
export type RasterizeText = (input: RasterTextInput) => Promise<Uint8Array | null>

export interface AnnotDeleteSpec {
  /** 1-based 当前工作文档页号。 */
  page: number
  subtype: string
  rect: Rect
  /** note 必须靠 contents 区分同一位置的多条线程。 */
  contents?: string
}

export interface NoteUpdateSpec {
  page: number
  rect: Rect
  oldContents: string
  contents: string
  subtype?: string
}

export interface FormWidgetEditSpec {
  fieldName: string
  rect?: Rect
  required?: boolean
  remove?: boolean
}

export interface ApplyOptions {
  edits?: readonly PdfEdit[]
  /** 已有字段的移动 / 必填 / 删除（在新建字段前执行）。 */
  formWidgetEdits?: readonly FormWidgetEditSpec[]
  /** 删除文件里已有注释（保存前先执行）。 */
  annotDeletes?: readonly AnnotDeleteSpec[]
  /** 原地改已有注释 /Contents（保存后执行，回复仍按旧 contents 匹配）。 */
  noteUpdates?: readonly NoteUpdateSpec[]
  /** 字段名 → 值（只提交改动过的字段即可）。 */
  form?: Record<string, FormValue>
  flattenForms?: boolean
  /** 页操作（相对输入字节）；与 edits 同时使用时 edits 的页号按输入文档计。 */
  pageOps?: readonly PageOp[]
  /** `pageOps` 里 append 的来源文档字节。 */
  extras?: readonly Uint8Array[]
  metadata?: DocMetadata
  bates?: BatesOptions
  attachments?: AttachmentOps
  ocrTexts?: readonly OcrBakeLine[]
  rasterizeText?: RasterizeText
  now?: Date
}

export interface ApplyReport {
  pages: number
  edits: number
  drawn: number
  forms: FillReport
  bates: number
  formDesign: FormDesignReport
  ocrText: number
  attachments: AttachmentReport
  metadata: boolean
  pageMap: Record<number, number | null>
  warnings: string[]
}

interface PageGeomLite {
  width: number
  height: number
  /** PDF user space 左下角（CropBox）。 */
  x0: number
  y0: number
  rot: number
}

interface DrawContext {
  doc: PDFDocument
  page: PDFPage
  geom: PageGeomLite
  font: PDFFont
  bold: PDFFont
  rasterize?: RasterizeText
  report: ApplyReport
  noteRefs: Map<string, PDFRef>
}

const EPS = 1e-6

function pageGeomOf(page: PDFPage): PageGeomLite {
  const crop = page.getCropBox()
  const rotation = ((page.getRotation().angle % 360) + 360) % 360
  return { width: crop.width, height: crop.height, x0: crop.x, y0: crop.y, rot: rotation }
}

function displaySize(geom: PageGeomLite): { width: number; height: number } {
  return geom.rot % 180 === 0
    ? { width: geom.width, height: geom.height }
    : { width: geom.height, height: geom.width }
}

/** 页面显示坐标（左上原点、y 向下）→ PDF user space。 */
function viewToPdf(geom: PageGeomLite, vx: number, vy: number): Point {
  const { width, height, x0, y0, rot } = geom
  switch (rot) {
    case 90:
      return [x0 + vy, y0 + vx]
    case 180:
      return [x0 + width - vx, y0 + vy]
    case 270:
      return [x0 + width - vy, y0 + height - vx]
    default:
      return [x0 + vx, y0 + height - vy]
  }
}

/** PDF user space → 页面显示坐标（左上原点、y 向下）。 */
function pdfToView(geom: PageGeomLite, x: number, y: number): Point {
  const vx = x - geom.x0
  const vy = y - geom.y0
  const { width, height, rot } = geom
  switch (rot) {
    case 90:
      return [vy, vx]
    case 180:
      return [width - vx, vy]
    case 270:
      return [height - vy, width - vx]
    default:
      return [vx, height - vy]
  }
}

interface DisplayRect {
  left: number
  top: number
  width: number
  height: number
}

function displayRectOf(geom: PageGeomLite, rect: Rect): DisplayRect {
  const [ax, ay] = pdfToView(geom, rect[0], rect[1])
  const [bx, by] = pdfToView(geom, rect[2], rect[3])
  return {
    left: Math.min(ax, bx),
    top: Math.min(ay, by),
    width: Math.abs(bx - ax),
    height: Math.abs(by - ay),
  }
}

/** 显示空间里与页面轴对齐的矩形（左上原点）→ pdf-lib 的旋转矩形参数。 */
function rotatedBox(
  geom: PageGeomLite,
  box: DisplayRect,
): { x: number; y: number; width: number; height: number; rotate: ReturnType<typeof degrees> } {
  const [x, y] = viewToPdf(geom, box.left, box.top + box.height)
  return { x, y, width: box.width, height: box.height, rotate: degrees(geom.rot) }
}

function isEncodable(font: PDFFont, text: string): boolean {
  if (!text) return true
  try {
    font.widthOfTextAtSize(text, 10)
    return true
  } catch {
    return false
  }
}

function sanitizeText(text: string): string {
  let out = ''
  for (const char of text) {
    out += (char.codePointAt(0) ?? 0) <= 0xff ? char : '?'
  }
  return out
}

/** 在页面显示坐标里画一段“正立”的文字（基线起点给定）。 */
function drawUprightLine(
  ctx: DrawContext,
  displayX: number,
  displayBaselineY: number,
  text: string,
  style: EditStyle,
  options: { bold?: boolean; size?: number; color?: Rgb; opacity?: number } = {},
): void {
  if (!text) return
  const size = options.size ?? style.fontSize
  const [x, y] = viewToPdf(ctx.geom, displayX, displayBaselineY)
  const font = options.bold ? ctx.bold : ctx.font
  const safe = isEncodable(font, text) ? text : sanitizeText(text)
  if (safe !== text && !ctx.report.warnings.includes('text-replaced')) {
    ctx.report.warnings.push('text-replaced')
  }
  ctx.page.drawText(safe, {
    x,
    y,
    size,
    font,
    color: rgb(...(options.color ?? style.color)),
    opacity: options.opacity ?? style.opacity,
    rotate: degrees(ctx.geom.rot),
  })
}

async function drawTextBlock(
  ctx: DrawContext,
  rect: Rect,
  text: string,
  style: EditStyle,
  align: TextAlign,
  options: { bold?: boolean; maxLines?: number } = {},
): Promise<void> {
  if (!text.trim()) return
  const box = displayRectOf(ctx.geom, rect)
  if (box.width < 2 || box.height < 2) return
  const maxWidth = Math.max(2, box.width - 4)
  const layout = layoutText(text, [0, 0, box.width, box.height], style.fontSize, align, 2)
  const width = maxWidth
  const height = Math.max(style.fontSize, layout.lines.length * layout.lineHeight)
  const fonts = options.bold ? ctx.bold : ctx.font
  const canVector = layout.lines.every((line) => isEncodable(fonts, line.text))
  if (!canVector && ctx.rasterize) {
    const png = await ctx.rasterize({
      lines: layout.lines.map((line) => line.text),
      fontSize: style.fontSize,
      color: style.color,
      align,
      width,
      height,
      ...(options.bold ? { bold: true } : {}),
    })
    if (png) {
      const image = await ctx.doc.embedPng(png)
      ctx.page.drawImage(image, {
        ...rotatedBox(ctx.geom, {
          left: box.left + 2,
          top: box.top + 2,
          width,
          height,
        }),
        opacity: style.opacity,
      })
      return
    }
  }
  for (const line of layout.lines) {
    if (!line.text) continue
    // layout 的 y 是「y 向上」的显示坐标；转成 y 向下的基线位置。
    const baseline = box.height - (line.y - 0)
    drawUprightLine(ctx, box.left + line.x, box.top + baseline, line.text, style, {
      ...(options.bold ? { bold: true } : {}),
    })
  }
}

function drawRectShape(
  ctx: DrawContext,
  rect: Rect,
  style: EditStyle,
  options: { fill: boolean; color?: Rgb; opacity?: number; borderColor?: Rgb; borderWidth?: number },
): void {
  const box = displayRectOf(ctx.geom, rect)
  if (box.width < EPS || box.height < EPS) return
  const boxArgs = rotatedBox(ctx.geom, box)
  ctx.page.drawRectangle({
    ...boxArgs,
    ...(options.fill
      ? { color: rgb(...(options.color ?? style.color)), opacity: options.opacity ?? style.opacity }
      : {}),
    ...(options.borderColor
      ? {
          borderColor: rgb(...options.borderColor),
          borderWidth: options.borderWidth ?? style.strokeWidth,
          borderOpacity: options.opacity ?? style.opacity,
        }
      : {}),
  })
}

function drawLineDisplay(
  ctx: DrawContext,
  from: Point,
  to: Point,
  style: EditStyle,
  options: { color?: Rgb; width?: number; opacity?: number } = {},
): void {
  const [x1, y1] = viewToPdf(ctx.geom, from[0], from[1])
  const [x2, y2] = viewToPdf(ctx.geom, to[0], to[1])
  ctx.page.drawLine({
    start: { x: x1, y: y1 },
    end: { x: x2, y: y2 },
    thickness: options.width ?? style.strokeWidth,
    color: rgb(...(options.color ?? style.color)),
    opacity: options.opacity ?? style.opacity,
    lineCap: LineCapStyle.Round,
  })
}

function drawInk(
  ctx: DrawContext,
  strokes: readonly Point[][],
  style: EditStyle,
): void {
  for (const stroke of strokes) {
    if (stroke.length === 0) continue
    if (stroke.length === 1) {
      const [x, y] = stroke[0]!
      const r = Math.max(0.4, style.strokeWidth / 2)
      ctx.page.drawCircle({ x, y, size: r, color: rgb(...style.color), opacity: style.opacity })
      continue
    }
    for (let index = 1; index < stroke.length; index += 1) {
      const a = stroke[index - 1]!
      const b = stroke[index]!
      ctx.page.drawLine({
        start: { x: a[0], y: a[1] },
        end: { x: b[0], y: b[1] },
        thickness: style.strokeWidth,
        color: rgb(...style.color),
        opacity: style.opacity,
        lineCap: LineCapStyle.Round,
      })
    }
  }
}

function drawMarkup(ctx: DrawContext, edit: Extract<PdfEdit, { kind: 'markup' }>): void {
  for (const rect of edit.rects) {
    const box = displayRectOf(ctx.geom, rect)
    if (box.width < EPS || box.height < EPS) continue
    if (edit.markup === 'highlight') {
      drawRectShape(ctx, rect, edit.style, { fill: true })
    } else if (edit.markup === 'underline') {
      const y = box.top + box.height - 1.5
      drawLineDisplay(ctx, [box.left + 1, y], [box.left + box.width - 1, y], edit.style)
    } else if (edit.markup === 'strikeout') {
      const y = box.top + box.height * 0.55
      drawLineDisplay(ctx, [box.left + 1, y], [box.left + box.width - 1, y], edit.style)
    } else {
      // squiggly：正弦近似成小折线；保存后与预览一致。
      const y = box.top + box.height - 2
      const step = 4
      const amplitude = 1.6
      let x = box.left + 1
      let up = true
      while (x < box.left + box.width - 1) {
        const next = Math.min(x + step, box.left + box.width - 1)
        drawLineDisplay(
          ctx,
          [x, y + (up ? -amplitude : amplitude)],
          [next, y + (up ? amplitude : -amplitude)],
          edit.style,
        )
        up = !up
        x = next
      }
    }
  }
}

function drawShape(ctx: DrawContext, edit: Extract<PdfEdit, { kind: 'shape' }>): void {
  const { rect, style } = edit
  const box = displayRectOf(ctx.geom, rect)
  if (box.width < EPS || box.height < EPS) return
  if (edit.shape === 'rect' || edit.shape === 'whiteout' || edit.shape === 'redact') {
    const fill = edit.shape !== 'rect' || edit.fill
    drawRectShape(ctx, rect, style, {
      fill,
      ...(edit.shape === 'whiteout' ? { color: [1, 1, 1] as Rgb, opacity: 1 } : {}),
      ...(edit.shape === 'redact' ? { color: [0, 0, 0] as Rgb, opacity: 1 } : {}),
      ...(edit.shape === 'rect' && !edit.fill
        ? { borderColor: style.color, borderWidth: style.strokeWidth }
        : {}),
    })
    if (edit.label) {
      drawUprightLine(
        ctx,
        box.left + 3,
        box.top + Math.min(box.height - 3, style.fontSize + 2),
        edit.label,
        style,
        { size: Math.min(style.fontSize, 10) },
      )
    }
    return
  }
  if (edit.shape === 'ellipse') {
    const centerX = box.left + box.width / 2
    const centerY = box.top + box.height / 2
    const [x, y] = viewToPdf(ctx.geom, centerX, centerY)
    ctx.page.drawEllipse({
      x,
      y,
      xScale: box.width / 2,
      yScale: box.height / 2,
      rotate: degrees(ctx.geom.rot),
      ...(edit.fill
        ? { color: rgb(...style.color), opacity: style.opacity }
        : {
            borderColor: rgb(...style.color),
            borderWidth: style.strokeWidth,
            borderOpacity: style.opacity,
          }),
    })
    return
  }
  // 箭头：主线 + 两个箭头边（都在显示空间算，再落到 PDF 空间）。
  const from: Point = [box.left, box.top + box.height]
  const to: Point = [box.left + box.width, box.top]
  drawLineDisplay(ctx, from, to, style)
  const head = Math.min(14, Math.max(8, Math.hypot(box.width, box.height) * 0.18))
  const angle = Math.atan2(to[1] - from[1], to[0] - from[0])
  for (const delta of [Math.PI * 0.8, -Math.PI * 0.8]) {
    drawLineDisplay(
      ctx,
      to,
      [to[0] + head * Math.cos(angle + delta), to[1] + head * Math.sin(angle + delta)],
      style,
    )
  }
}

function pdfDate(ms: number): string {
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
}

function annotationText(value: unknown): string {
  return value instanceof PDFString || value instanceof PDFHexString ? value.decodeText() : ''
}

function annotationRect(dict: PDFDict): Rect | null {
  const raw = dict.lookup(PDFName.of('Rect'))
  if (!(raw instanceof PDFArray)) return null
  const values = raw.asArray().map((item) =>
    item instanceof PDFNumber ? item.asNumber() : Number.NaN,
  )
  if (values.length !== 4 || values.some((value) => !Number.isFinite(value))) return null
  return [values[0]!, values[1]!, values[2]!, values[3]!]
}

function sameRect(a: Rect, b: Rect): boolean {
  return a.every((value, index) => Math.abs(value - b[index]!) < 0.75)
}

function findSavedNoteRef(
  ctx: DrawContext,
  spec: NonNullable<Extract<PdfEdit, { kind: 'note' }>['replyToSaved']>,
): PDFRef | null {
  const annots = ctx.page.node.Annots()
  if (!annots) return null
  for (const entry of annots.asArray()) {
    if (!(entry instanceof PDFRef)) continue
    const dict = ctx.doc.context.lookup(entry)
    if (!(dict instanceof PDFDict)) continue
    const subtype = dict.lookup(PDFName.of('Subtype'))
    const name = subtype instanceof PDFName ? subtype.asString().replace(/^\//, '') : ''
    if (name !== 'Text') continue
    const rect = annotationRect(dict)
    if (!rect || !sameRect(rect, spec.rect)) continue
    if (annotationText(dict.lookup(PDFName.of('Contents'))) !== spec.contents) continue
    return entry
  }
  return null
}

function applyFormWidgetEdits(
  doc: PDFDocument,
  specs: readonly FormWidgetEditSpec[],
  report: ApplyReport,
): void {
  if (specs.length === 0) return
  const form = doc.getForm()
  for (const spec of specs) {
    const field = form.getFieldMaybe(spec.fieldName)
    if (!field) {
      report.warnings.push(`form widget ${spec.fieldName}: field not found`)
      continue
    }
    if (spec.remove) {
      form.removeField(field)
      continue
    }
    if (spec.rect) {
      const [x1, y1, x2, y2] = normalizeRect(spec.rect)
      const widget = field.acroField.getWidgets()[0]
      if (widget) widget.setRectangle({ x: x1, y: y1, width: Math.max(6, x2 - x1), height: Math.max(6, y2 - y1) })
      else report.warnings.push(`form widget ${spec.fieldName}: no widget`)
    }
    if (spec.required) field.acroField.setFlagTo(2, true)
  }
}

function appendAnnotation(ctx: DrawContext, annot: PDFDict): PDFRef {
  const ref = ctx.doc.context.register(annot)
  const annots = ctx.page.node.Annots()
  if (annots) annots.push(ref)
  else ctx.page.node.set(PDFName.of('Annots'), ctx.doc.context.obj([ref]))
  return ref
}

function drawNoteAnnotation(ctx: DrawContext, edit: Extract<PdfEdit, { kind: 'note' }>): void {
  const [x1, y1, x2, y2] = edit.rect
  const annot = ctx.doc.context.obj({
    Type: 'Annot',
    Subtype: 'Text',
    Rect: [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)],
    Contents: PDFString.of(edit.text),
    T: PDFString.of(edit.author || 'WorkStudio'),
    Name: 'Comment',
    F: 4,
    Open: false,
    C: edit.style.color,
    CreationDate: PDFString.of(pdfDate(edit.createdAt)),
    M: PDFString.of(pdfDate(edit.createdAt)),
  })
  const parent = edit.replyTo
    ? ctx.noteRefs.get(edit.replyTo)
    : edit.replyToSaved
      ? findSavedNoteRef(ctx, edit.replyToSaved)
      : null
  if (parent) annot.set(PDFName.of('IRT'), parent)
  else if (edit.replyTo || edit.replyToSaved) {
    ctx.report.warnings.push(`note ${edit.id}: reply target not found; saved as a root comment`)
  }
  ctx.noteRefs.set(edit.id, appendAnnotation(ctx, annot))
}

function annotationSubtype(dict: PDFDict): string {
  const value = dict.lookup(PDFName.of('Subtype'))
  return value instanceof PDFName ? value.asString().replace(/^\//, '') : ''
}

function expectedSubtype(raw: string): string {
  const key = raw.toLowerCase()
  return {
    note: 'Text',
    text: 'Text',
    highlight: 'Highlight',
    underline: 'Underline',
    strikeout: 'StrikeOut',
    squiggly: 'Squiggly',
    ink: 'Ink',
    square: 'Square',
    circle: 'Circle',
    line: 'Line',
    polygon: 'Polygon',
    caret: 'Caret',
  }[key] ?? raw
}

function matchesAnnotation(
  dict: PDFDict,
  subtype: string,
  rect: Rect,
  contents?: string,
): boolean {
  if (annotationSubtype(dict) !== expectedSubtype(subtype)) return false
  const current = annotationRect(dict)
  if (!current || !sameRect(current, rect)) return false
  return contents === undefined || annotationText(dict.lookup(PDFName.of('Contents'))) === contents
}

function removeAnnotations(
  doc: PDFDocument,
  specs: readonly AnnotDeleteSpec[],
  report: ApplyReport,
): void {
  for (const spec of specs) {
    if (spec.page < 1 || spec.page > doc.getPageCount()) continue
    const annots = doc.getPage(spec.page - 1).node.Annots()
    if (!annots) continue
    for (let index = annots.size() - 1; index >= 0; index -= 1) {
      const entry = annots.get(index)
      const dict = entry instanceof PDFRef ? doc.context.lookup(entry) : entry
      if (!(dict instanceof PDFDict)) continue
      if (!matchesAnnotation(dict, spec.subtype, spec.rect, spec.contents)) continue
      annots.remove(index)
      report.warnings.push(`deleted saved annotation ${spec.subtype} on page ${spec.page}`)
    }
  }
}

function updateNoteContents(
  doc: PDFDocument,
  specs: readonly NoteUpdateSpec[],
  now: Date,
  report: ApplyReport,
): void {
  for (const spec of specs) {
    if (spec.page < 1 || spec.page > doc.getPageCount()) continue
    const annots = doc.getPage(spec.page - 1).node.Annots()
    if (!annots) continue
    let found = false
    for (const entry of annots.asArray()) {
      const dict = entry instanceof PDFRef ? doc.context.lookup(entry) : entry
      if (!(dict instanceof PDFDict)) continue
      if (!matchesAnnotation(dict, spec.subtype ?? 'note', spec.rect, spec.oldContents)) continue
      dict.set(PDFName.of('Contents'), PDFString.of(spec.contents))
      dict.set(PDFName.of('M'), PDFString.of(pdfDate(now.getTime())))
      found = true
      break
    }
    if (!found) report.warnings.push(`note update target not found on page ${spec.page}`)
  }
}

async function drawNote(ctx: DrawContext, edit: Extract<PdfEdit, { kind: 'note' }>): Promise<void> {
  if (edit.annotation) {
    drawNoteAnnotation(ctx, edit)
    return
  }
  drawRectShape(ctx, edit.rect, edit.style, {
    fill: true,
    color: edit.style.color,
    opacity: Math.min(1, Math.max(0.25, edit.style.opacity)),
  })
  drawRectShape(ctx, edit.rect, edit.style, {
    fill: false,
    borderColor: [0.55, 0.42, 0.1],
    borderWidth: 1,
  })
  await drawTextBlock(ctx, edit.rect, edit.text, { ...edit.style, color: [0.12, 0.1, 0.02] }, 'left')
}

async function drawStamp(ctx: DrawContext, edit: Extract<PdfEdit, { kind: 'stamp' }>): Promise<void> {
  const size = fitFontSize(edit.text, edit.rect, edit.style.fontSize, 7, 2)
  drawRectShape(ctx, edit.rect, edit.style, {
    fill: false,
    borderColor: edit.style.color,
    borderWidth: Math.max(1.5, edit.style.strokeWidth),
    opacity: edit.style.opacity,
  })
  const inner: Rect = [
    edit.rect[0] + 3,
    edit.rect[1] + 3,
    edit.rect[2] - 3,
    edit.rect[3] - 3,
  ]
  drawRectShape(ctx, inner, edit.style, {
    fill: false,
    borderColor: edit.style.color,
    borderWidth: 0.6,
    opacity: edit.style.opacity,
  })
  await drawTextBlock(
    ctx,
    edit.rect,
    edit.text,
    { ...edit.style, fontSize: size },
    'center',
    { bold: true },
  )
}

async function drawImageEdit(ctx: DrawContext, edit: ImageEdit): Promise<void> {
  const decoded = decodeImageDataUrl(edit.dataUrl)
  if (!decoded) {
    ctx.report.warnings.push(`image: unsupported data URL on page ${edit.page}`)
    return
  }
  const image: PDFImage =
    decoded.mime === 'image/png'
      ? await ctx.doc.embedPng(decoded.bytes)
      : await ctx.doc.embedJpg(decoded.bytes)
  const fitted = fitImageRect(edit.rect, { width: image.width, height: image.height })
  const box = displayRectOf(ctx.geom, fitted)
  ctx.page.drawImage(image, {
    ...rotatedBox(ctx.geom, box),
    opacity: edit.style.opacity,
  })
}

function drawLink(ctx: DrawContext, edit: Extract<PdfEdit, { kind: 'link' }>): void {
  const [x1, y1, x2, y2] = edit.rect
  const annot = ctx.doc.context.obj({
    Type: 'Annot',
    Subtype: 'Link',
    Rect: [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)],
    Border: [0, 0, 0],
    F: 4,
  })
  if (edit.url) {
    annot.set(
      PDFName.of('A'),
      ctx.doc.context.obj({ S: 'URI', URI: PDFString.of(edit.url) }),
    )
  } else if (edit.destPage) {
    const pageCount = ctx.doc.getPageCount()
    const target = Math.min(Math.max(1, Math.trunc(edit.destPage)), pageCount)
    annot.set(
      PDFName.of('Dest'),
      ctx.doc.context.obj([ctx.doc.getPage(target - 1).ref, PDFName.of('Fit')]),
    )
  } else {
    ctx.report.warnings.push(`link ${edit.id}: missing url / destPage`)
    return
  }
  appendAnnotation(ctx, annot)
}

function drawMeasure(ctx: DrawContext, edit: Extract<PdfEdit, { kind: 'measure' }>): void {
  const lineStyle: EditStyle = { ...edit.style, strokeWidth: Math.max(1, edit.style.strokeWidth) }
  drawInk(ctx, [[edit.from, edit.to]], lineStyle)
  // 两端小刻度
  const dx = edit.to[0] - edit.from[0]
  const dy = edit.to[1] - edit.from[1]
  const length = Math.hypot(dx, dy)
  if (length > 8) {
    const nx = (-dy / length) * 4
    const ny = (dx / length) * 4
    ctx.page.drawLine({
      start: { x: edit.from[0] - nx, y: edit.from[1] - ny },
      end: { x: edit.from[0] + nx, y: edit.from[1] + ny },
      thickness: lineStyle.strokeWidth,
      color: rgb(...lineStyle.color),
      opacity: lineStyle.opacity,
    })
    ctx.page.drawLine({
      start: { x: edit.to[0] - nx, y: edit.to[1] - ny },
      end: { x: edit.to[0] + nx, y: edit.to[1] + ny },
      thickness: lineStyle.strokeWidth,
      color: rgb(...lineStyle.color),
      opacity: lineStyle.opacity,
    })
  }
  const label = formatLength(length, { unit: edit.unit as never, scale: edit.scale })
  const mid = pdfToView(ctx.geom, (edit.from[0] + edit.to[0]) / 2, (edit.from[1] + edit.to[1]) / 2)
  drawUprightLine(ctx, mid[0] + 6, mid[1] - 4, label, lineStyle, {
    size: Math.min(10, Math.max(7, lineStyle.fontSize)),
  })
}

async function drawEdit(ctx: DrawContext, edit: PdfEdit): Promise<void> {
  switch (edit.kind) {
    case 'markup':
      drawMarkup(ctx, edit)
      return
    case 'ink':
      drawInk(ctx, edit.strokes, edit.style)
      return
    case 'signature':
      if (edit.strokes.length > 0) drawInk(ctx, edit.strokes, edit.style)
      if (edit.text) await drawTextBlock(ctx, edit.rect, edit.text, edit.style, 'left')
      return
    case 'shape':
      drawShape(ctx, edit)
      return
    case 'note':
      await drawNote(ctx, edit)
      return
    case 'text':
      await drawTextBlock(ctx, edit.rect, edit.text, edit.style, edit.align)
      return
    case 'formfill':
      await drawTextBlock(ctx, edit.rect, edit.text, edit.style, 'left')
      return
    case 'stamp':
      await drawStamp(ctx, edit)
      return
    case 'image':
      await drawImageEdit(ctx, edit)
      return
    case 'measure':
      drawMeasure(ctx, edit)
      return
    case 'link':
      drawLink(ctx, edit)
      return
    case 'formfield':
      return
  }
}

/**
 * 在原文档上按 plan 重排页面（保留书签 / 页面标签等 catalog 结构）。
 * 所有旧页先摘出页面树、再按新顺序插回；refs 不变，大纲指向仍然有效。
 */
async function applyPlanInPlace(
  doc: PDFDocument,
  plan: PagePlan,
  extras: readonly PDFDocument[],
  report: ApplyReport,
): Promise<void> {
  const current = doc.getPages()
  // 抽取 / 复制页：同一个源页出现多次时，除第一次外都要先 copyPages 出副本。
  const usage = new Map<number, number>()
  for (const slot of plan.slots) {
    if (slot.doc === 0 && slot.page > 0) usage.set(slot.page, (usage.get(slot.page) ?? 0) + 1)
  }
  const duplicates = new Map<number, PDFPage[]>()
  for (const [pageNo, count] of usage) {
    if (count < 2) continue
    duplicates.set(
      pageNo,
      await doc.copyPages(doc, Array.from({ length: count - 1 }, () => pageNo - 1)),
    )
  }
  const used = new Map<number, number>()
  const copied = new Map<number, PDFPage[]>()
  for (const slot of plan.slots) {
    if (slot.doc === 0 || copied.has(slot.doc)) continue
    const source = extras[slot.doc - 1]
    if (!source) throw new Error(`合并来源 ${slot.doc} 不存在`)
    const indices = plan.slots
      .filter((item) => item.doc === slot.doc && item.page > 0)
      .map((item) => item.page - 1)
    copied.set(slot.doc, await doc.copyPages(source, indices))
  }
  for (let index = current.length - 1; index >= 0; index -= 1) doc.removePage(index)
  const cursor = new Map<number, number>()
  plan.slots.forEach((slot, target) => {
    let page: PDFPage
    if (slot.page === 0) {
      page = doc.insertPage(target, [slot.width ?? 595.28, slot.height ?? 841.89])
    } else if (slot.doc === 0) {
      const seen = used.get(slot.page) ?? 0
      used.set(slot.page, seen + 1)
      const copy = duplicates.get(slot.page)?.[seen - 1]
      page = doc.insertPage(target, copy ?? current[slot.page - 1]!)
    } else {
      const list = copied.get(slot.doc)!
      const offset = cursor.get(slot.doc) ?? 0
      const copiedPage = list[offset]
      if (!copiedPage) throw new Error(`合并页缺失：doc ${slot.doc} page ${slot.page}`)
      cursor.set(slot.doc, offset + 1)
      page = doc.insertPage(target, copiedPage)
    }
    if (slot.rotate % 360 !== 0) {
      const angle = ((page.getRotation().angle + slot.rotate) % 360 + 360) % 360
      page.setRotation(degrees(angle))
    }
  })
  const summary = plan.slots.length
  if (summary !== doc.getPageCount()) {
    report.warnings.push(`page-plan: expected ${summary} pages, got ${doc.getPageCount()}`)
  }
}

/** 页操作删掉页后，字段的所有 widget 都可能已不存在：整条字段一并移除。 */
function pruneOrphanFields(doc: PdfDoc, report: ApplyReport): void {
  try {
    // applyPlanInPlace 结束时会 invalidate pageCache，这里的 getPages 是重排后的列表。
    const pageRefs = new Set(doc.getPages().map((page) => page.ref.toString()))
    const form = doc.getForm()
    for (const field of form.getFields()) {
      const widgets = field.acroField.getWidgets()
      if (widgets.length === 0) continue
      const alive = widgets.some((widget) => {
        const ref = widget.P()
        return ref ? pageRefs.has(ref.toString()) : false
      })
      // PDFForm.removeField 会按 widget 找页，页已删除时会抛；直接摘 AcroForm 条目。
      if (!alive) form.acroForm.removeField(field.acroField)
    }
  } catch (error) {
    report.warnings.push(
      `form-prune: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/** 画 Bates 编号（全页或指定页）。 */
function applyBates(doc: PDFDocument, options: BatesOptions, ctxBase: { font: PDFFont; report: ApplyReport }): number {
  const total = doc.getPageCount()
  const pages = pageSelection(options, total)
  let drawn = 0
  pages.forEach((pageNo, order) => {
    const page = doc.getPage(pageNo - 1)
    const geom = pageGeomOf(page)
    const box = displaySize(geom)
    const rawText = batesLabel(options, order)
    const style: EditStyle = {
      color: options.color,
      opacity: 1,
      strokeWidth: 1,
      fontSize: options.fontSize,
    }
    const text = isEncodable(ctxBase.font, rawText) ? rawText : sanitizeText(rawText)
    const width = ctxBase.font.widthOfTextAtSize(text, options.fontSize)
    const anchor = batesAnchor(options, box, width, options.fontSize)
    const x = anchor.align === 'right' ? anchor.x - width : anchor.align === 'center' ? anchor.x - width / 2 : anchor.x
    // 锚点使用「显示坐标 y 向上」；转成 y 向下的基线位置再落 PDF。
    const baselineFromTop = box.height - anchor.y
    const [px, py] = viewToPdf(geom, x, baselineFromTop)
    page.drawText(text, {
      x: px,
      y: py,
      size: options.fontSize,
      font: ctxBase.font,
      color: rgb(...options.color),
      rotate: degrees(geom.rot),
    })
    drawn += 1
  })
  return drawn
}

export async function applyPdfEdits(
  bytes: Uint8Array,
  options: ApplyOptions = {},
): Promise<{ bytes: Uint8Array; report: ApplyReport }> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })
  if (doc.isEncrypted) {
    throw new Error('pdf.encrypted: 加密 PDF 不支持编辑；请先另存为未加密副本')
  }
  const report: ApplyReport = {
    pages: doc.getPageCount(),
    edits: 0,
    drawn: 0,
    forms: { filled: 0, skipped: 0, warnings: [] },
    bates: 0,
    formDesign: { created: 0, warnings: [] },
    ocrText: 0,
    attachments: { added: 0, removed: 0, warnings: [] },
    metadata: false,
    pageMap: {},
    warnings: [],
  }

  let plan: PagePlan | null = null
  if (options.pageOps && options.pageOps.length > 0) {
    const extrasDocs: PDFDocument[] = []
    for (const extra of options.extras ?? []) {
      extrasDocs.push(await PDFDocument.load(extra, { ignoreEncryption: true, updateMetadata: false }))
    }
    plan = buildPagePlan(
      doc.getPageCount(),
      options.pageOps,
      extrasDocs.map((item) => item.getPageCount()),
    )
    report.pageMap = pageMapOf(plan)
    if (!isIdentityPlan(plan)) {
      await applyPlanInPlace(doc, plan, extrasDocs, report)
    }
    report.pages = doc.getPageCount()
  } else {
    report.pageMap = Object.fromEntries(
      Array.from({ length: report.pages }, (_value, index) => [index + 1, index + 1]),
    )
  }

  if (plan && !isIdentityPlan(plan)) pruneOrphanFields(doc, report)

  // edits 的页号按输入文档计；页操作后自动重映射。
  const edits =
    plan && !isIdentityPlan(plan)
      ? remapEditPages(options.edits ?? [], report.pageMap)
      : [...(options.edits ?? [])]
  report.edits = edits.length

  const deletions = plan && !isIdentityPlan(plan)
    ? options.annotDeletes?.flatMap((spec) => {
        const page = report.pageMap[spec.page]
        return page ? [{ ...spec, page }] : []
      })
    : options.annotDeletes
  if (deletions && deletions.length > 0) removeAnnotations(doc, deletions, report)

  const noteUpdates = plan && !isIdentityPlan(plan)
    ? options.noteUpdates?.flatMap((spec) => {
        const page = report.pageMap[spec.page]
        return page ? [{ ...spec, page }] : []
      })
    : options.noteUpdates

  const font = await doc.embedFont(StandardFonts.Helvetica)
  const bold = await doc.embedFont(StandardFonts.HelveticaBold)

  const noteRefs = new Map<string, PDFRef>()
  const now = options.now ?? new Date()
  if (options.formWidgetEdits && options.formWidgetEdits.length > 0) {
    applyFormWidgetEdits(doc, options.formWidgetEdits, report)
  }

  const formFields = edits.filter((edit): edit is Extract<PdfEdit, { kind: 'formfield' }> => edit.kind === 'formfield')
  if (formFields.length > 0) {
    const design = createFormFields(doc, formFields)
    report.formDesign = design
    report.warnings.push(...design.warnings)
  }

  if (options.ocrTexts && options.ocrTexts.length > 0) {
    let drawn = 0
    let skipped = 0
    for (const line of options.ocrTexts) {
      if (line.page < 1 || line.page > doc.getPageCount()) continue
      const page = doc.getPage(line.page - 1)
      const ctx: DrawContext = {
        doc,
        page,
        geom: pageGeomOf(page),
        font,
        bold,
        ...(options.rasterizeText ? { rasterize: options.rasterizeText } : {}),
        report,
        noteRefs,
      }
      if (!isEncodable(font, line.text)) {
        skipped += 1
        continue
      }
      const box = displayRectOf(ctx.geom, line.rect)
      const size = Math.max(4, Math.min(line.fontSize, Math.max(4, box.height)))
      drawUprightLine(ctx, box.left, box.top + Math.min(box.height, size), line.text, {
        color: [0, 0, 0],
        opacity: 0,
        strokeWidth: 1,
        fontSize: size,
      }, { size, opacity: 0 })
      drawn += 1
    }
    report.ocrText = drawn
    if (skipped > 0) report.warnings.push(`ocr: ${skipped} non-Latin lines skipped`)
  }

  const sorted = edits
    .filter((edit) => {
      if (edit.page < 1 || edit.page > doc.getPageCount()) {
        report.warnings.push(`edit ${edit.id}: page ${edit.page} out of range`)
        return false
      }
      return true
    })
    .filter((edit) => edit.kind !== 'formfield')
    .sort((a, b) => a.createdAt - b.createdAt)

  for (const edit of sorted) {
    const page = doc.getPage(edit.page - 1)
    const ctx: DrawContext = {
      doc,
      page,
      geom: pageGeomOf(page),
      font,
      bold,
      ...(options.rasterizeText ? { rasterize: options.rasterizeText } : {}),
      report,
      noteRefs,
    }
    try {
      await drawEdit(ctx, edit)
      report.drawn += 1
    } catch (error) {
      report.warnings.push(
        `edit ${edit.id}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  if (noteUpdates && noteUpdates.length > 0) updateNoteContents(doc, noteUpdates, now, report)

  if (options.form && Object.keys(options.form).length > 0) {
    report.forms = fillFormOf(doc, Object.values(options.form), options.flattenForms === true)
    report.warnings.push(...report.forms.warnings)
  } else if (options.flattenForms === true) {
    report.forms = fillFormOf(doc, [], true)
    report.warnings.push(...report.forms.warnings)
  }

  if (options.bates) {
    try {
      const batesFont = isEncodable(font, `${options.bates.prefix}0`)
        ? font
        : bold
      report.bates = applyBates(doc, options.bates, { font: batesFont, report })
    } catch (error) {
      report.warnings.push(
        `bates: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  if (options.attachments) {
    try {
      const added = await applyAttachmentOps(doc, options.attachments)
      report.attachments = added
      report.warnings.push(...added.warnings)
    } catch (error) {
      report.warnings.push(
        `attachments: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  if (options.metadata) {
    const meta = options.metadata
    try {
      if (meta.title !== undefined) doc.setTitle(meta.title)
      if (meta.author !== undefined) doc.setAuthor(meta.author)
      if (meta.subject !== undefined) doc.setSubject(meta.subject)
      if (meta.keywords !== undefined) doc.setKeywords(meta.keywords)
      if (meta.creator !== undefined) doc.setCreator(meta.creator)
      if (meta.producer !== undefined) doc.setProducer(meta.producer)
      if (options.now) doc.setModificationDate(options.now)
      report.metadata = true
    } catch (error) {
      report.warnings.push(
        `metadata: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  const out = await doc.save({ useObjectStreams: false })
  return { bytes: new Uint8Array(out), report }
}

export { displayRectOf, pageGeomOf, pdfToView, viewToPdf }
export type { PageGeomLite }
