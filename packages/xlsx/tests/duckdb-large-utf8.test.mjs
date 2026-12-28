// B4: DuckDB-Wasm LargeUtf8 import/query parity (via production Arrow adapter).
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import * as enc from './helpers/xrb1-encoder.mjs'

const root = join(fileURLToPath(new URL('..', import.meta.url)))
await mkdir(join(root, '.tmp'), { recursive: true })
const workDir = await mkdtemp(join(root, '.tmp', 'duckdb-large-utf8-'))
after(async () => {
  await rm(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const entry = [
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1-arrow.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/duckdb.ts').replace(/\\/g, '/'))};`,
].join('\n')
const { build } = await import('esbuild')
const bundlePath = join(workDir, 'bundle.mjs')
await build({
  stdin: { contents: entry, resolveDir: root, loader: 'ts' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile: bundlePath,
  external: ['node:*'],
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  logLevel: 'silent',
})
const mod = await import(pathToFileURL(bundlePath).href)
const arrow = mod.arrow

test('B4 DuckDB-Wasm LargeUtf8：导入列类型 VARCHAR，null/空串/Unicode/BOM 语义与 Utf8 一致', async () => {
  const columns = [
    {
      name: 's',
      type: 'utf8',
      sourceColumn: 0,
      values: ['alpha', null, '', '中文😀', '\uFEFFbom', 'x'.repeat(300), 'é'],
    },
    { name: 'n', type: 'float64', sourceColumn: 1, values: [1, null, 3, 4, 5, 6, 7] },
  ]
  const schema = [
    { ordinal: 0, sourceColumn: 0, name: 's', type: 'utf8' },
    { ordinal: 1, sourceColumn: 1, name: 'n', type: 'float64' },
  ]
  const frame = enc.encodeXrb1Frame({ last: true, columns })
  const descriptor = { columns: schema }
  const defaultBatch = mod.decodeXrb1Frame(frame, {
    descriptor,
    rangeStartRow: 0,
    maxBytes: frame.byteLength,
  })
  const rawBatch = mod.decodeXrb1Frame(frame, {
    descriptor,
    rangeStartRow: 0,
    maxBytes: frame.byteLength,
    rawUtf8: true,
    utf8Materialization: 'skip',
  })
  const normalBuilt = mod.columnarBatchToArrowTable(defaultBatch, { columns: schema })
  const largeBuilt = mod.columnarBatchToArrowTable(rawBatch, {
    columns: schema,
    utf8Type: 'large',
  })
  assert.equal(largeBuilt.table.schema.fields[0].type.typeId, arrow.Type.LargeUtf8)
  const normalIpc = arrow.tableToIPC(normalBuilt.table, 'stream')
  const largeIpc = arrow.tableToIPC(largeBuilt.table, 'stream')
  const engine = await mod.DuckDbEngine.create({ timeoutMs: 30_000 })
  try {
    await engine.insertArrowIPC('normal_utf8', normalIpc, { create: true })
    await engine.insertArrowIPC('large_utf8', largeIpc, { create: true })
    const query = async (table) =>
      (
        await engine.query(`SELECT s, n FROM "${table}" ORDER BY n NULLS LAST, s NULLS LAST`)
      ).rows.map((row) => [row.s, row.n === null ? null : Number(row.n)])
    const normalRows = await query('normal_utf8')
    const largeRows = await query('large_utf8')
    assert.deepEqual(largeRows, normalRows)
    assert.deepEqual(
      largeRows.map((row) => row[0]),
      ['alpha', '', '中文😀', 'bom', 'x'.repeat(300), 'é', null],
    )
    const desc = (await engine.query('DESCRIBE "large_utf8"')).rows.map((row) => [
      String(row.column_name),
      String(row.column_type),
    ])
    assert.deepEqual(desc, [
      ['s', 'VARCHAR'],
      ['n', 'DOUBLE'],
    ])
    const nullCount = (
      await engine.query('SELECT COUNT(*) AS n FROM "large_utf8" WHERE s IS NULL')
    ).rows[0]
    const emptyCount = (
      await engine.query("SELECT COUNT(*) AS n FROM \"large_utf8\" WHERE s = ''")
    ).rows[0]
    assert.equal(Number(nullCount.n), 1)
    assert.equal(Number(emptyCount.n), 1)
  } finally {
    await engine.close()
  }
})
