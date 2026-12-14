// ─── 文本框排版（纯函数；页面覆盖层与 pdf-lib 落盘共用） ────────────
//
// 不依赖 canvas / 字体度量：按字符类别估宽（CJK = 1em，拉丁 = 0.5em，
// 数字 = 0.55em…），保证浏览器预览与保存后的版式一致。真正的 CJK 落盘
// 由页面把行渲染成位图（见 viewer/edit/rasterize.ts），行切分仍走这里。

export const LINE_HEIGHT_RATIO = 1.25
export const TEXT_PADDING = 2

export interface TextLine {
  text: string
  /** PDF user space 的起点 x（已按 align 偏移）。 */
  x: number
  /** PDF user space 的基线 y。 */
  y: number
}

export interface TextLayout {
  lines: TextLine[]
  lineHeight: number
  /** 文本实际占用的高度（不含 padding）。 */
  height: number
}

function isWide(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1f64f) ||
    (code >= 0x1f900 && code <= 0x1f9ff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  )
}

/** 单字符宽度（em 系数）。 */
export function charWidth(char: string, fontSize: number): number {
  const code = char.codePointAt(0) ?? 0
  if (code === 0x20) return fontSize * 0.28
  if (code === 0x09) return fontSize * 1.12
  if (isWide(code)) return fontSize
  if (/[0-9]/.test(char)) return fontSize * 0.56
  if (/[A-Z]/.test(char)) return fontSize * 0.62
  if (/[a-z]/.test(char)) return fontSize * 0.52
  if (/[.,;:'!|]/.test(char)) return fontSize * 0.28
  return fontSize * 0.5
}

export function measureText(text: string, fontSize: number): number {
  let total = 0
  for (const char of text) total += charWidth(char, fontSize)
  return total
}

/** 按最大宽度折行；显式 \n 保留，超长单词按字符断开。 */
export function wrapText(text: string, maxWidth: number, fontSize: number): string[] {
  const width = Math.max(fontSize, maxWidth)
  const out: string[] = []
  for (const paragraph of text.split(/\r?\n/)) {
    if (paragraph === '') {
      out.push('')
      continue
    }
    let line = ''
    let lineWidth = 0
    for (const char of paragraph) {
      const charW = charWidth(char, fontSize)
      if (line !== '' && lineWidth + charW > width + 0.01) {
        out.push(line)
        line = ''
        lineWidth = 0
      }
      line += char
      lineWidth += charW
    }
    out.push(line)
  }
  return out
}

function alignOffset(text: string, maxWidth: number, fontSize: number, align: 'left' | 'center' | 'right'): number {
  if (align === 'left') return 0
  const slack = Math.max(0, maxWidth - measureText(text, fontSize))
  return align === 'center' ? slack / 2 : slack
}

/**
 * 在 rect（PDF user space，y 向上）内排版。
 *
 * 基线从 rect 顶向下排；返回值可直接交给 pdf-lib 的 drawText。
 */
export function layoutText(
  text: string,
  rect: [number, number, number, number],
  fontSize: number,
  align: 'left' | 'center' | 'right' = 'left',
  padding = TEXT_PADDING,
): TextLayout {
  const x1 = Math.min(rect[0], rect[2]) + padding
  const x2 = Math.max(rect[0], rect[2]) - padding
  const top = Math.max(rect[1], rect[3]) - padding
  const maxWidth = Math.max(fontSize, x2 - x1)
  const lineHeight = fontSize * LINE_HEIGHT_RATIO
  const raw = wrapText(text, maxWidth, fontSize)
  const lines = raw.map((line, index) => ({
    text: line,
    x: x1 + alignOffset(line, maxWidth, fontSize, align),
    // 第一行基线与顶留出 0.85em，避免字形贴边。
    y: top - fontSize * 0.85 - index * lineHeight,
  }))
  return { lines, lineHeight, height: raw.length * lineHeight }
}

/** 图章 / 便签标题：自动缩字号，保证内容塞进框内。 */
export function fitFontSize(
  text: string,
  rect: [number, number, number, number],
  maxSize: number,
  minSize = 6,
  maxLines = 3,
): number {
  const width = Math.max(1, Math.abs(rect[2] - rect[0]) - TEXT_PADDING * 2)
  const height = Math.max(1, Math.abs(rect[3] - rect[1]) - TEXT_PADDING * 2)
  let size = maxSize
  while (size > minSize) {
    const lines = wrapText(text, width, size)
    if (lines.length <= maxLines && lines.length * size * LINE_HEIGHT_RATIO <= height) return size
    size -= 0.5
  }
  return minSize
}

/** 只取前 n 行（便签预览用）。 */
export function previewLines(text: string, maxWidth: number, fontSize: number, maxLines: number): string[] {
  return wrapText(text, maxWidth, fontSize).slice(0, Math.max(1, maxLines))
}
