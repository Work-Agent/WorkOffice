// T6：批量 queries 的统一结果协议、共享关系/预算、失败隔离、L3 缓存复用与 GROUPING SETS 验收。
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
const createCmd = workstudio.commands['xlsx.create']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-batch-cache-'))
const limitsOverride = {}
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
  events: { emit: () => undefined },
  settings: {
    get: (key, fallback) => (key === 'xlsx.limits' ? limitsOverride : fallback),
  },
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

async function makeSalesWorkbook(name, rowCount = 200) {
  const path = join(tempDir, name)
  const ref = pathToFileURL(path).href
  const rows = [['地区', '金额(元)']]
  for (let i = 0; i < rowCount; i += 1) {
    rows.push([i % 2 === 0 ? '华东' : '华北', 100 + i])
  }
  await createCmd.run({ ref, sheets: [{ name: 'Sales', rows }] }, ctxFor(path))
  return { path, ref }
}

test('批量 queries：统一协议/预算可观测/子查询复用 L3 缓存（含跨 single↔batch 复用）', async () => {
  const { ref } = await makeSalesWorkbook('batch-cache.xlsx')
  const queries = [
    { name: 'rows', sql: 'SELECT COUNT(*) AS n FROM "Sales"' },
    {
      name: 'regions',
      sql: 'SELECT "c0" AS region, COUNT(*) AS n FROM "Sales" GROUP BY "c0" ORDER BY region',
    },
  ]
  const first = await queryCmd.run({ ref, queries }, {})
  assert.equal(first.data.resultProtocol, 'unified-analysis-v1')
  assert.equal(first.data.success, true)
  assert.equal(first.data.complete, true)
  assert.equal(first.data.partial, false)
  assert.deepEqual(first.data.summary, {
    total: 2,
    succeeded: 2,
    failed: 0,
    cached: 0,
    truncated: 0,
  })
  assert.equal(first.data.budget.maxQueries, 20)
  assert.equal(first.data.budget.maxTotalRows, 100_000)
  assert.equal(first.data.budget.maxTotalBytes, 16 * 1024 * 1024)
  assert.equal(first.data.budget.requestedRows, 20_000)
  assert.equal(first.data.budget.consumedRows, 3)
  assert.ok(first.data.budget.consumedBytes > 0)
  assert.equal(first.data.results.length, 2)
  assert.equal(first.data.results[0].name, 'rows')
  assert.equal(first.data.results[0].rows[0].n, 200)
  assert.equal(first.data.results[1].rows.length, 2)
  // 每个子查询均含统一结果协议与能力状态。
  for (const result of first.data.results) {
    assert.equal(result.resultProtocol, 'unified-analysis-v1')
    assert.equal(result.success, true)
    assert.equal(result.complete, true)
    assert.equal(result.capabilities.execution.status, 'available')
    assert.equal(result.capabilities.quality.status, 'available')
    assert.equal(typeof result.execution.resultBytes, 'number')
    assert.ok(result.execution.resultBytes > 0)
  }
  assert.equal(first.data.capabilities.execution.status, 'available')
  assert.equal(first.data.capabilities.execution.complete, true)
  assert.equal(first.data.capabilities.coverage.status, 'available')
  assert.equal(first.data.capabilities.coverage.complete, true)
  assert.equal(first.data.capabilities.scanRows.status, 'unavailable')
  assert.equal(first.data.capabilities.dependencies.status, 'partial')
  assert.match(first.data.capabilities.dependencies.reason, /results\[\]\.dependencies/)
  assert.equal(first.data.coverage.kind, 'exact')
  assert.equal(first.data.coverage.complete, true)
  assert.match(first.text, /batch: total=2 succeeded=2 failed=0 cached=0 complete=true/)

  // 第二次相同 batch：所有子查询命中 L3 缓存，不再依赖执行结果变化。
  const second = await queryCmd.run({ ref, queries }, {})
  assert.equal(second.data.success, true)
  assert.equal(second.data.complete, true)
  assert.equal(second.data.summary.cached, 2)
  assert.equal(second.data.cached, true)
  assert.deepEqual(second.data.results[0].rows, first.data.results[0].rows)
  assert.equal(second.data.results[0].cached, true)
  assert.equal(second.data.results[1].cached, true)

  // single query 与 batch 子查询共享同一 L3 查询缓存键。
  const single = await queryCmd.run(
    { ref, sql: 'SELECT COUNT(*) AS n FROM "Sales"' },
    {},
  )
  assert.equal(single.data.cached, true)
  assert.equal(single.data.rows[0].n, 200)
})

test('批量 queries：运行时子查询失败按条隔离；请求级 SQL 守卫仍整体拒绝', async () => {
  const { ref } = await makeSalesWorkbook('batch-isolation.xlsx')
  const batch = await queryCmd.run(
    {
      ref,
      queries: [
        { name: 'ok1', sql: 'SELECT COUNT(*) AS n FROM "Sales"' },
        { name: 'bad', sql: 'SELECT * FROM "MissingRelation"' },
        {
          name: 'ok2',
          sql: 'SELECT "c0" AS region, COUNT(*) AS n FROM "Sales" GROUP BY "c0" ORDER BY region',
        },
      ],
    },
    {},
  )
  assert.equal(batch.data.resultProtocol, 'unified-analysis-v1')
  assert.equal(batch.data.success, false)
  assert.equal(batch.data.complete, false)
  assert.equal(batch.data.partial, true)
  assert.deepEqual(batch.data.summary, {
    total: 3,
    succeeded: 2,
    failed: 1,
    cached: 0,
    truncated: 0,
  })
  assert.equal(batch.data.results.length, 3)
  assert.equal(batch.data.results[0].name, 'ok1')
  assert.equal(batch.data.results[0].success, true)
  assert.equal(batch.data.results[0].rows[0].n, 200)
  assert.equal(batch.data.results[1].name, 'bad')
  assert.equal(batch.data.results[1].success, false)
  assert.equal(batch.data.results[1].complete, false)
  assert.equal(batch.data.results[1].resultProtocol, 'unified-analysis-v1')
  assert.equal(batch.data.results[1].error.code, 'analysis.query-failed')
  assert.match(batch.data.results[1].error.message, /未注册关系/)
  assert.equal(batch.data.results[1].capabilities.execution.status, 'unavailable')
  assert.equal(batch.data.results[1].capabilities.quality.status, 'unavailable')
  assert.equal(batch.data.results[1].quality.needsDiagnose, undefined)
  assert.match(batch.data.results[1].quality.reason, /analysis\.query-failed/)
  assert.equal(batch.data.results[2].name, 'ok2')
  assert.equal(batch.data.results[2].success, true)
  assert.equal(batch.data.results[2].rows.length, 2)
  assert.ok(
    batch.data.warnings.includes('analysis.batch-query-failed:bad:analysis.query-failed'),
    `warnings 应包含失败边界：${batch.data.warnings.join(',')}`,
  )
  assert.equal(batch.data.coverage.kind, 'partial')
  assert.equal(batch.data.coverage.complete, false)
  assert.match(batch.text, /\[失败 analysis\.query-failed\]/)
  assert.equal(batch.data.capabilities.execution.status, 'partial')
  assert.equal(batch.data.capabilities.coverage.complete, false)

  // 请求级安全校验（含批内任一 SQL 语法/守卫违规）整体拒绝，不进入部分执行。
  await assert.rejects(
    () =>
      queryCmd.run(
        {
          ref,
          queries: [
            'SELECT COUNT(*) AS n FROM "Sales"',
            'DELETE FROM "Sales"',
          ],
        },
        {},
      ),
    (error) => error.code === 'analysis.invalid-sql',
  )
})

test('批量 queries：条数/总行/总字节预算清晰生效，截断显式标记', async () => {
  const { ref } = await makeSalesWorkbook('batch-budget.xlsx')
  limitsOverride.analysisBatchMaxQueries = 2
  limitsOverride.analysisBatchMaxTotalRows = 5
  try {
    await assert.rejects(
      () =>
        queryCmd.run(
          {
            ref,
            queries: [
              'SELECT COUNT(*) AS n FROM "Sales"',
              'SELECT COUNT(*) AS n FROM "Sales"',
              'SELECT COUNT(*) AS n FROM "Sales"',
            ],
          },
          {},
        ),
      (error) => error.code === 'analysis.batch-too-many-queries',
    )
    await assert.rejects(
      () =>
        queryCmd.run(
          {
            ref,
            queries: [
              { name: 'a', sql: 'SELECT * FROM "Sales"', limit: 3 },
              { name: 'b', sql: 'SELECT * FROM "Sales"', limit: 3 },
            ],
          },
          {},
        ),
      (error) => error.code === 'analysis.batch-budget-exceeded',
    )
    const rowsBudget = await queryCmd.run(
      {
        ref,
        queries: [
          { name: 'a', sql: 'SELECT * FROM "Sales"', limit: 2 },
          { name: 'b', sql: 'SELECT * FROM "Sales"', limit: 2 },
        ],
      },
      {},
    )
    assert.equal(rowsBudget.data.success, true)
    assert.equal(rowsBudget.data.complete, false)
    assert.equal(rowsBudget.data.summary.truncated, 2)
    assert.equal(rowsBudget.data.budget.requestedRows, 4)
    assert.equal(rowsBudget.data.budget.consumedRows, 4)
    for (const result of rowsBudget.data.results) {
      assert.equal(result.rows.length, 2)
      assert.equal(result.truncated, true)
      assert.equal(result.complete, false)
    }
    assert.equal(rowsBudget.data.truncated, true)
  } finally {
    delete limitsOverride.analysisBatchMaxQueries
    delete limitsOverride.analysisBatchMaxTotalRows
  }

  limitsOverride.analysisBatchMaxTotalBytes = 120
  try {
    const bytesBudget = await queryCmd.run(
      {
        ref,
        queries: [
          { name: 'a', sql: 'SELECT "c0", "c1" FROM "Sales"', limit: 100 },
          { name: 'b', sql: 'SELECT "c0", "c1" FROM "Sales"', limit: 100 },
        ],
      },
      {},
    )
    assert.equal(bytesBudget.data.budget.maxTotalBytes, 120)
    assert.ok(bytesBudget.data.budget.consumedBytes <= 120)
    assert.equal(bytesBudget.data.complete, false)
    assert.equal(bytesBudget.data.summary.truncated, 1)
    assert.equal(bytesBudget.data.summary.failed, 1)
    assert.equal(bytesBudget.data.truncated, true)
    assert.equal(bytesBudget.data.results[0].truncated, true)
    assert.ok(bytesBudget.data.results[0].rows.length < 100)
    assert.equal(bytesBudget.data.results[1].success, false)
    assert.equal(bytesBudget.data.results[1].error.code, 'analysis.batch-budget-exceeded')
    assert.equal(bytesBudget.data.results[1].error.message.startsWith('analysis.batch-budget-exceeded:'), false)
  } finally {
    delete limitsOverride.analysisBatchMaxTotalBytes
  }
})

test('GROUPING SETS 一次查询多分组与批量缓存复用验收', async () => {
  const { ref } = await makeSalesWorkbook('batch-grouping.xlsx')
  const groupingSql =
    'SELECT "c0" AS region, SUM("c1") AS total, COUNT(*) AS n FROM "Sales" GROUP BY GROUPING SETS (("c0"), ())'
  const batch = await queryCmd.run(
    {
      ref,
      queries: [
        { name: 'grouping', sql: groupingSql },
        { name: 'detail', sql: 'SELECT COUNT(*) AS n FROM "Sales"' },
      ],
    },
    {},
  )
  assert.equal(batch.data.complete, true)
  const grouping = batch.data.results[0]
  assert.equal(grouping.rows.length, 3)
  assert.equal(grouping.complete, true)
  assert.equal(grouping.dependencies.status, 'available')
  assert.equal(grouping.quality.status, 'available')
  assert.ok(grouping.execution.referencedColumns.Sales.includes('c0'))
  assert.ok(grouping.execution.referencedColumns.Sales.includes('c1'))
  assert.equal(batch.data.results[1].rows[0].n, 200)

  const again = await queryCmd.run(
    {
      ref,
      queries: [
        { name: 'grouping', sql: groupingSql },
        { name: 'detail', sql: 'SELECT COUNT(*) AS n FROM "Sales"' },
      ],
    },
    {},
  )
  assert.equal(again.data.summary.cached, 2)
  assert.deepEqual(again.data.results[0].rows, grouping.rows)
})
