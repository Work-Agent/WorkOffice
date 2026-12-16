/**
 * 「边框和底纹」对话框的单元格范围：表格设计 / 开始 ▸ 边框 ▸ 边框和底纹…。
 *
 * 段落范围在 `borders-shading.ts`（段落 attrs），这里是单元格：走已有的表格边框
 * 命令（`editor/table-borders.ts`）与 prosemirror-tables 的 `setCellAttr`，因此
 * 不需要新的引擎 op，保存沿用表格节点 attrs 的既有序列化。
 */
import type { Editor } from '@tiptap/core'
import type { Command } from '@tiptap/pm/state'
import { setCellAttr } from '@tiptap/pm/tables'
import {
  setCellsBorders,
  setSelectionBorders,
  type BorderLine,
} from './editor/table-borders'

export type CellSide = 'top' | 'bottom' | 'left' | 'right'

/** Word 的「应用于」：选中的单元格，或整张表格（tblBorders + tblPr 底纹） */
export type CellBordersScope = 'cell' | 'table'

/** 单元格「边框和底纹」的对话框值 */
export interface CellBordersShadingValue {
  /** Word 的「设置」：无 / 方框 / 自定义（逐边勾选） */
  mode: 'none' | 'box' | 'custom'
  sides: Record<CellSide, boolean>
  /** w:val 的线型（引擎/表格边框已支持的三种） */
  style: 'single' | 'dashed' | 'double'
  /** 线宽 pt（内部按 1/8 pt 存，Word 口径） */
  szPt: number
  /** 十六进制（不带 #） */
  color: string
  /** 底纹填充（不带 #）；null = 无填充 */
  shading: string | null
  /** 应用于：单元格（默认）/ 表格 */
  scope?: CellBordersScope
}

export const CELL_BORDER_STYLES: ReadonlyArray<CellBordersShadingValue['style']> = [
  'single',
  'dashed',
  'double',
]

export const CELL_SIDES: readonly CellSide[] = ['top', 'bottom', 'left', 'right']

export const DEFAULT_CELL_BORDERS: CellBordersShadingValue = {
  mode: 'box',
  sides: { top: true, bottom: true, left: true, right: true },
  style: 'single',
  szPt: 0.5,
  color: '000000',
  shading: null,
  scope: 'cell',
}

/** 对话框值 → 命令参数（纯逻辑，测试锁住形状） */
export function cellBorderPlan(value: CellBordersShadingValue): {
  mode: 'none' | 'all' | 'custom'
  sides: CellSide[]
  line: BorderLine
  fill: string | null
} {
  const line: BorderLine = {
    style: value.style,
    szEighths: Math.max(2, Math.round(value.szPt * 8)),
    color: value.color.replace(/^#/, '').toLowerCase(),
  }
  const sides = CELL_SIDES.filter((side) => value.sides[side])
  const mode =
    value.mode === 'none' ? 'none' : value.mode === 'box' ? 'all' : sides.length === 0 ? 'none' : 'custom'
  return {
    mode,
    sides,
    line,
    fill: value.shading ? value.shading.replace(/^#/, '').toUpperCase() : null,
  }
}

/** 对话框值 → 表格级 tblBorders（外框四边 + 内线）与 tblFill */
export function tableBordersOf(value: CellBordersShadingValue): {
  borders: Record<string, { style: string; szEighths?: number; color?: string }> | null
  fill: string | null
} {
  const line = {
    style: value.style,
    szEighths: Math.max(2, Math.round(value.szPt * 8)),
    color: value.color.replace(/^#/, '').toLowerCase(),
  }
  const none = { style: 'none' }
  const fill = value.shading ? value.shading.replace(/^#/, '').toUpperCase() : null
  if (value.mode === 'none') {
    return {
      borders: {
        top: none,
        bottom: none,
        left: none,
        right: none,
        insideH: none,
        insideV: none,
      },
      fill,
    }
  }
  if (value.mode === 'box') {
    return {
      borders: {
        top: line,
        bottom: line,
        left: line,
        right: line,
        insideH: line,
        insideV: line,
      },
      fill,
    }
  }
  const borders: Record<string, { style: string; szEighths?: number; color?: string }> = {}
  for (const side of CELL_SIDES) if (value.sides[side]) borders[side] = line
  if (value.sides.top || value.sides.bottom) borders.insideH = line
  if (value.sides.left || value.sides.right) borders.insideV = line
  return { borders: Object.keys(borders).length > 0 ? borders : null, fill }
}

/** 当前选区所在的 docTable 节点位置（不在表格里返回 -1） */
function tablePosOf(editor: Editor): number {
  const { $from } = editor.state.selection
  for (let depth = $from.depth; depth > 0; depth--) {
    if ($from.node(depth).type.name === 'docTable') return $from.before(depth)
  }
  return -1
}

/** 把值写到当前选中的单元格（没有单元格选区时作用于整张表） */
export function applyCellBordersShading(editor: Editor, value: CellBordersShadingValue): boolean {
  const plan = cellBorderPlan(value)
  if (value.scope === 'table') {
    const tablePos = tablePosOf(editor)
    if (tablePos < 0) return false
    const table = editor.state.doc.nodeAt(tablePos)
    if (!table) return false
    const { borders, fill } = tableBordersOf(value)
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(tablePos, undefined, {
        ...table.attrs,
        borders,
        tblFill: fill,
      }),
    )
    return true
  }
  const run = (command: Command): boolean => command(editor.state, editor.view.dispatch)
  let ok = false
  if (plan.mode === 'none') ok = run(setSelectionBorders('none', plan.line)) || ok
  else if (plan.mode === 'all') ok = run(setSelectionBorders('all', plan.line)) || ok
  else ok = run(setCellsBorders(plan.sides, plan.line, true)) || ok
  ok = run(setCellAttr('fill', plan.fill)) || ok
  return ok
}
