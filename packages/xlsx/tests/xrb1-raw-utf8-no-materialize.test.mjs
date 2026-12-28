// B1.1: Raw 模式跳过 JS String 物化 + 无 String UTF-8 校验 + 边界补强测试。
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import * as enc from './helpers/xrb1-encoder.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const entry = [
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/raw-frame.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/utf8-validation.ts').replace(/\\/g, '/'))};`,
].join('\n')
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
const originalDecode = TextDecoder.prototype.decode
const textDecoder = new TextDecoder()

function makeFixture() {
  const columns = [
    {
      name: 'nullable',
      type: 'utf8',
      sourceColumn: 0,
      values: ['', null, '中文😀', 'dup', 'dup', 'x'.repeat(300) + '😀'],
    },
    {
      name: 'plain',
      type: 'utf8',
      sourceColumn: 1,
      values: ['a', 'b', '', 'c', 'd', 'e'],
    },
    { name: 'f', type: 'float64', sourceColumn: 2, values: [1, 2, 3, 4, 5, 6] },
  ]
  const schema = columns.map((column, ordinal) => ({
    ordinal,
    sourceColumn: column.sourceColumn,
    name: column.name,
    type: column.type,
  }))
  return { frame: enc.encodeXrb1Frame({ last: true, columns }), schema }
}

function decodeRawText(view, row) {
  return originalDecode.call(
    textDecoder,
    view.data.subarray(view.offsets[row], view.offsets[row + 1]),
  )
}

function oneCellFrameWithBytes(bytes) {
  const filler = 'X'.repeat(Math.max(1, bytes.length))
  const frame = enc.encodeXrb1Frame({
    last: true,
    columns: [{ name: 'u', type: 'utf8', values: [filler] }],
  })
  const view = new DataView(frame.buffer)
  const base = 64
  const dataOffset = view.getUint32(base + 28, true) // buf1 offset
  frame.set(bytes, dataOffset)
  return frame
}

function twoCellFrame() {
  return enc.encodeXrb1Frame({
    last: true,
    columns: [{ name: 'u', type: 'utf8', values: ['A', 'B'] }],
  })
}

function decodeWithCount(frame, options) {
  const original = TextDecoder.prototype.decode
  let calls = 0
  TextDecoder.prototype.decode = function patched(...args) {
    calls += 1
    return original.apply(this, args)
  }
  try {
    const batch = mod.decodeXrb1Frame(frame, options)
    return { batch, calls }
  } finally {
    TextDecoder.prototype.decode = original
  }
}

test('B1.1 skip 模式不创建 JS String；列契约显式为 Xrb1RawUtf8Column；默认模式 parity 不变', () => {
  const { frame, schema } = makeFixture()
  const descriptor = { columns: schema }

  // 默认模式：values 是字符串数组，TextDecoder 逐 cell 调用。
  const { batch: defaultBatch, calls: defaultCalls } = decodeWithCount(frame, {
    descriptor,
    rangeStartRow: 0,
  })
  assert.ok(defaultCalls > 0)
  assert.ok(Array.isArray(defaultBatch.columns[0].values))
  assert.deepEqual(defaultBatch.columns[0].values, [
    '',
    null,
    '中文😀',
    'dup',
    'dup',
    'x'.repeat(300) + '😀',
  ])
  assert.equal(defaultBatch.rawUtf8, undefined)
  assert.equal(defaultBatch.rawFrameOwner, undefined)
  assert.equal(mod.isRawUtf8Column(defaultBatch.columns[0]), false)

  // B1 旧行为兼容：rawUtf8 单独开启仍物化字符串 + 额外 raw views。
  const { batch: materializedRaw, calls: materializedCalls } = decodeWithCount(frame, {
    descriptor,
    rawUtf8: true,
  })
  assert.ok(materializedCalls > 0)
  assert.deepEqual(materializedRaw.columns[0].values, defaultBatch.columns[0].values)
  assert.ok(materializedRaw.rawUtf8.get(0))

  // B1.1 skip 模式：0 次 TextDecoder.decode，values 恒为 null，raw 字段显式。
  const { batch: raw, calls: rawCalls } = decodeWithCount(frame, {
    descriptor,
    rawUtf8: true,
    utf8Materialization: 'skip',
  })
  assert.equal(rawCalls, 0)
  const col0 = raw.columns[0]
  const col1 = raw.columns[1]
  assert.equal(col0.type, 'utf8')
  assert.equal(col0.values, null)
  assert.equal(col0.utf8Materialized, false)
  assert.equal(col0.raw, raw.rawUtf8.get(0))
  assert.equal(col1.values, null)
  assert.equal(col1.raw, raw.rawUtf8.get(1))
  assert.equal(mod.isRawUtf8Column(col0), true)
  assert.equal(mod.isRawUtf8Column(raw.columns[2]), false)
  assert.equal(col0.hasNulls, true)
  assert.equal(col1.hasNulls, false)
  // decoded column validity 独立复制；raw validity 由 raw owner 显式引用 frame。
  assert.notEqual(col0.validity.buffer, frame.buffer)
  assert.equal(col0.raw.validity.buffer, frame.buffer)
  assert.equal(col1.validity, null)
  assert.equal(raw.rawFrameOwner.activeLeaseCount, 1)
  // raw view 内容与默认模式逐行一致（不等于把 null 行当空串）。
  assert.equal(decodeRawText(col0.raw, 0), '')
  assert.equal((col0.raw.validity[0] >> 1) & 1, 0)
  assert.equal(decodeRawText(col0.raw, 2), '中文😀')
  assert.equal(decodeRawText(col0.raw, 5), 'x'.repeat(300) + '😀')
  assert.equal(decodeRawText(col1.raw, 5), 'e')
  for (let row = 0; row < 6; row += 1) {
    if (defaultBatch.columns[0].values[row] === null) continue
    assert.equal(decodeRawText(col0.raw, row), defaultBatch.columns[0].values[row])
  }
  assert.equal(mod.isXrb1CellNull(col0, 1), true)
  assert.equal(mod.isXrb1CellNull(col0, 0), false)

  // skip 必须显式配合 rawUtf8:true；非法枚举值拒绝。
  assert.throws(
    () => mod.decodeXrb1Frame(frame, { descriptor, utf8Materialization: 'skip' }),
    (error) => error.code === 'xrb1.invalid-option',
  )
  assert.throws(
    () => mod.decodeXrb1Frame(frame, { descriptor, utf8Materialization: 'bogus' }),
    (error) => error.code === 'xrb1.invalid-option',
  )
})

test('B1.1 no-String UTF-8 校验：逐 cell 语义、非法序列拒绝、校验不调用 TextDecoder', () => {
  const schema = [{ ordinal: 0, sourceColumn: 0, name: 'u', type: 'utf8' }]
  const validSequences = [
    [0x41], // A
    [0xc3, 0xa9], // é
    [0xe4, 0xb8, 0xad], // 中
    [0xf0, 0x9f, 0x98, 0x80], // 😀
    [0xef, 0xbb, 0xbf], // U+FEFF（BOM 字节序列本身是合法 UTF-8）
  ]
  for (const bytes of validSequences) {
    const frame = oneCellFrameWithBytes(new Uint8Array(bytes))
    const defaultBatch = mod.decodeXrb1Frame(frame, { descriptor: { columns: schema } })
    const { batch, calls } = decodeWithCount(frame, {
      descriptor: { columns: schema },
      rawUtf8: true,
      utf8Materialization: 'skip',
    })
    assert.equal(calls, 0)
    assert.equal(batch.columns[0].values, null)
    assert.deepEqual([...batch.rawUtf8.get(0).data], bytes)
    assert.ok(defaultBatch.columns[0].values[0] !== undefined)
  }

  const invalidSequences = [
    [0xc3], // truncated 2-byte
    [0xc3, 0x28], // bad continuation
    [0x80], // lone continuation
    [0xc0, 0xaf], // overlong
    [0xe0, 0x80, 0xaf], // overlong 3-byte
    [0xed, 0xa0, 0x80], // surrogate
    [0xf0, 0x80, 0x80, 0xaf], // overlong 4-byte
    [0xf4, 0x90, 0x80, 0x80], // > U+10FFFF
    [0xf5, 0x80, 0x80, 0x80], // invalid lead
    [0xe2, 0x82], // truncated 3-byte
    [0xf0, 0x9f, 0x98], // truncated 4-byte
    [0xff],
  ]
  for (const bytes of invalidSequences) {
    const frame = oneCellFrameWithBytes(new Uint8Array(bytes))
    assert.throws(
      () => mod.decodeXrb1Frame(frame, { descriptor: { columns: schema } }),
      (error) => error.code === 'xrb1.invalid-utf8',
    )
    assert.throws(
      () =>
        decodeWithCount(frame, {
          descriptor: { columns: schema },
          rawUtf8: true,
          utf8Materialization: 'skip',
        }),
      (error) => error.code === 'xrb1.invalid-utf8',
    )
    // 无 String 校验路径自身也不能调用 TextDecoder。
    let calls = 0
    const old = TextDecoder.prototype.decode
    TextDecoder.prototype.decode = () => {
      calls += 1
      throw new Error('decode should not be called')
    }
    try {
      assert.throws(
        () =>
          mod.decodeXrb1Frame(frame, {
            descriptor: { columns: schema },
            rawUtf8: true,
            utf8Materialization: 'skip',
          }),
        (error) => error.code === 'xrb1.invalid-utf8',
      )
    } finally {
      TextDecoder.prototype.decode = old
    }
    assert.equal(calls, 0)
  }

  // 关键边界：一个合法多字节字符被拆到两个 cell，整段 buffer 合法但逐 cell 必须拒绝。
  const splitFrame = twoCellFrame()
  {
    const view = new DataView(splitFrame.buffer)
    const base = 64
    const dataOffset = view.getUint32(base + 28, true)
    // offsets 原本为 [0,1,2]；把 'AB' 改成 [C3, A9]，拼起来是合法 'é'。
    splitFrame[dataOffset] = 0xc3
    splitFrame[dataOffset + 1] = 0xa9
  }
  assert.throws(
    () => mod.decodeXrb1Frame(splitFrame, { descriptor: { columns: schema } }),
    (error) => error.code === 'xrb1.invalid-utf8',
  )
  assert.throws(
    () =>
      decodeWithCount(splitFrame, {
        descriptor: { columns: schema },
        rawUtf8: true,
        utf8Materialization: 'skip',
      }),
    (error) => error.code === 'xrb1.invalid-utf8',
  )

  // Validator 接受/拒绝集合与 TextDecoder fatal 对比（穷举 1/2 字节 + 随机 3/4 字节）。
  const fatal = new TextDecoder('utf-8', { fatal: true })
  function decoderAccepts(bytes) {
    try {
      fatal.decode(bytes)
      return true
    } catch {
      return false
    }
  }
  for (let a = 0; a < 256; a += 1) {
    const bytes = new Uint8Array([a])
    assert.equal(mod.isValidUtf8Span(bytes, 0, 1), decoderAccepts(bytes), `1-byte ${a}`)
  }
  for (let value = 0; value < 65536; value += 1) {
    const bytes = new Uint8Array([value & 0xff, value >> 8])
    assert.equal(
      mod.isValidUtf8Span(bytes, 0, 2),
      decoderAccepts(bytes),
      `2-byte ${value}`,
    )
  }
  let seed = 0x12345678
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed
  }
  for (let i = 0; i < 6000; i += 1) {
    const length = 1 + (next() % 4)
    const bytes = new Uint8Array(length)
    for (let j = 0; j < length; j += 1) bytes[j] = next() & 0xff
    assert.equal(
      mod.isValidUtf8Span(bytes, 0, length),
      decoderAccepts(bytes),
      `random ${[...bytes].map((b) => b.toString(16)).join(' ')}`,
    )
  }
})

test('B1.1 独立注册任务 Lease：共享 Owner、互不影响；release 后已有 View 可读；新 View 被拒', () => {
  const { frame, schema } = makeFixture()
  const batch = mod.decodeXrb1Frame(frame, {
    descriptor: { columns: schema },
    rawUtf8: true,
    utf8Materialization: 'skip',
  })
  const owner = batch.rawFrameOwner
  const initialLease = batch.rawUtf8.get(0).lease
  assert.equal(owner.activeLeaseCount, 1)

  const baseSpec = (view, ordinal) => ({
    ordinal,
    rowCount: view.rowCount,
    offsets: view.offsets,
    data: view.data,
    validity: view.validity,
    offsetsByteOffset: view.offsetsByteOffset,
    dataByteOffset: view.dataByteOffset,
    maxOffset: view.maxOffset,
    offsetsCopyFallback: view.offsets.buffer !== owner.frameBytes.buffer,
  })
  const originalView = batch.rawUtf8.get(0)
  // 两个独立注册任务各自 retain 自己的 Lease，并用自己的 Lease 创建 View。
  const task1Lease = owner.retain()
  const task2Lease = owner.retain()
  const viewTask1 = mod.createRawUtf8View(owner, task1Lease, baseSpec(originalView, 0))
  const viewTask2 = mod.createRawUtf8View(owner, task2Lease, baseSpec(originalView, 1))
  assert.equal(owner.activeLeaseCount, 3)
  // 初始 Decode Lease 释放不影响任务 Lease/View。
  initialLease.release()
  assert.equal(owner.activeLeaseCount, 2)
  assert.equal(task1Lease.active, true)
  assert.equal(task2Lease.active, true)
  assert.equal(decodeRawText(viewTask1, 2), '中文😀')
  assert.equal(decodeRawText(viewTask2, 2), '中文😀')
  // 任务 1 提前 release：只影响它自己；其已有 View 仍可读，任务 2 仍可创建新 View。
  task1Lease.release()
  assert.equal(task1Lease.active, false)
  assert.equal(owner.activeLeaseCount, 1)
  assert.equal(decodeRawText(viewTask1, 5), 'x'.repeat(300) + '😀')
  const viewTask2b = mod.createRawUtf8View(owner, task2Lease, {
    ...baseSpec(originalView, 0),
    ordinal: 2,
  })
  assert.equal(decodeRawText(viewTask2b, 0), '')
  assert.throws(
    () => mod.createRawUtf8View(owner, task1Lease, baseSpec(originalView, 0)),
    (error) => error.code === 'raw-frame.lease-released',
  )
  task2Lease.release()
  assert.equal(owner.activeLeaseCount, 0)
  assert.equal(decodeRawText(viewTask2b, 2), '中文😀')
})

test('B1.1 Raw View 校验补强：maxOffset、data/validity 类型、offsets copy fallback 显式声明', () => {
  const bytes = new Uint8Array(128)
  const owner = new mod.Xrb1RawFrameOwnerImpl(bytes)
  const lease = owner.retain()
  const offsets = new Uint32Array(bytes.buffer, 64, 2)
  offsets[0] = 0
  offsets[1] = 3
  const data = bytes.subarray(72, 75)
  const valid = {
    ordinal: 0,
    rowCount: 1,
    offsets,
    data,
    validity: null,
    offsetsByteOffset: 64,
    dataByteOffset: 72,
    maxOffset: 3,
  }
  assert.doesNotThrow(() => mod.createRawUtf8View(owner, lease, valid))
  assert.throws(
    () => mod.createRawUtf8View(owner, lease, { ...valid, maxOffset: 2 }),
    (error) => error.code === 'raw-frame.invalid-view',
  )
  assert.throws(
    () => mod.createRawUtf8View(owner, lease, { ...valid, maxOffset: Number.NaN }),
    (error) => error.code === 'raw-frame.invalid-view',
  )
  assert.throws(
    () => mod.createRawUtf8View(owner, lease, { ...valid, data: [1, 2, 3] }),
    (error) => error.code === 'raw-frame.invalid-view',
  )
  assert.throws(
    () => mod.createRawUtf8View(owner, lease, { ...valid, validity: {} }),
    (error) => error.code === 'raw-frame.invalid-view',
  )
  assert.throws(
    () => mod.createRawUtf8View(owner, lease, { ...valid, validity: undefined }),
    (error) => error.code === 'raw-frame.invalid-view',
  )
  assert.throws(
    () =>
      mod.createRawUtf8View(owner, lease, {
        ...valid,
        offsetsByteOffset: -1,
      }),
    (error) => error.code === 'raw-frame.invalid-view',
  )
  assert.throws(
    () =>
      mod.createRawUtf8View(owner, lease, {
        ...valid,
        dataByteOffset: 129,
      }),
    (error) => error.code === 'raw-frame.invalid-view',
  )

  // 非 frame offsets：不声明 copy fallback 必须拒绝；显式声明才允许。
  const copiedOffsets = new Uint32Array([0, 3])
  assert.throws(
    () =>
      mod.createRawUtf8View(owner, lease, {
        ...valid,
        offsets: copiedOffsets,
      }),
    (error) => error.code === 'raw-frame.invalid-view',
  )
  assert.throws(
    () =>
      mod.createRawUtf8View(owner, lease, {
        ...valid,
        offsets: copiedOffsets,
        offsetsCopyFallback: false,
      }),
    (error) => error.code === 'raw-frame.invalid-view',
  )
  const copiedView = mod.createRawUtf8View(owner, lease, {
    ...valid,
    offsets: copiedOffsets,
    offsetsCopyFallback: true,
  })
  assert.equal(copiedView.offsets, copiedOffsets)
  assert.equal(copiedView.data, data)
  lease.release()
})

test('B1.1 rawFrameCopy + skip：原 frame 修改不影响 raw view 与 copied validity', () => {
  const { frame, schema } = makeFixture()
  const batch = mod.decodeXrb1Frame(frame, {
    descriptor: { columns: schema },
    rawUtf8: true,
    rawFrameCopy: true,
    utf8Materialization: 'skip',
  })
  const owner = batch.rawFrameOwner
  const view = batch.rawUtf8.get(0)
  const col = batch.columns[0]
  assert.notEqual(owner.frameBytes.buffer, frame.buffer)
  assert.equal(view.data.buffer, owner.frameBytes.buffer)
  assert.equal(view.validity.buffer, owner.frameBytes.buffer)
  const beforeText = decodeRawText(view, 5)
  const beforeValidity = Uint8Array.from(view.validity)
  frame.fill(0)
  assert.equal(decodeRawText(view, 5), beforeText)
  assert.deepEqual([...view.validity], [...beforeValidity])
  assert.deepEqual([...col.validity], [...beforeValidity])
  view.lease.release()
})
