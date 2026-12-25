// XRB1 ColumnarBatch → Arrow 适配层测试（纯 TS，不启动 WASM/DuckDB）
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import * as enc from './helpers/xrb1-encoder.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { build } = await import('esbuild')
const built = await build({
  entryPoints: [
    join(root, 'src/engine/analysis/xrb1.ts'),
    join(root, 'src/engine/analysis/xrb1-arrow.ts'),
  ],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  outdir: 'out',
  logLevel: 'silent',
})
// esbuild outdir 会产出两个文件；这里打成一个临时入口更简单
const entry = `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};\nexport * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1-arrow.ts').replace(/\\/g, '/'))};\n`
const built2 = await build({
  stdin: { contents: entry, resolveDir: root, loader: 'ts' },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  logLevel: 'silent',
})
const mod = await import(
  `data:text/javascript;base64,${Buffer.from(built2.outputFiles?.[0]?.text ?? '').toString('base64')}`
)
void built

test('ColumnarBatch → Arrow：Float64/Int64/Bool/Utf8/Null/Mixed + 空串/空值', () => {
  const columns = [
    { name: 'mixed', type: 'mixed', sourceColumn: 0, kinds: [0, 1, 2, 3, 4, 5, 4], values: [null, 0.1, 9007199254740993n, true, '中文', null, ''] },
    { name: 'f', type: 'float64', sourceColumn: 1, values: [0.1, null, 1e20, -3.5, 0, 1, 2] },
    { name: 'i', type: 'int64', sourceColumn: 2, values: [1n, null, -9223372036854775808n, 9007199254740993n, 0n, 1n, 2n] },
    { name: 'b', type: 'bool', sourceColumn: 3, values: [true, false, null, true, false, true, false] },
    { name: 'u', type: 'utf8', sourceColumn: 4, values: ['中文', '', null, 'emoji😀', 'a', 'b', 'c'] },
    { name: 'n', type: 'null', sourceColumn: 5, values: [null, null, null, null, null, null, null] },
  ]
  const frame = enc.encodeXrb1Frame({
    last: true,
    columns,
    sideRecords: [{ kind: 'error', flags: 1, columnOrdinal: 0, rowOffset: 5, aux: '#DIV/0!' }],
  })
  const batch = mod.decodeXrb1Frame(frame)
  const builtArrows = mod.columnarBatchToArrowTable(batch, {
    columns: columns.map((c, ordinal) => ({ ordinal, sourceColumn: c.sourceColumn, name: c.name, type: c.type })),
  })
  assert.equal(builtArrows.rowCount, 7)
  assert.deepEqual(
    builtArrows.columns.map((c) => [c.name, c.type]),
    [
      ['mixed', 'mixed'],
      ['f', 'float64'],
      ['i', 'int64'],
      ['b', 'bool'],
      ['u', 'utf8'],
      ['n', 'null'],
    ].map(([name, type]) => [name, type === 'mixed' ? 'utf8' : type]),
  )
  const rows = builtArrows.table.toArray().map((row) => row.toJSON())
  assert.equal(rows[1].mixed, '0.1')
  assert.equal(rows[2].mixed, '9007199254740993')
  assert.equal(rows[3].mixed, 'true')
  assert.equal(rows[4].mixed, '中文')
  assert.equal(rows[5].mixed, null)
  assert.equal(rows[6].mixed, '')
  assert.equal(rows[0].f, 0.1)
  assert.equal(rows[1].f, null)
  assert.equal(rows[2].i, -9223372036854775808n)
  assert.equal(rows[3].i, 9007199254740993n)
  assert.equal(rows[0].b, true)
  assert.equal(rows[2].b, null)
  assert.equal(rows[1].u, '')
  assert.equal(rows[2].u, null)
  assert.equal(rows[0].n, null)
})

test('Mixed auto 推断纯型列；状态帧拒绝', () => {
  const columns = [
    { name: 'mnum', type: 'mixed', kinds: [1, 0, 1], values: [1.5, null, 2.5] },
    { name: 'mint', type: 'mixed', kinds: [2, 0, 2], values: [1n, null, 9007199254740993n] },
    { name: 'mbool', type: 'mixed', kinds: [3, 0, 3], values: [true, null, false] },
    { name: 'mstr', type: 'mixed', kinds: [4, 0, 4], values: ['a', null, ''] },
    { name: 'mnull', type: 'mixed', kinds: [0, 0, 0], values: [null, null, null] },
  ]
  const frame = enc.encodeXrb1Frame({
    last: true,
    columns,
    sideRecords: [{ kind: 'error', flags: 1, columnOrdinal: 0, rowOffset: 5, aux: '#DIV/0!' }],
  })
  const frame2 = enc.encodeXrb1Frame({ last: true, columns })
  const batch = mod.decodeXrb1Frame(frame2, {
    descriptor: {
      columns: columns.map((c, ordinal) => ({ ordinal, sourceColumn: ordinal, name: c.name, type: c.type })),
    },
  })
  const builtArrows = mod.columnarBatchToArrowTable(batch, {
    columns: columns.map((c, ordinal) => ({ ordinal, sourceColumn: ordinal, name: c.name, type: c.type })),
  })
  assert.deepEqual(
    builtArrows.columns.map((c) => [c.name, c.type]),
    [
      ['mnum', 'float64'],
      ['mint', 'int64'],
      ['mbool', 'bool'],
      ['mstr', 'utf8'],
      ['mnull', 'null'],
    ],
  )
  const rows = builtArrows.table.toArray().map((row) => row.toJSON())
  assert.equal(rows[2].mint, 9007199254740993n)

  const errorFrame = enc.encodeXrb1Frame({ status: 'error', error: { code: 'export.x', message: 'x' } })
  const errorBatch = mod.decodeXrb1Frame(errorFrame)
  assert.throws(
    () => mod.columnarBatchToArrowTable(errorBatch),
    (error) => error.code === 'xrb1-arrow.invalid-batch',
  )
})
