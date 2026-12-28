// A2: homogeneous Mixed Arrow direct construction tests.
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

function tableRows(table) {
  return table.toArray().map((row) => row.toJSON())
}

test('A2 纯 Float64/Int64/Null Mixed 直构：null/error side record、BigInt 精度、IPC parity', () => {
  const columns = [
    {
      name: 'mf',
      type: 'mixed',
      sourceColumn: 0,
      kinds: [0, 1, 1, 1, 5, 1],
      values: [null, 0.25, -1.5, 3, null, 4.5],
    },
    {
      name: 'mi',
      type: 'mixed',
      sourceColumn: 1,
      kinds: [0, 2, 2, 2, 5, 2],
      values: [null, 9007199254740993n, -9223372036854775808n, 9223372036854775807n, null, 42n],
    },
    {
      name: 'mn',
      type: 'mixed',
      sourceColumn: 2,
      kinds: [0, 5, 0, 5, 0, 0],
      values: [null, null, null, null, null, null],
    },
    {
      name: 'mb',
      type: 'mixed',
      sourceColumn: 3,
      kinds: [3, 3, 0, 3, 5, 3],
      values: [true, false, null, true, null, false],
    },
  ]
  const sideRecords = [
    { kind: 'error', flags: 1, columnOrdinal: 0, rowOffset: 4, aux: '#DIV/0!' },
    { kind: 'error', flags: 1, columnOrdinal: 1, rowOffset: 4, aux: '#VALUE!' },
    { kind: 'error', flags: 1, columnOrdinal: 2, rowOffset: 1, aux: '#N/A' },
    { kind: 'error', flags: 1, columnOrdinal: 2, rowOffset: 3, aux: '#N/A' },
    { kind: 'error', flags: 1, columnOrdinal: 3, rowOffset: 4, aux: '#REF!' },
  ]
  const frame = enc.encodeXrb1Frame({
    last: true,
    columns: columns.map((column) => ({
      sourceColumn: column.sourceColumn,
      name: column.name,
      type: column.type,
      kinds: column.kinds,
      values: column.values,
    })),
    sideRecords,
  })
  const schema = schemaOf(columns)
  const batch = mod.decodeXrb1Frame(frame, { descriptor: { columns: schema } })
  assert.equal(batch.sideRecords.length, 5, 'Decoder 不应丢失 error side record')
  const builtArrow = mod.columnarBatchToArrowTable(batch, { columns: schema })
  assert.deepEqual(
    builtArrow.columns.map((column) => [column.name, column.type]),
    [
      ['mf', 'float64'],
      ['mi', 'int64'],
      ['mn', 'null'],
      ['mb', 'bool'],
    ],
  )
  assert.equal(builtArrow.table.getChildAt(0).type.toString(), 'Float64')
  assert.equal(builtArrow.table.getChildAt(1).type.toString(), 'Int64')
  assert.equal(builtArrow.table.getChildAt(2).type.toString(), 'Null')
  assert.equal(builtArrow.table.getChildAt(3).type.toString(), 'Bool')
  // 纯型 Mixed 直构使用 TypedArray，而不是 JS Array 中间层。
  assert.ok(builtArrow.table.getChildAt(0).data[0].values instanceof Float64Array)
  assert.ok(builtArrow.table.getChildAt(1).data[0].values instanceof BigInt64Array)

  const rows = tableRows(builtArrow.table)
  assert.deepEqual(
    rows.map((row) => row.mf),
    [null, 0.25, -1.5, 3, null, 4.5],
  )
  assert.deepEqual(
    rows.map((row) => row.mi),
    [null, 9007199254740993n, -9223372036854775808n, 9223372036854775807n, null, 42n],
  )
  assert.deepEqual(
    rows.map((row) => row.mn),
    [null, null, null, null, null, null],
  )
  assert.deepEqual(
    rows.map((row) => row.mb),
    [true, false, null, true, null, false],
  )

  const roundtrip = arrow.tableFromIPC(arrow.tableToIPC(builtArrow.table, 'stream'))
  const rtRows = tableRows(roundtrip)
  assert.equal(rtRows[4].mf, null)
  assert.equal(rtRows[4].mi, null)
  assert.equal(rtRows[1].mi, 9007199254740993n)
  assert.equal(rtRows[2].mi, -9223372036854775808n)
  assert.equal(rtRows[3].mi, 9223372036854775807n)
  assert.deepEqual(
    rtRows.map((row) => row.mb),
    [true, false, null, true, null, false],
  )
})

test('A2 异质 Mixed 保持 fallback；Mixed 类型推断边界与 mixedMode=utf8 语义不变', () => {
  const columns = [
    {
      name: 'hetero',
      type: 'mixed',
      sourceColumn: 0,
      kinds: [0, 1, 2, 3, 4, 5, 4, 2, 1, 3],
      values: [null, 0.1, 9007199254740993n, true, '中文', null, '', -7n, -1.5, false],
    },
    {
      name: 'floatInt',
      type: 'mixed',
      sourceColumn: 1,
      kinds: [1, 2, 1, 2, 1, 2, 1, 2, 1, 2],
      values: [1.5, 2n, 3.5, 4n, 5.5, 6n, 7.5, 8n, 9.5, 10n],
    },
    {
      name: 'pureFloat',
      type: 'mixed',
      sourceColumn: 2,
      kinds: [0, 1, 1, 0, 1, 1, 0, 1, 1, 0],
      values: [null, 1.5, 2.5, null, 3.5, 4.5, null, 5.5, 6.5, null],
    },
    {
      name: 'pureInt',
      type: 'mixed',
      sourceColumn: 3,
      kinds: [0, 2, 2, 0, 2, 2, 0, 2, 2, 0],
      values: [null, 1n, 2n, null, 3n, 4n, null, 5n, 6n, null],
    },
  ]
  const frame = enc.encodeXrb1Frame({
    last: true,
    columns: columns.map((column) => ({
      sourceColumn: column.sourceColumn,
      name: column.name,
      type: column.type,
      kinds: column.kinds,
      values: column.values,
    })),
    sideRecords: [{ kind: 'error', flags: 1, columnOrdinal: 0, rowOffset: 5, aux: '#DIV/0!' }],
  })
  const schema = schemaOf(columns)
  const batch = mod.decodeXrb1Frame(frame, { descriptor: { columns: schema } })
  const builtArrow = mod.columnarBatchToArrowTable(batch, { columns: schema })
  assert.deepEqual(
    builtArrow.columns.map((column) => [column.name, column.type]),
    [
      ['hetero', 'utf8'],
      ['floatInt', 'utf8'],
      ['pureFloat', 'float64'],
      ['pureInt', 'int64'],
    ],
  )
  const rows = tableRows(builtArrow.table)
  assert.deepEqual(
    rows.map((row) => row.hetero),
    [null, '0.1', '9007199254740993', 'true', '中文', null, '', '-7', '-1.5', 'false'],
  )
  assert.deepEqual(
    rows.map((row) => row.floatInt),
    ['1.5', '2', '3.5', '4', '5.5', '6', '7.5', '8', '9.5', '10'],
  )
  assert.deepEqual(
    rows.map((row) => row.pureFloat),
    [null, 1.5, 2.5, null, 3.5, 4.5, null, 5.5, 6.5, null],
  )
  assert.deepEqual(
    rows.map((row) => row.pureInt),
    [null, 1n, 2n, null, 3n, 4n, null, 5n, 6n, null],
  )

  const forcedUtf8 = mod.columnarBatchToArrowTable(batch, {
    columns: schema,
    mixedMode: 'utf8',
  })
  assert.deepEqual(
    forcedUtf8.columns.map((column) => [column.name, column.type]),
    [
      ['hetero', 'utf8'],
      ['floatInt', 'utf8'],
      ['pureFloat', 'utf8'],
      ['pureInt', 'utf8'],
    ],
  )
  assert.deepEqual(
    tableRows(forcedUtf8.table).map((row) => row.pureFloat),
    [null, '1.5', '2.5', null, '3.5', '4.5', null, '5.5', '6.5', null],
  )
  assert.deepEqual(
    tableRows(forcedUtf8.table).map((row) => row.pureInt),
    [null, '1', '2', null, '3', '4', null, '5', '6', null],
  )
})

test('A2 纯型 Mixed rowFilter / selected columns / duplicate name / IPC parity', () => {
  const columns = [
    {
      name: 'm',
      type: 'mixed',
      sourceColumn: 0,
      kinds: [1, 0, 1, 5, 1, 1],
      values: [1.5, null, 2.5, null, 3.5, 4.5],
    },
    {
      name: 'm',
      type: 'mixed',
      sourceColumn: 1,
      kinds: [2, 2, 0, 2, 2, 2],
      values: [10n, 20n, null, 30n, 40n, 50n],
    },
  ]
  const frame = enc.encodeXrb1Frame({
    last: true,
    columns: [
      {
        sourceColumn: 0,
        name: 'm',
        type: 'mixed',
        kinds: columns[0].kinds,
        values: columns[0].values,
      },
      {
        sourceColumn: 1,
        name: 'm',
        type: 'mixed',
        kinds: columns[1].kinds,
        values: columns[1].values,
      },
    ],
    sideRecords: [{ kind: 'error', flags: 1, columnOrdinal: 0, rowOffset: 3, aux: '#N/A' }],
  })
  const schema = schemaOf(columns)
  const batch = mod.decodeXrb1Frame(frame, { descriptor: { columns: schema } })
  const all = mod.columnarBatchToArrowTable(batch, { columns: schema })
  assert.deepEqual(all.columns.map((column) => column.name), ['m', 'm_1'])
  assert.equal(all.table.numRows, 6)

  const filtered = mod.columnarBatchToArrowTable(batch, {
    columns: schema,
    rowFilter: (row) => row !== 1 && row !== 3,
  })
  assert.equal(filtered.table.numRows, 4)
  assert.deepEqual(
    tableRows(filtered.table).map((row) => row.m),
    [1.5, 2.5, 3.5, 4.5],
  )
  assert.deepEqual(
    tableRows(filtered.table).map((row) => row.m_1),
    [10n, null, 40n, 50n],
  )
  const selected = mod.columnarBatchToArrowTable(batch, {
    columns: schema,
    select: [{ ordinal: 1, name: 'ints' }],
  })
  assert.deepEqual(
    tableRows(selected.table).map((row) => row.ints),
    [10n, 20n, null, 30n, 40n, 50n],
  )
  const roundtrip = arrow.tableFromIPC(arrow.tableToIPC(filtered.table, 'stream'))
  assert.deepEqual(
    tableRows(roundtrip).map((row) => row.m),
    [1.5, 2.5, 3.5, 4.5],
  )
})
