import type { Block, PageLayout, Rect } from './text-types'
import type { PageEntry } from './vendor'

export const MAX_OCR_PAGES = 20
export const OCR_LANGUAGES = ['chi_sim', 'eng']

interface PixelBox {
  x0: number
  y0: number
  x1: number
  y1: number
}

// A subset of Tesseract's block output. No recognition data goes to the host.
export interface OcrResult {
  blocks: Array<{ paragraphs: Array<{ lines: Array<{
    words: Array<{ text: string; bbox: PixelBox }>
  }> }> }> | null
}

export interface OcrWord {
  text: string
  separator: string
  rect: Rect
}

export interface OcrPage {
  entry: PageEntry
  layout: PageLayout
  words: OcrWord[]
  rotation: number
}

export function parseOcrRange(first: string, last: string, pageCount: number): number[] | null {
  const from = Number(first)
  const to = Number(last)
  if (!/^\d+$/.test(first.trim()) || !/^\d+$/.test(last.trim())) return null
  if (from < 1 || to > pageCount || to < from || to - from + 1 > MAX_OCR_PAGES) return null
  return Array.from({ length: to - from + 1 }, (_, index) => from + index)
}

function wordSeparator(before: string, after: string): string {
  if (/^[,.:;!?，。；：！？、）】]/u.test(after) || /[（【(]$/u.test(before)) return ''
  if (/\p{Script=Han}$/u.test(before) && /^\p{Script=Han}/u.test(after)) return ''
  if (/[\p{L}\p{N}]$/u.test(before) && /^-$/u.test(after)) return ''
  if (/-$/u.test(before) && /^[\p{L}\p{N}]/u.test(after)) return ''
  return ' '
}

function wordRect(box: PixelBox, point: (x: number, y: number) => number[]): Rect | null {
  if (![box.x0, box.y0, box.x1, box.y1].every(Number.isFinite) || box.x0 >= box.x1 || box.y0 >= box.y1) return null
  // OCR coordinates are viewport pixels, y down. A PDF page may be rotated or cropped.
  const [x1, y1] = point(box.x0, box.y0) as [number, number]
  const [x2, y2] = point(box.x1, box.y1) as [number, number]
  return [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)]
}

export function ocrPageOf(
  result: OcrResult,
  page: number,
  width: number,
  height: number,
  rotation: number,
  point: (x: number, y: number) => number[],
): OcrPage | null {
  const words: OcrWord[] = []
  const blocks: Block[] = []
  const items: PageEntry['items'] = []
  let text = ''

  for (const region of result.blocks ?? []) {
    for (const paragraph of region.paragraphs) {
      const lines: NonNullable<Block['lines']> = []
      for (const line of paragraph.lines) {
        let lineText = ''
        const box: Rect = [Infinity, Infinity, -Infinity, -Infinity]
        let previous = ''
        for (const word of line.words) {
          const value = word.text.trim()
          const rect = value ? wordRect(word.bbox, point) : null
          if (!rect) continue
          const separator = previous ? wordSeparator(previous, value) : text ? '\n' : ''
          lineText += (previous ? separator : '') + value
          text += separator
          const start = text.length
          text += value
          items.push({
            start, end: text.length, x: rect[0], y: rect[1],
            w: rect[2] - rect[0], h: rect[3] - rect[1], wholeBox: true,
          })
          words.push({ text: value, separator, rect })
          box[0] = Math.min(box[0], rect[0])
          box[1] = Math.min(box[1], rect[1])
          box[2] = Math.max(box[2], rect[2])
          box[3] = Math.max(box[3], rect[3])
          previous = value
        }
        if (lineText) lines.push({ text: lineText, bbox: box })
      }
      if (lines.length) {
        const bbox: Rect = [
          Math.min(...lines.map(({ bbox }) => bbox[0])), Math.min(...lines.map(({ bbox }) => bbox[1])),
          Math.max(...lines.map(({ bbox }) => bbox[2])), Math.max(...lines.map(({ bbox }) => bbox[3])),
        ]
        blocks.push({ type: 'para', text: lines.map((line) => line.text).join('\n'), bbox, lines })
      }
    }
  }

  return words.length ? {
    entry: { text, lower: text.toLowerCase(), items },
    layout: { page, width, height, columns: 1, source: 'ocr', blocks },
    words,
    rotation,
  } : null
}
