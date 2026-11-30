// ─── 本地回退模型：CellStyle → WorkbookCellStyle 字段映射 ────────────────
//
// 无 wasm 时 host 用 parseWorkbook 的结果建模型，样式表必须按引擎 meta 的
// WorkbookCellStyle 形状上报（渲染层 toUniverStyle 只认这个形状）。
//
// 漏一个字段就是静默丢格式：这里曾经只映射字体/填充/水平对齐/换行，于是
// vertical（顶端/居中/底端对齐）、borders、indent、textRotation、strikethrough
// 全被丢掉 —— 文件里明明是 `vertical="top"` 的合并单元格，装到网格里成了
// 没有 `vt` 的格子，Univer 按默认（底端）绘制，边框也一并消失。
//
// 只产出「有值才写」的字段；默认值由调用方（DEFAULT_STYLE）补齐，与引擎
// meta 的 styles 保持同形。

import type { BorderEdgeStyle, CellBorders, CellStyle } from './sheet-types'

function borderEdge(edge: BorderEdgeStyle | undefined): Record<string, unknown> | null {
  if (!edge) return null
  const fields: Record<string, unknown> = {}
  if (edge.style) fields['style'] = edge.style
  if (edge.color) fields['color'] = edge.color
  return fields
}

function borderFields(borders: CellBorders | undefined): Record<string, unknown> {
  if (!borders) return {}
  const fields: Record<string, unknown> = {}
  for (const [key, name] of [
    ['top', 'borderTop'],
    ['bottom', 'borderBottom'],
    ['left', 'borderLeft'],
    ['right', 'borderRight'],
    ['diagonal', 'borderDiagonal'],
  ] as const) {
    const edge = borderEdge(borders[key])
    if (edge) fields[name] = edge
  }
  return fields
}

export function cellStyleFields(style: CellStyle | undefined): Record<string, unknown> {
  if (!style) return {}
  return {
    ...(style.fontFamily ? { fontFamily: style.fontFamily } : {}),
    ...(style.fontSize ? { fontSize: style.fontSize } : {}),
    ...(style.bold ? { bold: true } : {}),
    ...(style.italic ? { italic: true } : {}),
    ...(style.underline ? { underline: true } : {}),
    ...(style.strikethrough ? { strikethrough: true } : {}),
    ...(style.fontColor ? { fontColor: style.fontColor } : {}),
    ...(style.fillColor ? { fillColor: style.fillColor } : {}),
    ...(style.numberFormat ? { numberFormat: style.numberFormat } : {}),
    ...(style.align ? { horizontalAlignment: style.align } : {}),
    ...(style.vertical ? { verticalAlignment: style.vertical } : {}),
    ...(style.wrap ? { wrapText: true } : {}),
    ...(style.textRotation ? { textRotation: style.textRotation } : {}),
    ...(style.indent ? { indent: style.indent } : {}),
    ...borderFields(style.borders),
  }
}
