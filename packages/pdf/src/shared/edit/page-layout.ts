import {
  PDFDocument,
  PDFName,
  degrees,
  rgb,
  type PDFPage,
} from 'pdf-lib'

/** Page-level operations for the renderer: resize, crop, N-up, grid split, replace. */

export interface MergePagesOptions {
  perSheet: number
  direction: 'horizontal' | 'vertical'
  separator: boolean
}

export interface CropFractionsRect {
  l: number
  t: number
  r: number
  b: number
}

export function mergeGrid(perSheet: number): { cols: number; rows: number } {
  const n = Math.min(Math.max(Math.floor(perSheet), 2), 16)
  if (n === 2) return { cols: 2, rows: 1 }
  const cols = Math.ceil(Math.sqrt(n))
  return { cols, rows: Math.ceil(n / cols) }
}

function normalizeRotation(angle: number): number {
  return (((Math.round(angle / 90) * 90) % 360) + 360) % 360
}

export async function mergePagesBytes(
  bytes: Uint8Array,
  options: MergePagesOptions,
): Promise<Uint8Array> {
  const perSheet = Math.min(Math.max(Math.floor(options.perSheet), 2), 16)
  const src = await PDFDocument.load(bytes, { updateMetadata: false })
  const out = await PDFDocument.create()
  const total = src.getPageCount()
  const first = src.getPage(0)
  const { cols, rows } = mergeGrid(perSheet)
  const firstRotation = normalizeRotation(first.getRotation().angle)
  const firstTurns = firstRotation === 90 || firstRotation === 270
  const firstDisplayW = firstTurns ? first.getHeight() : first.getWidth()
  const firstDisplayH = firstTurns ? first.getWidth() : first.getHeight()
  const sheetW = perSheet === 2 ? firstDisplayH : firstDisplayW
  const sheetH = perSheet === 2 ? firstDisplayW : firstDisplayH
  for (const p of src.getPages()) {
    if (!p.node.Contents()) {
      p.node.set(PDFName.of('Contents'), src.context.register(src.context.stream('')))
    }
  }
  const embedded = await out.embedPages(src.getPages())
  const cellW = sheetW / cols
  const cellH = sheetH / rows
  for (let start = 0; start < total; start += perSheet) {
    const sheet = out.addPage([sheetW, sheetH])
    for (let i = 0; i < perSheet && start + i < total; i++) {
      const ep = embedded[start + i]!
      const sourcePage = src.getPage(start + i)
      const rotation = normalizeRotation(sourcePage.getRotation().angle)
      const turns = rotation === 90 || rotation === 270
      const displayW = turns ? ep.height : ep.width
      const displayH = turns ? ep.width : ep.height
      const scale = Math.min(cellW / displayW, cellH / displayH)
      const w = ep.width * scale
      const h = ep.height * scale
      const col = options.direction === 'vertical' ? Math.floor(i / rows) : i % cols
      const row = options.direction === 'vertical' ? i % rows : Math.floor(i / cols)
      const cellX = col * cellW
      const cellY = sheetH - (row + 1) * cellH
      const x =
        rotation === 90
          ? cellX + (cellW - h) / 2
          : rotation === 180
            ? cellX + (cellW + w) / 2
            : rotation === 270
              ? cellX + (cellW + h) / 2
              : cellX + (cellW - w) / 2
      const y =
        rotation === 90
          ? cellY + (cellH + w) / 2
          : rotation === 180
            ? cellY + (cellH + h) / 2
            : rotation === 270
              ? cellY + (cellH - w) / 2
              : cellY + (cellH - h) / 2
      sheet.drawPage(ep, {
        x,
        y,
        xScale: scale,
        yScale: scale,
        rotate: degrees((360 - rotation) % 360),
      })
    }
    if (options.separator) {
      const line = { thickness: 0.75, color: rgb(0.62, 0.62, 0.62) }
      for (let c = 1; c < cols; c++) {
        sheet.drawLine({
          start: { x: c * cellW, y: 0 },
          end: { x: c * cellW, y: sheetH },
          ...line,
        })
      }
      for (let r = 1; r < rows; r++) {
        sheet.drawLine({
          start: { x: 0, y: r * cellH },
          end: { x: sheetW, y: r * cellH },
          ...line,
        })
      }
    }
  }
  return out.save({ useObjectStreams: false })
}

function displayFracToUserRect(
  rot: number,
  box: { x: number; y: number; width: number; height: number },
  l: number,
  t: number,
  r: number,
  b: number,
): { x: number; y: number; w: number; h: number } {
  const { x: x0, y: y0, width: W, height: H } = box
  if (rot === 90) {
    return { x: x0 + t * W, y: y0 + l * H, w: (b - t) * W, h: (r - l) * H }
  }
  if (rot === 180) {
    return { x: x0 + (1 - r) * W, y: y0 + t * H, w: (r - l) * W, h: (b - t) * H }
  }
  if (rot === 270) {
    return { x: x0 + (1 - b) * W, y: y0 + (1 - r) * H, w: (b - t) * W, h: (r - l) * H }
  }
  return { x: x0 + l * W, y: y0 + (1 - b) * H, w: (r - l) * W, h: (b - t) * H }
}

export async function splitPagesBytes(bytes: Uint8Array, perPage: 2 | 4 | 9): Promise<Uint8Array> {
  const src = await PDFDocument.load(bytes, { updateMetadata: false })
  const out = await PDFDocument.create()
  const { cols, rows } = mergeGrid(perPage)
  const total = src.getPageCount()
  for (let i = 0; i < total; i++) {
    const copies = await out.copyPages(
      src,
      Array.from({ length: perPage }, () => i),
    )
    for (let c = 0; c < perPage; c++) {
      const page = copies[c]!
      const rot = ((page.getRotation().angle % 360) + 360) % 360
      const col = c % cols
      const row = Math.floor(c / cols)
      const rect = displayFracToUserRect(
        rot,
        page.getCropBox(),
        col / cols,
        row / rows,
        (col + 1) / cols,
        (row + 1) / rows,
      )
      page.setMediaBox(rect.x, rect.y, rect.w, rect.h)
      page.setCropBox(rect.x, rect.y, rect.w, rect.h)
      out.addPage(page)
    }
  }
  return out.save({ useObjectStreams: false })
}

export async function cropPagesBytes(
  bytes: Uint8Array,
  pages: number[],
  frac: CropFractionsRect,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false })
  const l = Math.min(Math.max(frac.l, 0), 1)
  const t = Math.min(Math.max(frac.t, 0), 1)
  const r = Math.min(Math.max(frac.r, l), 1)
  const b = Math.min(Math.max(frac.b, t), 1)
  if (r - l <= 0 || b - t <= 0) throw new Error('cropPages: empty crop rect')
  for (const idx of pages) {
    if (idx < 0 || idx >= doc.getPageCount()) continue
    const page = doc.getPage(idx)
    const rot = ((page.getRotation().angle % 360) + 360) % 360
    const rect = displayFracToUserRect(rot, page.getCropBox(), l, t, r, b)
    page.setCropBox(rect.x, rect.y, rect.w, rect.h)
  }
  return doc.save({ useObjectStreams: false })
}

export async function setPageSizeBytes(
  bytes: Uint8Array,
  targetW: number,
  targetH: number,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false })
  for (const page of doc.getPages()) {
    const rot = ((page.getRotation().angle % 360) + 360) % 360
    const tw = rot === 90 || rot === 270 ? targetH : targetW
    const th = rot === 90 || rot === 270 ? targetW : targetH
    const { x, y, width: w, height: h } = page.getMediaBox()
    if (w === tw && h === th) continue
    const k = Math.min(tw / w, th / h)
    page.scaleContent(k, k)
    page.scaleAnnotations(k, k)
    const bx = x * k - (tw - w * k) / 2
    const by = y * k - (th - h * k) / 2
    page.setMediaBox(bx, by, tw, th)
    page.setCropBox(bx, by, tw, th)
  }
  return doc.save({ useObjectStreams: false })
}

export async function replacePagesBytes(
  bytes: Uint8Array,
  otherBytes: Uint8Array,
  pages: number[],
): Promise<{ merged: Uint8Array; removed: number; inserted: number }> {
  const dst = await PDFDocument.load(bytes, { updateMetadata: false })
  const src = await PDFDocument.load(otherBytes, { updateMetadata: false })
  const valid = [...new Set(pages.filter((p) => p >= 0 && p < dst.getPageCount()))].sort(
    (a, b) => a - b,
  )
  if (valid.length === 0) throw new Error('replacePages: no valid pages to replace')
  const at = valid[0]!
  for (const p of [...valid].reverse()) dst.removePage(p)
  const copied = await dst.copyPages(src, src.getPageIndices())
  let i = Math.min(at, dst.getPageCount())
  for (const p of copied) dst.insertPage(i++, p)
  return {
    merged: await dst.save({ useObjectStreams: false }),
    removed: valid.length,
    inserted: copied.length,
  }
}
