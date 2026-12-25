// T3：AST 依赖与角色分析 + 查询级质量（覆盖 measure/filter/groupBy/join/having/orderBy，
// CTE/子查询回溯真实 Relation 列；coverage 与 execution 扫描口径分离）。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const mod = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const { workstudio } = mod
const queryCmd = workstudio.commands['xlsx.query']
const analyzeCmd = workstudio.commands['xlsx.analyze']
const createCmd = workstudio.commands['xlsx.create']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-dependencies-'))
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

const relationFixtures = [
  {
    name: 'Sales',
    columns: [
      { id: 'c0', name: 'region' },
      { id: 'c1', name: 'amount' },
      { id: 'c2', name: 'discount' },
    ],
  },
  {
    name: 'Orders',
    columns: [
      { id: 'c0', name: 'store_id' },
      { id: 'c1', name: 'amount' },
      { id: 'c2', name: 'discount' },
    ],
  },
  {
    name: 'Stores',
    columns: [
      { id: 'c0', name: 'store_id' },
      { id: 'c1', name: 'region' },
    ],
  },
]

async function loadAnalyzerModule() {
  const { build } = await import('esbuild')
  const bundlePath = join(tempDir, 'sql-deps-api.mjs')
  const entry = [
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/sql-query.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/sql-dependencies.ts').replace(/\\/g, '/'))};`,
  ].join('\n')
  await build({
    stdin: { contents: entry, resolveDir: root, loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile: bundlePath,
    logLevel: 'silent',
  })
  return import(pathToFileURL(bundlePath).href)
}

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
    { ref, sheets: [{ name: 'Sales', rows }] },
    ctxFor(path),
  )
  return { path, ref }
}

test('analyzeSqlDependencies：覆盖 measure/filter/groupBy/join/having/orderBy/window', async () => {
  const api = await loadAnalyzerModule()
  const sql = `SELECT s."c1" AS region, SUM(o."c1") AS total, COUNT(*) AS n
    FROM "Orders" o JOIN "Stores" s ON o."c0" = s."c0"
    WHERE o."c2" > 0
    GROUP BY s."c1"
    HAVING SUM(o."c1") > 100
    ORDER BY total DESC`
  const parsed = api.parseSql(sql)
  api.validateSqlAst(parsed)
  const deps = api.analyzeSqlDependencies(parsed.ast, relationFixtures)
  assert.equal(deps.status, 'available')
  assert.equal(deps.complete, true)
  assert.deepEqual(deps.byRelation, {
    Orders: ['c0', 'c1', 'c2'],
    Stores: ['c0', 'c1'],
  })
  assert.deepEqual(deps.byRole.measure, ['Orders.c1'])
  assert.deepEqual(deps.byRole.projection, ['Stores.c1'])
  assert.deepEqual(deps.byRole.filter, ['Orders.c2'])
  assert.deepEqual(deps.byRole.groupBy, ['Stores.c1'])
  assert.deepEqual(deps.byRole.join, ['Orders.c0', 'Stores.c0'])
  assert.deepEqual(deps.byRole.having, ['Orders.c1'])
  assert.deepEqual(deps.byRole.orderBy, ['Orders.c1'])
  assert.deepEqual(deps.unresolvedColumns, [])
  assert.equal(deps.unresolvedRelations.length, 0)
})

test('analyzeSqlDependencies：CTE/子查询列回溯真实 Relation，不把派生表当独立字段', async () => {
  const api = await loadAnalyzerModule()
  const cteSql = `WITH store_sales AS (
      SELECT o."c0" AS store_id, o."c1" AS amount
      FROM "Orders" o
      WHERE o."c2" > 0
    )
    SELECT store_id, SUM(amount) AS total
    FROM store_sales
    GROUP BY store_id`
  const cteParsed = api.parseSql(cteSql)
  api.validateSqlAst(cteParsed)
  const cte = api.analyzeSqlDependencies(cteParsed.ast, relationFixtures)
  assert.equal(cte.status, 'available')
  assert.equal(cte.complete, true)
  assert.deepEqual(cte.byRelation, { Orders: ['c0', 'c1', 'c2'] })
  assert.deepEqual(cte.byRole.measure, ['Orders.c1'])
  assert.deepEqual(cte.byRole.groupBy, ['Orders.c0'])
  assert.deepEqual(cte.byRole.filter, ['Orders.c2'])
  assert.deepEqual(cte.unresolvedColumns, [])
  // 派生表名 store_sales 不得成为依赖 relation 或未解析列。
  assert.equal('store_sales' in cte.byRelation, false)

  const wildcardCteSql = `WITH x AS (SELECT * FROM "Orders") SELECT SUM("c1") AS total FROM x`
  const wildcardParsed = api.parseSql(wildcardCteSql)
  api.validateSqlAst(wildcardParsed)
  const wildcardCte = api.analyzeSqlDependencies(wildcardParsed.ast, relationFixtures)
  assert.equal(wildcardCte.complete, true)
  assert.deepEqual(wildcardCte.byRole.measure, ['Orders.c1'])
  assert.deepEqual(wildcardCte.byRelation, { Orders: ['c0', 'c1', 'c2'] })

  const subquerySql = `SELECT t.amount
    FROM (SELECT "c1" AS amount FROM "Orders" WHERE "c2" > 0) AS t`
  const subqueryParsed = api.parseSql(subquerySql)
  api.validateSqlAst(subqueryParsed)
  const subquery = api.analyzeSqlDependencies(subqueryParsed.ast, relationFixtures)
  assert.equal(subquery.complete, true)
  assert.deepEqual(subquery.byRelation, { Orders: ['c1', 'c2'] })
  assert.deepEqual(subquery.byRole.projection, ['Orders.c1'])
  assert.deepEqual(subquery.byRole.filter, ['Orders.c2'])
  assert.deepEqual(subquery.unresolvedColumns, [])
})

test('analyzeSqlDependencies：通配符/COUNT(*)/窗口/过滤/未解析列矩阵', async () => {
  const api = await loadAnalyzerModule()
  const run = (sql) => {
    const parsed = api.parseSql(sql)
    api.validateSqlAst(parsed)
    return api.analyzeSqlDependencies(parsed.ast, relationFixtures)
  }

  const star = run('SELECT * FROM "Sales"')
  assert.equal(star.complete, true)
  assert.deepEqual(star.byRelation, { Sales: ['c0', 'c1', 'c2'] })
  assert.deepEqual(star.byRole.projection, ['Sales.c0', 'Sales.c1', 'Sales.c2'])

  const count = run('SELECT COUNT(*) AS n FROM "Sales"')
  assert.equal(count.complete, true)
  assert.deepEqual(count.byRelation, { Sales: [] })
  assert.deepEqual(count.byRole.measure, [])
  assert.deepEqual(count.byRole.projection, [])

  const window = run(
    'SELECT "c0" AS region, SUM("c1") OVER (PARTITION BY "c0" ORDER BY "c2") AS running FROM "Sales"',
  )
  assert.equal(window.complete, true)
  assert.deepEqual(window.byRole.measure, ['Sales.c1'])
  assert.ok(window.byRole.window.includes('Sales.c0'))
  assert.ok(window.byRole.window.includes('Sales.c2'))

  const filtered = run('SELECT SUM("c1") FILTER (WHERE "c2" > 0) AS s FROM "Sales"')
  assert.equal(filtered.complete, true)
  assert.deepEqual(filtered.byRole.measure, ['Sales.c1'])
  assert.deepEqual(filtered.byRole.filter, ['Sales.c2'])

  const unqualified = run('SELECT amount FROM "Orders" WHERE discount > 0')
  assert.equal(unqualified.complete, true)
  assert.deepEqual(unqualified.byRelation, { Orders: ['c1', 'c2'] })
  assert.deepEqual(unqualified.byRole.projection, ['Orders.c1'])
  assert.deepEqual(unqualified.byRole.filter, ['Orders.c2'])

  const unresolved = run('SELECT missing_col FROM "Orders"')
  assert.equal(unresolved.status, 'partial')
  assert.equal(unresolved.complete, false)
  assert.ok(unresolved.unresolvedColumns.some((item) => item.column === 'missing_col'))
})

test('xlsx.query：查询级质量覆盖过滤/分组/CTE 全部依赖列（不只聚合列）', async () => {
  const { ref } = await makeSalesWorkbook('deps-query.xlsx')

  // WHERE + GROUP BY + HAVING + ORDER BY 都依赖 c1/c0；c2 异常属于 unrelated。
  const filtered = await queryCmd.run(
    {
      ref,
      sql: 'SELECT "c0" AS region, SUM("c1") AS total FROM "Sales" WHERE "c1" > 0 GROUP BY "c0" HAVING SUM("c1") > 0 ORDER BY total DESC',
    },
    {},
  )
  assert.equal(filtered.data.dependencies.status, 'available')
  assert.equal(filtered.data.dependencies.complete, true)
  assert.deepEqual(filtered.data.dependencies.byRelation, { Sales: ['c0', 'c1'] })
  assert.ok(filtered.data.dependencies.byRole.measure.includes('Sales.c1'))
  assert.ok(filtered.data.dependencies.byRole.filter.includes('Sales.c1'))
  assert.ok(filtered.data.dependencies.byRole.groupBy.includes('Sales.c0'))
  assert.ok(filtered.data.dependencies.byRole.orderBy.includes('Sales.c1'))
  assert.equal(filtered.data.quality.status, 'available')
  assert.equal(filtered.data.quality.complete, true)
  assert.equal(filtered.data.quality.skippedRows, 1)
  assert.equal(filtered.data.quality.needsDiagnose, true)
  assert.ok(filtered.data.quality.affectedWarnings.some((w) => w.includes(':c1:')))
  assert.equal(
    filtered.data.quality.affectedWarnings.some((w) => w.includes(':c2:')),
    false,
  )
  assert.ok(filtered.data.quality.unrelatedWarnings.some((w) => w.includes(':c2:')))

  // 只过滤 c2（不聚合/不选择 c2 之外的质量问题）：c2 的类型异常必须影响当前查询。
  const filterOnly = await queryCmd.run(
    { ref, sql: 'SELECT COUNT(*) AS n FROM "Sales" WHERE "c2" > 0' },
    {},
  )
  assert.deepEqual(filterOnly.data.dependencies.byRelation, { Sales: ['c2'] })
  assert.deepEqual(filterOnly.data.dependencies.byRole.filter, ['Sales.c2'])
  assert.equal(filterOnly.data.rows[0].n, 119)
  assert.equal(filterOnly.data.quality.status, 'available')
  assert.equal(filterOnly.data.quality.skippedRows, 1)
  assert.equal(filterOnly.data.quality.needsDiagnose, true)
  assert.ok(filterOnly.data.quality.affectedIssues.some((item) => item.column === 'c2'))
  assert.equal(
    filterOnly.data.quality.affectedWarnings.some((w) => w.includes(':c1:')),
    false,
  )

  // CTE：外部 SUM(amount)/GROUP BY region 回溯到 Sales.c0/c1，不产出 cte 名依赖。
  const cte = await queryCmd.run(
    {
      ref,
      sql: 'WITH x AS (SELECT "c0" AS region, "c1" AS amount FROM "Sales" WHERE "c1" > 0) SELECT region, SUM(amount) AS total FROM x GROUP BY region ORDER BY total DESC',
    },
    {},
  )
  assert.equal(cte.data.dependencies.status, 'available')
  assert.equal(cte.data.dependencies.complete, true)
  assert.deepEqual(cte.data.dependencies.byRelation, { Sales: ['c0', 'c1'] })
  assert.deepEqual(cte.data.execution.referencedRelations, ['Sales'])
  assert.equal(cte.data.quality.status, 'available')
  assert.equal(cte.data.quality.skippedRows, 1)
  assert.ok(cte.data.quality.affectedIssues.some((item) => item.column === 'c1'))
  assert.equal(cte.data.rows.length, 2)

  const count = await queryCmd.run(
    { ref, sql: 'SELECT COUNT(*) AS n FROM "Sales"' },
    {},
  )
  assert.equal(count.data.dependencies.status, 'available')
  assert.equal(count.data.dependencies.complete, true)
  assert.deepEqual(count.data.dependencies.byRelation, { Sales: [] })
  assert.equal(count.data.quality.status, 'available')
  assert.equal(count.data.quality.complete, true)
  assert.equal(count.data.quality.skippedRows, 0)
  assert.equal(count.data.quality.needsDiagnose, false)
  assert.equal(count.data.rows[0].n, 120)
})

test('xlsx.analyze aggregate：编译 SQL 复用同一 AST 依赖与查询级质量', async () => {
  const { ref } = await makeSalesWorkbook('deps-aggregate.xlsx')
  const aggregate = await analyzeCmd.run(
    {
      ref,
      what: 'aggregate',
      sheet: 'Sales',
      spec: {
        groupBy: [{ col: 'c0', as: 'region' }],
        measures: [{ col: 'c1', op: 'sum', as: 'total' }],
        orderBy: [{ col: 'region', direction: 'asc' }],
        overrides: { columns: { c1: { unit: '元' } } },
      },
    },
    {},
  )
  assert.equal(aggregate.data.dependencies.status, 'available')
  assert.equal(aggregate.data.dependencies.complete, true)
  assert.deepEqual(aggregate.data.dependencies.byRelation, { Sales: ['c0', 'c1'] })
  assert.ok(aggregate.data.dependencies.byRole.measure.includes('Sales.c1'))
  assert.ok(aggregate.data.dependencies.byRole.groupBy.includes('Sales.c0'))
  assert.equal(aggregate.data.quality.status, 'available')
  assert.equal(aggregate.data.quality.complete, true)
  assert.equal(aggregate.data.quality.skippedRows, 1)
  assert.equal(aggregate.data.quality.needsDiagnose, true)
  assert.ok(
    aggregate.data.quality.affectedIssues.some(
      (item) => item.relation === 'Sales' && item.column === 'c1',
    ),
  )
  assert.equal(
    aggregate.data.quality.affectedWarnings.some((w) => w.includes(':c2:')),
    false,
  )
  assert.ok(aggregate.data.quality.unrelatedWarnings.some((w) => w.includes(':c2:')))
  assert.equal(aggregate.data.semantics.status, 'available')
  assert.equal(aggregate.data.semantics.complete, true)
  assert.equal(aggregate.data.semantics.blocking, false)
})

test('T3 扫描口径：coverage 区分范围行/有效行，execution 不返回伪 scannedRows', async () => {
  const { ref } = await makeSalesWorkbook('deps-scan.xlsx')
  const query = await queryCmd.run({ ref, sql: 'SELECT * FROM "Sales"' }, {})
  assert.equal(query.data.coverage.excludedRows, 1)
  assert.equal(query.data.coverage.scannedRows, 121)
  assert.equal(query.data.coverage.totalRows, 121)
  assert.equal(query.data.coverage.effectiveScannedRows, 120)
  assert.equal(query.data.coverage.effectiveTotalRows, 120)
  assert.equal('scannedRows' in query.data.execution, false)
  assert.equal('totalRows' in query.data.execution, false)
  assert.equal(query.data.capabilities.scanRows.status, 'unavailable')
  assert.match(query.data.capabilities.scanRows.reason, /effectiveScannedRows/)

  const aggregate = await analyzeCmd.run(
    {
      ref,
      what: 'aggregate',
      sheet: 'Sales',
      spec: {
        measures: [
          { col: 'c1', op: 'sum', as: 'total' },
          { col: '*', op: 'count', as: 'n' },
        ],
        overrides: { columns: { c1: { unit: '元' } } },
      },
    },
    {},
  )
  assert.equal(aggregate.data.coverage.excludedRows, 1)
  assert.equal(aggregate.data.coverage.scannedRows, 121)
  assert.equal(aggregate.data.coverage.totalRows, 121)
  assert.equal(aggregate.data.coverage.effectiveScannedRows, 120)
  assert.equal(aggregate.data.coverage.effectiveTotalRows, 120)
  assert.equal('scannedRows' in aggregate.data.execution, false)
  assert.equal(aggregate.data.rows[0].n, 120)
})
