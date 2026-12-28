#!/usr/bin/env node
// B4 verification: DuckDB-Wasm LargeUtf8 import semantics via production Arrow adapter.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { RESULTS_DIR, round } from '../downstream/common.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')
const workDir = await mkdtemp(join(root, '.tmp', 'duckdb-large-utf8-'))
const helper = await import(pathToFileURL(join(root, 'tests/helpers/xrb1-encoder.mjs')).href)

const entry = [
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1-arrow.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/duckdb.ts').replace(/\\/g, '/'))};`,
].join('\n')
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

function makeFixture() {
  const columns = [
    {
      name: 's',
      type: 'utf8',
      sourceColumn: 0,
      values: ['alpha', null, '', '中文😀', '\uFEFFbom', 'x'.repeat(500), 'é'],
    },
    { name: 'n', type: 'float64', sourceColumn: 1, values: [1, null, 3, 4, 5, 6, 7] },
  ]
  const schema = [
    { ordinal: 0, sourceColumn: 0, name: 's', type: 'utf8' },
    { ordinal: 1, sourceColumn: 1, name: 'n', type: 'float64' },
  ]
  const frame = helper.encodeXrb1Frame({ last: true, columns })
  const descriptor = {
    sheetId: 's',
    sheetName: 'S',
    range: { startRow: 0, endRow: 6, startColumn: 0, endColumn: 1 },
    date1904: false,
    totalRows: 7,
    columns: schema,
  }
  return { frame, schema, descriptor }
}

async function rowsOf(engine, table) {
  const result = await engine.query(`SELECT s, n FROM "${table}" ORDER BY n NULLS LAST, s NULLS LAST`)
  return result.rows.map((row) => [row.s, row.n === null || row.n === undefined ? null : Number(row.n)])
}

async function main() {
  await mkdir(RESULTS_DIR, { recursive: true })
  const { frame, schema, descriptor } = makeFixture()
  const descriptorObj = { columns: schema }
  const defaultBatch = mod.decodeXrb1Frame(frame, {
    descriptor: descriptorObj,
    rangeStartRow: 0,
    maxBytes: frame.byteLength,
  })
  const rawBatch = mod.decodeXrb1Frame(frame, {
    descriptor: descriptorObj,
    rangeStartRow: 0,
    maxBytes: frame.byteLength,
    rawUtf8: true,
    utf8Materialization: 'skip',
  })
  const normalBuilt = mod.columnarBatchToArrowTable(defaultBatch, { columns: schema })
  const largeBuilt = mod.columnarBatchToArrowTable(rawBatch, { columns: schema, utf8Type: 'large' })
  const normalIpc = arrow.tableToIPC(normalBuilt.table, 'stream')
  const largeIpc = arrow.tableToIPC(largeBuilt.table, 'stream')
  const expected = defaultBatch.columns[0].values
  const engine = await mod.DuckDbEngine.create({ timeoutMs: 30_000 })
  const report = {
    protocol: 'xlsx-b4-duckdb-large-utf8-v1',
    generatedAt: new Date().toISOString(),
    environment: { node: process.version, platform: process.platform },
    arrowLargeFieldTypeId: largeBuilt.table.schema.fields[0].type.typeId,
    arrowLargeTypeName: String(largeBuilt.table.schema.fields[0].type),
    arrowLargeUtf8Info: largeBuilt.columns[0].utf8,
    ipcBytes: { normal: normalIpc.byteLength, large: largeIpc.byteLength },
    checks: {},
    allPassed: true,
  }
  const check = (name, passed, detail) => {
    report.checks[name] = { passed, detail }
    if (!passed) report.allPassed = false
  }
  try {
    const t0 = performance.now()
    await engine.insertArrowIPC('normal_utf8', normalIpc, { create: true })
    const normalInsertMs = round(performance.now() - t0)
    const t1 = performance.now()
    await engine.insertArrowIPC('large_utf8', largeIpc, { create: true })
    const largeInsertMs = round(performance.now() - t1)
    report.insertMs = { normalUtf8: normalInsertMs, largeUtf8: largeInsertMs }

    const normalDesc = (await engine.query('DESCRIBE "normal_utf8"')).rows.map((row) => ({
      name: String(row.column_name),
      type: String(row.column_type),
    }))
    const largeDesc = (await engine.query('DESCRIBE "large_utf8"')).rows.map((row) => ({
      name: String(row.column_name),
      type: String(row.column_type),
    }))
    report.describe = { normal: normalDesc, large: largeDesc }
    check('schemaTypesSupported', largeDesc.length === 2, { largeDesc })
    check(
      'sameColumnTypesAsUtf8',
      JSON.stringify(normalDesc) === JSON.stringify(largeDesc),
      { normalDesc, largeDesc },
    )
    const normalRows = await rowsOf(engine, 'normal_utf8')
    const largeRows = await rowsOf(engine, 'large_utf8')
    report.rows = { normal: normalRows, large: largeRows, expected }
    check('rowValuesParity', JSON.stringify(normalRows) === JSON.stringify(largeRows), {
      normalRows,
      largeRows,
    })
    const expectedSorted = [...expected]
      .map((value, index) => [value, index === 1 ? null : index])
      .sort((a, b) => {
        if (a[1] === null) return 1
        if (b[1] === null) return -1
        return a[1] - b[1]
      })
    check(
      'expectedDefaultDecodeParity',
      JSON.stringify(largeRows.map((row) => row[0])) ===
        JSON.stringify(expectedSorted.map((item) => item[0])),
      { expectedSorted },
    )
    const nullCount = (await engine.query('SELECT COUNT(*) AS n FROM "large_utf8" WHERE s IS NULL')).rows[0]
    const emptyCount = (await engine.query("SELECT COUNT(*) AS n FROM \"large_utf8\" WHERE s = ''")).rows[0]
    check('nullAndEmptyDistinct', Number(nullCount.n) === 1 && Number(emptyCount.n) === 1, {
      nullCount: Number(nullCount.n),
      emptyCount: Number(emptyCount.n),
    })
    const unicode = (
      await engine.query('SELECT COUNT(*) AS n FROM "large_utf8" WHERE s = \'中文😀\'')
    ).rows[0]
    check('unicodeQueryParity', Number(unicode.n) === 1, { unicodeCount: Number(unicode.n) })
    const sum = (await engine.query('SELECT SUM(n) AS s FROM "large_utf8"')).rows[0]
    check('numericSumParity', Number(sum.s) === 26, { sum: Number(sum.s), expected: 26 })
    report.duckdbEngineVersion = engine.version
    report.warnings = [...engine.warnings]
  } catch (error) {
    report.error = {
      name: error?.name,
      code: error?.code,
      message: error?.message ?? String(error),
    }
    report.allPassed = false
  } finally {
    await engine.close().catch(() => undefined)
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
  }
  const target = join(RESULTS_DIR, 'production-b4-duckdb-large-utf8.json')
  await writeFile(target, `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify(report, null, 2))
  if (!report.allPassed) process.exitCode = 1
}

await main()
