// B1: Raw Frame Owner / Lease / opt-in Raw Utf8 View tests (no Arrow/DuckDB changes).
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import * as enc from './helpers/xrb1-encoder.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const entry = [
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/raw-frame.ts').replace(/\\/g, '/'))};`,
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
const decoder = new TextDecoder()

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
  const frame = enc.encodeXrb1Frame({ last: true, columns })
  return { frame, schema, columns }
}

function viewText(view, row) {
  const start = view.offsets[row]
  const end = view.offsets[row + 1]
  return decoder.decode(view.data.subarray(start, end))
}

test('B1 rawUtf8 opt-in：默认输出不变；raw view 共享 frame offsets/data/validity', () => {
  const { frame, schema } = makeFixture()
  const defaultBatch = mod.decodeXrb1Frame(frame, {
    descriptor: { columns: schema },
    rangeStartRow: 0,
  })
  assert.equal(defaultBatch.rawUtf8, undefined)
  assert.equal(defaultBatch.rawFrameOwner, undefined)

  const batch = mod.decodeXrb1Frame(frame, {
    descriptor: { columns: schema },
    rangeStartRow: 0,
    rawUtf8: true,
  })
  assert.ok(batch.rawFrameOwner)
  assert.ok(batch.rawUtf8 instanceof Map)
  assert.equal(batch.rawUtf8.size, 2)
  const viewNullable = batch.rawUtf8.get(0)
  const viewPlain = batch.rawUtf8.get(1)
  assert.ok(viewNullable && viewPlain)
  assert.equal(viewNullable.kind, 'utf8')
  assert.equal(viewNullable.ordinal, 0)
  assert.equal(viewNullable.rowCount, 6)
  assert.equal(viewNullable.maxOffset, viewNullable.data.byteLength)
  assert.equal(viewPlain.maxOffset, viewPlain.data.byteLength)
  // 同 frame 的 Utf8 列共享 owner/lease。
  assert.equal(viewNullable.owner, batch.rawFrameOwner)
  assert.equal(viewPlain.owner, batch.rawFrameOwner)
  assert.equal(viewNullable.lease, viewPlain.lease)
  assert.equal(batch.rawFrameOwner.activeLeaseCount, 1)
  assert.equal(batch.rawFrameOwner.frameBytes.buffer, frame.buffer)
  // offsets / data / validity 在满足对齐下是 frame 视图。
  assert.equal(viewNullable.offsets.buffer, frame.buffer)
  assert.equal(viewNullable.data.buffer, frame.buffer)
  assert.equal(viewNullable.validity.buffer, frame.buffer)
  assert.equal(viewPlain.offsets.buffer, frame.buffer)
  assert.equal(viewPlain.data.buffer, frame.buffer)
  assert.equal(viewPlain.validity, null)
  // decoded validity 已独立复制（B0），raw validity 显式引用 frame。
  assert.notEqual(batch.columns[0].validity.buffer, frame.buffer)
  assert.equal(
    Buffer.compare(Buffer.from(batch.columns[0].validity), Buffer.from(viewNullable.validity)),
    0,
  )

  // null / 空串 / Unicode / 长串 / 重复串字节级语义。
  assert.equal(viewText(viewNullable, 0), '')
  assert.equal((viewNullable.validity[0] >> 0) & 1, 1)
  assert.equal((viewNullable.validity[0] >> 1) & 1, 0) // row 1 null
  assert.equal(viewText(viewNullable, 2), '中文😀')
  assert.equal(viewText(viewNullable, 3), 'dup')
  assert.equal(viewText(viewNullable, 4), 'dup')
  assert.equal(viewText(viewNullable, 5), 'x'.repeat(300) + '😀')
  assert.equal(viewText(viewPlain, 2), '')
  assert.equal(viewPlain.offsets[3] - viewPlain.offsets[2], 0)
  // raw view 的 offsets/data 与 decoded values 对齐。
  for (let row = 0; row < 6; row += 1) {
    const decoded = batch.columns[0].values[row]
    if (decoded === null) continue
    assert.equal(viewText(viewNullable, row), decoded)
    assert.equal(viewText(viewPlain, row), batch.columns[1].values[row])
  }
  // 释放 lease 幂等，已存在 view 仍可读。
  const lease = viewNullable.lease
  lease.release()
  assert.equal(lease.active, false)
  lease.release()
  assert.equal(batch.rawFrameOwner.activeLeaseCount, 0)
  assert.equal(viewText(viewNullable, 2), '中文😀')
  assert.equal(viewText(viewPlain, 5), 'e')
})

test('B1 rawFrameCopy=true：owner 拥有复制后的 frame，不受原 frame 修改影响', () => {
  const { frame, schema } = makeFixture()
  const batch = mod.decodeXrb1Frame(frame, {
    descriptor: { columns: schema },
    rawUtf8: true,
    rawFrameCopy: true,
  })
  const view = batch.rawUtf8.get(0)
  assert.ok(view)
  assert.notEqual(batch.rawFrameOwner.frameBytes.buffer, frame.buffer)
  assert.equal(view.offsets.buffer, batch.rawFrameOwner.frameBytes.buffer)
  assert.equal(view.data.buffer, batch.rawFrameOwner.frameBytes.buffer)
  assert.equal(view.validity.buffer, batch.rawFrameOwner.frameBytes.buffer)
  const before = viewText(view, 2)
  frame.fill(0)
  assert.equal(viewText(view, 2), before)
  assert.equal(before, '中文😀')
})

test('B1 无 Utf8 列时 rawUtf8 不创建 owner/raw 字段；未对齐 frame 偏移回退复制 offsets', () => {
  const numericFrame = enc.encodeXrb1Frame({
    last: true,
    columns: [{ name: 'f', type: 'float64', values: [1.5, null, 3.5] }],
  })
  const numericSchema = [{ ordinal: 0, sourceColumn: 0, name: 'f', type: 'float64' }]
  const numericBatch = mod.decodeXrb1Frame(numericFrame, {
    descriptor: { columns: numericSchema },
    rawUtf8: true,
  })
  assert.equal(numericBatch.rawUtf8, undefined)
  assert.equal(numericBatch.rawFrameOwner, undefined)

  // 把合法 XRB1 frame 放在 byteOffset=1 的 Uint8Array 中：offsets 视图不可直接对齐，
  // Decoder 必须回退复制 offsets，但 data/validity 仍共享 frame buffer。
  const { frame, schema } = makeFixture()
  const shifted = new Uint8Array(frame.byteLength + 2)
  shifted.set(frame, 1)
  const frameView = shifted.subarray(1, 1 + frame.byteLength)
  const batch = mod.decodeXrb1Frame(frameView, {
    descriptor: { columns: schema },
    rawUtf8: true,
  })
  const view = batch.rawUtf8.get(0)
  assert.ok(view)
  assert.notEqual(view.offsets.buffer, frameView.buffer)
  assert.equal(view.data.buffer, frameView.buffer)
  assert.equal(view.validity.buffer, frameView.buffer)
  assert.equal(viewText(view, 2), '中文😀')
  assert.equal(viewText(view, 5), 'x'.repeat(300) + '😀')
  view.lease.release()
})

test('B1 Owner/Lease：多租约、幂等释放、跨 owner 拒绝、release 后拒绝新 view、输入校验', () => {
  const bytes = new Uint8Array(128)
  const owner = new mod.Xrb1RawFrameOwnerImpl(bytes)
  const lease1 = owner.retain()
  const lease2 = owner.retain()
  assert.equal(owner.activeLeaseCount, 2)
  const spec = {
    ordinal: 0,
    rowCount: 1,
    offsets: new Uint32Array(2),
    data: new Uint8Array(0),
    validity: null,
    offsetsByteOffset: 0,
    dataByteOffset: 0,
    maxOffset: 0,
  }
  // 空 data 的视图合法（空串列），但 offsets 非 frame 视图需为复制回退；用 frame 内对齐 offset 测试正常创建。
  const offsets = new Uint32Array(bytes.buffer, 64, 2)
  offsets[0] = 0
  offsets[1] = 3
  const data = bytes.subarray(72, 75)
  const view1 = mod.createRawUtf8View(owner, lease1, {
    ...spec,
    offsets,
    data,
    maxOffset: 3,
  })
  const view2 = mod.createRawUtf8View(owner, lease1, {
    ...spec,
    ordinal: 1,
    offsets,
    data,
    maxOffset: 3,
  })
  assert.equal(view1.owner, owner)
  assert.equal(view2.lease, lease1)
  lease1.release()
  lease1.release()
  assert.equal(owner.activeLeaseCount, 1)
  assert.equal(lease1.active, false)
  assert.equal(lease2.active, true)
  // 已有 view 仍可读；同一 lease 上的新 view 被拒绝。
  assert.equal(view1.data, data)
  assert.throws(
    () => mod.createRawUtf8View(owner, lease1, { ...spec, offsets, data, maxOffset: 3 }),
    (error) => error.code === 'raw-frame.lease-released',
  )
  // 新 lease 可创建新 view。
  const lease3 = owner.retain()
  assert.doesNotThrow(() => mod.createRawUtf8View(owner, lease3, { ...spec, offsets, data, maxOffset: 3 }))
  lease2.release()
  lease3.release()
  assert.equal(owner.activeLeaseCount, 0)
  assert.equal(owner.frameBytes, bytes)

  // 跨 owner lease 拒绝
  const owner2 = new mod.Xrb1RawFrameOwnerImpl(new Uint8Array(64))
  const otherLease = owner2.retain()
  assert.throws(
    () => mod.createRawUtf8View(owner, otherLease, { ...spec, offsets, data, maxOffset: 3 }),
    (error) => error.code === 'raw-frame.invalid-lease',
  )
  otherLease.release()

  // 非法的 offsets / data 越界 / 非 frame 视图拒绝
  const active = owner.retain()
  const badOffsets = new Uint32Array([0, 2, 1])
  assert.throws(
    () =>
      mod.createRawUtf8View(owner, active, {
        ...spec,
        rowCount: 2,
        offsets: badOffsets,
        data: bytes.subarray(72, 74),
        maxOffset: 2,
      }),
    (error) => error.code === 'raw-frame.invalid-view',
  )
  assert.throws(
    () =>
      mod.createRawUtf8View(owner, active, {
        ...spec,
        offsets,
        data: new Uint8Array([1, 2, 3]),
        maxOffset: 3,
      }),
    (error) => error.code === 'raw-frame.invalid-view',
  )
  active.release()
})
