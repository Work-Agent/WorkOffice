// ─── 测量工具：线段长度 + 单位换算（纯函数） ────────────────────────
//
// 存储长度始终是 PDF pt；`scale` 表示「1 pt 等于多少真实单位」。
// 默认 scale=1、unit='pt'，用户可在 MeasureScaleDialog 里改成 mm / cm / in / px。

import type { Point, Rect } from './annotations'

export type MeasureUnit = 'pt' | 'mm' | 'cm' | 'in' | 'px'

export interface MeasureScale {
  unit: MeasureUnit
  /** 1 PDF pt = scale × unit。 */
  scale: number
}

export const UNIT_LABELS: Record<MeasureUnit, string> = {
  pt: 'pt',
  mm: 'mm',
  cm: 'cm',
  in: 'in',
  px: 'px',
}

/** 72 pt = 1 inch 的物理换算（px 按 96 DPI）。 */
export const UNIT_PER_POINT: Record<Exclude<MeasureUnit, 'pt'>, number> = {
  mm: 25.4 / 72,
  cm: 2.54 / 72,
  in: 1 / 72,
  px: 96 / 72,
}

export const DEFAULT_MEASURE_SCALE: MeasureScale = { unit: 'mm', scale: UNIT_PER_POINT.mm }

export function lengthOf(from: Point, to: Point): number {
  return Math.hypot(to[0] - from[0], to[1] - from[1])
}

export function areaOf(rect: Rect): number {
  return Math.abs(rect[2] - rect[0]) * Math.abs(rect[3] - rect[1])
}

function rounded(value: number): string {
  if (!Number.isFinite(value)) return '0'
  if (Math.abs(value) >= 100) return value.toFixed(0)
  if (Math.abs(value) >= 10) return value.toFixed(1)
  return value.toFixed(2).replace(/\.?0+$/, '')
}

/** 长度 → 显示文本（例如 `52.3 mm`）。 */
export function formatLength(points: number, scale: MeasureScale = DEFAULT_MEASURE_SCALE): string {
  return `${rounded(points * scale.scale)} ${UNIT_LABELS[scale.unit]}`
}

/** 面积 → 显示文本（unit²）。 */
export function formatArea(pointsArea: number, scale: MeasureScale = DEFAULT_MEASURE_SCALE): string {
  return `${rounded(pointsArea * scale.scale * scale.scale)} ${UNIT_LABELS[scale.unit]}²`
}

/** 360° 角度（显示用）。 */
export function angleOf(from: Point, to: Point): number {
  return (Math.atan2(to[1] - from[1], to[0] - from[0]) * 180) / Math.PI
}

/** 测量标签位置：线段中点。 */
export function labelPoint(from: Point, to: Point): Point {
  return [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]
}

/** 预设比例：把「图上 100 pt = 实际 x 单位」换算成 1 pt 的比例。 */
export function scaleFromReference(referencePoints: number, referenceUnits: number, unit: MeasureUnit): MeasureScale {
  if (!(referencePoints > 0) || !Number.isFinite(referenceUnits) || referenceUnits <= 0) {
    return { unit, scale: unit === 'pt' ? 1 : UNIT_PER_POINT[unit] }
  }
  return { unit, scale: referenceUnits / referencePoints }
}
