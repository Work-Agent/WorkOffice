import { originalPictureSize, pictureDensityOf } from './picture-density'

export async function imageSizeOf(dataUrl: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight })
    img.onerror = () => reject(new Error('Failed to read image'))
    img.src = dataUrl
  })
}

// enough of the file for its header segments (an Exif block is at most 64 KB)
const HEAD_BYTES = 192 * 1024

async function headBytesOf(url: string): Promise<Uint8Array> {
  const data = /^data:[^;,]+;base64,/.exec(url)
  if (!data) return new Uint8Array(await (await fetch(url)).arrayBuffer()).subarray(0, HEAD_BYTES)
  const head = atob(url.slice(data[0].length, data[0].length + (HEAD_BYTES / 3) * 4))
  return Uint8Array.from(head, (ch) => ch.charCodeAt(0))
}

/** Word's original size of a picture in px: its pixels at the density the file states */
export async function originalPictureSizeOf(
  url: string,
): Promise<{ width: number; height: number }> {
  const pixels = await imageSizeOf(url)
  const density = await headBytesOf(url).then(pictureDensityOf, () => null)
  return originalPictureSize(pixels, density)
}
