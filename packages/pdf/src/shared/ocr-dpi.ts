// ─── OCR 光栅化尺度 / DPI 自适应（OCR-007，纯函数） ────────────────
//
// 默认保持各入口既有参数；adaptive=true 时按页面尺寸调整：
//   - 小页面 / 低分辨率：允许更高 scale，确保长边达到目标像素；
//   - 超大页面：由 maxEdge / maxPixels 限制，避免内存与超时；
//   - 结果进 OcrPageResult.render 与缓存 variantKey。

export interface OcrScaleInput {
  widthPt: number
  heightPt: number
  /** 目标长边像素（默认 2048，与页面侧一致）。 */
  targetEdgePx?: number
  minScale?: number
  maxScale?: number
  maxEdgePx?: number
  maxPixels?: number
  adaptive?: boolean
}

export function selectOcrScale(input: OcrScaleInput): number {
  const width = Math.max(1, Math.abs(input.widthPt) || 1)
  const height = Math.max(1, Math.abs(input.heightPt) || 1)
  const targetEdge = input.targetEdgePx ?? 2048
  const minScale = input.minScale ?? 1.5
  const maxScale = input.maxScale ?? 4
  const maxEdge = input.maxEdgePx ?? 4096
  const maxPixels = input.maxPixels ?? 5_000_000
  const longEdge = Math.max(width, height)
  if (input.adaptive !== true) {
    return roundScale(Math.min(maxScale, maxEdge / longEdge, Math.sqrt(maxPixels / (width * height))))
  }
  // 自适应：小页面（< 300pt）至少 2×；长文档保持目标长边像素。
  const desired =
    longEdge < 300
      ? Math.max(2, targetEdge / longEdge)
      : targetEdge / longEdge
  const bounded = Math.max(minScale, Math.min(maxScale, desired))
  return roundScale(Math.min(bounded, maxEdge / longEdge, Math.sqrt(maxPixels / (width * height))))
}

export function scaleToDpi(scale: number): number {
  return Math.round(scale * 72)
}

function roundScale(value: number): number {
  return Math.floor(Math.max(0.1, value) * 1000) / 1000
}
