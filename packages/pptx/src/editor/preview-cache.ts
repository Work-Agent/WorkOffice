/**
 * 首屏预览缓存：把上次打开时第一页的小图存在插件页 localStorage 里，
 * 下次打开同一个文件（内容 hash 相同）时，在 `openPptx` 解析期间先显示它。
 *
 * 约束：
 * - key 用内容 hash：文件被改过就一定不命中，不会显示旧内容；
 * - 只存小图（base64 长度上限），并按最近使用保留有限条数；
 * - localStorage 不可用 / 超配额 / 数据损坏时全部静默降级。
 */

const PREFIX = 'pptx-preview:v1:'
const MAX_ENTRIES = 12
const MAX_CHARS = 200_000
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

interface PreviewEntry {
  at: number
  png: string
}

function storage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

export function readPreview(hash: string): string | null {
  if (!hash) return null
  const store = storage()
  if (!store) return null
  const key = PREFIX + hash
  try {
    const raw = store.getItem(key)
    if (!raw) return null
    const entry = JSON.parse(raw) as PreviewEntry
    if (!entry || typeof entry.png !== 'string' || entry.png.length === 0) {
      store.removeItem(key)
      return null
    }
    if (Date.now() - (typeof entry.at === 'number' ? entry.at : 0) > MAX_AGE_MS) {
      store.removeItem(key)
      return null
    }
    return entry.png
  } catch {
    return null
  }
}

export function writePreview(hash: string, png: string): void {
  if (!hash || !png || png.length > MAX_CHARS) return
  const store = storage()
  if (!store) return
  try {
    store.setItem(PREFIX + hash, JSON.stringify({ at: Date.now(), png }))
    prune(store)
  } catch {
    /* 配额满 / 隐私模式：预览只是锦上添花，失败不影响打开 */
  }
}

export function clearPreview(hash: string): void {
  if (!hash) return
  try {
    storage()?.removeItem(PREFIX + hash)
  } catch {
    /* ignore */
  }
}

function prune(store: Storage): void {
  const keys: Array<{ key: string; at: number }> = []
  const broken: string[] = []
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i)
    if (!key || !key.startsWith(PREFIX)) continue
    try {
      const parsed = JSON.parse(store.getItem(key) ?? '') as PreviewEntry
      keys.push({ key, at: typeof parsed.at === 'number' ? parsed.at : 0 })
    } catch {
      broken.push(key)
    }
  }
  for (const key of broken) store.removeItem(key)
  keys.sort((a, b) => b.at - a.at)
  const cutoff = Date.now() - MAX_AGE_MS
  for (const [index, entry] of keys.entries()) {
    if (index >= MAX_ENTRIES || entry.at < cutoff) store.removeItem(entry.key)
  }
}
