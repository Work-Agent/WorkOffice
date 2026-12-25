// CSV 分析直读 + 基线持久化 + 规范化 ref/session 复用：
// 1) query/diagnose 在 CSV 上直接构建列式 Relation（不经 XLSX 基线/wasm open）；
// 2) analyze schema（旧通用路径）仍物化并持久化 CSV 基线，未编码/百分号编码 URL 共享同一 wasm 会话。
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const mod = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const { workstudio } = mod
const queryCmd = workstudio.commands['xlsx.query']
const diagnoseCmd = workstudio.commands['xlsx.diagnose']
const analyzeCmd = workstudio.commands['xlsx.analyze']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-csv-cache-'))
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

async function makeCsv(name) {
  const filename = `${name}.csv`
  const path = join(tempDir, filename)
  const rawRef = 'file:///' + path.replaceAll('\\', '/')
  const encodedRef = pathToFileURL(path).href
  assert.notEqual(rawRef, encodedRef, '测试文件名需产生编码差异')
  await writeFile(
    path,
    '地区,金额(元)\n华东,100\n华北,200\n华东,50\n',
    'utf8',
  )
  return { path, rawRef, encodedRef, sheetName: name }
}

test('CSV 分析直读：query/diagnose 直接构建 Relation，不打开 wasm/不物化 XLSX 基线', async () => {
  const { rawRef, encodedRef, sheetName } = await makeCsv('订单明细')
  mod.__xlsxTest.resetSessions?.()

  const query = await queryCmd.run(
    { ref: rawRef, sql: `SELECT COUNT(*) AS n, SUM("c1") AS total FROM "${sheetName}"` },
    {},
  )
  assert.equal(query.data.complete, true)
  assert.equal(Number(query.data.rows[0].n), 3)
  assert.equal(Number(query.data.rows[0].total), 350)
  assert.deepEqual(mod.__xlsxTest.sessionKeys(), [], 'CSV query 不应打开 wasm 会话')
  // 直接 CSV 路径不物化 XLSX 基线（无持久化基线文件）
  const cacheDir = join(tempDir, 'analysis-cache', 'csv-baseline')
  assert.deepEqual(await readdir(cacheDir).catch(() => []), [])

  // 编码 URL 诊断同样直读，不依赖 wasm 会话
  const diag = await diagnoseCmd.run(
    { ref: encodedRef, sheet: sheetName, cols: 'c1' },
    {},
  )
  assert.equal(diag.data.relation, sheetName)
  assert.equal(diag.data.totalIssues, 0)
  assert.deepEqual(mod.__xlsxTest.sessionKeys(), [])

  // sources[].ref 规范化：返回的 Relation source.ref 与主 ref 的规范形式一致
  const sourced = await queryCmd.run(
    {
      ref: encodedRef,
      sources: [{ name: 'orders', ref: rawRef }],
      sql: 'SELECT COUNT(*) AS n FROM "orders"',
    },
    {},
  )
  assert.equal(Number(sourced.data.rows[0].n), 3)
  assert.equal(sourced.data.execution.relations[0].ref, encodedRef)
  assert.deepEqual(mod.__xlsxTest.sessionKeys(), [])
})

test('CSV 基线持久化与规范化会话键：显式 range 的通用路径复用基线缓存，clearAnalysisCache 清理', async () => {
  const { rawRef, encodedRef, sheetName } = await makeCsv('客户明细')
  mod.__xlsxTest.resetSessions?.()

  const schema = await analyzeCmd.run(
    { ref: rawRef, what: 'schema', sheet: sheetName, range: 'A1:B4' },
    {},
  )
  assert.equal(schema.data.columns.length, 2)
  const keysAfterFirst = mod.__xlsxTest.sessionKeys()
  assert.equal(keysAfterFirst.length, 1)
  assert.equal(keysAfterFirst[0].startsWith(encodedRef), true, '会话键应使用规范化编码 URL')

  const cacheDir = join(tempDir, 'analysis-cache', 'csv-baseline')
  const files = await readdir(cacheDir)
  assert.equal(files.length, 1)
  assert.equal(files[0], `csv-baseline-v1-${schema.hash}.xlsx`)

  // 编码 URL 复用同一规范化 wasm 会话（不新增 session）
  const schema2 = await analyzeCmd.run(
    { ref: encodedRef, what: 'schema', sheet: sheetName, range: 'A1:B4' },
    {},
  )
  assert.equal(schema2.data.columns.length, 2)
  assert.equal(mod.__xlsxTest.sessionKeys().length, 1)

  await mod.__xlsxTest.clearAnalysisCache()
  const remaining = await readdir(cacheDir).catch(() => [])
  assert.equal(remaining.length, 0)
})
