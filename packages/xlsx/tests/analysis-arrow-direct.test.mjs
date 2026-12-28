// A1: Float64 / Int64 / Null Arrow direct construction production tests.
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

function decode(columns, options = {}) {
  const frame = enc.encodeXrb1Frame({
    last: true,
    columns,
    ...(options.sideRecords ? { sideRecords: options.sideRecords } : {}),
  })
  return mod.decodeXrb1Frame(frame)
}

function schemaOf(columns) {
  return columns.map((column, ordinal) => ({
    ordinal,
    sourceColumn: column.sourceColumn ?? ordinal,
    name: column.name ?? `c${ordinal}`,
    type: column.type,
  }))
}

function tableRows(table) {
  return table.toArray().map((row) => row.toJSON())
}

test('A1 Float64 / Int64 / Null 直构：值、极值、null/validity、IPC roundtrip', () => {
  const fValues = [
    0,
    -0,
    0.1,
    -3.5,
    Number.MAX_VALUE,
    -Number.MAX_VALUE,
    Number.MIN_VALUE,
    null,
    1e20,
    -1e-20,
  ]
  const iValues = [
    0n,
    1n,
    -1n,
    null,
    9007199254740993n,
    -9223372036854775808n,
    9223372036854775807n,
    42n,
    null,
    -42n,
  ]
  const columns = [
    { name: 'f', type: 'float64', sourceColumn: 0, values: fValues },
    { name: 'i', type: 'int64', sourceColumn: 1, values: iValues },
    { name: 'n', type: 'null', sourceColumn: 2, values: new Array(10).fill(null) },
  ]
  const schema = schemaOf(columns)
  const batch = decode(columns)
  const builtArrow = mod.columnarBatchToArrowTable(batch, { columns: schema })
  assert.equal(builtArrow.rowCount, 10)
  assert.equal(builtArrow.table.numRows, 10)
  assert.deepEqual(
    builtArrow.columns.map((column) => [column.name, column.type]),
    [
      ['f', 'float64'],
      ['i', 'int64'],
      ['n', 'null'],
    ],
  )

  const fVector = builtArrow.table.getChildAt(0)
  const iVector = builtArrow.table.getChildAt(1)
  const nVector = builtArrow.table.getChildAt(2)
  assert.equal(nVector.type.toString(), 'Null')
  assert.equal(fVector.data[0].values, batch.columns[0].values, 'Float64 应直接使用 decoded TypedArray')
  assert.equal(iVector.data[0].values, batch.columns[1].values, 'Int64 应直接使用 BigInt64Array')
  assert.equal(fVector.data[0].nullBitmap.buffer, batch.columns[0].validity.buffer)
  assert.equal(iVector.data[0].nullBitmap.buffer, batch.columns[1].validity.buffer)
  assert.equal(nVector.data[0].nullBitmap, undefined)

  const rows = tableRows(builtArrow.table)
  for (let index = 0; index < fValues.length; index += 1) {
    if (fValues[index] === null) assert.equal(rows[index].f, null)
    else assert.ok(Object.is(rows[index].f, fValues[index]), `Float64 row ${index}`)
    if (iValues[index] === null) assert.equal(rows[index].i, null)
    else assert.equal(rows[index].i, iValues[index], `Int64 row ${index}`)
    assert.equal(rows[index].n, null)
  }
  // Int64 极值保持 BigInt，不被转成 Number
  assert.equal(rows[4].i, 9007199254740993n)
  assert.equal(rows[5].i, -9223372036854775808n)
  assert.equal(rows[6].i, 9223372036854775807n)

  const ipc = arrow.tableToIPC(builtArrow.table, 'stream')
  const roundtrip = arrow.tableFromIPC(ipc)
  const rtRows = tableRows(roundtrip)
  for (let index = 0; index < rows.length; index += 1) {
    assert.ok(Object.is(rtRows[index].f, rows[index].f), `IPC Float64 row ${index}`)
    assert.equal(rtRows[index].i, rows[index].i, `IPC Int64 row ${index}`)
    assert.equal(rtRows[index].n, null)
  }
})

test('A1 rowFilter：复制过滤后的值/validity，保持 null 语义', () => {
  const fValues = [1, null, 3, 4, null, 6]
  const iValues = [10n, 20n, null, 40n, 50n, 60n]
  const columns = [
    { name: 'f', type: 'float64', sourceColumn: 0, values: fValues },
    { name: 'i', type: 'int64', sourceColumn: 1, values: iValues },
    { name: 'n', type: 'null', sourceColumn: 2, values: new Array(6).fill(null) },
  ]
  const schema = schemaOf(columns)
  const batch = decode(columns)
  for (const rowFilter of [
    (row) => row !== 1 && row !== 4,
    (row) => row % 2 === 0,
    (row) => false,
  ]) {
    const builtArrow = mod.columnarBatchToArrowTable(batch, { columns: schema, rowFilter })
    const kept = []
    for (let row = 0; row < fValues.length; row += 1) if (rowFilter(row)) kept.push(row)
    assert.equal(builtArrow.rowCount, kept.length)
    assert.equal(builtArrow.table.numRows, kept.length)
    const rows = tableRows(builtArrow.table)
    for (let index = 0; index < kept.length; index += 1) {
      const sourceRow = kept[index]
      if (fValues[sourceRow] === null) assert.equal(rows[index].f, null)
      else assert.equal(rows[index].f, fValues[sourceRow])
      if (iValues[sourceRow] === null) assert.equal(rows[index].i, null)
      else assert.equal(rows[index].i, iValues[sourceRow])
      assert.equal(rows[index].n, null)
    }
    if (kept.length > 0) {
      const fVector = builtArrow.table.getChildAt(0)
      const iVector = builtArrow.table.getChildAt(1)
      assert.notEqual(fVector.data[0].values.buffer, batch.columns[0].values.buffer)
      assert.notEqual(iVector.data[0].values.buffer, batch.columns[1].values.buffer)
    }
    const roundtrip = arrow.tableFromIPC(arrow.tableToIPC(builtArrow.table, 'stream'))
    assert.equal(roundtrip.numRows, kept.length)
  }
})

test('A1 selected columns / duplicate column names / 多批次 / 空 Relation', () => {
  const columns = [
    { name: 'dup', type: 'float64', sourceColumn: 0, values: [1, null, 3] },
    { name: 'dup', type: 'int64', sourceColumn: 1, values: [10n, 20n, null] },
    { name: 'n', type: 'null', sourceColumn: 2, values: [null, null, null] },
  ]
  const schema = schemaOf(columns)
  const batch = decode(columns)
  const builtArrow = mod.columnarBatchToArrowTable(batch, { columns: schema })
  assert.deepEqual(
    builtArrow.columns.map((column) => column.name),
    ['dup', 'dup_1', 'n'],
  )
  assert.equal(builtArrow.table.numCols, 3)

  const selected = mod.columnarBatchToArrowTable(batch, {
    columns: schema,
    select: [
      { ordinal: 2, name: 'null_col' },
      { ordinal: 1, name: 'int_col' },
    ],
  })
  assert.equal(selected.table.numCols, 2)
  assert.deepEqual(selected.columns.map((column) => [column.name, column.type]), [
    ['null_col', 'null'],
    ['int_col', 'int64'],
  ])
  assert.deepEqual(
    tableRows(selected.table).map((row) => row.int_col),
    [10n, 20n, null],
  )

  // 多批次：两个 batch 各自建 Table，再合并为多 RecordBatch Table 并 IPC roundtrip。
  const columns2 = [
    { name: 'dup', type: 'float64', sourceColumn: 0, values: [4, 5] },
    { name: 'dup', type: 'int64', sourceColumn: 1, values: [40n, 50n] },
    { name: 'n', type: 'null', sourceColumn: 2, values: [null, null] },
  ]
  const batch2 = decode(columns2)
  const t1 = mod.columnarBatchToArrowTable(batch, { columns: schema }).table
  const t2 = mod.columnarBatchToArrowTable(batch2, { columns: schema }).table
  const multi = new arrow.Table(t1.schema, [...t1.batches, ...t2.batches])
  const roundtrip = arrow.tableFromIPC(arrow.tableToIPC(multi, 'stream'))
  assert.equal(roundtrip.numRows, 5)
  assert.equal(tableRows(roundtrip)[4].dup_1, 50n)

  // 空 batch（0 行，保留列 schema）
  const emptyColumns = [
    { name: 'f', type: 'float64', sourceColumn: 0, values: [] },
    { name: 'i', type: 'int64', sourceColumn: 1, values: [] },
    { name: 'n', type: 'null', sourceColumn: 2, values: [] },
  ]
  const emptySchema = schemaOf(emptyColumns)
  const emptyBatch = decode(emptyColumns)
  const emptyBuilt = mod.columnarBatchToArrowTable(emptyBatch, { columns: emptySchema })
  assert.equal(emptyBuilt.rowCount, 0)
  assert.equal(emptyBuilt.table.numRows, 0)
  assert.equal(emptyBuilt.table.numCols, 3)
  const emptyRoundtrip = arrow.tableFromIPC(arrow.tableToIPC(emptyBuilt.table, 'stream'))
  assert.equal(emptyRoundtrip.numRows, 0)
  assert.equal(emptyRoundtrip.numCols, 3)
})

test('B2 未物化 Utf8 列走 raw-aware Arrow 直构；release 后禁止新 Vector', () => {
  const frame = enc.encodeXrb1Frame({
    last: true,
    columns: [{ name: 'u', type: 'utf8', values: ['a', null, '中文😀'] }],
  })
  const batch = mod.decodeXrb1Frame(frame, {
    rawUtf8: true,
    utf8Materialization: 'skip',
  })
  const built = mod.columnarBatchToArrowTable(batch)
  assert.equal(built.columns[0].utf8.direct, true)
  assert.deepEqual(
    built.table.toArray().map((row) => row.toJSON().c0),
    ['a', null, '中文😀'],
  )
  for (const lease of new Set([...batch.rawUtf8.values()].map((view) => view.lease))) lease.release()
  assert.throws(
    () => mod.columnarBatchToArrowTable(batch),
    (error) => error.code === 'xrb1-arrow.lease-released',
  )
})
