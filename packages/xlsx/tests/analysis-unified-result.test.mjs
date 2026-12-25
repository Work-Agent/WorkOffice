// T2：统一 Query Service / Result Processor —— query 与 aggregate 共用执行底座与结果协议。
// 重点：未实现的 T3/T4/T5 字段必须显式 partial/unavailable，不得伪造空数组/0/false。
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

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-unified-result-'))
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

async function makeWorkbook(name) {
  const path = join(tempDir, name)
  const ref = pathToFileURL(path).href
  await createCmd.run(
    {
      ref,
      sheets: [
        {
          name: 'Sales',
          rows: [
            ['地区', '金额(元)'],
            ['华东', 100],
            ['华北', 200],
            ['华东', 50],
          ],
        },
      ],
    },
    ctxFor(path),
  )
  return { path, ref }
}

test('统一结果协议：query 与 aggregate 同形字段、显式能力状态、T4 未实现不伪造', async () => {
  const { ref } = await makeWorkbook('unified.xlsx')
  const query = await queryCmd.run(
    {
      ref,
      sql: 'SELECT "c0" AS region, SUM("c1") AS total FROM "Sales" GROUP BY "c0" ORDER BY region',
    },
    {},
  )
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
  assert.deepEqual(query.data.rows, aggregate.data.rows)

  // 同一 resultProtocol 与 capabilities 结构。
  for (const result of [query, aggregate]) {
    assert.equal(result.data.resultProtocol, 'unified-analysis-v1')
    assert.equal(result.data.success, true)
    assert.equal(result.data.complete, true)
    assert.equal(typeof result.data.rows.length, 'number')
    assert.equal(result.data.execution.status, 'available')
    assert.equal(result.data.execution.complete, true)
    assert.equal(result.data.execution.engine, 'duckdb')
    assert.equal(typeof result.data.execution.engineVersion, 'string')
    assert.equal(typeof result.data.execution.durationMs, 'number')
    assert.equal(result.data.execution.elapsedMs, result.data.execution.durationMs)
    assert.equal(result.data.execution.truncated, false)
    // T3 前不把数据源覆盖行数伪装成 DuckDB 实际扫描行数。
    assert.equal('scannedRows' in result.data.execution, false)
    assert.equal('totalRows' in result.data.execution, false)
    assert.equal(result.data.capabilities.execution.status, 'available')
    assert.equal(result.data.capabilities.scanRows.status, 'unavailable')
    assert.equal(result.data.capabilities.scanRows.complete, false)
    assert.match(result.data.capabilities.scanRows.reason, /effectiveScannedRows/)
    assert.equal(result.data.coverage.kind, 'exact')
    assert.equal(result.data.coverage.complete, true)
    assert.equal(result.data.coverage.status, 'available')
    assert.equal(result.data.coverage.excludedRows, 1)
    assert.equal(result.data.coverage.effectiveScannedRows, 3)
    assert.equal(result.data.coverage.effectiveTotalRows, 3)
  }

  // query：T3 已实现 → dependencies/quality available；T4 未实现 → semantics unavailable。
  assert.equal(query.data.capabilities.dependencies.status, 'available')
  assert.equal(query.data.capabilities.dependencies.complete, true)
  assert.equal(query.data.capabilities.semantics.status, 'unavailable')
  assert.equal(query.data.capabilities.semantics.complete, false)
  assert.match(query.data.capabilities.semantics.reason, /T4/)
  assert.equal(query.data.capabilities.quality.status, 'available')
  assert.equal(query.data.capabilities.quality.complete, true)
  assert.equal(query.data.dependencies.status, 'available')
  assert.equal(query.data.dependencies.complete, true)
  assert.ok(query.data.dependencies.byRelation.Sales.includes('c1'))
  assert.ok(query.data.dependencies.byRole.measure.includes('Sales.c1'))
  assert.equal(query.data.semantics.status, 'unavailable')
  assert.equal(query.data.semantics.complete, false)
  assert.equal(query.data.semantics.blocking, undefined)
  assert.equal(query.data.quality.status, 'available')
  assert.equal(query.data.quality.complete, true)
  assert.equal(query.data.quality.skippedRows, 0)
  assert.equal(query.data.quality.needsDiagnose, false)
  assert.deepEqual(query.data.quality.affectedIssues, [])
  assert.ok(Array.isArray(query.data.quality.affectedWarnings))
  assert.ok(Array.isArray(query.data.quality.unrelatedWarnings))
  assert.equal(typeof query.data.executedSql, 'string')
  assert.ok(query.data.execution.referencedRelations.includes('Sales'))
  assert.ok(query.data.execution.referencedColumns.Sales.includes('c1'))

  // aggregate：编译 SQL 复用 T3 AST 依赖/质量；T4 语义仍为 partial。
  assert.equal(aggregate.data.capabilities.dependencies.status, 'available')
  assert.equal(aggregate.data.capabilities.dependencies.complete, true)
  assert.equal(aggregate.data.capabilities.semantics.status, 'partial')
  assert.equal(aggregate.data.capabilities.semantics.complete, false)
  assert.equal(aggregate.data.capabilities.quality.status, 'available')
  assert.equal(aggregate.data.capabilities.quality.complete, true)
  assert.equal(aggregate.data.dependencies.status, 'available')
  assert.equal(aggregate.data.dependencies.complete, true)
  assert.ok(aggregate.data.dependencies.byRelation.Sales.includes('c1'))
  assert.ok(aggregate.data.dependencies.byRole.measure.includes('Sales.c1'))
  assert.equal(aggregate.data.semantics.status, 'partial')
  assert.equal(aggregate.data.semantics.complete, false)
  assert.equal(aggregate.data.quality.status, 'available')
  assert.equal(aggregate.data.quality.complete, true)
  assert.equal(aggregate.data.quality.skippedRows, 0)
  assert.equal(aggregate.data.quality.needsDiagnose, false)
  assert.deepEqual(aggregate.data.quality.affectedIssues, [])
  assert.ok(Array.isArray(aggregate.data.quality.affectedWarnings))
  assert.ok(Array.isArray(aggregate.data.quality.unrelatedWarnings))
  assert.ok(aggregate.data.execution.referencedRelations.includes('Sales'))
  assert.equal(typeof aggregate.data.engineVersion, 'string')
  assert.ok(Array.isArray(aggregate.data.select))
  assert.ok(aggregate.data.spec)
})

test('complete 与 quality 解耦：query limit 截断 / aggregate 分页截断时 complete=false', async () => {
  const { ref } = await makeWorkbook('paging.xlsx')
  const query = await queryCmd.run(
    { ref, sql: 'SELECT * FROM "Sales"', limit: 1 },
    {},
  )
  assert.equal(query.data.rows.length, 1)
  assert.equal(query.data.truncated, true)
  assert.equal(query.data.complete, false)
  assert.equal(query.data.execution.truncated, true)
  assert.equal(query.data.quality.status, 'available')
  assert.equal(query.data.quality.complete, true)

  const aggregate = await analyzeCmd.run(
    {
      ref,
      what: 'aggregate',
      sheet: 'Sales',
      spec: {
        groupBy: [{ col: 'c0', as: 'region' }],
        measures: [{ col: 'c1', op: 'sum', as: 'total' }],
        limit: 1,
      },
    },
    {},
  )
  assert.equal(aggregate.data.rows.length, 1)
  assert.equal(aggregate.data.truncated, true)
  assert.equal(aggregate.data.complete, false)
  assert.equal(aggregate.data.execution.truncated, true)
  assert.equal(aggregate.data.execution.limit, 1)
  assert.equal(typeof aggregate.data.nextCursor, 'string')
  assert.equal(aggregate.data.quality.status, 'available')
  assert.equal(aggregate.data.quality.complete, true)
  assert.equal(aggregate.data.quality.needsDiagnose, false)
})

test('QueryService 单元：统一注册关系 + 执行 SQL + 返回引擎版本/告警', async () => {
  const { build } = await import('esbuild')
  const bundlePath = join(tempDir, 'query-service.mjs')
  await build({
    entryPoints: [join(root, 'src/engine/analysis/query-service.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile: bundlePath,
    logLevel: 'silent',
  })
  const { QueryService } = await import(pathToFileURL(bundlePath).href)
  const registered = []
  const calls = []
  const fakeDuck = {
    version: 'v-test',
    warnings: ['engine.warning:test'],
    async registerRelation(relation) {
      registered.push(relation.name)
      return {
        table: relation.name,
        insertedRows: 2,
        batches: 1,
        arrowBytes: 128,
        elapsedMs: 1.5,
      }
    },
    async query(sql, options) {
      calls.push({ sql, options })
      return {
        sql,
        columns: ['n'],
        columnTypes: { n: 'INTEGER' },
        rows: [{ n: 2 }],
        totalRows: 2,
        truncated: false,
        elapsedMs: 4.2,
        bytes: 8,
      }
    },
  }
  const service = new QueryService(fakeDuck)
  const info = await service.registerRelations([
    { name: 'Sales' },
    { name: 'Regions' },
  ])
  assert.deepEqual(
    info.map((item) => item.table),
    ['Sales', 'Regions'],
  )
  assert.deepEqual(registered, ['Sales', 'Regions'])
  assert.deepEqual(
    service.registeredRelations.map((item) => item.table),
    ['Sales', 'Regions'],
  )
  const result = await service.execute('SELECT 2 AS n', {
    timeoutMs: 1000,
    maxRows: 10,
    maxBytes: 1024,
  })
  assert.deepEqual(calls, [
    {
      sql: 'SELECT 2 AS n',
      options: { timeoutMs: 1000, maxRows: 10, maxBytes: 1024 },
    },
  ])
  assert.equal(result.rowCount, 1)
  assert.equal(result.engineVersion, 'v-test')
  assert.deepEqual(result.engineWarnings, ['engine.warning:test'])
  assert.equal(result.elapsedMs, 4.2)
})
