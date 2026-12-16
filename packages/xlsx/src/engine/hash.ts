import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** 流式哈希：大文件（几十 MB）不整份读进内存，也不长时间占住事件循环。 */
export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path, { highWaterMark: 1 << 20 })
    stream.on('error', reject)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/**
 * 文件哈希缓存：`(path,size,mtime)` 命中就不再读盘。
 * `chunk` 每块都要校验基线，没有这个缓存会退化成 O(n²) 读盘。
 */
const cache = new Map<string, { size: number; mtime: number; hash: string }>()

export function rememberHash(path: string, size: number, mtime: number, hash: string): void {
  cache.set(path, { size, mtime, hash })
}

export async function hashOfFile(file: {
  path: string
  size: number
  mtime: number
}): Promise<string> {
  const hit = cache.get(file.path)
  if (hit && hit.size === file.size && hit.mtime === file.mtime) return hit.hash
  const hash = await sha256File(file.path)
  cache.set(file.path, { size: file.size, mtime: file.mtime, hash })
  return hash
}

export function resetHashes(): void {
  cache.clear()
}
