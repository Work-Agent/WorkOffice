// ─── 离屏页 canvas 缓存 ─────────────────────────────────────────────
//
// PdfPage 在页面滚出视口时会丢弃 canvas；滚回来重新走 PDF.js render
// （文本页 100–300ms，扫描页 200–600ms）。这里缓存已经渲染完成的 canvas，
// 预算按像素计（canvas.width * canvas.height），超预算按 LRU 淘汰。
//
// key 带文档 / 页码 / 缩放 / 旋转：换文档、缩放、旋转天然不会命中旧图；
// 旧 key 由 LRU 自然淘汰。缓存只存 canvas，文字层在恢复时按需重建。

const DEFAULT_MAX_PIXELS = 16_000_000 // 约 64MB（4 字节/像素）

interface CachedCanvas {
  canvas: HTMLCanvasElement
  pixels: number
}

const entries = new Map<string, CachedCanvas>()
let totalPixels = 0
let maxPixels = DEFAULT_MAX_PIXELS

/** 文档对象 → 稳定 key（WeakMap：文档销毁后自动释放）。 */
const docKeys = new WeakMap<object, string>()
let nextDocKey = 1

export function cacheKeyForDoc(doc: object): string {
  let key = docKeys.get(doc)
  if (!key) {
    key = `doc${nextDocKey++}`
    docKeys.set(doc, key)
  }
  return key
}

/** 测试 / 低内存设备用：调整像素预算（0 表示禁用缓存）。 */
export function setPageCacheBudgetPixels(pixels: number): void {
  maxPixels = Math.max(0, Math.floor(pixels))
  trim()
}

export function getCachedPage(key: string): HTMLCanvasElement | null {
  const entry = entries.get(key)
  if (!entry) return null
  // LRU：命中即刷新顺序
  entries.delete(key)
  entries.set(key, entry)
  return entry.canvas
}

export function putCachedPage(key: string, canvas: HTMLCanvasElement): void {
  const pixels = canvas.width * canvas.height
  if (maxPixels <= 0 || pixels <= 0 || pixels > maxPixels) return
  const existing = entries.get(key)
  if (existing) {
    totalPixels -= existing.pixels
    entries.delete(key)
  }
  entries.set(key, { canvas, pixels })
  totalPixels += pixels
  trim()
}

export function deleteCachedPage(key: string): void {
  const entry = entries.get(key)
  if (!entry) return
  totalPixels -= entry.pixels
  entries.delete(key)
}

export function clearPageCache(): void {
  entries.clear()
  totalPixels = 0
}

/** 测试与诊断用。 */
export function pageCacheStats(): { entries: number; pixels: number; maxPixels: number } {
  return { entries: entries.size, pixels: totalPixels, maxPixels }
}

function trim(): void {
  while (totalPixels > maxPixels) {
    const oldest = entries.keys().next().value
    if (oldest === undefined) break
    const entry = entries.get(oldest)
    if (!entry) break
    entries.delete(oldest)
    totalPixels -= entry.pixels
  }
}
