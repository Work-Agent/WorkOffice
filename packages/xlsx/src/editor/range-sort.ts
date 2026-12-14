/**
 * `sort_range` 的页面侧执行：委托给 Univer 原生排序（`sheet.command.sort-range`
 * → `ReorderRangeCommand`），而不是走 vendor 的 sort 展开。
 *
 * 为什么不让它进 plan：
 *   - `xlsx-gateway` 的 sort 展开（`computeSortChanges`）把“区域里有公式”当致命
 *     错误整批拒绝——那是为了拦住“公式原文被搬走、相对引用仍指旧行”的写坏路径；
 *   - Univer 原生排序走 `ReorderRangeMutation`（整行原始 cell 深拷贝，值/公式/
 *     样式/富文本一起搬），并由 `FormulaReorderController` 按行位移重写公式里的
 *     相对引用（`=B2*C2` 从第 2 行搬到第 4 行变成 `=B4*C4`，`$` 锚定不动）。
 *     这正是 Excel 的排序语义，也是人工点 Ribbon 排序走的那条实现。
 *
 * 所以 agent 的 `xlsx.apply` 在页面持租约时，排序直接复用同一条路径：公式、样式、
 * undo 都与人工排序一致；`convert_to_values` 不再是前置条件。
 */
import { columnIndex, parseRange } from '@genoffice/xlsx-gateway/domain/cell-address'
import { sortOpLabel, type WorkbookOperation } from '@genoffice/xlsx-gateway/domain/workbook-dsl'
import type { ApplyOutcome } from '@genoffice/xlsx-gateway/domain/workbook.types'
import { t } from './i18n/locale'
import { ensureLazyRangeLoaded } from './univer-sync'
import type { ActiveWorkbook, LazyWorkbookState, UniverRuntime } from './univer-state'

export type SortRangeOp = Extract<WorkbookOperation, { op: 'sort_range' }>

export function isSortRangeOp(op: WorkbookOperation): op is SortRangeOp {
  return op.op === 'sort_range'
}

/// 预览用的单行描述（dryRun 不进 planFromOps：那里会把含公式的区域整批拒掉）。
export function sortRangeLabel(op: SortRangeOp): string {
  return sortOpLabel(op)
}

/// Univer 的 FRange 门面把 `sort` 以 mixin 形式挂上去，类型里没声明。
interface SortableRange {
  sort(by: { column: number; ascending: boolean }): void
}

export async function runRangeSorts(
  runtime: UniverRuntime,
  lazyWorkbookRef: { current: LazyWorkbookState | null },
  workbook: ActiveWorkbook,
  ops: readonly WorkbookOperation[],
  setMessage: (message: string) => void,
): Promise<ApplyOutcome> {
  for (const op of ops) {
    if (!isSortRangeOp(op)) continue
    try {
      const sheet = workbook.getSheetBySheetId(op.sheetId)
      if (!sheet) return { ok: false, reason: t('appApplyTxFailed') }
      const bounds = parseRange(op.range)
      const keyColumn = columnIndex(op.byColumn)
      if (keyColumn < bounds.startColumn || keyColumn > bounds.endColumn)
        return { ok: false, reason: t('appApplyTxFailed') }
      // 流式工作簿只驻留可视窗口：整块拉进来再排，否则只排到已加载的那几行。
      await ensureLazyRangeLoaded(runtime, lazyWorkbookRef, sheet, bounds, setMessage)
      const firstRow = bounds.startRow + (op.hasHeader === true ? 1 : 0)
      if (firstRow >= bounds.endRow) return { ok: false, reason: t('appSortSelectRows') }
      const range = sheet.getRange(
        firstRow,
        bounds.startColumn,
        bounds.endRow - firstRow + 1,
        bounds.endColumn - bounds.startColumn + 1,
      )
      ;(range as unknown as SortableRange).sort({
        column: keyColumn - bounds.startColumn,
        ascending: op.order === 'asc',
      })
      setMessage(op.order === 'asc' ? t('appSortedAsc') : t('appSortedDesc'))
    } catch (error: unknown) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }
  return { ok: true }
}

/// 一批 op 里排序与非排序必须按原顺序执行；相邻同类合并成一次执行，
/// 免得每排一次就重建一次 plan（也保住原来一批一个 undo 的手感）。
export interface OperationGroup {
  readonly sort: boolean
  readonly ops: WorkbookOperation[]
}

export function groupSortableOps(ops: readonly WorkbookOperation[]): OperationGroup[] {
  const groups: OperationGroup[] = []
  for (const op of ops) {
    const sort = isSortRangeOp(op)
    const last = groups[groups.length - 1]
    if (last && last.sort === sort) last.ops.push(op)
    else groups.push({ sort, ops: [op] })
  }
  return groups
}
