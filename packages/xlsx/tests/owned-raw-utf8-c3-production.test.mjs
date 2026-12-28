// C3: production opt-in via xlsx.limits (default materialized), config budgets & fallback.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const mod = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const { workstudio, __xlsxTest } = mod
const analyzeCmd = workstudio.commands['xlsx.analyze']
const queryCmd = workstudio.commands['xlsx.query']
const createCmd = workstudio.commands['xlsx.create']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-owned-c3-'))
let limitsOverride = {}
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
  await __xlsxTest?.resetAnalysis?.().catch(() => undefined)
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

function normalize(value) {
  if (typeof value === 'bigint') return value.toString()
  if (Array.isArray(value)) return value.map(normalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v)]))
  }
  return value
}

const rows = [
  ['名称', '金额(元)', '备注'],
  ['\uFEFFA', 1, 'x'],
  ['中华😀', 2, 'y'],
  ['dup', 3, 'x'],
  ['dup', 4, 'y'],
  ['zh', 5, 'z'],
  ['', 6, 'x'],
]
const workbookPath = join(tempDir, 'c3.xlsx')
const workbookRef = pathToFileURL(workbookPath).href
await createCmd.run(
  {
    ref: workbookRef,
    sheets: [
      { name: 'S1', rows },
      { name: 'S2', rows },
    ],
  },
  ctxFor(workbookPath),
)

const aggregateSpec = {
  groupBy: [{ col: 'c0', as: 'k' }],
  measures: [{ col: 'c1', op: 'sum', as: 's' }],
  orderBy: [{ col: 'k', direction: 'asc' }],
}
const sql = 'SELECT c0, COUNT(*) AS n, SUM(c1) AS s FROM "S1" GROUP BY c0 ORDER BY c0 NULLS LAST'

test('C3 生产配置：xlsx.limits 显式 owned-raw-utf8 走 Owned；默认仍 materialized', async () => {
  limitsOverride = { analysisRelationStorageMode: 'owned-raw-utf8' }
  await __xlsxTest.resetAnalysis()
  const ownedProfile = await analyzeCmd.run(
    { ref: workbookRef, what: 'profile', sheet: 'S1', cache: false },
    {},
  )
  assert.equal(ownedProfile.what, 'profile')
  let stats = __xlsxTest.relationCacheStats()
  assert.ok(stats.cachedOwnedRawBytes > 0)
  assert.equal(stats.cacheRetentionBudgetBytes, 512 * 1024 * 1024)

  const ownedAggregate = await analyzeCmd.run(
    { ref: workbookRef, what: 'aggregate', sheet: 'S1', spec: aggregateSpec, cache: false },
    {},
  )
  const ownedQuery = await queryCmd.run(
    { ref: workbookRef, sql, cache: false },
    {},
  )

  limitsOverride = {}
  await __xlsxTest.resetAnalysis()
  const baseProfile = await analyzeCmd.run(
    { ref: workbookRef, what: 'profile', sheet: 'S1', cache: false },
    {},
  )
  stats = __xlsxTest.relationCacheStats()
  assert.equal(stats.cachedOwnedRawBytes, 0, '默认配置必须保持 materialized')
  const baseAggregate = await analyzeCmd.run(
    { ref: workbookRef, what: 'aggregate', sheet: 'S1', spec: aggregateSpec, cache: false },
    {},
  )
  const baseQuery = await queryCmd.run({ ref: workbookRef, sql, cache: false }, {})

  assert.deepEqual(
    normalize(ownedProfile.data.columns),
    normalize(baseProfile.data.columns),
  )
  assert.deepEqual(
    normalize(ownedAggregate.data.rows),
    normalize(baseAggregate.data.rows),
  )
  assert.deepEqual(normalize(ownedQuery.data.rows), normalize(baseQuery.data.rows))
})

test('C3 生产配置：预算由 xlsx.limits 生效；超 per-relation 预算回退；非法模式回落 materialized', async () => {
  limitsOverride = {
    analysisRelationStorageMode: 'owned-raw-utf8',
    analysisOwnedRawCacheMaxBytes: 1024,
  }
  await __xlsxTest.resetAnalysis()
  const profile = await analyzeCmd.run(
    { ref: workbookRef, what: 'profile', sheet: 'S1', cache: false },
    {},
  )
  assert.equal(profile.what, 'profile')
  assert.equal(__xlsxTest.relationCacheStats().cacheRetentionBudgetBytes, 1024)
  assert.ok(__xlsxTest.relationCacheStats().cachedOwnedRawBytes > 0)

  limitsOverride = {
    analysisRelationStorageMode: 'owned-raw-utf8',
    analysisOwnedRawMaxBytesPerRelation: 1,
  }
  await __xlsxTest.resetAnalysis()
  const fallback = await analyzeCmd.run(
    { ref: workbookRef, what: 'profile', sheet: 'S1', cache: false },
    {},
  )
  assert.ok(
    fallback.data.warnings.includes('relation.owned-raw-fallback:budget'),
    `fallback warning 缺失：${fallback.data.warnings.join(',')}`,
  )
  assert.equal(__xlsxTest.relationCacheStats().cachedOwnedRawBytes, 0)

  limitsOverride = { analysisRelationStorageMode: 'not-a-mode' }
  await __xlsxTest.resetAnalysis()
  const invalidMode = await analyzeCmd.run(
    { ref: workbookRef, what: 'profile', sheet: 'S1', cache: false },
    {},
  )
  assert.equal(invalidMode.what, 'profile')
  assert.equal(__xlsxTest.relationCacheStats().cachedOwnedRawBytes, 0)
  assert.equal(
    invalidMode.data.warnings.some((w) => w.startsWith('relation.owned-raw-fallback')),
    false,
  )
})

test('C3 配置数值校验：NaN/±Infinity/小数/超安全整数回落默认，不破坏 owned/fallback', async () => {
  const invalidBudgets = [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    0,
    -1,
  ]
  for (const invalid of invalidBudgets) {
    limitsOverride = {
      analysisRelationStorageMode: 'owned-raw-utf8',
      analysisOwnedRawMaxBytesPerRelation: invalid,
      analysisOwnedRawCacheMaxBytes: invalid,
    }
    await __xlsxTest.resetAnalysis()
    const result = await analyzeCmd.run(
      { ref: workbookRef, what: 'profile', sheet: 'S1', cache: false },
      {},
    )
    assert.equal(result.what, 'profile', `invalid=${String(invalid)}`)
    const stats = __xlsxTest.relationCacheStats()
    assert.equal(
      stats.cacheRetentionBudgetBytes,
      512 * 1024 * 1024,
      `invalid cache budget 应回落默认：${String(invalid)}`,
    )
    assert.ok(
      stats.cachedOwnedRawBytes > 0,
      `invalid per-relation budget 应回落默认 256MiB，而不是回退/崩溃：${String(invalid)}`,
    )
    assert.equal(
      result.data.warnings.some((w) => w.startsWith('relation.owned-raw-fallback')),
      false,
    )
  }
})
