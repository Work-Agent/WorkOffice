/**
 * 行盒接缝：按 layout-kernel 开关在旧 `line-metrics.ts` 与新 `line-metrics-next.ts`
 * 之间选择同一组行盒 / 页眉页脚 / 脚注高度函数。
 *
 * 默认 legacy（输出与切换前完全一致）；`?layoutKernel=next` / localStorage 打开后
 * 走新内核。`layout-kernel.ts` 是唯一读环境的地方，其它模块只 import 这里。
 */
import * as legacy from './line-metrics'
import * as next from './line-metrics-next'
import { usesNextLineBox } from './layout-kernel'

type LineMetricsArgs = Parameters<typeof legacy.computeLineMetrics>
type HfGeomArgs = Parameters<typeof legacy.hfHeaderGeom>
type HfHeightArgs = Parameters<typeof legacy.estimateHfHeight>
type NoteHeightArgs = Parameters<typeof legacy.estimateFootnoteHeight>
type NoteLineArgs = Parameters<typeof legacy.noteLineHeightPx>

/** 行盒度量：输入 run / 可用宽度 / 行距规则 / docGrid，输出行数与每行高度 */
export function computeLineMetrics(...args: LineMetricsArgs): ReturnType<typeof legacy.computeLineMetrics> {
  return usesNextLineBox()
    ? (next.computeLineMetrics as unknown as (...a: LineMetricsArgs) => ReturnType<typeof legacy.computeLineMetrics>)(...args)
    : legacy.computeLineMetrics(...args)
}

/** 页眉页脚几何：上边距与页眉距（twips → CSS px） */
export function hfHeaderGeom(...args: HfGeomArgs): ReturnType<typeof legacy.hfHeaderGeom> {
  return usesNextLineBox()
    ? (next.hfHeaderGeom as unknown as (...a: HfGeomArgs) => ReturnType<typeof legacy.hfHeaderGeom>)(...args)
    : legacy.hfHeaderGeom(...args)
}

/** 页眉/页脚控件预留高度（正文/表格/文本框段落） */
export function estimateHfHeight(...args: HfHeightArgs): ReturnType<typeof legacy.estimateHfHeight> {
  return usesNextLineBox()
    ? (next.estimateHfHeight as unknown as (...a: HfHeightArgs) => ReturnType<typeof legacy.estimateHfHeight>)(...args)
    : legacy.estimateHfHeight(...args)
}

/** 脚注/尾注整块高度（含样式与可选富段落度量） */
export function estimateFootnoteHeight(...args: NoteHeightArgs): number {
  return usesNextLineBox()
    ? (next.estimateFootnoteHeight as unknown as (...a: NoteHeightArgs) => number)(...args)
    : legacy.estimateFootnoteHeight(...args)
}

/** 单行注释高度（按样式 / docGrid 取整） */
export function noteLineHeightPx(...args: NoteLineArgs): number {
  return usesNextLineBox()
    ? (next.noteLineHeightPx as unknown as (...a: NoteLineArgs) => number)(...args)
    : legacy.noteLineHeightPx(...args)
}

/** 无样式默认注释的单行高度 */
export function footnoteLineHeightPx(docGrid: NoteLineArgs[0]): number {
  return usesNextLineBox()
    ? next.footnoteLineHeightPx(docGrid as never)
    : legacy.footnoteLineHeightPx(docGrid)
}
