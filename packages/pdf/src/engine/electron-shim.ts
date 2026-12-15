// Minimal Electron nativeImage shim for the vendored GenOffice image-edit.
// The browser renderer sends PNG bitmaps; decode/encode with UPNG so the engine
// stays portable outside Electron.
import UPNG from '@pdf-lib/upng'

function decodePng(buffer: Buffer): { width: number; height: number; rgba: Uint8Array } | null {
  try {
    const decoded = UPNG.decode(buffer as unknown as ArrayBuffer)
    const frames = UPNG.toRGBA8(decoded)
    const rgba = new Uint8Array(frames[0] ?? new ArrayBuffer(0))
    return { width: decoded.width, height: decoded.height, rgba }
  } catch {
    return null
  }
}

export const nativeImage = {
  createFromBuffer(buffer: Buffer) {
    const png = decodePng(buffer)
    return {
      isEmpty: () => png === null,
      getSize: () => ({ width: png?.width ?? 0, height: png?.height ?? 0 }),
      toBitmap: () => {
        if (!png) return Buffer.alloc(0)
        const bgra = Buffer.alloc(png.width * png.height * 4)
        for (let i = 0; i < png.width * png.height; i += 1) {
          const r = png.rgba[i * 4] ?? 0
          const g = png.rgba[i * 4 + 1] ?? 0
          const b = png.rgba[i * 4 + 2] ?? 0
          const a = png.rgba[i * 4 + 3] ?? 255
          const k = a / 255
          bgra[i * 4] = Math.round(b * k)
          bgra[i * 4 + 1] = Math.round(g * k)
          bgra[i * 4 + 2] = Math.round(r * k)
          bgra[i * 4 + 3] = a
        }
        return bgra
      },
      toPNG: () => buffer,
    }
  },
  createFromBitmap(bitmap: Buffer, size: { width: number; height: number }) {
    return {
      toPNG: () => {
        const rgba = new Uint8Array(size.width * size.height * 4)
        for (let i = 0; i < size.width * size.height; i += 1) {
          rgba[i * 4] = bitmap[i * 4 + 2] ?? 0
          rgba[i * 4 + 1] = bitmap[i * 4 + 1] ?? 0
          rgba[i * 4 + 2] = bitmap[i * 4] ?? 0
          rgba[i * 4 + 3] = bitmap[i * 4 + 3] ?? 255
        }
        return Buffer.from(UPNG.encode([rgba.buffer], size.width, size.height, 0))
      },
    }
  },
}
