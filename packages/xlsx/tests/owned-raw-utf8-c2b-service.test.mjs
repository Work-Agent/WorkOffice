// C2-B service integration PoC: owned opt-in through Profile/Aggregate/Query,
// memory LRU retention budget, concurrent cache eviction safety, budget fallback.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const mod = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const { workstudio, __xlsxTest } = mod
const createCmd = workstudio.commands['xlsx.create']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-owned-c2b-service-'))
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
  events: { emit: () => undefined },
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

const workbookPath = join(tempDir, 'owned-service.xlsx')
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

const structuredSpec = {
  groupBy: [{ col: 'c0', as: 'k' }],
  measures: [{ col: 'c1', op: 'sum', as: 's' }],
  orderBy: [{ col: 'k', direction: 'asc' }],
}
const sql = 'SELECT c0, COUNT(*) AS n, SUM(c1) AS s FROM "S1" GROUP BY c0 ORDER BY c0 NULLS LAST'

test('C2-B service：Profile / Aggregate / Query owned 与 materialized 逐值一致；缓存持有 owned bytes', async () => {
  await __xlsxTest.resetAnalysis()
  const baseProfile = await __xlsxTest.analysisWithOptions(
    workbookRef,
    'profile',
    { sheet: 'S1' },
    { cache: false },
  )
  const ownedProfile = await __xlsxTest.analysisWithOptions(
    workbookRef,
    'profile',
    { sheet: 'S1' },
    { cache: false, relationStorageMode: 'owned-raw-utf8' },
  )
  assert.deepEqual(
    normalize(ownedProfile.envelope.data.columns),
    normalize(baseProfile.envelope.data.columns),
  )
  assert.equal(ownedProfile.envelope.data.rowCount, baseProfile.envelope.data.rowCount)
  const stats = __xlsxTest.relationCacheStats()
  assert.ok(stats.cachedOwnedRawBytes > 0, 'owned Relation 应进入内存 LRU 并按字节统计')
  assert.equal(stats.pendingOwnedRawBytes, 0)
  assert.ok(stats.peakPendingOwnedRawBytes > 0)
  assert.equal(stats.liveOwnedRawBytes, null)
  assert.equal(stats.peakOwnedRawBytes, null)
  assert.equal(ownedProfile.envelope.warnings.some((w) => w.startsWith('relation.owned-raw-fallback')), false)

  const baseAgg = await __xlsxTest.analysisWithOptions(
    workbookRef,
    'aggregate',
    { sheet: 'S1', spec: structuredSpec },
    { cache: false },
  )
  const ownedAgg = await __xlsxTest.analysisWithOptions(
    workbookRef,
    'aggregate',
    { sheet: 'S1', spec: structuredSpec },
    { cache: false, relationStorageMode: 'owned-raw-utf8' },
  )
  assert.deepEqual(normalize(ownedAgg.envelope.data.rows), normalize(baseAgg.envelope.data.rows))

  const baseQuery = await __xlsxTest.analysisWithOptions(
    workbookRef,
    'query',
    { sql },
    { cache: false },
  )
  const ownedQuery = await __xlsxTest.analysisWithOptions(
    workbookRef,
    'query',
    { sql },
    { cache: false, relationStorageMode: 'owned-raw-utf8' },
  )
  assert.deepEqual(normalize(ownedQuery.envelope.data.rows), normalize(baseQuery.envelope.data.rows))
})


test('C2-B service：LRU owned 字节预算淘汰 + 并发/在途查询强引用安全', async () => {
  await __xlsxTest.resetAnalysis()
  const one = await __xlsxTest.analysisWithOptions(
    workbookRef,
    'profile',
    { sheet: 'S1' },
    { cache: false, relationStorageMode: 'owned-raw-utf8' },
  )
  assert.equal(one.envelope.what, 'profile')
  const bytes = __xlsxTest.relationCacheStats().cachedOwnedRawBytes
  assert.ok(bytes > 0)
  await __xlsxTest.resetAnalysis()
  const budget = bytes

  const first = await __xlsxTest.analysisWithOptions(
    workbookRef,
    'profile',
    { sheet: 'S1' },
    {
      cache: false,
      relationStorageMode: 'owned-raw-utf8',
      ownedRawCacheMaxBytes: budget,
    },
  )
  assert.equal(first.envelope.what, 'profile')
  let stats = __xlsxTest.relationCacheStats()
  assert.equal(stats.entries, 1)
  assert.equal(stats.cachedOwnedRawBytes, bytes)
  assert.equal(stats.cacheRetentionBudgetBytes, budget)

  const second = await __xlsxTest.analysisWithOptions(
    workbookRef,
    'profile',
    { sheet: 'S2' },
    {
      cache: false,
      relationStorageMode: 'owned-raw-utf8',
      ownedRawCacheMaxBytes: budget,
    },
  )
  assert.equal(second.envelope.what, 'profile')
  stats = __xlsxTest.relationCacheStats()
  assert.equal(stats.entries, 1, '超出 LRU owned 字节预算必须淘汰最旧 Relation')
  assert.equal(stats.cachedOwnedRawBytes, bytes)
  assert.ok(stats.cachedOwnedRawBytes <= budget)

  // 并发：淘汰不使在途查询持有的 Relation 失效；两个请求都成功且结果完整。
  await __xlsxTest.resetAnalysis()
  const [p1, p2] = await Promise.all([
    __xlsxTest.analysisWithOptions(
      workbookRef,
      'profile',
      { sheet: 'S1' },
      {
        cache: false,
        relationStorageMode: 'owned-raw-utf8',
        ownedRawCacheMaxBytes: budget,
      },
    ),
    __xlsxTest.analysisWithOptions(
      workbookRef,
      'profile',
      { sheet: 'S2' },
      {
        cache: false,
        relationStorageMode: 'owned-raw-utf8',
        ownedRawCacheMaxBytes: budget,
      },
    ),
  ])
  assert.equal(p1.envelope.what, 'profile')
  assert.equal(p2.envelope.what, 'profile')
  assert.equal(p1.envelope.data.rowCount, rows.length - 1)
  assert.equal(p2.envelope.data.rowCount, rows.length - 1)
  stats = __xlsxTest.relationCacheStats()
  assert.ok(stats.entries <= 1)
  assert.ok(stats.cachedOwnedRawBytes <= budget)
  assert.equal(stats.pendingOwnedRawBytes, 0)
})

test('C2-B service：预算超限回退 materialized，结果一致并带 fallback warning', async () => {
  await __xlsxTest.resetAnalysis()
  const base = await __xlsxTest.analysisWithOptions(
    workbookRef,
    'profile',
    { sheet: 'S1' },
    { cache: false },
  )
  const fallback = await __xlsxTest.analysisWithOptions(
    workbookRef,
    'profile',
    { sheet: 'S1' },
    {
      cache: false,
      relationStorageMode: 'owned-raw-utf8',
      ownedRawMaxBytesPerRelation: 1,
    },
  )
  assert.deepEqual(
    normalize(fallback.envelope.data.columns),
    normalize(base.envelope.data.columns),
  )
  assert.ok(
    fallback.envelope.warnings.includes('relation.owned-raw-fallback:budget'),
    `fallback warning 缺失：${fallback.envelope.warnings.join(',')}`,
  )
  const stats = __xlsxTest.relationCacheStats()
  assert.equal(stats.cachedOwnedRawBytes, 0)
  assert.equal(stats.pendingOwnedRawBytes, 0)
})
