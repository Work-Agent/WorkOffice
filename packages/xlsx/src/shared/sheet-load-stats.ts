// ─── 本地回退模型（无 wasm 时整份字节 + TS 解析）的装载统计 ─────────────
//
// 页面给网格留的“垫底”行列（至少 1000×52）只决定可滚动范围，绝不能当作
// 格子预算：1000×52 = 52,000 恒大于 FORMULA_MODE_MAX_CELLS(50,000)，用它
// 判定会让任何本地解析的工作簿都被当成“大表”，掉进只读缓存模式 —— 公式
// 只显示文件缓存值，无缓存值的公式显示空白且永不重算。
//
// 所以这里按真实内容上报 value*/stored*，与 wasm 引擎 meta 同源；
// `load-budget.ts` 只认这些字段。

import type { SheetLike } from './sheet-types'

const MIN_ROWS = 1_000
const MIN_COLUMNS = 52
const ROW_HEADROOM = 101
const COLUMN_HEADROOM = 11

export interface SheetLoadStats {
  /** 网格行数（含垫底）：可滚动范围。 */
  rowCount: number
  /** 网格列数（含垫底）。 */
  columnCount: number
  /** 有值（或公式）的格子所占行数，0 表示空表。 */
  valueRowCount: number
  valueColumnCount: number
  valueCellCount: number
  /** 有内容的格子 + 纯样式格（`<c s="…"/>`）。 */
  storedCellCount: number
}

function coordinatesOf(address: string): { row: number; column: number } | null {
  const match = /^([A-Za-z]+)([0-9]+)$/.exec(address)
  if (!match) return null
  let column = 0
  for (const character of (match[1] ?? '').toUpperCase()) {
    column = column * 26 + character.charCodeAt(0) - 64
  }
  return { row: Number(match[2]) - 1, column: column - 1 }
}

export function sheetLoadStats(sheet: SheetLike): SheetLoadStats {
  let maxRow = 0
  let maxColumn = 0
  let valueRowCount = 0
  let valueColumnCount = 0
  let valueCellCount = 0
  const stored = new Set<string>()

  for (const [address, cell] of Object.entries(sheet.cells)) {
    const at = coordinatesOf(address)
    if (!at) continue
    stored.add(address)
    maxRow = Math.max(maxRow, at.row)
    maxColumn = Math.max(maxColumn, at.column)
    if ((cell.value !== null && cell.value !== undefined) || cell.formula) {
      valueCellCount += 1
      valueRowCount = Math.max(valueRowCount, at.row + 1)
      valueColumnCount = Math.max(valueColumnCount, at.column + 1)
    }
  }
  // formats 里是“有样式、无值”的格子：parseWorkbook 不把它们放进 cells，
  // 但它们在文件里确实占了一个存储格。
  for (const address of Object.keys(sheet.formats ?? {})) stored.add(address)

  return {
    rowCount: Math.max(MIN_ROWS, maxRow + ROW_HEADROOM, sheet.gridRows ?? 0),
    columnCount: Math.max(MIN_COLUMNS, maxColumn + COLUMN_HEADROOM, sheet.gridColumns ?? 0),
    valueRowCount,
    valueColumnCount,
    valueCellCount,
    storedCellCount: stored.size,
  }
}
