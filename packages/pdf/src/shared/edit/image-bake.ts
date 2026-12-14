// ─── 图片插入：data URL → 字节 / 保持比例的落框 ─────────────────────
//
// 页面用 <input type=file> 读图 → FileReader 得到 data URL → 这里解码；
// 保存时 edit-apply 用 pdf-lib embedPng / embedJpg 嵌入（不重编码）。

import type { Rect } from './annotations'

export interface DecodedImage {
  mime: 'image/png' | 'image/jpeg'
  bytes: Uint8Array
  dataUrl: string
}

export const MAX_IMAGE_BYTES = 12 * 1024 * 1024

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const out = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index)
  return out
}

export function decodeImageDataUrl(dataUrl: string): DecodedImage | null {
  const match = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl.trim())
  if (!match) return null
  try {
    const bytes = base64ToBytes(match[2]!.replace(/\s+/g, ''))
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) return null
    return { mime: match[1] as DecodedImage['mime'], bytes, dataUrl }
  } catch {
    return null
  }
}

export function readImageFile(file: File): Promise<DecodedImage | null> {
  return new Promise((resolve) => {
    if (file.size > MAX_IMAGE_BYTES) {
      resolve(null)
      return
    }
    const reader = new FileReader()
    reader.onerror = () => resolve(null)
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      resolve(decodeImageDataUrl(result))
    }
    reader.readAsDataURL(file)
  })
}

/** 在目标框里按 contain 缩放（保持宽高比），返回图片真正占据的矩形。 */
export function fitImageRect(
  target: Rect,
  image: { width: number; height: number },
): Rect {
  const [x1, y1, x2, y2] = target
  const boxWidth = Math.max(1, Math.abs(x2 - x1))
  const boxHeight = Math.max(1, Math.abs(y2 - y1))
  if (!(image.width > 0) || !(image.height > 0)) return target
  const scale = Math.min(boxWidth / image.width, boxHeight / image.height)
  const width = image.width * scale
  const height = image.height * scale
  const left = (Math.min(x1, x2) + boxWidth / 2) - width / 2
  const bottom = (Math.min(y1, y2) + boxHeight / 2) - height / 2
  return [left, bottom, left + width, bottom + height]
}
