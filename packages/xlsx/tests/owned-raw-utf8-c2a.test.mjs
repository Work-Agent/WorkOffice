// C2-A: independent Owned Raw Utf8 Column PoC tests (no Relation/LRU integration).
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import * as enc from './helpers/xrb1-encoder.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const entry = [
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/owned-raw-utf8.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1-arrow.ts').replace(/\\/g, '/'))};`,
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
const arrow = mod.arrow
const canonicalDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function schemaOf(columns) {
  return columns.map((column, ordinal) => ({
    ordinal,
    sourceColumn: column.sourceColumn ?? ordinal,
    name: column.name ?? `c${ordinal}`,
    type: column.type,
  }))
}

function makeFrame(columns, options = {}) {
  const frame = enc.encodeXrb1Frame({ last: true, columns, ...options })
  const schema = schemaOf(columns)
  return { frame, schema, descriptor: { columns: schema } }
}

function decodeDefault(frame, descriptor) {
  return mod.decodeXrb1Frame(frame, {
    descriptor,
    rangeStartRow: 0,
    maxBytes: frame.byteLength,
  })
}

function decodeRawSkip(frame, descriptor) {
  return mod.decodeXrb1Frame(frame, {
    descriptor,
    rangeStartRow: 0,
    maxBytes: frame.byteLength,
    rawUtf8: true,
    utf8Materialization: 'skip',
  })
}

function ownedCellText(column, row) {
  if (column.validity && ((column.validity[row >> 3] >> (row & 7)) & 1) === 0) return null
  const start = Number(column.offsets[row])
  const end = Number(column.offsets[row + 1])
  return canonicalDecoder.decode(column.data.subarray(start, end))
}

function countNulls(column) {
  if (!column.validity) return 0
  let count = 0
  for (let row = 0; row < column.rowCount; row += 1) {
    if (((column.validity[row >> 3] >> (row & 7)) & 1) === 0) count += 1
  }
  return count
}

function ownedColumnToArrowData(column) {
  const type = column.encoding === 'large_utf8' ? new arrow.LargeUtf8() : new arrow.Utf8()
  const nullCount = countNulls(column)
  return arrow.makeData({
    type,
    valueOffsets: column.offsets,
    data: column.data,
    nullBitmap: column.validity ?? undefined,
    length: column.rowCount,
    nullCount,
  })
}

function ownedColumnsToArrowTable(columns, schema) {
  const vectors = {}
  for (const column of columns) {
    const schemaColumn = schema[column.ordinal]
    vectors[schemaColumn?.name ?? `c${column.ordinal}`] = new arrow.Vector([
      ownedColumnToArrowData(column),
    ])
  }
  return new arrow.Table(vectors)
}

function rowsOf(table) {
  return table.toArray().map((row) => row.toJSON())
}

test('C2-A Owned Raw Column：BOM canonicalization/null/empty/Unicode/重复/长串与 memoryBytes', () => {
  const values = [
    '',
    null,
    '中文😀',
    'dup',
    'dup',
    'x'.repeat(300) + '😀',
    '\uFEFFabc',
    'abc\uFEFF',
    '\uFEFF\uFEFFabc',
    '\uFEFF中',
    'A',
  ]
  const columns = [{ name: 'c0', type: 'utf8', sourceColumn: 0, values }]
  const { frame, schema, descriptor } = makeFrame(columns)
  const defaultBatch = decodeDefault(frame, descriptor)
  const rawBatch = decodeRawSkip(frame, descriptor)
  assert.ok(rawBatch.rawUtf8 instanceof Map)
  const rawView = rawBatch.rawUtf8.get(0)
  assert.ok(rawView)
  assert.equal(rawBatch.columns[0].utf8Materialized, false)
  assert.equal(rawBatch.columns[0].values, null)

  const owned = mod.buildOwnedRawUtf8Column(rawView)
  assert.equal(owned.storage, 'owned-raw-utf8')
  assert.equal(owned.type, 'utf8')
  assert.equal(owned.ordinal, 0)
  assert.equal(owned.rowCount, values.length)
  assert.equal(owned.values, null)
  assert.equal(owned.utf8Materialized, false)
  assert.equal(owned.encoding, 'utf8')
  assert.equal(owned.validityFormat, 'bit-packed-lsb')
  assert.equal(owned.hasNulls, true)
  assert.ok(owned.offsets instanceof Int32Array)
  assert.ok(owned.data instanceof Uint8Array)
  assert.ok(owned.validity instanceof Uint8Array)
  assert.equal(owned.offsets.length, values.length + 1)
  assert.equal(owned.offsets[0], 0)
  assert.equal(Number(owned.offsets[owned.rowCount]), owned.data.byteLength)
  assert.equal(owned.maxOffset, owned.data.byteLength)
  assert.equal(owned.validity.byteLength, Math.ceil(owned.rowCount / 8))
  assert.equal(owned.memoryBytes, owned.offsets.byteLength + owned.data.byteLength + owned.validity.byteLength)
  // 尾部未使用 bit 清零（11 rows -> 1 byte，bits 11..7 应为 0）
  for (let bit = owned.rowCount; bit < owned.validity.byteLength * 8; bit += 1) {
    assert.equal((owned.validity[bit >> 3] >> (bit & 7)) & 1, 0)
  }
  // 逐 cell 与默认 TextDecoder 语义一致（含 BOM 规则/null/空串）。
  for (let row = 0; row < values.length; row += 1) {
    assert.equal(ownedCellText(owned, row), defaultBatch.columns[0].values[row], `row ${row}`)
    if (values[row] === null) {
      assert.equal(owned.offsets[row], owned.offsets[row + 1], 'null 行不应复制字节')
      assert.equal(((owned.validity[row >> 3] >> (row & 7)) & 1), 0)
    } else if (values[row] === '') {
      assert.equal(owned.offsets[row], owned.offsets[row + 1], '空串 offsets 长度为 0')
      assert.equal(((owned.validity[row >> 3] >> (row & 7)) & 1), 1)
    }
  }
  // 自有复制：释放 raw lease / 改写原 frame 后 Owned 仍有效。
  const captured = Array.from(owned.data)
  rawView.lease.release()
  frame.fill(0)
  assert.deepEqual([...owned.data], captured)
  assert.equal(ownedCellText(owned, 2), '中文😀')
  assert.equal(ownedCellText(owned, 8), '\uFEFFabc')
  assert.equal(ownedCellText(owned, 9), '中')
})

test('C2-A 无 null / 空行数 / 多批次独立 batch-level Owned 存储', () => {
  // 无 null：validity 归一化为 null
  const plain = makeFrame([{ name: 'c0', type: 'utf8', sourceColumn: 0, values: ['a', '', '中'] }])
  const rawPlain = decodeRawSkip(plain.frame, plain.descriptor)
  const ownedPlain = mod.buildOwnedRawUtf8Column(rawPlain.rawUtf8.get(0))
  assert.equal(ownedPlain.hasNulls, false)
  assert.equal(ownedPlain.validity, null)
  assert.equal(ownedPlain.memoryBytes, ownedPlain.offsets.byteLength + ownedPlain.data.byteLength)

  // 零行
  const zero = makeFrame([{ name: 'c0', type: 'utf8', sourceColumn: 0, values: [] }])
  const rawZero = decodeRawSkip(zero.frame, zero.descriptor)
  const ownedZero = mod.buildOwnedRawUtf8Column(rawZero.rawUtf8.get(0))
  assert.equal(ownedZero.rowCount, 0)
  assert.equal(ownedZero.hasNulls, false)
  assert.equal(ownedZero.validity, null)
  assert.equal(ownedZero.offsets.length, 1)
  assert.equal(ownedZero.offsets[0], 0)
  assert.equal(ownedZero.data.byteLength, 0)
  assert.equal(ownedZero.maxOffset, 0)

  // 两个 batch 各自拥有独立 buffers（不构造全表合并 buffer）
  const f0 = enc.encodeXrb1Frame({
    sequence: 0,
    rowOffset: 0,
    last: false,
    columns: [{ name: 'c0', type: 'utf8', sourceColumn: 0, values: ['A', null, 'B'] }],
  })
  const f1 = enc.encodeXrb1Frame({
    sequence: 1,
    rowOffset: 3,
    last: true,
    columns: [{ name: 'c0', type: 'utf8', sourceColumn: 0, values: ['C', null, '中文'] }],
  })
  const schema0 = [{ ordinal: 0, sourceColumn: 0, name: 'c0', type: 'utf8' }]
  const b0 = decodeRawSkip(f0, { columns: schema0 })
  const b1 = decodeRawSkip(f1, { columns: schema0 })
  const o0 = mod.buildOwnedRawUtf8Column(b0.rawUtf8.get(0))
  const o1 = mod.buildOwnedRawUtf8Column(b1.rawUtf8.get(0))
  assert.equal(o0.rowCount, 3)
  assert.equal(o1.rowCount, 3)
  assert.notEqual(o0.data.buffer, o1.data.buffer)
  assert.notEqual(o0.offsets.buffer, o1.offsets.buffer)
  assert.notEqual(o0.validity.buffer, o1.validity.buffer)
  assert.equal(ownedCellText(o0, 0), 'A')
  assert.equal(ownedCellText(o1, 1), null)
  assert.equal(ownedCellText(o1, 2), '中文')
})

test('C2-A 输入校验/失败分类：release 后拒绝构建，非法结构 fail closed', () => {
  const { frame, descriptor } = makeFrame([
    { name: 'c0', type: 'utf8', sourceColumn: 0, values: ['a', 'b'] },
  ])
  const raw = decodeRawSkip(frame, descriptor)
  const rawView = raw.rawUtf8.get(0)
  rawView.lease.release()
  assert.throws(
    () => mod.buildOwnedRawUtf8Column(rawView),
    (error) => error.code === 'owned-raw-utf8.lease-released',
  )

  const activeLease = { active: true, release() {} }
  const base = {
    kind: 'utf8',
    ordinal: 0,
    rowCount: 1,
    offsets: new Uint32Array([0, 1]),
    data: new Uint8Array([0x41]),
    validity: null,
    offsetsByteOffset: 0,
    dataByteOffset: 0,
    maxOffset: 1,
    owner: null,
    lease: activeLease,
  }
  assert.throws(
    () => mod.buildOwnedRawUtf8Column({ ...base, maxOffset: 2 }),
    (error) => error.code === 'owned-raw-utf8.invalid-source',
  )
  assert.throws(
    () => mod.buildOwnedRawUtf8Column({ ...base, offsets: new Uint32Array([0, 2, 1]), rowCount: 2 }),
    (error) => error.code === 'owned-raw-utf8.invalid-source',
  )
  assert.throws(
    () => mod.buildOwnedRawUtf8Column({ ...base, data: [0x41] }),
    (error) => error.code === 'owned-raw-utf8.invalid-source',
  )
})

test('C2-A Owned Raw → Arrow Utf8 direct：值/IPC parity，buffer 复用与 nullBitmap 布局', () => {
  const values = ['\uFEFFabc', null, '', '中文😀', 'dup', 'dup', 'abc\uFEFF', '\uFEFF\uFEFFx', 'z']
  const values2 = [null, 'b', 'c', '', '中', '😀', 'a', 'a', 'a']
  const columns = [
    { name: 'c0', type: 'utf8', sourceColumn: 0, values },
    { name: 'c1', type: 'utf8', sourceColumn: 1, values: values2 },
  ]
  const { frame, schema, descriptor } = makeFrame(columns)
  const defaultBatch = decodeDefault(frame, descriptor)
  const rawBatch = decodeRawSkip(frame, descriptor)
  const owned = [0, 1].map((ordinal) => mod.buildOwnedRawUtf8Column(rawBatch.rawUtf8.get(ordinal)))

  const expected = mod.columnarBatchToArrowTable(defaultBatch, { columns: schema })
  const actual = ownedColumnsToArrowTable(owned, schema)
  assert.equal(actual.numRows, expected.table.numRows)
  assert.deepEqual(rowsOf(actual), rowsOf(expected.table))
  assert.deepEqual(
    actual.schema.fields.map((field) => [field.name, String(field.type)]),
    expected.table.schema.fields.map((field) => [field.name, String(field.type)]),
  )
  // Arrow direct 复用 owned buffers（不经过 JS String Builder / 不额外复制）
  const data0 = actual.getChildAt(0).data[0]
  assert.equal(data0.values.buffer, owned[0].data.buffer)
  assert.equal(data0.valueOffsets.buffer, owned[0].offsets.buffer)
  assert.equal(data0.nullBitmap?.buffer, owned[0].validity?.buffer)
  // IPC roundtrip 结果一致
  const ipc = arrow.tableToIPC(actual, 'stream')
  const roundtrip = arrow.tableFromIPC(ipc)
  assert.deepEqual(rowsOf(roundtrip), rowsOf(expected.table))
})
