// ─── 排序范围/标题探测辅助（WPS 式「排序警告」与自定义排序共用）──
//
// 用户选中单列后点排序时，Excel/WPS 会检查选定区域旁边是否还有连续数据，
// 并让用户选择「扩展选定区域（整行排序）」还是「以当前选定区域排序（只排
// 选中的列）」。这里把二维边界扩展与首行/次行探测抽成纯函数，便于单测。

export interface SortRangeBounds {
  readonly startRow: number
  readonly endRow: number
  readonly startColumn: number
  readonly endColumn: number
}

export interface SortGridAccessor {
  getCell(row: number, column: number): unknown
  readonly rowCount: number
  readonly columnCount: number
  readonly maxScanCells?: number
}

export interface SortHeaderProbeData {
  readonly firstRow: readonly unknown[]
  readonly secondRow: readonly unknown[]
}

function finiteBound(value: unknown): number | null {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) return null
  return Math.floor(number)
}

/// 把 Univer params 里的 range（可能缺字段/顺序颠倒）规整成有限边界。
export function normalizeSortRange(value: unknown): SortRangeBounds | null {
  if (!value || typeof value !== 'object') return null
  const shape = value as Record<string, unknown>
  const startRow = finiteBound(shape['startRow'])
  const endRow = finiteBound(shape['endRow'])
  const startColumn = finiteBound(shape['startColumn'])
  const endColumn = finiteBound(shape['endColumn'])
  if (startRow === null || endRow === null || startColumn === null || endColumn === null) {
    return null
  }
  return {
    startRow: Math.min(startRow, endRow),
    endRow: Math.max(startRow, endRow),
    startColumn: Math.min(startColumn, endColumn),
    endColumn: Math.max(startColumn, endColumn),
  }
}

export function sortRangesEqual(a: SortRangeBounds, b: SortRangeBounds): boolean {
  return (
    a.startRow === b.startRow &&
    a.endRow === b.endRow &&
    a.startColumn === b.startColumn &&
    a.endColumn === b.endColumn
  )
}

/// 单元格是否有「数据」（样式空壳不算），支持 Univer 原始 cell 对象与 getValue 标量。
export function cellHasSortContent(value: unknown): boolean {
  if (value === null || value === undefined) return false
  if (typeof value === 'object') {
    const cell = value as {
      v?: unknown
      f?: unknown
      p?: unknown
      si?: unknown
      t?: unknown
    }
    if (typeof cell.f === 'string' && cell.f !== '') return true
    if (cell.p !== undefined && cell.p !== null) return true
    if (cell.si !== undefined && cell.si !== null) return true
    return cell.v !== undefined && cell.v !== null && cell.v !== ''
  }
  return value !== ''
}

/// 从选区向上下左右扩展，直到边界外一圈全是空单元格；返回连续数据区域。
/// 扫描量有上限，超限时返回已扩展到的范围（避免整张大表空白扫描卡死页面）。
export function expandSortRange(
  selected: SortRangeBounds,
  accessor: SortGridAccessor,
): SortRangeBounds {
  const maxRow =
    Number.isFinite(accessor.rowCount) && accessor.rowCount > 0
      ? Math.min(1_048_575, Math.floor(accessor.rowCount) - 1)
      : selected.endRow
  const maxColumn =
    Number.isFinite(accessor.columnCount) && accessor.columnCount > 0
      ? Math.min(16_383, Math.floor(accessor.columnCount) - 1)
      : selected.endColumn
  let startRow = Math.max(0, Math.min(selected.startRow, maxRow))
  let endRow = Math.max(startRow, Math.min(selected.endRow, maxRow))
  let startColumn = Math.max(0, Math.min(selected.startColumn, maxColumn))
  let endColumn = Math.max(startColumn, Math.min(selected.endColumn, maxColumn))
  const budget = Math.max(10_000, accessor.maxScanCells ?? 4_000_000)
  let scanned = 0
  const hasContent = (row: number, column: number): boolean => {
    scanned += 1
    if (scanned > budget) return false
    try {
      return cellHasSortContent(accessor.getCell(row, column))
    } catch {
      return false
    }
  }
  const rowHasContent = (row: number, from: number, to: number): boolean => {
    for (let column = from; column <= to; column += 1) {
      if (hasContent(row, column)) return true
      if (scanned > budget) return false
    }
    return false
  }
  const columnHasContent = (column: number, from: number, to: number): boolean => {
    for (let row = from; row <= to; row += 1) {
      if (hasContent(row, column)) return true
      if (scanned > budget) return false
    }
    return false
  }
  // 整列/整行选区常把尾部空白一起选进来：先在选区内收掉空白边，再向外扩展。
  while (endRow > startRow && !rowHasContent(endRow, startColumn, endColumn)) endRow -= 1
  while (startRow < endRow && !rowHasContent(startRow, startColumn, endColumn)) startRow += 1
  while (endColumn > startColumn && !columnHasContent(endColumn, startRow, endRow)) endColumn -= 1
  while (startColumn < endColumn && !columnHasContent(startColumn, startRow, endRow)) startColumn += 1
  let changed = true
  while (changed && scanned <= budget) {
    changed = false
    if (startRow > 0 && rowHasContent(startRow - 1, startColumn, endColumn)) {
      startRow -= 1
      changed = true
      continue
    }
    if (endRow < maxRow && rowHasContent(endRow + 1, startColumn, endColumn)) {
      endRow += 1
      changed = true
      continue
    }
    if (startColumn > 0 && columnHasContent(startColumn - 1, startRow, endRow)) {
      startColumn -= 1
      changed = true
      continue
    }
    if (endColumn < maxColumn && columnHasContent(endColumn + 1, startRow, endRow)) {
      endColumn += 1
      changed = true
      continue
    }
  }
  return { startRow, endRow, startColumn, endColumn }
}

/// 取某个范围首行/次行的值数组（最多 64 列），供表头探测与列名展示使用。
export function buildSortHeaderProbe(
  bounds: SortRangeBounds,
  readValue: (row: number, column: number) => unknown,
): SortHeaderProbeData {
  const width = Math.min(bounds.endColumn - bounds.startColumn + 1, 64)
  const firstRow: unknown[] = []
  const secondRow: unknown[] = []
  for (let offset = 0; offset < width; offset += 1) {
    const column = bounds.startColumn + offset
    try {
      firstRow.push(readValue(bounds.startRow, column))
    } catch {
      firstRow.push(undefined)
    }
    try {
      secondRow.push(readValue(bounds.startRow + 1, column))
    } catch {
      secondRow.push(undefined)
    }
  }
  return { firstRow, secondRow }
}

/// 表头/数据单元格到列名的文本；空白或富文本对象返回空串（调用方回退列字母）。
export function sortHeaderLabel(value: unknown): string {
  if (typeof value === 'string') return value.trim().slice(0, 80)
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  return ''
}
