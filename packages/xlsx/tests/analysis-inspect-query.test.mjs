// inspect → 只读 SQL query → 按需 diagnose：三层分析链路与查询级质量。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const mod = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const { workstudio } = mod
const inspectCmd = workstudio.commands['xlsx.inspect']
const queryCmd = workstudio.commands['xlsx.query']
const diagnoseCmd = workstudio.commands['xlsx.diagnose']
const createCmd = workstudio.commands['xlsx.create']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-inspect-query-'))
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

async function makeSalesWorkbook(name) {
  const path = join(tempDir, name)
  const ref = pathToFileURL(path).href
  const rows = [['地区', '金额(元)', '面积(㎡)']]
  for (let i = 0; i < 120; i += 1) {
    rows.push([
      i % 2 === 0 ? '华东' : '华北',
      i === 115 ? '异常文本' : 1000 + i,
      i === 110 ? 'bad-area' : 100 + i,
    ])
  }
  await createCmd.run(
    {
      ref,
      sheets: [
        { name: 'Sales', rows },
        {
          name: 'Regions',
          rows: [
            ['区域', '负责人', '门店数'],
            ['华东', '张三', 10],
            ['华北', '李四', 20],
          ],
        },
      ],
    },
    ctxFor(path),
  )
  return { path, ref }
}

test('xlsx.inspect：一次返回全部 Sheet/relation/列语义/预览质量，不触发整表 profile', async () => {
  const { ref } = await makeSalesWorkbook('inspect.xlsx')
  const result = await inspectCmd.run({ ref }, {})
  assert.equal(result.data.sheets.length, 2)
  const sales = result.data.sheets.find((sheet) => sheet.name === 'Sales')
  const regions = result.data.sheets.find((sheet) => sheet.name === 'Regions')
  assert.ok(sales && regions)
  assert.equal(sales.relation, 'Sales')
  assert.equal(sales.range, 'A1:C121')
  assert.deepEqual(sales.headerRows, [1])
  assert.equal(sales.dataRange, 'A2:C121')
  assert.equal(sales.rowCount, 120)
  assert.deepEqual(
    sales.columns.map((column) => [column.id, column.name, column.relationType, column.role]),
    [
      ['c0', '地区', 'string', 'dimension'],
      ['c1', '金额(元)', 'number', 'measure'],
      ['c2', '面积(㎡)', 'number', 'measure'],
    ],
  )
  assert.equal(sales.columns[1].unit, '元')
  assert.equal(sales.columns[1].aggregatable, true)
  // 异常行在预览窗口（100 行）之后：inspect 只给出预览统计并明确标注。
  assert.equal(sales.columns[1].typeMismatchCount, 0)
  assert.equal(sales.columns[1].countsPreviewOnly, true)
  assert.deepEqual(sales.preview, { rows: 100, complete: false, basis: 'preview' })
  assert.equal(regions.relation, 'Regions')
  assert.equal(regions.rowCount, 2)
  assert.equal(regions.preview.complete, true)
  assert.equal(result.data.relations.length, 2)
  assert.equal(result.data.coverage.structureComplete, true)
  assert.equal(result.data.coverage.previewComplete, false)
  assert.match(result.text, /sheet=Sales relation=Sales range=A1:C121 rows=120 cols=3/)
  assert.match(result.text, /c1\tB\t金额\(元\)\ttype=number role=measure/)
})

test('xlsx.query：只读 SQL + 查询级 quality（related/affected vs unrelated），complete 后无需 profile', async () => {
  const { ref } = await makeSalesWorkbook('query.xlsx')
  const sum = await queryCmd.run(
    {
      ref,
      sql: 'SELECT SUM("c1") AS total, COUNT(*) AS n FROM "Sales"',
    },
    {},
  )
  assert.equal(sum.data.success, true)
  assert.equal(sum.data.complete, true)
  assert.equal(sum.data.rows.length, 1)
  assert.equal(sum.data.rows[0].total, 126025)
  assert.equal(sum.data.rows[0].n, 120)
  assert.equal(sum.data.coverage.kind, 'exact')
  assert.equal(sum.data.coverage.complete, true)
  assert.equal(sum.data.execution.referencedColumns.Sales.includes('c1'), true)
  assert.equal(sum.data.execution.referencedRelations.includes('Sales'), true)
  // 当前 SQL 使用了 c1：c1 的质量告警属于 affected，c2 属于 unrelated。
  assert.ok(sum.data.quality.affectedWarnings.includes('relation.column-type-mismatch:c1:1'))
  assert.ok(sum.data.quality.affectedWarnings.includes('value.skipped-type-mismatch:c1:1'))
  assert.ok(sum.data.quality.unrelatedWarnings.includes('relation.column-type-mismatch:c2:1'))
  assert.equal(
    sum.data.quality.unrelatedWarnings.some((warning) => warning.includes(':c1:')),
    false,
  )
  assert.equal(sum.data.quality.skippedRows, 1)
  assert.equal(sum.data.quality.skippedCells, 1)
  assert.equal(sum.data.quality.coercedRows, 0)
  assert.equal(sum.data.quality.needsDiagnose, true)
  assert.deepEqual(sum.data.quality.affectedIssues, [
    {
      relation: 'Sales',
      column: 'c1',
      name: '金额(元)',
      typeMismatchCount: 1,
      errorCount: 0,
      skippedRows: 1,
    },
  ])
  // 顶层 warnings 只包含与当前 SQL 相关的告警，不把 c2 混进来。
  assert.equal(sum.data.warnings.some((warning) => warning.includes(':c2:')), false)

  // 第二次同 SQL 命中 L3 查询缓存。
  const cached = await queryCmd.run(
    {
      ref,
      sql: 'SELECT SUM("c1") AS total, COUNT(*) AS n FROM "Sales"',
    },
    {},
  )
  assert.equal(cached.data.cached, true)
  assert.equal(cached.data.rows[0].total, 126025)

  // COUNT(*) 不依赖任何数据列：c1/c2 的异常都只是 unrelated，无需诊断。
  const count = await queryCmd.run(
    { ref, sql: 'SELECT COUNT(*) AS n FROM "Sales"' },
    {},
  )
  assert.equal(count.data.rows[0].n, 120)
  assert.equal(count.data.complete, true)
  assert.deepEqual(count.data.quality.affectedWarnings, [])
  assert.deepEqual(count.data.quality.affectedIssues, [])
  assert.equal(count.data.quality.skippedRows, 0)
  assert.equal(count.data.quality.needsDiagnose, false)
  assert.deepEqual(count.data.warnings, [])
  assert.ok(count.data.quality.unrelatedWarnings.some((warning) => warning.includes(':c1:')))

  // 有界查询：limit 截断时 complete=false / truncated=true。
  const limited = await queryCmd.run(
    { ref, sql: 'SELECT * FROM "Sales"', limit: 5 },
    {},
  )
  assert.equal(limited.data.rows.length, 5)
  assert.equal(limited.data.truncated, true)
  assert.equal(limited.data.complete, false)

  // GROUPING SETS 一次扫描多分组。
  const grouping = await queryCmd.run(
    {
      ref,
      sql: 'SELECT "c0" AS region, SUM("c1") AS total, COUNT(*) AS n FROM "Sales" GROUP BY GROUPING SETS (("c0"), ())',
    },
    {},
  )
  assert.equal(grouping.data.rows.length, 3)
  assert.equal(grouping.data.execution.referencedColumns.Sales.includes('c0'), true)
  assert.equal(grouping.data.execution.referencedColumns.Sales.includes('c1'), true)

  // 批量 queries：同一批已注册关系复用。
  const batch = await queryCmd.run(
    {
      ref,
      queries: [
        { name: 'rows', sql: 'SELECT COUNT(*) AS n FROM "Sales"' },
        {
          name: 'regions',
          sql: 'SELECT "c0" AS region, COUNT(*) AS n FROM "Sales" GROUP BY "c0" ORDER BY region',
        },
      ],
    },
    {},
  )
  assert.equal(batch.data.complete, true)
  assert.equal(batch.data.results.length, 2)
  assert.equal(batch.data.results[0].name, 'rows')
  assert.equal(batch.data.results[0].rows[0].n, 120)
  assert.equal(batch.data.results[1].rows.length, 2)
})

test('xlsx.query：只读 SQL 守卫（拒绝 DML/多语句/PRAGMA/文件表函数，错误映射清晰）', async () => {
  const { ref } = await makeSalesWorkbook('guard.xlsx')
  for (const sql of [
    'DELETE FROM "Sales"',
    'DROP TABLE "Sales"',
    'SELECT * FROM "Sales"; SELECT 1',
    'PRAGMA show_tables',
    'SELECT * FROM read_csv(\'C:/x.csv\')',
    'WITH x AS (SELECT 1) INSERT INTO "Sales" VALUES (1)',
  ]) {
    await assert.rejects(
      () => queryCmd.run({ ref, sql }, {}),
      (error) => error.code === 'analysis.invalid-sql',
      `应拒绝 SQL：${sql}`,
    )
  }
  await assert.rejects(
    () => queryCmd.run({ ref, sql: 'SELECT * FROM "MissingRelation"' }, {}),
    (error) => error.code === 'analysis.query-failed',
  )
  await assert.rejects(
    () => queryCmd.run({ ref, sql: 'SELECT "missing_col" FROM "Sales"' }, {}),
    (error) => error.code === 'analysis.query-failed',
  )
})

test('xlsx.inspect / xlsx.query：多文件 sources 一次建模 + SQL JOIN，未用列告警不混入 affected', async () => {
  const ordersPath = join(tempDir, 'orders-src.xlsx')
  const ordersRef = pathToFileURL(ordersPath).href
  const orderRows = [['客户编号', '金额(元)']]
  for (let i = 0; i < 120; i += 1) orderRows.push([`C${i + 1}`, 1000 + i])
  await createCmd.run(
    { ref: ordersRef, sheets: [{ name: 'Orders', rows: orderRows }] },
    ctxFor(ordersPath),
  )
  const orders = { path: ordersPath, ref: ordersRef }
  const customersPath = join(tempDir, 'customers-src.xlsx')
  const customersRef = pathToFileURL(customersPath).href
  const customerRows = [['客户编号', '区域', '备注面积']]
  for (let i = 0; i < 120; i += 1) {
    customerRows.push([
      `C${i + 1}`,
      i % 2 === 0 ? '华东' : '华北',
      i === 117 ? 'bad-size' : 500 + i,
    ])
  }
  await createCmd.run(
    { ref: customersRef, sheets: [{ name: 'Customers', rows: customerRows }] },
    ctxFor(customersPath),
  )
  const sources = [
    { name: 'orders' },
    { name: 'customers', ref: customersPath },
  ]
  const inspected = await inspectCmd.run({ ref: orders.ref, sources }, {})
  assert.deepEqual(
    inspected.data.sheets.map((sheet) => sheet.relation),
    ['orders', 'customers'],
  )
  const joined = await queryCmd.run(
    {
      ref: orders.ref,
      sources,
      sql: 'SELECT c."c1" AS region, COUNT(*) AS n, SUM(o."c1") AS total FROM "orders" o JOIN "customers" c ON o."c0" = c."c0" GROUP BY c."c1" ORDER BY region',
    },
    {},
  )
  assert.equal(joined.data.rows.length, 2)
  assert.equal(
    joined.data.rows.reduce((sum, row) => sum + Number(row.n), 0),
    120,
  )
  assert.deepEqual(joined.data.execution.referencedRelations.sort(), ['customers', 'orders'])
  assert.deepEqual(joined.data.execution.referencedColumns.customers.sort(), ['c0', 'c1'])
  assert.deepEqual(joined.data.execution.referencedColumns.orders.sort(), ['c0', 'c1'])
  assert.equal(joined.data.quality.affectedWarnings.length, 0)
  assert.equal(joined.data.quality.skippedRows, 0)
  assert.ok(
    joined.data.quality.unrelatedWarnings.some((warning) => warning.includes(':c2:')),
  )
  assert.equal(joined.data.complete, true)
})

test('xlsx.diagnose：只定位指定列的异常单元格（不生成整表 profile）', async () => {
  const { ref } = await makeSalesWorkbook('diagnose.xlsx')
  const result = await diagnoseCmd.run({ ref, sheet: 'Sales', cols: 'c1' }, {})
  assert.equal(result.data.relation, 'Sales')
  assert.equal(result.data.totalIssues, 1)
  assert.equal(result.data.truncated, false)
  assert.equal(result.data.columns.length, 1)
  assert.equal(result.data.columns[0].id, 'c1')
  assert.equal(result.data.columns[0].typeMismatchCount, 1)
  assert.equal(result.data.issues.length, 1)
  assert.equal(result.data.issues[0].type, 'typeMismatch')
  assert.equal(result.data.issues[0].column, 'c1')
  assert.equal(result.data.issues[0].address, 'B117')
  assert.equal(result.data.issues[0].value, '异常文本')
  assert.equal(result.data.issues[0].locator, 'xlsx:cell:Sales!B117')
  assert.ok(result.data.warnings.some((warning) => warning.includes('c1')))
  assert.equal(result.data.warnings.some((warning) => warning.includes('c2')), false)

  const none = await diagnoseCmd.run({ ref, sheet: 'Sales', cols: 'c1', issue: 'error' }, {})
  assert.equal(none.data.totalIssues, 0)
  assert.deepEqual(none.data.issues, [])
  await assert.rejects(
    () => diagnoseCmd.run({ ref, sheet: 'Sales', cols: 'c99' }, {}),
    (error) => error.code === 'relation.unknown-column',
  )
})

test('xlsx.query：表头/汇总行不产生假 typeMismatch 告警（数据行无异常则 needsDiagnose=false）', async () => {
  const path = join(tempDir, 'clean-numeric.xlsx')
  const ref = pathToFileURL(path).href
  const rows = [['地区', '金额(元)']]
  for (let i = 0; i < 120; i += 1) rows.push([i % 2 === 0 ? '华东' : '华北', 100 + i])
  await createCmd.run(
    { ref, sheets: [{ name: 'Clean', rows }] },
    ctxFor(path),
  )
  const result = await queryCmd.run(
    {
      ref,
      sql: 'SELECT "c0" AS region, SUM("c1") AS total FROM "Clean" GROUP BY "c0" ORDER BY region',
    },
    {},
  )
  assert.equal(result.data.complete, true)
  assert.equal(result.data.rows.length, 2)
  assert.equal(
    result.data.quality.affectedWarnings.some((warning) =>
      warning.startsWith('relation.column-type-mismatch:'),
    ),
    false,
  )
  assert.equal(
    result.data.quality.affectedWarnings.some((warning) => warning.startsWith('value.skipped-')),
    false,
  )
  assert.deepEqual(result.data.quality.affectedIssues, [])
  assert.equal(result.data.quality.skippedRows, 0)
  assert.equal(result.data.quality.needsDiagnose, false)
  // 兼容 xlsx.analyze 也不再因表头文字产生 c1 的 typeMismatch 告警。
  const aggregate = await workstudio.commands['xlsx.analyze'].run(
    {
      ref,
      what: 'aggregate',
      sheet: 'Clean',
      spec: { measures: [{ col: 'c1', op: 'sum', as: 'total' }], overrides: { columns: { c1: { unit: '元' } } } },
    },
    {},
  )
  assert.equal(
    aggregate.data.warnings.some((warning) =>
      warning.startsWith('relation.column-type-mismatch:'),
    ),
    false,
  )
})

test('xlsx.query：DuckDB 方言（CTE/窗口/QUALIFY/TRY_CAST/子查询）与资源隔离', async () => {
  const { ref } = await makeSalesWorkbook('dialect.xlsx')
  const cte = await queryCmd.run(
    {
      ref,
      sql: 'WITH x AS (SELECT "c0" AS region, "c1" AS amount FROM "Sales") SELECT region, SUM(amount) AS total FROM x GROUP BY region ORDER BY region',
    },
    {},
  )
  assert.equal(cte.data.complete, true)
  assert.equal(cte.data.rows.length, 2)
  assert.equal(
    cte.data.rows.reduce((sum, row) => sum + Number(row.total), 0),
    126025,
  )

  const window = await queryCmd.run(
    {
      ref,
      sql: 'SELECT "c0" AS region, COUNT(*) OVER (PARTITION BY "c0") AS n FROM "Sales" LIMIT 2',
    },
    {},
  )
  assert.equal(window.data.rows.length, 2)
  assert.equal(Number(window.data.rows[0].n), 60)

  const qualify = await queryCmd.run(
    {
      ref,
      sql: 'SELECT "c0" AS region, ROW_NUMBER() OVER (PARTITION BY "c0" ORDER BY "c1") AS rn FROM "Sales" QUALIFY rn = 1',
    },
    {},
  )
  assert.equal(qualify.data.rows.length, 2)
  assert.ok(qualify.data.rows.every((row) => Number(row.rn) === 1))

  const cast = await queryCmd.run(
    { ref, sql: `SELECT TRY_CAST('12.5' AS DOUBLE) AS v` },
    {},
  )
  assert.equal(Number(cast.data.rows[0].v), 12.5)

  const nested = await queryCmd.run(
    {
      ref,
      sql: 'SELECT DISTINCT t.region FROM (SELECT "c0" AS region FROM "Sales") AS t ORDER BY t.region',
    },
    {},
  )
  assert.deepEqual(
    new Set(nested.data.rows.map((row) => row.region)),
    new Set(['华东', '华北']),
  )

  const isolation = await queryCmd.run(
    {
      ref,
      sql: `SELECT current_setting('enable_external_access') AS external, current_setting('memory_limit') AS memory`,
    },
    {},
  )
  assert.equal(String(isolation.data.rows[0].external).toLowerCase(), 'false')
  const memory = String(isolation.data.rows[0].memory)
  assert.doesNotMatch(memory, /unlimited/i)
  assert.match(memory, /MiB|GiB|MB|GB/i)

  await assert.rejects(
    () => queryCmd.run({ ref, sql: 'SELECT * FROM range(10)' }, {}),
    (error) => error.code === 'analysis.invalid-sql',
  )
  await assert.rejects(
    () => queryCmd.run({ ref, sql: 'SELECT * FROM "MissingRelation"' }, {}),
    (error) => error.code === 'analysis.query-failed',
  )
})
