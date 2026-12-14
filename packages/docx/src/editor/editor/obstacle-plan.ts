import type { TextboxDisplay } from '@genoffice/docx-engine'
import { quarterTurnInsetPx } from './image-rotation'

/**
 * 浮动对象占的那条「带」的上下边界（document px）。
 *
 * 本地只取了上游 `editor/obstacle-plan.ts` 里对象分组要用的这两支：上游那份文件
 * 其余是分页排布计划（`pagination-plan`/`pagination-types` 的一整套），本插件的分页
 * 是另一支 fork（`editor/next-pagination/*`），不能整份搬过来。需要整份时按上游 diff 再取。
 */
export function textboxBandBottom(box: TextboxDisplay, height = box.heightPx): number {
  if (box.bandTopPx !== undefined && height !== undefined) {
    // a quarter-turned box turns about its centre: its visual band is the
    // swapped extent, sticking out (w-h)/2 above and below the layout box
    return box.bandTopPx + height + quarterTurnInsetPx(box.widthPx ?? 0, height, box.rotDeg)
  }
  return box.bandBottomPx ?? 0
}

/** wrapTopAndBottom 带的顶（px），去掉四分之一转多余出来的那点 */
export function textboxBandTop(box: TextboxDisplay, height = box.heightPx): number {
  return (box.bandTopPx ?? 0) - quarterTurnInsetPx(box.widthPx ?? 0, height ?? 0, box.rotDeg)
}
