// ─── 分块读取 ────────────────────────────────────────────────────────
//
// 页面必须持有整份字节（pdf.chunk 是范围读，但 PDF.js 需要整份 data），
// 所以拼装方式决定峰值：
// 预分配一次、按片直填，避免「先收 chunks 再 concat」的 2× 峰值。

export const CHUNK_BYTES = 1024 * 1024
/** 与方案 §8 对齐：超过 128 MB 拒绝打开，不静默截断。 */
export const MAX_PDF_BYTES = 128 * 1024 * 1024

export type ChunkReader = (range: { start: number; end: number }) => Promise<Uint8Array>

export interface AssembleOptions {
  /** 已知总长度（来自 page.get 的 info.size）；为 0 时按空块终止。 */
  size: number
  chunkBytes?: number
  /** 防御性上限：超过后停止并报错（默认 MAX_PDF_BYTES）。 */
  maxBytes?: number
}

export async function assembleBytes(
  read: ChunkReader,
  { size, chunkBytes = CHUNK_BYTES, maxBytes = MAX_PDF_BYTES }: AssembleOptions,
): Promise<Uint8Array> {
  if (size > maxBytes) {
    throw new Error(
      `PDF 过大：${Math.round(size / 1024 / 1024)} MB（上限 ${Math.round(maxBytes / 1024 / 1024)} MB）`,
    )
  }
  if (size === 0) {
    // size 未知：退化为「按空块终止」的收集路径。
    const chunks: Uint8Array[] = []
    let offset = 0
    for (;;) {
      const chunk = await read({ start: offset, end: offset + chunkBytes })
      if (chunk.byteLength === 0) break
      chunks.push(chunk)
      offset += chunk.byteLength
      if (offset > maxBytes) throw new Error('PDF 分块读取超出大小上限')
    }
    if (chunks.length === 0) throw new Error('页面会话没有返回内容')
    const all = new Uint8Array(offset)
    let at = 0
    for (const chunk of chunks) {
      all.set(chunk, at)
      at += chunk.byteLength
    }
    return all
  }

  const out = new Uint8Array(size)
  let offset = 0
  while (offset < size) {
    const end = Math.min(offset + chunkBytes, size)
    const chunk = await read({ start: offset, end })
    if (chunk.byteLength === 0) break
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  if (offset !== size) {
    throw new Error(`PDF 字节读取不完整：期望 ${size}，实际 ${offset}`)
  }
  return out
}

export interface ChunkPrefetchOptions {
  /** 总字节数；0 表示未知（退化为不预取）。 */
  size: number
  /** 必须与 `assembleBytes` 的 chunkBytes 一致。 */
  chunkBytes?: number
  /** 预取窗口（不含当前块）。 */
  prefetch?: number
}

export interface PrefetchedChunkReader {
  read(range: { start: number; end: number }): Promise<Uint8Array>
  dispose(): void
}

/**
 * 在顺序消费（`assembleBytes`）之上加一个预取窗口：读当前块时，后面几块
 * 已经在途，大文件不必等每块 IPC 回来再发下一块。
 *
 * 数据契约不变：`read` 仍按请求的 range 返回字节、仍由消费方按顺序拼装。
 * 预取失败不抛出未处理拒绝；消费到该块时会重新发起请求。
 */
export function prefetchChunks(
  fetchChunk: (start: number, length: number) => Promise<Uint8Array>,
  { size, chunkBytes = CHUNK_BYTES, prefetch = 3 }: ChunkPrefetchOptions,
): PrefetchedChunkReader {
  const inflight = new Map<number, Promise<Uint8Array>>()
  const request = (start: number, length: number): Promise<Uint8Array> => {
    const cached = inflight.get(start)
    if (cached) return cached
    const pending = fetchChunk(start, length)
    inflight.set(start, pending)
    return pending
  }
  return {
    async read({ start, end }) {
      // 当前块先发，再补预取窗口：当前块永远优先。
      const pending = request(start, end - start)
      if (size > 0) {
        for (let i = 1; i <= prefetch; i++) {
          const nextStart = start + i * chunkBytes
          if (nextStart >= size) break
          const nextLength = Math.min(chunkBytes, size - nextStart)
          const ahead = request(nextStart, nextLength)
          void ahead.catch(() => {
            // 预取失败：清掉这张“坏票”，消费到该块时重新请求。
            if (inflight.get(nextStart) === ahead) inflight.delete(nextStart)
          })
        }
      }
      try {
        return await pending
      } finally {
        // 无论成功失败都清票：失败时允许上层重试重新请求。
        if (inflight.get(start) === pending) inflight.delete(start)
      }
    },
    dispose() {
      inflight.clear()
    },
  }
}
