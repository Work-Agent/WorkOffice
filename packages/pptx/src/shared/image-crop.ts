// ─── 图片中心裁剪保留率：与 genoffice coverCropFractions 同语义 ──────
//
// 只算几何，不读图片；调用方提供原图尺寸。中心裁剪保留率低于 60%
// 时，图片会被裁掉大半，通常说明盒子比例与原图差太远。

export interface ImageSize {
  w: number
  h: number
}

/** 0–1；1 = 完全保留，0.5 = 只剩一半。 */
export function cropRetention(image: ImageSize, frame: { w: number; h: number }): number | null {
  if (!(image.w > 0) || !(image.h > 0) || !(frame.w > 0) || !(frame.h > 0)) return null
  const imageAspect = image.w / image.h
  const frameAspect = frame.w / frame.h
  if (Math.abs(imageAspect - frameAspect) / Math.max(imageAspect, frameAspect) < 0.01) return 1
  return imageAspect > frameAspect ? frameAspect / imageAspect : imageAspect / frameAspect
}
