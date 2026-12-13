// ─── 单页 / 双页排布 ────────────────────────────────────────────────
//
// 行排布与翻页步进直接取当前 pin 的上游 renderer/spread.ts（按 R2 不复制）：
//   - 单页：每页一行；双页：从第一页起两两成行（1+2、3+4…），与
//     WPS / Acrobat / Word 一致；
//   - 翻页按「行」走：双页模式步进一页不会滚动，手感像按了死键。
//
// 本地只补两个查看器内部用的小工具：页码 → 行号、取一行首尾页。

import {
  spreadRows as upstreamSpreadRows,
  stepPage as upstreamStepPage,
} from '@pdf/renderer/spread'

export { rowOfVisIdx, spreadRows } from '@pdf/renderer/spread'

export type Spread = 1 | 2

/** 1-based 页码 → 行号（0-based）。 */
export function rowOfPage(page: number, spread: Spread): number {
  return spread === 1 ? Math.max(0, page - 1) : Math.floor(Math.max(0, page - 1) / 2)
}

/**
 * 按行翻页：返回目标行首页的页码。
 * 上游签名要求方向是 1 / -1，这里保留 number，越界时停在首行/末行。
 */
export function stepPage(
  visList: readonly number[],
  spread: Spread,
  page: number,
  dir: number,
): number {
  return upstreamStepPage([...visList], spread, page, dir >= 0 ? 1 : -1)
}

/** 一行里第一页 / 最后一页。 */
export function rowBounds(
  visList: readonly number[],
  spread: Spread,
  page: number,
): [number, number] {
  const row = upstreamSpreadRows([...visList], spread)[rowOfPage(page, spread)]
  if (!row || row.length === 0) return [page, page]
  return [row[0]!, row[row.length - 1]!]
}
