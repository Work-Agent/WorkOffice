// xlsx.read 的 schema/profile/aggregate 命令面（真实 dist/engine.js + wasm + DuckDB）
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import { writeExportRelationFixture } from './helpers/export-relation-fixture.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const mod = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const { workstudio } = mod
const read = workstudio.commands['xlsx.read']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-analysis-cmd-'))
const events = []
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
  events: { emit: (name, data) => events.push({ name, data }) },
})

after(async () => {
  await mod.__xlsxTest?.resetAnalysis?.().catch(() => undefined)
  workstudio.lifecycle.deactivate?.()
  await new Promise((resolve) => setTimeout(resolve, 20))
  await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const fixturePath = join(tempDir, 'analysis.xlsx')
await writeExportRelationFixture(fixturePath)
const ref = pathToFileURL(fixturePath).href

test('xlsx.read schema：真实表头/汇总行识别 + 缓存 + overrides', async () => {
  mod.__xlsxTest?.resetOverrides?.()
  const first = await read.run({ ref, what: 'schema', sheet: 'Data' }, {})
  assert.equal(first.what, 'schema')
  assert.match(first.text, /^hash=[0-9a-f]{64} size=\d+\n/)
  assert.equal(first.data.what, 'schema')
  assert.equal(first.data.source, 'disk')
  assert.deepEqual(first.data.headerRows, [0])
  assert.deepEqual(first.data.summaryRows, [5])
  assert.deepEqual(first.data.excludedRows, [0, 5])
  assert.deepEqual(
    first.data.columns.map((column) => column.name),
    ['日期', '地区', '金额', '公式结果', '备注'],
  )
  assert.equal(first.data.columns[0].role, 'time')
  assert.equal(first.data.columns[4].role, 'text')
  assert.equal(first.data.cached, false)
  assert.ok(Array.isArray(first.data.warnings))
  assert.ok(first.text.includes('sheet=Data'))
  assert.equal(first.data.schemaVersion, 1)
  assert.equal(first.data.planVersion, '1')
  assert.equal(first.data.primaryRegionId, 'Data!A1:E6')
  assert.equal(first.data.regions.length, 1)
  assert.equal(first.data.regions[0].kind, 'flat')
  assert.deepEqual(first.data.regions[0].headerRows, [1])
  assert.equal(first.data.regions[0].dataRange, 'A2:E5')
  assert.equal(first.data.regions[0].dataRowCount, 4)
  assert.deepEqual(first.data.regions[0].excludedRows.map((entry) => entry.row), [6])
  assert.equal(first.data.regions[0].views[0].id, 'main')

  const second = await read.run({ ref, what: 'schema', sheet: 'Data' }, {})
  assert.equal(second.data.cached, true)
  assert.deepEqual(second.data.columns.map((column) => column.id), ['c0', 'c1', 'c2', 'c3', 'c4'])

  const overridden = await read.run(
    {
      ref,
      what: 'schema',
      sheet: 'Data',
      spec: {
        summaryRows: [3],
        overrides: {
          columns: {
            C: { name: '销售额', role: 'measure', type: 'number', unit: '元' },
          },
        },
      },
    },
    {},
  )
  assert.deepEqual(overridden.data.summaryRows, [3])
  assert.deepEqual(overridden.data.excludedRows, [0, 3])
  assert.equal(overridden.data.confidence, 1)
  assert.ok(overridden.data.appliedOverrides.includes('summaryRows'))
  assert.ok(overridden.data.appliedOverrides.includes('columns:c2'))
  const c2 = overridden.data.columns.find((column) => column.id === 'c2')
  assert.equal(c2.name, '销售额')
  assert.equal(c2.unit, '元')
  assert.equal(c2.type, 'number')
  assert.equal(c2.role, 'measure')
})

test('xlsx.read profile：列选择/画像/结果缓存', async () => {
  mod.__xlsxTest?.resetOverrides?.()
  const first = await read.run(
    { ref, what: 'profile', sheet: 'Data', cols: 'A,B' },
    {},
  )
  assert.equal(first.what, 'profile')
  assert.equal(first.data.what, 'profile')
  assert.equal(first.data.relation, 'Data')
  assert.equal(first.data.rowCount, 4)
  assert.deepEqual(first.data.columns.map((column) => column.id), ['c0', 'c1'])
  const p0 = first.data.columns.find((column) => column.id === 'c0')
  assert.equal(p0.nonNull, 3)
  assert.equal(p0.nullCount, 1)
  assert.equal(p0.distinctCount, 3)
  assert.equal(Number(p0.min), 45000)
  assert.equal(Number(p0.max), 45002)
  const p1 = first.data.columns.find((column) => column.id === 'c1')
  assert.equal(p1.nonNull, 4)
  assert.equal(p1.distinctCount, 2)
  assert.equal(first.data.coverage.kind, 'exact')
  assert.ok(first.text.includes('c0\t日期'))

  const cachedRun = await read.run({ ref, what: 'profile', sheet: 'Data', cols: 'A,B' }, {})
  assert.equal(cachedRun.data.what, 'profile')
  assert.equal(cachedRun.data.rowCount, 4)
  assert.equal(cachedRun.data.cached, true)
  const cacheFiles = await readdir(join(tempDir, 'analysis-cache'))
  assert.ok(
    cacheFiles.some((name) => name.startsWith('relation-') && name.endsWith('.bin')),
    `服务层应把 L2 relation 缓存落盘：${cacheFiles.join(', ')}`,
  )

  await assert.rejects(
    () => read.run({ ref, what: 'profile', sheet: 'Data', cols: 'Z' }, {}),
    /找不到列/,
  )
})

test('xlsx.read aggregate：spec 别名/JSON/分组/缓存/lineage', async () => {
  mod.__xlsxTest?.resetOverrides?.()
  const total = await read.run(
    {
      ref,
      what: 'aggregate',
      sheet: 'Data',
      spec: JSON.stringify({
        overrides: { columns: { c0: { role: 'measure', unit: '天' } } },
        measures: [
          { col: 'c0', agg: 'sum', as: 'total' },
          { col: '*', agg: 'count', as: 'n' },
        ],
      }),
    },
    {},
  )
  assert.equal(total.what, 'aggregate')
  assert.equal(total.data.what, 'aggregate')
  assert.equal(Number(total.data.rows[0].n), 4)
  assert.equal(Number(total.data.rows[0].total), 135003)
  assert.equal(total.data.coverage.kind, 'exact')
  assert.equal(total.data.coverage.totalRows, 6)
  assert.deepEqual(total.data.lineage.excludedRows, [0, 5])
  assert.match(total.data.sql, /SUM\(t0\."c0"\) AS "total"/)
  assert.ok(total.data.warnings.some((warning) => warning.startsWith('value.cached-formula:')))
  assert.ok(total.data.warnings.some((warning) => warning.startsWith('value.formula-uncached:')))
  assert.ok(total.data.warnings.some((warning) => warning.startsWith('value.skipped-error:')))

  const grouped = await read.run(
    {
      ref,
      what: 'aggregate',
      sheet: 'Data',
      spec: {
        groupBy: [{ col: 'c1' }],
        measures: [{ col: '*', agg: 'count', as: 'n' }],
        orderBy: [{ col: 'n', dir: 'desc' }],
      },
    },
    {},
  )
  assert.equal(grouped.data.rows.length, 2)
  assert.equal(Number(grouped.data.rows[0].n), 3)
  assert.equal(grouped.data.rows[0].c1, '华东')
  assert.equal(Number(grouped.data.rows[1].n), 1)
  assert.equal(grouped.data.rows[1].c1, '华北')
  assert.ok(grouped.data.sql.includes('GROUP BY'))

  const cachedRun = await read.run(
    {
      ref,
      what: 'aggregate',
      sheet: 'Data',
      spec: {
        groupBy: [{ col: 'c1' }],
        measures: [{ col: '*', agg: 'count', as: 'n' }],
        orderBy: [{ col: 'n', dir: 'desc' }],
      },
    },
    {},
  )
  assert.equal(cachedRun.data.cached, true)
  assert.equal(cachedRun.data.rows.length, 2)

  // limit 上限硬封顶：超过 10000 拒绝
  await assert.rejects(
    () =>
      read.run(
        {
          ref,
          what: 'aggregate',
          sheet: 'Data',
          spec: { measures: [{ col: '*', agg: 'count' }], limit: 20_000 },
        },
        {},
      ),
    /超过上限/,
  )
})

test('xlsx.read 分析类命令：有页面租约仍回退磁盘并标 live-edits-not-included', async () => {
  mod.__xlsxTest?.resetOverrides?.()
  const page = workstudio.commands['xlsx.page']
  const pageId = 'page-analysis'
  const call = (op, input = {}, token) =>
    page.run(
      { ref, pageId, ...(token ? { token } : {}), op, input: JSON.stringify(input) },
      {},
    )
  await call('meta')
  await call('open')
  const attached = await call('attach', { pageId })
  try {
    events.length = 0
    const reading = read.run({ ref, what: 'schema', sheet: 'Data' }, {})
    let requestEvent
    for (let attempt = 0; attempt < 300; attempt += 1) {
      requestEvent = events.find((entry) => entry.name === 'request' && entry.data?.type === 'read')
      if (requestEvent) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(requestEvent, '应发出页面 read 请求')
    await call('pending', { id: requestEvent.data.id }, attached.token)
    await call(
      'ack',
      {
        id: requestEvent.data.id,
        ok: false,
        payload: JSON.stringify({
          error: { code: 'command.unsupported', message: '页面 live 快照过大' },
        }),
      },
      attached.token,
    )
    const result = await reading
    assert.equal(result.data.source, 'disk')
    assert.equal(result.data.live, 'disk-fallback')
    assert.ok(result.data.warnings.includes('live-edits-not-included'))
    assert.ok(result.text.includes('live=disk-fallback'))
    assert.match(result.text, /live-edits-not-included/)
  } finally {
    await call('detach', { token: attached.token }).catch(() => undefined)
  }
})
