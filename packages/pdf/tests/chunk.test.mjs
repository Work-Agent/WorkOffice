import assert from 'node:assert/strict'
import test from 'node:test'
import { assembleBytes, MAX_PDF_BYTES, prefetchChunks } from '../dist/shared/chunk.mjs'

const encoder = new TextEncoder()

function readerFor(bytes, chunkSize = 4) {
  const calls = []
  const read = async ({ start, end }) => {
    calls.push([start, end])
    return bytes.subarray(start, Math.min(bytes.length, end, start + chunkSize))
  }
  return { read, calls }
}

test('assembleBytes preallocates once and fills chunk by chunk', async () => {
  const source = encoder.encode('abcdefghij')
  const { read, calls } = readerFor(source)
  const bytes = await assembleBytes(read, { size: source.length, chunkBytes: 4 })
  assert.equal(new TextDecoder().decode(bytes), 'abcdefghij')
  assert.equal(calls[0][0], 0)
  assert.equal(bytes.byteLength, source.length)
})

test('assembleBytes rejects a short read instead of silently truncating', async () => {
  const source = encoder.encode('1234567')
  const read = async ({ start, end }) => source.subarray(start, Math.min(end, source.length))
  await assert.rejects(
    assembleBytes(read, { size: 10, chunkBytes: 4 }),
    /读取不完整/,
  )
})

test('assembleBytes refuses oversized documents', async () => {
  await assert.rejects(
    assembleBytes(async () => new Uint8Array(0), { size: MAX_PDF_BYTES + 1 }),
    /PDF 过大/,
  )
})

test('assembleBytes supports unknown size by stopping on an empty chunk', async () => {
  const source = encoder.encode('abcdef')
  let offset = 0
  const read = async ({ end }) => {
    const chunk = source.subarray(offset, Math.min(source.length, end))
    offset += chunk.length
    return chunk
  }
  const bytes = await assembleBytes(read, { size: 0, chunkBytes: 4 })
  assert.equal(new TextDecoder().decode(bytes), 'abcdef')
})

test('prefetchChunks keeps a bounded window ahead of the consumer', async () => {
  const source = encoder.encode('abcdefghijklmno')
  const chunkBytes = 3
  const started = []
  const reader = prefetchChunks(
    async (start, length) => {
      started.push(start)
      return source.subarray(start, start + length)
    },
    { size: source.length, chunkBytes, prefetch: 2 },
  )

  await reader.read({ start: 0, end: chunkBytes })
  // 当前块 + 窗口内 2 块，一次性发起，不等到消费后再发。
  assert.deepEqual(started, [0, 3, 6])

  const bytes = await assembleBytes(reader.read, { size: source.length, chunkBytes })
  assert.equal(new TextDecoder().decode(bytes), 'abcdefghijklmno')
  reader.dispose()
})

test('prefetchChunks does not poison the cache when a prefetch fails', async () => {
  const failed = new Set()
  const reader = prefetchChunks(
    async (start, length) => {
      if (start === 3 && !failed.has(3)) {
        failed.add(3)
        throw new Error('transient chunk failure')
      }
      return new Uint8Array(length).fill(start)
    },
    { size: 6, chunkBytes: 3, prefetch: 1 },
  )

  await reader.read({ start: 0, end: 3 })
  // 让预取失败的拒绝落地（不产生未处理拒绝）。
  await new Promise((resolve) => setTimeout(resolve, 0))

  const chunk = await reader.read({ start: 3, end: 6 })
  assert.equal(chunk.byteLength, 3)
  assert.equal(chunk[0], 3)
  reader.dispose()
})

test('prefetchChunks stays sequential when the total size is unknown', async () => {
  const started = []
  const reader = prefetchChunks(
    async (start, length) => {
      started.push(start)
      return new Uint8Array(length)
    },
    { size: 0, chunkBytes: 4, prefetch: 2 },
  )
  await reader.read({ start: 0, end: 4 })
  assert.deepEqual(started, [0])
  reader.dispose()
})
