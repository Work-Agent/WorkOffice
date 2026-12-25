// aggregate 扩展：日期 bucket / having / pivot（真实 dist/engine.js + DuckDB）
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const mod = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const { workstudio } = mod
const readCmd = workstudio.commands['xlsx.read']
const createCmd = workstudio.commands['xlsx.create']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-agg-extras-'))
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
  events: { emit: () => undefined },
})
after(async () => {
  await mod.__xlsxTest?.resetAnalysis?.().catch(() => undefined)
  workstudio.lifecycle.deactivate?.()
  await new Promise((resolve) => setTimeout(resolve, 20))
  await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const ctxFor = (path) => ({
  fs: {
    read: async () => new Uint8Array(await readFile(path)),
    write: async (target, bytes) => writeFile(new URL(target), bytes),
  },
  changed: () => undefined,
})

async function makeWorkbook(name, sheet, rows) {
  const path = join(tempDir, name)
  const ref = pathToFileURL(path).href
  await createCmd.run({ ref, sheets: [{ name: sheet, rows }] }, ctxFor(path))
  return ref
}

test('aggregate bucket：按日期月份分桶 + 别名 + orderBy', async () => {
  const ref = await makeWorkbook('dates.xlsx', 'S', [
    ['日期', '地区', '金额(元)'],
    [45000, '华东', 100],
    [45030, '华北', 200],
    [45060, '华东', 300],
    [45100, '华北', 400],
  ])
  const result = await readCmd.run(
    {
      ref,
      what: 'aggregate',
      sheet: 'S',
      spec: {
        groupBy: [{ col: 'c0', bucket: 'month', as: 'month' }],
        measures: [{ col: 'c2', agg: 'sum', as: 'total' }],
        orderBy: [{ col: 'month', dir: 'asc' }],
      },
    },
    {},
  )
  assert.equal(result.data.what, 'aggregate')
  assert.equal(result.data.rows.length, 4)
  assert.deepEqual(
    result.data.rows.map((row) => [row.month, Number(row.total)]),
    [
      ['2023-03', 100],
      ['2023-04', 200],
      ['2023-05', 300],
      ['2023-06', 400],
    ],
  )
  assert.ok(result.data.sql.includes('strftime('))
  assert.ok(result.data.sql.includes("'%Y-%m'"))

  const yearly = await readCmd.run(
    {
      ref,
      what: 'aggregate',
      sheet: 'S',
      spec: {
        groupBy: [{ col: 'c0', bucket: 'year', as: 'year' }],
        measures: [{ col: 'c2', agg: 'sum', as: 'total' }],
      },
    },
    {},
  )
  assert.deepEqual(yearly.data.rows.map((row) => [row.year, Number(row.total)]), [['2023', 1000]])

  await assert.rejects(
    () =>
      readCmd.run(
        {
          ref,
          what: 'aggregate',
          sheet: 'S',
          spec: {
            groupBy: [{ col: 'c0', bucket: 'decade' }],
            measures: [{ col: 'c2', agg: 'sum' }],
          },
        },
        {},
      ),
    /bucket 不支持/,
  )
})

test('aggregate having：度量 alias / 维度 / between 与 where 组合', async () => {
  const ref = await makeWorkbook('having.xlsx', 'S', [
    ['地区', '品类', '金额(元)'],
    ['华东', 'A', 100],
    ['华东', 'B', 50],
    ['华北', 'A', 200],
    ['华北', 'B', 150],
    ['华东', 'A', 30],
  ])
  const byTotal = await readCmd.run(
    {
      ref,
      what: 'aggregate',
      sheet: 'S',
      spec: {
        groupBy: [{ col: 'c0', as: 'region' }],
        measures: [{ col: 'c2', agg: 'sum', as: 'total' }],
        having: [{ col: 'total', op: 'gt', value: 300 }],
        orderBy: [{ col: 'total', dir: 'desc' }],
      },
    },
    {},
  )
  assert.deepEqual(
    byTotal.data.rows.map((row) => [row.region, Number(row.total)]),
    [['华北', 350]],
  )
  assert.ok(byTotal.data.sql.includes('HAVING SUM(t0."c2") > 300'))

  const byDimension = await readCmd.run(
    {
      ref,
      what: 'aggregate',
      sheet: 'S',
      spec: {
        groupBy: [{ col: 'c0', as: 'region' }],
        measures: [{ col: 'c2', agg: 'sum', as: 'total' }],
        having: [{ col: 'region', op: 'eq', value: '华东' }],
      },
    },
    {},
  )
  assert.deepEqual(byDimension.data.rows.map((row) => [row.region, Number(row.total)]), [
    ['华东', 180],
  ])

  const withWhereBetween = await readCmd.run(
    {
      ref,
      what: 'aggregate',
      sheet: 'S',
      spec: {
        where: [{ col: 'c0', op: 'eq', value: '华东' }],
        groupBy: [{ col: 'c1', as: 'category' }],
        measures: [{ col: 'c2', agg: 'sum', as: 'total' }],
        having: [{ col: 'total', op: 'between', value: [100, 200] }],
      },
    },
    {},
  )
  assert.deepEqual(
    withWhereBetween.data.rows
      .map((row) => [row.category, Number(row.total)])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    [['A', 130]],
  )
})

test('aggregate pivot：单列/多列展开、生成列、截断 warning 与缓存', async () => {
  const ref = await makeWorkbook('pivot.xlsx', 'S', [
    ['地区', '品类', '金额(元)'],
    ['华东', 'A', 100],
    ['华东', 'B', 50],
    ['华北', 'A', 200],
    ['华北', 'B', 150],
    ['华东', 'A', 30],
  ])
  const spec = {
    measures: [{ col: 'c2', agg: 'sum', as: 'sales' }],
    pivot: { rows: ['c0'], cols: ['c1'], measure: 'sales' },
    orderBy: [{ col: 'c0', dir: 'asc' }],
  }
  const result = await readCmd.run(
    { ref, what: 'aggregate', sheet: 'S', spec },
    {},
  )
  assert.equal(result.data.what, 'aggregate')
  assert.deepEqual(result.data.pivot.generatedColumns, ['sales_A', 'sales_B'])
  assert.equal(result.data.pivot.truncatedColumns, false)
  const rows = Object.fromEntries(
    result.data.rows.map((row) => [
      row.c0,
      [Number(row.sales_A), Number(row.sales_B)],
    ]),
  )
  assert.deepEqual(rows['华东'], [130, 50])
  assert.deepEqual(rows['华北'], [200, 150])
  assert.match(result.data.sql, /CASE WHEN t0\."c1" = 'A' THEN t0\."c2" END/)

  const cached = await readCmd.run({ ref, what: 'aggregate', sheet: 'S', spec }, {})
  assert.equal(cached.data.cached, true)
  assert.deepEqual(cached.data.pivot.generatedColumns, ['sales_A', 'sales_B'])

  const truncated = await readCmd.run(
    {
      ref,
      what: 'aggregate',
      sheet: 'S',
      spec: {
        measures: [{ col: 'c2', agg: 'sum', as: 'sales' }],
        pivot: { rows: ['c0'], cols: ['c1'], measure: 'sales', maxColumns: 1 },
      },
    },
    {},
  )
  assert.equal(truncated.data.pivot.truncatedColumns, true)
  assert.deepEqual(truncated.data.pivot.generatedColumns, ['sales_A'])
  assert.ok(truncated.data.warnings.some((warning) => warning.startsWith('aggregate.pivot-columns-truncated')))

  await assert.rejects(
    () =>
      readCmd.run(
        {
          ref,
          what: 'aggregate',
          sheet: 'S',
          spec: {
            measures: [{ col: 'c2', agg: 'sum', as: 'sales' }],
            pivot: { rows: ['c0'], cols: ['c1'], measure: 'missing' },
          },
        },
        {},
      ),
    /pivot\.measure/,
  )
})

test('schema P0：regions/planVersion/1-based 行号 + unitUnknown 拒绝与 overrides 确认', async () => {
  const ref = await makeWorkbook('unit-unknown.xlsx', 'S', [
    ['日期', '地区', '金额'],
    [45000, '华东', 100],
    [45030, '华北', 200],
    [45060, '华东', 300],
  ])
  const schema = await readCmd.run({ ref, what: 'schema', sheet: 'S' }, {})
  assert.equal(schema.data.schemaVersion, 1)
  assert.equal(schema.data.primaryRegionId, 'S!A1:C4')
  const region = schema.data.regions[0]
  assert.equal(region.id, 'S!A1:C4')
  assert.equal(region.kind, 'flat')
  assert.deepEqual(region.headerRows, [1])
  assert.equal(region.headerRange, 'A1:C1')
  assert.equal(region.dataRange, 'A2:C4')
  assert.equal(region.dataRowCount, 3)
  assert.equal(region.dataColumnCount, 3)
  const amountCol = region.columns.find((column) => column.index === 2)
  assert.equal(amountCol.header, '金额')
  assert.equal(amountCol.role, 'measure')
  assert.equal(amountCol.type, 'number')
  assert.equal(amountCol.aggregatable, false)
  assert.equal(amountCol.unitUnknown, true)
  assert.ok(schema.data.warnings.includes('structure.unit-unknown:c2'))
  assert.ok(
    schema.data.confirmations.some((item) => item.id === 'unit:c2' && item.blocking === false),
  )

  await assert.rejects(
    () =>
      readCmd.run(
        {
          ref,
          what: 'aggregate',
          sheet: 'S',
          spec: { measures: [{ col: 'c2', agg: 'sum', as: 'total' }] },
        },
        {},
      ),
    /unit-unknown|口径|单位/,
  )

  const confirmed = await readCmd.run(
    {
      ref,
      what: 'aggregate',
      sheet: 'S',
      spec: {
        overrides: { columns: { C: { unit: '元' } } },
        measures: [{ col: 'c2', agg: 'sum', as: 'total' }],
      },
    },
    {},
  )
  assert.equal(Number(confirmed.data.rows[0].total), 600)
})

