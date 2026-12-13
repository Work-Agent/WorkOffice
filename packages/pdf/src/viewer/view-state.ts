// ─── 阅读位置的小数偏移 ─────────────────────────────────────────────
//
// 只记页码不够：同一页 2000px 高，上次看到页中表格，重开却回到页顶。
// 这里把「视口顶在行内的比例」（0 = 行顶，1 = 行底）作为纯数值存取；
// 比例与像素/缩放无关，换窗口尺寸或适合宽度重算后仍落在同一处。
//
// 上游同名文件（renderer/view-state.ts）用 localStorage 存 page/frac/scale；
// 本插件的阅读状态存在插件设置 `viewState.<hash>`（宿主负责落盘），
// 语义取同一份，存储适配留在 App.tsx。

/** 行内比例上限（1 = 行底）。 */
export const MAX_VIEW_FRAC = 1

/** 来自设置文件的旧值/脏值一律收敛到 [0, 1]。 */
export function clampFraction(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.min(MAX_VIEW_FRAC, value)
}

/** 视口顶相对行顶的像素偏移 → 比例。 */
export function fractionOf(offsetInRow: number, rowHeight: number): number {
  if (!(rowHeight > 0) || !Number.isFinite(offsetInRow)) return 0
  return clampFraction(offsetInRow / rowHeight)
}

/** 比例 → 相对行顶的像素偏移。 */
export function offsetOf(fraction: number, rowHeight: number): number {
  if (!(rowHeight > 0)) return 0
  return clampFraction(fraction) * rowHeight
}
