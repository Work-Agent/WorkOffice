// Synchronous SHA-256 for xlsx-gateway's package manifest helpers.
// node:crypto's createHash API is sync; Web Crypto is async, so use noble.
import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex, concatBytes } from '@noble/hashes/utils'

export function createHash(algorithm: string) {
  if (algorithm.toLowerCase() !== 'sha256') {
    throw new Error(`Unsupported hash in page: ${algorithm}`)
  }
  let data: Uint8Array<ArrayBufferLike> = new Uint8Array()
  return {
    update(input: string | Uint8Array): unknown {
      const bytes =
        typeof input === 'string' ? new TextEncoder().encode(input) : input
      data = concatBytes(data, bytes)
      return this
    },
    digest(encoding?: string): string | Uint8Array {
      const hash = sha256(data)
      return encoding === 'hex' ? bytesToHex(hash) : hash
    },
  }
}


/// 新版 gateway 的 xlsx-sheet-clone 用 `randomUUID` 给克隆出来的工作表起 id。
/// 页面里走 Web Crypto（Chrome 140 一定有），保底退化成随机 hex。
export function randomUUID(): string {
  const webCrypto = globalThis.crypto
  if (typeof webCrypto?.randomUUID === 'function') return webCrypto.randomUUID()
  const bytes = new Uint8Array(16)
  if (typeof webCrypto?.getRandomValues === 'function') webCrypto.getRandomValues(bytes)
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
