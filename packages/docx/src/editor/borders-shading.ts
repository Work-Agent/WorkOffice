// ─── 边框和底纹：段落 attrs 的换算（纯逻辑，无 React） ──────────────────
//
// 对话框（`components/BordersShadingDialog.tsx`）只负责收集值，真正落到段落上的是
// 这里的三组 attrs：
//   borders      画线的边（"tblr" 的子集；null = 一条都不画）
//   borderLines  每边的 { color, szPt, spacePt }（JSON）
//   borderReset  不画的边仍要显式取消样式里的边（Word 的「无」）
//   shadingFill / shadingClear  段落底纹
// 渲染与序列化分别见 `editor/extensions.ts`（CSS）与 `editor/convert.ts`（w:pBdr）。

import type { ParaBorderLine } from '@genoffice/docx-engine'

export type BorderSide = 't' | 'b' | 'l' | 'r'

export interface BordersShadingValue {
  /** 画线的边 */
  sides: Record<BorderSide, boolean>
  /** 十六进制（不带 #），大写 */
  color: string
  /** 线宽 pt */
  szPt: number
  /** 与文字的距离 pt；0 = 不留空 */
  spacePt: number
  /** 段落底纹填充色（不带 #）；null = 无填充 */
  shading: string | null
  /** w:shd 图案（清空为 null） */
  pattern?: string | null
  /** 图案颜色（不带 #） */
  patternColor?: string
}

/** Word 的线宽档位（pt） */
export const LINE_WIDTHS = [0.5, 0.75, 1, 1.5, 2.25, 3, 4.5, 6]
/** Word 的「距正文」档位（pt） */
export const SPACES = [0, 1, 2, 4, 6, 8, 12]
/** Word 标准色一行（够用，不再另开取色浮层） */
export const SWATCHES = [
  '000000', '404040', '7F7F7F', 'BFBFBF', 'FFFFFF',
  'C00000', 'FF0000', 'FFC000', 'FFFF00', '92D050',
  '00B050', '00B0F0', '0070C0', '002060', '7030A0',
]

export const SIDES: readonly BorderSide[] = ['t', 'b', 'l', 'r']

export function bordersShadingAttrs(value: BordersShadingValue): Record<string, unknown> {
  const drawn = SIDES.filter((side) => value.sides[side])
  const lines: Partial<Record<BorderSide, ParaBorderLine>> = {}
  for (const side of drawn)
    lines[side] = {
      color: value.color.toLowerCase(),
      szPt: value.szPt,
      ...(value.spacePt > 0 ? { spacePt: value.spacePt } : {}),
    }
  return {
    borders: drawn.length ? drawn.join('') : null,
    borderLines: drawn.length ? JSON.stringify(lines) : null,
    borderPad: null,
    borderReset: drawn.length ? null : 'tblr',
    shadingFill: value.shading ? value.shading.toLowerCase() : null,
    shadingClear: value.shading === null && !value.pattern,
    shadingPattern: value.pattern
      ? JSON.stringify({
          val: value.pattern,
          ...(value.patternColor ? { color: value.patternColor.toLowerCase() } : {}),
        })
      : null,
  }
}

export function bordersShadingFromAttrs(attrs: Record<string, unknown>): BordersShadingValue {
  const borders = typeof attrs['borders'] === 'string' ? attrs['borders'] : ''
  const reset = typeof attrs['borderReset'] === 'string' ? attrs['borderReset'] : ''
  let lines: Partial<Record<BorderSide, ParaBorderLine>> = {}
  if (typeof attrs['borderLines'] === 'string') {
    try {
      lines = JSON.parse(attrs['borderLines']) as Partial<Record<BorderSide, ParaBorderLine>>
    } catch {
      lines = {}
    }
  }
  const first = SIDES.map((side) => lines[side]).find((line) => !!line)
  const fill = typeof attrs['shadingFill'] === 'string' ? attrs['shadingFill'] : null
  const shadeDisplay = typeof attrs['shadingDisplay'] === 'string' ? attrs['shadingDisplay'] : null
  let pattern: string | null = null
  let patternColor = '000000'
  if (typeof attrs['shadingPattern'] === 'string') {
    try {
      const parsed = JSON.parse(attrs['shadingPattern']) as { val?: string; color?: string }
      if (typeof parsed?.val === 'string') pattern = parsed.val
      if (typeof parsed?.color === 'string') patternColor = parsed.color.toUpperCase()
    } catch {
      /* ignore malformed */
    }
  }
  return {
    sides: {
      // 显式取消的边（borderReset）优先于样式继承来的边
      t: borders.includes('t') && !reset.includes('t'),
      b: borders.includes('b') && !reset.includes('b'),
      l: borders.includes('l') && !reset.includes('l'),
      r: borders.includes('r') && !reset.includes('r'),
    },
    color: (first?.color ?? '000000').toUpperCase(),
    szPt: first?.szPt ?? LINE_WIDTHS[0],
    spacePt: first?.spacePt ?? 0,
    shading: (fill ?? shadeDisplay) ? (fill ?? shadeDisplay)!.toUpperCase() : null,
    pattern,
    patternColor,
  }
}
