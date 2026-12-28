// P3-B: Service-level LRU eviction + in-flight query (owned relations).
// T1 A cached -> T2 A query paused after registration -> T3 B cached -> T4 C cached ->
// T5 LRU evicts A -> T6 resume A -> T7 results correct -> T8 A collectible after query.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'
import v8 from 'node:v8'
import vm from 'node:vm'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const mod = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const { workstudio, __xlsxTest } = mod
const createCmd = workstudio.commands['xlsx.create']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-owned-p3-cache-'))
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
  events: { emit: () => undefined },
})
after(async () => {
  __xlsxTest?.setAnalysisTestHooks?.(null)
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

v8.setFlagsFromString('--expose_gc')
const gc = vm.runInNewContext('gc')

const sheetRows = {
  S1: [
    ['名称', '金额(元)'],
    ['\uFEFFA', 1],
    ['B', 2],
    ['A', 3],
  ],
  S2: [
    ['名称', '金额(元)'],
    ['C', 10],
    ['D', 20],
    ['C', 30],
    ['D', 40],
  ],
  S3: [
    ['名称', '金额(元)'],
    ['E', 5],
    ['F', 6],
    ['E', 7],
  ],
}
const workbookPath = join(tempDir, 'p3-cache.xlsx')
const workbookRef = pathToFileURL(workbookPath).href
await createCmd.run(
  {
    ref: workbookRef,
    sheets: Object.entries(sheetRows).map(([name, rows]) => ({ name, rows })),
  },
  ctxFor(workbookPath),
)

const ownedOptions = { cache: false, relationStorageMode: 'owned-raw-utf8' }
const sqlFor = (sheet) => `SELECT COUNT(*) AS n, SUM(c1) AS s FROM "${sheet}"`

async function waitUntil(predicate, label, timeoutMs = 8000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`等待超时：${label}`)
}

async function collectable(weakRef, timeoutMs = 5000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    await new Promise((resolve) => setImmediate(resolve))
    gc()
    gc()
    if (weakRef.deref() === undefined) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return weakRef.deref() === undefined
}

test('P3-B 服务级 LRU 淘汰在途查询：A 查询暂停时被 B/C 淘汰，恢复后结果正确，查询结束 A 可回收', async () => {
  await __xlsxTest.resetAnalysis()

  // T1：预热并缓存 Owned Relation A（S1）。
  const warmA = await __xlsxTest.analysisWithOptions(
    workbookRef,
    'query',
    { sheet: 'S1', sql: sqlFor('S1') },
    ownedOptions,
  )
  assert.equal(Number(warmA.envelope.data.rows[0].n), 3)
  assert.equal(Number(warmA.envelope.data.rows[0].s), 6)
  let stats = __xlsxTest.relationCacheStats()
  assert.equal(stats.entries, 1)
  const bytesA = stats.cachedOwnedRawBytes
  assert.ok(bytesA > 0)

  const cachedNames = []
  const cachedBytes = new Map()
  const evictedNames = []
  let pausedOnce = false
  let weakA = null
  let enteredResolve
  const entered = new Promise((resolve) => {
    enteredResolve = resolve
  })
  let gateResolve
  const gate = new Promise((resolve) => {
    gateResolve = resolve
  })

  __xlsxTest.setAnalysisTestHooks({
    onRelationCached(relation) {
      cachedNames.push(relation.name)
      cachedBytes.set(relation.name, relation.ownedRawBytes ?? 0)
    },
    onRelationEvicted(relation) {
      evictedNames.push(relation.name)
    },
    async beforeQueryExecute(relations, sql) {
      if (!pausedOnce && sql.includes('"S1"')) {
        pausedOnce = true
        const s1Relation = relations.find((relation) => relation.name === 'S1')
        assert.ok(s1Relation, '查询应已持有 S1 Relation')
        weakA = new WeakRef(s1Relation)
        enteredResolve()
        await gate
      }
    },
  })

  let queryA
  let queryB
  let queryC
  try {
    // T2：开始 A 查询，停在注册完成后、SQL 执行前（占住 withDuckDb 队列）。
    queryA = __xlsxTest.analysisWithOptions(
      workbookRef,
      'query',
      { sheet: 'S1', sql: sqlFor('S1') },
      ownedOptions,
    )
    await entered
    assert.equal(pausedOnce, true)
    assert.ok(weakA && weakA.deref() !== undefined, '暂停期间 A 必须仍被查询候选持有')
    stats = __xlsxTest.relationCacheStats()
    assert.equal(stats.entries, 1)

    // T3：创建/缓存 B（S2）；B 的 DuckDB 执行排在 A 后面，但 relationFor 淘汰逻辑在队列外完成。
    queryB = __xlsxTest.analysisWithOptions(
      workbookRef,
      'query',
      { sheet: 'S2', sql: sqlFor('S2') },
      ownedOptions,
    )
    await waitUntil(() => cachedNames.includes('S2'), 'B relation cached')
    stats = __xlsxTest.relationCacheStats()
    assert.equal(stats.entries, 2)
    assert.deepEqual(evictedNames, [])

    // T4：创建/缓存 C（S3），条目数上限 2 触发 LRU 淘汰最旧 A。
    queryC = __xlsxTest.analysisWithOptions(
      workbookRef,
      'query',
      { sheet: 'S3', sql: sqlFor('S3') },
      ownedOptions,
    )
    await waitUntil(
      () => cachedNames.includes('S3') && evictedNames.includes('S1'),
      'C cached and A evicted',
    )
    stats = __xlsxTest.relationCacheStats()
    assert.equal(stats.entries, 2)
    assert.deepEqual(evictedNames, ['S1'])
    assert.equal(cachedBytes.get('S2') > 0, true)
    assert.equal(cachedBytes.get('S3') > 0, true)
    assert.equal(
      stats.cachedOwnedRawBytes,
      cachedBytes.get('S2') + cachedBytes.get('S3'),
      '淘汰后缓存字节只包含 B+C，不包含 A',
    )
    // 淘汰只移除缓存持有；在途查询仍持有 A 强引用。
    assert.ok(weakA.deref() !== undefined, 'LRU 淘汰后、查询结束前 A 仍应由在途查询持有')

    // T6/T7：恢复 A，A/B/C 查询全部完成且结果正确。
    gateResolve()
    const [resultA, resultB, resultC] = await Promise.all([queryA, queryB, queryC])
    assert.equal(Number(resultA.envelope.data.rows[0].n), 3)
    assert.equal(Number(resultA.envelope.data.rows[0].s), 6)
    assert.equal(Number(resultB.envelope.data.rows[0].n), 4)
    assert.equal(Number(resultB.envelope.data.rows[0].s), 100)
    assert.equal(Number(resultC.envelope.data.rows[0].n), 3)
    assert.equal(Number(resultC.envelope.data.rows[0].s), 18)
    for (const result of [resultA, resultB, resultC]) {
      assert.equal(result.envelope.data.success, true)
      assert.equal(result.envelope.data.complete, true)
      assert.equal(
        result.envelope.warnings.some((warning) =>
          warning.startsWith('relation.owned-raw-fallback'),
        ),
        false,
      )
    }
    stats = __xlsxTest.relationCacheStats()
    assert.equal(stats.entries, 2)
    assert.equal(stats.cachedOwnedRawBytes, cachedBytes.get('S2') + cachedBytes.get('S3'))
  } finally {
    gateResolve?.()
    __xlsxTest.setAnalysisTestHooks(null)
  }

  // T8：查询结束且撤掉测试 hook 后，A 不再被服务/查询/缓存持有，可被 GC 回收。
  assert.ok(weakA)
  assert.equal(await collectable(weakA), true, 'A 的 Relation/Owned buffers 查询结束后应可回收')
  stats = __xlsxTest.relationCacheStats()
  assert.equal(stats.entries, 2)
  assert.equal(stats.cachedOwnedRawBytes, cachedBytes.get('S2') + cachedBytes.get('S3'))

  // 缓存仍可正常服务后续请求（B/C 命中不重新走 fallback；S1 可重新构建）。
  const afterS1 = await __xlsxTest.analysisWithOptions(
    workbookRef,
    'query',
    { sheet: 'S1', sql: sqlFor('S1') },
    ownedOptions,
  )
  assert.equal(Number(afterS1.envelope.data.rows[0].n), 3)
  assert.equal(Number(afterS1.envelope.data.rows[0].s), 6)
})
