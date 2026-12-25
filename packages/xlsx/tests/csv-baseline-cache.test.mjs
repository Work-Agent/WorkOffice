// CSV 物化基线持久化 + 规范化 ref/session 复用：
// 1) 同一 CSV 以未编码/百分号编码 file URL 调用时共享 wasm 会话与基线缓存；
// 2) CSV → XLSX 物化基线写入 dataDir/analysis-cache/csv-baseline，供后续进程复用。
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

test('CSV ref 规范化：未编码与百分号编码 file URL 共享同一 wasm 会话与基线缓存', async () => {
  const filename = '订单明细.csv'
  const path = join(tempDir, filename)
  const rawRef = 'file:///' + path.replaceAll('\\', '/')
  const encodedRef = pathToFileURL(path).href
  assert.notEqual(rawRef, encodedRef, '测试文件名需产生编码差异')
  await writeFile(
    path,
    '地区,金额\n华东,100\n华北,200\n华东,50\n',
    'utf8',
  )

  const first = await queryCmd.run(
    { ref: rawRef, sql: 'SELECT COUNT(*) AS n FROM "订单明细"' },
    {},
  )
  assert.equal(first.data.complete, true)
  assert.equal(Number(first.data.rows[0].n), 3)
  const keysAfterFirst = mod.__xlsxTest.sessionKeys()
  assert.equal(keysAfterFirst.length, 1)
  assert.equal(keysAfterFirst[0].startsWith(encodedRef), true, '会话键应使用规范化编码 URL')

  // 持久化基线：按 CSV contentHash 写入 analysis-cache/csv-baseline/
  const cacheDir = join(tempDir, 'analysis-cache', 'csv-baseline')
  const files = await readdir(cacheDir)
  assert.equal(files.length, 1)
  assert.equal(files[0], `csv-baseline-v1-${first.hash}.xlsx`)

  // 同一文件换用编码 URL 诊断：不应增加 wasm 会话（复用同一会话 + L2 relation）
  const diag = await diagnoseCmd.run(
    { ref: encodedRef, sheet: '订单明细', cols: 'c1' },
    {},
  )
  assert.equal(diag.data.relation, '订单明细')
  assert.equal(diag.data.totalIssues, 0)
  assert.equal(mod.__xlsxTest.sessionKeys().length, 1)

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

  // 缓存维护：clearAnalysisCache 同时清空 CSV 基线持久化目录。
  await mod.__xlsxTest.clearAnalysisCache()
  const remaining = await readdir(cacheDir).catch(() => [])
  assert.equal(remaining.length, 0)
})
