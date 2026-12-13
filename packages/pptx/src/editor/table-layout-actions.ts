/**
 * 表格布局选项卡（表格被选中时的「行列 / 合并 / 单元格大小」组）的高层动作。
 *
 * 下游都是页面侧已有的 table op（`tableStructure` / `tableMerge` /
 * `setTableRowHeight` / `setTableColWidth` / `setTableCellAnchor`），所以这里不新增
 * 引擎能力，只把「平均分布 / 一次改多行」「按整数单元格设置行高列宽」这类组合动作
 * 拼出来；每个 op 返回整页，最后一次结果应用到页面。
 */
import type { ActionCtx } from './action-context'
import { FIT_WIDTH } from './app-constants'

export type TableStructureKind = 'insert-row' | 'delete-row' | 'insert-col' | 'delete-col'
export type TableMergeKind = 'merge-right' | 'merge-down' | 'split'
export type TableCellAnchor = 'top' | 'middle' | 'bottom'

/** 平均分布各行：表格总高均分（最后一行吃掉舍入误差） */
export async function distributeTableRows(
  ctx: ActionCtx,
  sourceId: string,
  totalHeightPx: number,
  rows: number,
): Promise<void> {
  if (rows <= 0) return
  const each = Math.max(1, Math.floor(totalHeightPx / rows))
  await setTableRowsHeight(ctx, sourceId, [...Array(rows).keys()], each)
}

/** 平均分布各列 */
export async function distributeTableCols(
  ctx: ActionCtx,
  sourceId: string,
  totalWidthPx: number,
  cols: number,
): Promise<void> {
  if (cols <= 0) return
  const each = Math.max(1, Math.floor(totalWidthPx / cols))
  await setTableColsWidth(ctx, sourceId, [...Array(cols).keys()], each)
}

/** 把给定行设成同一高度（px） */
export async function setTableRowsHeight(
  ctx: ActionCtx,
  sourceId: string,
  rows: readonly number[],
  hPx: number,
): Promise<void> {
  let last = null
  for (const row of rows) {
    last = await window.slidesApi.setTableRowHeight({
      slideIndex: ctx.current,
      sourceId,
      row,
      hPx,
      fitWidthPx: FIT_WIDTH,
    })
  }
  if (last) ctx.applySlide(ctx.current, last)
}

/** 把给定列设成同一宽度（px） */
export async function setTableColsWidth(
  ctx: ActionCtx,
  sourceId: string,
  cols: readonly number[],
  wPx: number,
): Promise<void> {
  let last = null
  for (const col of cols) {
    last = await window.slidesApi.setTableColWidth({
      slideIndex: ctx.current,
      sourceId,
      col,
      wPx,
      fitWidthPx: FIT_WIDTH,
    })
  }
  if (last) ctx.applySlide(ctx.current, last)
}

/** 单元格垂直对齐（整张表或单个单元格） */
export async function setTableCellAnchor(
  ctx: ActionCtx,
  sourceId: string,
  anchor: TableCellAnchor,
  cells: ReadonlyArray<{ row: number; col: number }>,
): Promise<void> {
  let last = null
  for (const cell of cells) {
    last = await window.slidesApi.setTableCellAnchor({
      slideIndex: ctx.current,
      sourceId,
      row: cell.row,
      col: cell.col,
      anchor,
    })
  }
  if (last) ctx.applySlide(ctx.current, last)
}
