// ─── 页面几何 ──────────────────────────────────────────────────────
//
// 纯坐标数学已抽到 shared/layout/geom.ts（engine 与 viewer 共用一份），
// 这里只保留依赖 PDF.js 页面对象的薄封装，并把纯函数原样 re-export，
// 旧 import 不变。

import type { PDFPageProxy } from 'pdfjs-dist'
import type { PageGeom } from '../shared/pdf-types'
import { normRot } from '../shared/layout/geom'

export {
  normRot,
  pdfRectToCss,
  pdfToView,
  quadToRect,
  viewToPdf,
} from '../shared/layout/geom'

/** 从 PDF.js 页面读取几何；失败页由调用方沿用上一页几何。 */
export function geomOfPage(page: PDFPageProxy): PageGeom {
  const box = page.view
  const unit = page.userUnit ?? 1
  return {
    pw: Math.max(0, (box[2]! - box[0]!) * unit),
    ph: Math.max(0, (box[3]! - box[1]!) * unit),
    rot: normRot(page.rotate ?? 0),
    x0: box[0]!,
    y0: box[1]!,
    userUnit: unit,
    // PDF.js 只公开 view（CropBox，缺省即 MediaBox）。
    mediaBox: box as [number, number, number, number],
    cropBox: box as [number, number, number, number],
  }
}

/** 页面几何 + 视图旋转 = 显示几何。 */
export function withViewRotation(geom: PageGeom, delta: number): PageGeom {
  const rot = normRot(geom.rot + delta)
  return rot === geom.rot ? geom : { ...geom, rot }
}

export function sameGeom(a: PageGeom | undefined, b: PageGeom | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.pw === b.pw &&
    a.ph === b.ph &&
    a.rot === b.rot &&
    (a.x0 ?? 0) === (b.x0 ?? 0) &&
    (a.y0 ?? 0) === (b.y0 ?? 0) &&
    (a.userUnit ?? 1) === (b.userUnit ?? 1)
  )
}

/** 显示尺寸（scale=1；宽高随旋转交换）。 */
export function geomDispSize(geom: PageGeom): { width: number; height: number } {
  return normRot(geom.rot) % 180 === 0
    ? { width: geom.pw, height: geom.ph }
    : { width: geom.ph, height: geom.pw }
}
