// P1-4：overrides 会话记忆 / 回显、缓存维护入口、xlsx.limits 分析配置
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

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-p14-'))
const overrides = {
  analysisCacheMaxBytes: 1024 * 1024,
  analysisPivotMaxColumns: 1,
  analysisProfileSampleThreshold: 2,
  analysisProfileAutoSampleRows: 2,
}
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
  events: { emit: () => undefined },
  settings: {
    get: (key, fallback) => (key === 'xlsx.limits' ? overrides : fallback),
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

const path = join(tempDir, 'p14.xlsx')
const ref = pathToFileURL(path).href
const regions = ['华东', '华北', '华东', '华南', '华北', '华东', '华南', '华北', '华东', '华北']
const rows = [['地区', '金额(元)', '日期']]
for (let i = 0; i < 10; i += 1)
  rows.push([regions[i], (i + 1) * 10, i % 2 === 0 ? 45000 : 45030])
await createCmd.run({ ref, sheets: [{ name: 'S', rows }] }, ctxFor(path))

const read = (input) => readCmd.run(input, {})

test('overrides 会话记忆：schema/profile/aggregate 回显与 resetOverrides', async () => {
  const withOverride = await read({
    ref,
    what: 'schema',
    sheet: 'S',
    spec: { overrides: { columns: { B: { name: '销售额' } } } },
  })
  const col1 = withOverride.data.columns.find((column) => column.id === 'c1')
  assert.equal(col1.name, '销售额')
  assert.ok(withOverride.data.appliedOverrides.includes('columns:c1'))
  assert.equal(withOverride.data.planVersion, '1')

  const remembered = await read({ ref, what: 'schema', sheet: 'S' })
  assert.equal(remembered.data.columns.find((column) => column.id === 'c1').name, '销售额')
  assert.ok(remembered.data.appliedOverrides.includes('columns:c1'))
  assert.equal(remembered.data.cached, true)

  const profile = await read({ ref, what: 'profile', sheet: 'S' })
  assert.equal(profile.data.columns.find((column) => column.id === 'c1').name, '销售额')
  assert.equal(profile.data.planVersion, '1')
  assert.ok(profile.data.appliedOverrides.includes('columns:c1'))

  const aggregate = await read({
    ref,
    what: 'aggregate',
    sheet: 'S',
    spec: { measures: [{ col: 'c1', agg: 'sum', as: 'total' }] },
  })
  assert.equal(Number(aggregate.data.rows[0].total), 550)
  assert.equal(aggregate.data.planVersion, '1')
  assert.ok(aggregate.data.appliedOverrides.includes('columns:c1'))

  const reset = await read({
    ref,
    what: 'schema',
    sheet: 'S',
    spec: { resetOverrides: true },
  })
  assert.equal(reset.data.columns.find((column) => column.id === 'c1').name, '金额(元)')
  assert.deepEqual(reset.data.appliedOverrides, [])
})

test('xlsx.limits：profile auto 采样阈值与 pivot 最大列数生效', async () => {
  const profile = await read({
    ref,
    what: 'profile',
    sheet: 'S',
    spec: { sample: 'auto' },
  })
  assert.equal(profile.data.sampled, true)
  assert.equal(profile.data.scannedRows, 2)
  assert.equal(profile.data.coverage.kind, 'sampled')

  const pivot = await read({
    ref,
    what: 'aggregate',
    sheet: 'S',
    spec: {
      measures: [{ col: 'c1', agg: 'sum', as: 'sales' }],
      pivot: {
        rows: ['c0'],
        cols: [{ col: 'c2', bucket: 'month' }],
        measure: 'sales',
      },
    },
  })
  assert.deepEqual(pivot.data.pivot.generatedColumns, ['sales_2023_03'])
  assert.equal(pivot.data.pivot.truncatedColumns, true)
  assert.ok(
    pivot.data.warnings.some((warning) => warning.startsWith('aggregate.pivot-columns-truncated')),
  )

  await assert.rejects(
    () =>
      read({
        ref,
        what: 'aggregate',
        sheet: 'S',
        spec: {
          measures: [{ col: 'c1', agg: 'sum', as: 'sales' }],
          pivot: {
            rows: ['c0'],
            cols: [{ col: 'c2', bucket: 'month' }],
            measure: 'sales',
            maxColumns: 2,
          },
        },
      }),
    /maxColumns|1\.\.1/,
  )
})

test('缓存维护：stats / invalidateContentHash / clear 与会话清理', async () => {
  const stats = await mod.__xlsxTest.cacheStats()
  assert.equal(stats.maxBytes, overrides.analysisCacheMaxBytes)
  assert.ok(stats.entries > 0)
  assert.ok(stats.byKind && typeof stats.byKind === 'object')
  assert.ok(stats.maxEntries > 0)
  assert.ok(stats.ttlMs > 0)

  const schemaResult = await read({
    ref,
    what: 'schema',
    sheet: 'S',
    spec: { overrides: { columns: { B: { name: '回显名' } } } },
  })
  const hash = schemaResult.hash
  const removed = await mod.__xlsxTest.invalidateAnalysisCache(hash)
  assert.ok(removed >= 1)
  const afterInvalidate = await read({ ref, what: 'schema', sheet: 'S' })
  assert.equal(
    afterInvalidate.data.columns.find((column) => column.id === 'c1').name,
    '金额(元)',
    '内容哈希失效应同时清理 overrides 会话记忆',
  )
  await mod.__xlsxTest.clearAnalysisCache()
  const cleared = await mod.__xlsxTest.cacheStats()
  assert.equal(cleared.entries, 0)
  mod.__xlsxTest.resetOverrides()
})
