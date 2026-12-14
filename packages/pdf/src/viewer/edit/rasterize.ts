// ─── 文本栅格化：CJK 等 WinAnsi 编不了的文字 ────────────────────────
//
// pdf-lib 只能内嵌标准字体（拉丁字符）；中文 / 日文 / 韩文等批注文字
// 在页面上按 3× 设备像素渲染成 PNG 再嵌入，保证保存后与预览一致。
// 行切分仍由 shared/edit/text-wrap 负责（预览与落盘同一套）。

import type { RasterizeText } from '../../shared/edit/edit-apply'
import { rgbToCss } from '../../shared/edit/color-presets'
import { LINE_HEIGHT_RATIO } from '../../shared/edit/text-wrap'

const FONT_STACK =
  '"Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif'

export const rasterizeText: RasterizeText = async ({
  lines,
  fontSize,
  color,
  align,
  width,
  height,
  bold,
}) => {
  const safeWidth = Math.max(1, width)
  const safeHeight = Math.max(1, height)
  const scale = Math.min(4, Math.max(2, 1600 / Math.max(1, safeWidth)))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.ceil(safeWidth * scale))
  canvas.height = Math.max(1, Math.ceil(safeHeight * scale))
  const context = canvas.getContext('2d')
  if (!context) return null
  context.scale(scale, scale)
  context.fillStyle = rgbToCss(color)
  context.textBaseline = 'alphabetic'
  context.font = `${bold ? '600 ' : ''}${fontSize}px ${FONT_STACK}`
  lines.forEach((line, index) => {
    const baseline = fontSize * 0.85 + index * fontSize * LINE_HEIGHT_RATIO
    const measured = context.measureText(line).width
    const x =
      align === 'center'
        ? (safeWidth - measured) / 2
        : align === 'right'
          ? safeWidth - measured
          : 0
    context.fillText(line, Math.max(0, x), baseline)
  })
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob((value) => resolve(value), 'image/png')
  })
  if (!blob) return null
  return new Uint8Array(await blob.arrayBuffer())
}
