// ─── OCR 写回：把识别词按行合并成可搜索文本插入 ─────────────────────
//
// 版面坐标已经是 PDF user space（OcrPage.words）。这里只负责“行分组 +
// 行文本 + 行框”；真正的不可见文字由 edit-apply 绘制。标准字体只能写
// 拉丁字符，CJK 行会在落盘时跳过并记 warning（需要字体子集才能完整支持）。

import type { OcrPage } from '../ocr-text'
import { unionRects, type Rect } from './annotations'

export interface OcrBakeLine {
  page: number
  text: string
  rect: Rect
  fontSize: number
}

const MAX_LINES = 20_000

function verticalOverlap(a: Rect, b: Rect): number {
  return Math.max(0, Math.min(Math.max(a[1], a[3]), Math.max(b[1], b[3])) - Math.max(Math.min(a[1], a[3]), Math.min(b[1], b[3])))
}

function sameLine(a: Rect, b: Rect): boolean {
  const ha = Math.abs(a[3] - a[1])
  const hb = Math.abs(b[3] - b[1])
  const minHeight = Math.max(1, Math.min(ha, hb))
  return verticalOverlap(a, b) >= minHeight * 0.45
}

export function ocrBakeLines(pages: ReadonlyMap<number, OcrPage>): OcrBakeLine[] {
  const out: OcrBakeLine[] = []
  for (const [page, ocr] of pages) {
    const words = ocr.words
      .filter((word) => word.text.trim() && word.rect[2] > word.rect[0] && word.rect[3] > word.rect[1])
      .slice()
      .sort((a, b) => b.rect[3] - a.rect[3] || a.rect[0] - b.rect[0])
    let line: typeof words = []
    const flush = (): void => {
      if (line.length === 0 || out.length >= MAX_LINES) return
      const rect = unionRects(line.map((word) => word.rect))
      const text = line
        .map((word, index) => `${word.text.trim()}${index === line.length - 1 ? '' : word.separator || ' '}`)
        .join('')
        .replace(/\s+/g, ' ')
        .trim()
      if (!text) return
      out.push({
        page,
        text,
        rect,
        fontSize: Math.max(6, Math.min(24, Math.abs(rect[3] - rect[1]) * 0.8)),
      })
    }
    for (const word of words) {
      const last = line[line.length - 1]
      if (last && !sameLine(last.rect, word.rect)) {
        flush()
        line = []
      }
      line.push(word)
    }
    flush()
  }
  return out
}
