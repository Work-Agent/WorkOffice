// B0 prerequisite: decoded validity bitmap must not retain the XRB1 frame buffer.
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import * as enc from './helpers/xrb1-encoder.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const entry = `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`
const { build } = await import('esbuild')
const built = await build({
  stdin: { contents: entry, resolveDir: root, loader: 'ts' },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  logLevel: 'silent',
})
const mod = await import(
  `data:text/javascript;base64,${Buffer.from(built.outputFiles?.[0]?.text ?? '').toString('base64')}`
)

function decodeFrame(columns) {
  const frame = enc.encodeXrb1Frame({ last: true, columns })
  const schema = columns.map((column, ordinal) => ({
    ordinal,
    sourceColumn: column.sourceColumn ?? ordinal,
    name: column.name ?? `c${ordinal}`,
    type: column.type,
  }))
  const batch = mod.decodeXrb1Frame(frame, { descriptor: { columns: schema } })
  return { frame, batch, schema }
}

test('B0 Decoder validity bitmap 复制到独立 buffer，不引用 frame ArrayBuffer', () => {
  const columns = [
    { name: 'f', type: 'float64', sourceColumn: 0, values: [1.5, null, 3.5, 4.5] },
    { name: 'i', type: 'int64', sourceColumn: 1, values: [1n, null, 3n, 4n] },
    { name: 'b', type: 'bool', sourceColumn: 2, values: [true, null, false, true] },
    { name: 'u', type: 'utf8', sourceColumn: 3, values: ['a', null, '', '中文😀'] },
  ]
  const { frame, batch } = decodeFrame(columns)
  const frameView = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
  for (let index = 0; index < columns.length; index += 1) {
    const column = batch.columns[index]
    assert.ok(column.validity, `column ${index} 应有 validity`)
    assert.notEqual(
      column.validity.buffer,
      frame.buffer,
      `column ${index} validity 必须脱离 frame ArrayBuffer`,
    )
    // 与 frame 中原始 validity bitmap 逐字节比较（包含非 8 倍数行的尾部 padding 位）。
    const entryBase = 64 + index * 96
    const validityOffset = frameView.getUint32(entryBase + 16, true)
    const validityBytes = frameView.getUint32(entryBase + 20, true)
    const rawValidity = frame.subarray(validityOffset, validityOffset + validityBytes)
    assert.equal(column.validity.byteLength, validityBytes, `column ${index} validity 长度`)
    assert.equal(
      Buffer.compare(Buffer.from(column.validity), Buffer.from(rawValidity)),
      0,
      `column ${index} validity 必须与原始 bitmap 逐字节一致`,
    )
  }
  // 解码后改写 frame 不应影响 decoded batch（值/validity 均已独立）。
  const beforeValidity = batch.columns[3].validity.slice()
  const beforeValues = [...batch.columns[3].values]
  frame.fill(0)
  assert.deepEqual([...batch.columns[3].validity], [...beforeValidity])
  assert.deepEqual([...batch.columns[3].values], beforeValues)
  assert.equal(batch.columns[0].values[0], 1.5)
  assert.equal(batch.columns[0].values[1], 0) // null 槽位为 0，由 validity 掩码
  assert.equal(batch.columns[0].values[2], 3.5)
  assert.equal(batch.columns[1].values[2], 3n)
  assert.equal(batch.columns[2].values[0], 1)
  assert.equal(batch.columns[2].values[2], 0)
})

test('B0 无 null 列不产生 validity；空值列 Mixed 无 frame 依赖', () => {
  const columns = [
    { name: 'f', type: 'float64', sourceColumn: 0, values: [1.5, 2.5, 3.5] },
    { name: 'u', type: 'utf8', sourceColumn: 1, values: ['a', 'b', ''] },
    {
      name: 'm',
      type: 'mixed',
      sourceColumn: 2,
      kinds: [1, 0, 2],
      values: [1.5, null, 9007199254740993n],
    },
  ]
  const { frame, batch } = decodeFrame(columns)
  assert.equal(batch.columns[0].validity, null)
  assert.equal(batch.columns[1].validity, null)
  assert.equal(batch.columns[2].validity, null)
  // Mixed 的 free/non-frame 字段不保留 frame；值在解码时已复制。
  const valuesBefore = [...batch.columns[2].values]
  frame.fill(0)
  assert.deepEqual([...batch.columns[2].values], valuesBefore)
  assert.equal(batch.columns[0].values[0], 1.5)
  assert.equal(batch.columns[1].values[0], 'a')
})
