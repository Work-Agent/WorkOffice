// ─── 页面几何纯函数（engine / viewer 共用） ─────────────────────────
//
// 从 viewer/geometry.ts 抽出：只有坐标数学，不依赖 pdfjs 运行时。
// 旋转基准是 CropBox（缺省 = MediaBox）；/UserUnit 只影响布局坐标。

import type { PageGeom } from '../pdf-types'

export function normRot(deg: number): number {
  return ((deg % 360) + 360) % 360
}

/** 显示坐标（左上原点、y 向下、scale=1）→ PDF user space（y 向上）。 */
export function viewToPdf(geom: PageGeom, vx: number, vy: number): [number, number] {
  const x0 = geom.x0 ?? 0
  const y0 = geom.y0 ?? 0
  const unit = geom.userUnit ?? 1
  const pw = geom.pw / unit
  const ph = geom.ph / unit
  vx /= unit
  vy /= unit
  switch (normRot(geom.rot)) {
    case 90:
      return [x0 + vy, y0 + vx]
    case 180:
      return [x0 + pw - vx, y0 + vy]
    case 270:
      return [x0 + pw - vy, y0 + ph - vx]
    default:
      return [x0 + vx, y0 + ph - vy]
  }
}

/** PDF user space → 显示坐标（左上原点、y 向下、scale=1）。 */
export function pdfToView(geom: PageGeom, x: number, y: number): [number, number] {
  x -= geom.x0 ?? 0
  y -= geom.y0 ?? 0
  const unit = geom.userUnit ?? 1
  const pw = geom.pw / unit
  const ph = geom.ph / unit
  let result: [number, number]
  switch (normRot(geom.rot)) {
    case 90:
      result = [y, x]
      break
    case 180:
      result = [pw - x, y]
      break
    case 270:
      result = [ph - y, pw - x]
      break
    default:
      result = [x, ph - y]
  }
  return [result[0] * unit, result[1] * unit]
}

/** PDF-space rect [x1,y1,x2,y2] → 显示像素框（乘 scale）。 */
export function pdfRectToCss(
  geom: PageGeom,
  rect: readonly [number, number, number, number],
  scale: number,
): { left: number; top: number; width: number; height: number } {
  const [ax, ay] = pdfToView(geom, rect[0], rect[1])
  const [bx, by] = pdfToView(geom, rect[2], rect[3])
  return {
    left: Math.min(ax, bx) * scale,
    top: Math.min(ay, by) * scale,
    width: Math.abs(bx - ax) * scale,
    height: Math.abs(by - ay) * scale,
  }
}

/** quad（四角任意顺序）→ PDF-space 包围盒。 */
export function quadToRect(q: readonly number[]): [number, number, number, number] {
  const xs = [q[0]!, q[2]!, q[4]!, q[6]!]
  const ys = [q[1]!, q[3]!, q[5]!, q[7]!]
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}
