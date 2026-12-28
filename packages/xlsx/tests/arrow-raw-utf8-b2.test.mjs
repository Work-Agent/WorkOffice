// B2: Arrow Utf8/LargeUtf8 direct construction from raw XRB1 views.
// Covers Decoder→Arrow parity, Arrow→IPC roundtrip, BOM/rowFilter/selected/alignment,
// LargeUtf8/overflow decision, invalid input, and lease lifecycle.
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import * as enc from './helpers/xrb1-encoder.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const entry = [
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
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

function schemaOf(columns) {
  return columns.map((column, ordinal) => ({
    ordinal,
    sourceColumn: column.sourceColumn ?? ordinal,
    name: column.name ?? `c${ordinal}`,
    type: column.type,
  }))
}

function makeFixture(columns, options = {}) {
  const frame = enc.encodeXrb1Frame({
    last: true,
    columns,
    ...(options.sideRecords ? { sideRecords: options.sideRecords } : {}),
  })
  return { frame, schema: schemaOf(columns) }
}

function decodePair(frame, schema) {
  const descriptor = { columns: schema }
  const materialized = mod.decodeXrb1Frame(frame, { descriptor })
  const raw = mod.decodeXrb1Frame(frame, {
    descriptor,
    rawUtf8: true,
    utf8Materialization: 'skip',
  })
  return { materialized, raw }
}

function rowsOf(table) {
  return table.toArray().map((row) => row.toJSON())
}

function assertTableParity(expectedBuilt, actualBuilt) {
  assert.equal(actualBuilt.rowCount, expectedBuilt.rowCount)
  assert.equal(actualBuilt.table.numRows, expectedBuilt.table.numRows)
  assert.deepEqual(rowsOf(actualBuilt.table), rowsOf(expectedBuilt.table))
}

function ipcRowsOf(table) {
  return rowsOf(arrow.tableFromIPC(arrow.tableToIPC(table, 'stream')))
}

function mutateUtf8Offsets(frame, columnIndex, values) {
  const view = new DataView(frame.buffer)
  const base = 64 + columnIndex * 96
  const offsetsOffset = view.getUint32(base + 24, true) // buf0 (offsets)
  for (let i = 0; i < values.length; i += 1) {
    view.setUint32(offsetsOffset + i * 4, values[i], true)
  }
}

test('B2 Utf8 直构 parity：null/空串/Unicode/长串；无 BOM 时共享 raw offsets/data/validity 并完成 IPC', () => {
  const columns = [
    {
      name: 'nullable',
      type: 'utf8',
      values: ['', null, '中文😀', 'dup', 'dup', 'x'.repeat(300) + '😀'],
    },
    { name: 'plain', type: 'utf8', values: ['a', 'b', '', 'c', 'd', 'e'] },
    { name: 'f', type: 'float64', values: [1, null, 3, 4, 5, 6] },
  ]
  const { frame, schema } = makeFixture(columns)
  const { materialized, raw } = decodePair(frame, schema)

  const expected = mod.columnarBatchToArrowTable(materialized, { columns: schema })
  const actual = mod.columnarBatchToArrowTable(raw, { columns: schema })
  assertTableParity(expected, actual)
  assert.deepEqual(ipcRowsOf(actual.table), rowsOf(expected.table))

  const info0 = actual.columns[0].utf8
  assert.equal(info0.encoding, 'utf8')
  assert.equal(info0.direct, true)
  assert.equal(info0.copied, false)
  assert.equal(info0.offsetsShared, true)
  assert.equal(info0.dataShared, true)
  assert.equal(info0.validityShared, true)
  assert.equal(info0.nullBitmapOmitted, false)
  assert.equal(info0.bomCompacted, false)
  assert.equal(info0.rowFiltered, false)
  assert.equal(info0.sourceMaxOffset, raw.columns[0].raw.maxOffset)
  assert.equal(info0.outputMaxOffset, info0.sourceMaxOffset)
  assert.equal(info0.leaseActive, true)
  assert.equal(info0.largeUtf8Fallback, false)

  const info1 = actual.columns[1].utf8
  assert.equal(info1.direct, true)
  assert.equal(info1.copied, false)
  assert.equal(info1.offsetsShared, true)
  assert.equal(info1.dataShared, true)
  assert.equal(info1.validityShared, false)
  assert.equal(info1.nullBitmapOmitted, true)
  assert.equal(info1.leaseActive, true)

  // 非 raw 的默认 materialize 路径仍输出既有 Utf8 结果，不带 raw 诊断字段。
  assert.equal(expected.columns[0].utf8, undefined)
  assert.equal(raw.rawFrameOwner.activeLeaseCount, 1)
})

test('B2 BOM 语义：逐 cell 剥离首 BOM；仅 BOM 列复制压缩，普通列仍直接共享', () => {
  const columns = [
    {
      name: 'bom',
      type: 'utf8',
      values: [
        '\uFEFF',
        '\uFEFF\uFEFF',
        '\uFEFFA',
        '\uFEFF中',
        'A',
        null,
        '',
        '\uFEFF😀',
      ],
    },
    {
      name: 'plain',
      type: 'utf8',
      values: ['x', 'y', null, '', '中', 'z', 'w', 'v'],
    },
  ]
  const { frame, schema } = makeFixture(columns)
  const { materialized, raw } = decodePair(frame, schema)
  // 默认 TextDecoder 语义（每 cell 首 BOM 剥离；连续 BOM 只剥一个；null 仍为 null）。
  assert.deepEqual(materialized.columns[0].values, [
    '',
    '\uFEFF',
    'A',
    '中',
    'A',
    null,
    '',
    '😀',
  ])
  const expected = mod.columnarBatchToArrowTable(materialized, { columns: schema })
  const actual = mod.columnarBatchToArrowTable(raw, { columns: schema })
  assertTableParity(expected, actual)
  assert.deepEqual(ipcRowsOf(actual.table), rowsOf(expected.table))

  const bomInfo = actual.columns[0].utf8
  assert.equal(bomInfo.encoding, 'utf8')
  assert.equal(bomInfo.direct, false)
  assert.equal(bomInfo.copied, true)
  assert.equal(bomInfo.offsetsShared, false)
  assert.equal(bomInfo.dataShared, false)
  assert.equal(bomInfo.validityShared, false)
  assert.equal(bomInfo.bomCompacted, true)
  assert.equal(bomInfo.outputMaxOffset, 12)
  assert.equal(bomInfo.sourceMaxOffset, 27)
  assert.equal(bomInfo.nullBitmapOmitted, false)

  const plainInfo = actual.columns[1].utf8
  assert.equal(plainInfo.direct, true)
  assert.equal(plainInfo.copied, false)
  assert.equal(plainInfo.offsetsShared, true)
  assert.equal(plainInfo.dataShared, true)
  assert.equal(plainInfo.bomCompacted, false)
  assert.equal(plainInfo.validityShared, true)
})

test('B2 rowFilter + selected columns：复制压缩 offsets/data/validity，保持列顺序和独立 ordinal 绑定', () => {
  const columns = [
    {
      name: 'a',
      type: 'utf8',
      values: ['\uFEFFzero', 'skip', '二', null, '', 'skip', '中😀', 'last'],
    },
    { name: 'n', type: 'float64', values: [0, 1, 2, 3, 4, 5, 6, 7] },
    { name: 'c', type: 'utf8', values: ['C0', 'C1', 'C2', 'C3', null, 'C5', '', 'C7'] },
  ]
  const { frame, schema } = makeFixture(columns)
  const { materialized, raw } = decodePair(frame, schema)
  const rowFilter = (row) => row % 2 === 0
  const select = [
    { ordinal: 2, name: 'second' },
    { ordinal: 0, name: 'first' },
  ]
  const options = { columns: schema, rowFilter, select }
  const expected = mod.columnarBatchToArrowTable(materialized, options)
  const actual = mod.columnarBatchToArrowTable(raw, options)
  assert.deepEqual(actual.columns.map((c) => [c.name, c.type]), [
    ['second', 'utf8'],
    ['first', 'utf8'],
  ])
  assertTableParity(expected, actual)
  assert.deepEqual(ipcRowsOf(actual.table), rowsOf(expected.table))
  for (const info of [actual.columns[0].utf8, actual.columns[1].utf8]) {
    assert.equal(info.direct, false)
    assert.equal(info.copied, true)
    assert.equal(info.offsetsShared, false)
    assert.equal(info.dataShared, false)
    assert.equal(info.validityShared, false)
    assert.equal(info.rowFiltered, true)
  }
  // 仅被选中的列构造 Vector；未选中的 float 列不应出现在结果中。
  assert.equal(actual.table.numCols, 2)
  assert.equal(actual.table.schema.fields[0].name, 'second')
  assert.deepEqual(
    rowsOf(actual.table),
    rowsOf(expected.table),
  )
  // 选中的 first 列包含 BOM 压缩，输出应与默认语义一致。
  assert.equal(actual.columns[1].utf8.bomCompacted, true)
  // selected 无 rowFilter 时仍可共享 raw view；且列内容按 ordinal 正确绑定。
  const plainSelect = mod.columnarBatchToArrowTable(raw, {
    columns: schema,
    select: [{ ordinal: 2, name: 'c' }, { ordinal: 0, name: 'a' }],
  })
  assert.equal(plainSelect.columns[0].utf8.direct, true)
  assert.equal(plainSelect.columns[1].utf8.direct, false) // BOM 列仍压缩
  assert.equal(rowsOf(plainSelect.table)[0].a, 'zero')
  assert.equal(rowsOf(plainSelect.table)[0].c, 'C0')
})

test('B2 对齐回退：frame byteOffset=1 时 raw offsets 已复制，Arrow 仍保持值 parity', () => {
  const columns = [{ name: 'u', type: 'utf8', values: ['', null, '中文😀', 'x', 'y'] }]
  const { frame, schema } = makeFixture(columns)
  const shifted = new Uint8Array(frame.byteLength + 2)
  shifted.set(frame, 1)
  const frameView = shifted.subarray(1, 1 + frame.byteLength)
  const { materialized, raw } = decodePair(frameView, schema)
  assert.notEqual(raw.rawUtf8.get(0).offsets.buffer, frameView.buffer)
  assert.equal(raw.rawUtf8.get(0).data.buffer, frameView.buffer)
  const expected = mod.columnarBatchToArrowTable(materialized, { columns: schema })
  const actual = mod.columnarBatchToArrowTable(raw, { columns: schema })
  assertTableParity(expected, actual)
  assert.deepEqual(ipcRowsOf(actual.table), rowsOf(expected.table))
  assert.equal(actual.columns[0].utf8.encoding, 'utf8')
})

test('B2 null 行占用非零 raw 区间：压缩路径不把无效区间带入错误行，null/空串保持区分', () => {
  // values: ['a', null, '\uFEFFc'] -> data bytes: 'a' + BOM + 'c' (5 bytes)
  const columns = [{ name: 'u', type: 'utf8', values: ['a', null, '\uFEFFc'] }]
  const { frame, schema } = makeFixture(columns)
  // offsets: 原本 [0,1,1,5]；改为 [0,0,1,5]：
  // row0 有效空串 [0,0]，row1 null 占用 [0,1] 的 'a'（必须忽略），row2 BOM+c [1,5]。
  mutateUtf8Offsets(frame, 0, [0, 0, 1, 5])
  const { materialized, raw } = decodePair(frame, schema)
  assert.deepEqual(materialized.columns[0].values, ['', null, 'c'])
  const expected = mod.columnarBatchToArrowTable(materialized, { columns: schema })
  const actual = mod.columnarBatchToArrowTable(raw, { columns: schema })
  assertTableParity(expected, actual)
  assert.deepEqual(rowsOf(actual.table).map((r) => r.u), ['', null, 'c'])
  const info = actual.columns[0].utf8
  assert.equal(info.bomCompacted, true)
  assert.equal(info.outputMaxOffset, 1) // 只复制有效字符串字节，不复制 null 行区间
  assert.equal(info.copied, true)
  // 压缩后的 Utf8 data 只包含 row2 的 'c' 一个字节。
  assert.equal(actual.table.getChildAt(0).data[0].values.byteLength, 1)
  assert.deepEqual(ipcRowsOf(actual.table).map((r) => r.u), ['', null, 'c'])
})

test('B2 LargeUtf8 与溢出决策：默认 Utf8；强制/溢出转 LargeUtf8 且 IPC parity', () => {
  assert.equal(mod.resolveUtf8ArrowEncoding('auto', 0x7fffffff), 'utf8')
  assert.equal(mod.resolveUtf8ArrowEncoding('auto', 0x80000000), 'large_utf8')
  assert.equal(mod.resolveUtf8ArrowEncoding('large', 10), 'large_utf8')
  assert.equal(mod.resolveUtf8ArrowEncoding('utf8', 0x7fffffff), 'utf8')
  assert.throws(
    () => mod.resolveUtf8ArrowEncoding('utf8', 0x80000000),
    (error) => error.code === 'xrb1-arrow.utf8-offset-overflow',
  )
  assert.throws(
    () => mod.resolveUtf8ArrowEncoding('bogus', 10),
    (error) => error.code === 'xrb1-arrow.invalid-utf8-type',
  )
  assert.throws(
    () => mod.resolveUtf8ArrowEncoding('auto', -1),
    (error) => error.code === 'xrb1-arrow.raw-utf8-invalid',
  )

  const columns = [{ name: 'u', type: 'utf8', values: ['a', null, '', '中文😀'] }]
  const { frame, schema } = makeFixture(columns)
  const { materialized, raw } = decodePair(frame, schema)
  const expected = mod.columnarBatchToArrowTable(materialized, { columns: schema })
  const forcedUtf8 = mod.columnarBatchToArrowTable(raw, { columns: schema, utf8Type: 'utf8' })
  assertTableParity(expected, forcedUtf8)
  assert.equal(forcedUtf8.columns[0].utf8.encoding, 'utf8')
  assert.equal(forcedUtf8.table.schema.fields[0].type.typeId, arrow.Type.Utf8)

  const large = mod.columnarBatchToArrowTable(raw, { columns: schema, utf8Type: 'large' })
  assertTableParity(expected, large)
  const largeInfo = large.columns[0].utf8
  assert.equal(largeInfo.encoding, 'large_utf8')
  assert.equal(largeInfo.direct, false)
  assert.equal(largeInfo.copied, true)
  assert.equal(largeInfo.offsetsShared, false)
  assert.equal(largeInfo.dataShared, true)
  assert.equal(largeInfo.validityShared, true)
  assert.equal(largeInfo.largeUtf8Fallback, true)
  assert.equal(large.table.schema.fields[0].type.typeId, arrow.Type.LargeUtf8)
  assert.deepEqual(ipcRowsOf(large.table), rowsOf(expected.table))
  assert.throws(
    () => mod.columnarBatchToArrowTable(raw, { columns: schema, utf8Type: 'bogus' }),
    (error) => error.code === 'xrb1-arrow.invalid-utf8-type',
  )

  // LargeUtf8 + BOM 压缩路径（BigInt64 offsets 与复制压缩同时启用）。
  const bomColumns = [{ name: 'u', type: 'utf8', values: ['\uFEFFA', null, '\uFEFF中😀', 'x'] }]
  const bomFixture = makeFixture(bomColumns)
  const bomPair = decodePair(bomFixture.frame, bomFixture.schema)
  const bomExpected = mod.columnarBatchToArrowTable(bomPair.materialized, {
    columns: bomFixture.schema,
  })
  const bomLarge = mod.columnarBatchToArrowTable(bomPair.raw, {
    columns: bomFixture.schema,
    utf8Type: 'large',
  })
  assertTableParity(bomExpected, bomLarge)
  assert.equal(bomLarge.columns[0].utf8.encoding, 'large_utf8')
  assert.equal(bomLarge.columns[0].utf8.bomCompacted, true)
  assert.equal(bomLarge.columns[0].utf8.copied, true)
  assert.deepEqual(ipcRowsOf(bomLarge.table), rowsOf(bomExpected.table))
})

test('B2 rawFrameCopy + Skip：模型持有复制 frame，原 frame 改写后 Arrow/IPC 仍 parity', () => {
  const columns = [
    { name: 'u', type: 'utf8', values: ['a', null, '中文😀', '', 'x'.repeat(64)] },
  ]
  const { frame, schema } = makeFixture(columns)
  const descriptor = { columns: schema }
  const materialized = mod.decodeXrb1Frame(frame, { descriptor })
  const raw = mod.decodeXrb1Frame(frame, {
    descriptor,
    rawUtf8: true,
    rawFrameCopy: true,
    utf8Materialization: 'skip',
  })
  const expected = mod.columnarBatchToArrowTable(materialized, { columns: schema })
  frame.fill(0)
  const actual = mod.columnarBatchToArrowTable(raw, { columns: schema })
  assertTableParity(expected, actual)
  assert.deepEqual(ipcRowsOf(actual.table), rowsOf(expected.table))
  assert.equal(actual.columns[0].utf8.direct, true)
  assert.equal(actual.columns[0].utf8.dataShared, true)
  for (const view of new Set(raw.rawUtf8.values())) view.lease.release()
})

test('B2 Lease 生命周期：创建 Vector 时须 active；release 后已有 Table 仍可 IPC，新 Vector 被拒', () => {
  const columns = [
    { name: 'u', type: 'utf8', values: ['a', null, '', '中文😀', 'x'] },
    { name: 'v', type: 'utf8', values: ['v0', 'v1', 'v2', 'v3', 'v4'] },
  ]
  const { frame, schema } = makeFixture(columns)
  const { materialized, raw } = decodePair(frame, schema)
  const expected = mod.columnarBatchToArrowTable(materialized, { columns: schema })
  const built = mod.columnarBatchToArrowTable(raw, { columns: schema })
  assertTableParity(expected, built)
  assert.equal(raw.rawFrameOwner.activeLeaseCount, 1)
  // 同一 frame 的 Utf8 列共享 lease；release 一次即可。
  for (const view of raw.rawUtf8.values()) view.lease.release()
  assert.equal(raw.rawFrameOwner.activeLeaseCount, 0)
  // 已有 Vector/Table 仍可读、可完成 IPC（Vector 自己持有底层 buffer 引用）。
  assert.deepEqual(rowsOf(built.table), rowsOf(expected.table))
  assert.deepEqual(ipcRowsOf(built.table), rowsOf(expected.table))
  // 释放后禁止创建新的 Arrow Vector/Table。
  assert.throws(
    () => mod.columnarBatchToArrowTable(raw, { columns: schema }),
    (error) => error.code === 'xrb1-arrow.lease-released',
  )
  assert.throws(
    () => mod.columnarBatchToArrowIPC(raw, { columns: schema }),
    (error) => error.code === 'xrb1-arrow.lease-released',
  )
  // 旧 Table 仍能再次 IPC。
  assert.deepEqual(ipcRowsOf(built.table), rowsOf(expected.table))
})
