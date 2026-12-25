// Phase 0.5-D：主进程↔wasm-worker 二进制导出通道
// 验证：worker 独立 WASM 路径 / exportNext transfer + free / 包装层连续性校验 /
// maxBytes 覆盖 / cancel / exportNext 超时 pending reject + worker 自愈 /
// 进程内回退引擎 exportNext 路径。
import assert from 'node:assert/strict'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { after, test } from 'node:test'

import { build } from 'esbuild'
import { writeExportRelationFixture } from './helpers/export-relation-fixture.mjs'
import { generateLargeXlsx } from '../scripts/generate-large-xlsx.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const workRoot = await mkdtemp(join(tmpdir(), 'xlsx-export-worker-'))
const fixturePath = join(workRoot, 'semantic.xlsx')
await writeExportRelationFixture(fixturePath)
const largePath = join(workRoot, 'large.xlsx')
await generateLargeXlsx(largePath, { rows: 5000, cols: 20 })

// 把 wasm.ts + export-relation.ts + scope.ts 打成独立 bundle，放到临时目录，
// 旁边放 wasm-worker.mjs 与 xlsx-engine.wasm（wasmArtifactPath 相对 bundle 定位）。
const bundleEntry = join(workRoot, 'bundle-entry.ts')
await writeFile(
  bundleEntry,
  [
    `export * from ${JSON.stringify(join(root, 'src/engine/wasm.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/export-relation.ts').replace(/\\/g, '/'))};`,
    `export { setScope, clearScope } from ${JSON.stringify(join(root, 'src/engine/scope.ts').replace(/\\/g, '/'))};`,
  ].join('\n'),
)
const bundlePath = join(workRoot, 'wasm-bundle.mjs')
await build({
  entryPoints: [bundleEntry],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile: bundlePath,
  external: ['node:*'],
  logLevel: 'error',
})
await copyFile(join(root, 'dist/wasm-worker.mjs'), join(workRoot, 'wasm-worker.mjs'))
await copyFile(join(root, 'dist/xlsx-engine.wasm'), join(workRoot, 'xlsx-engine.wasm'))

const mod = await import(pathToFileURL(bundlePath).href)

after(async () => {
  try {
    mod.clearScope?.()
    mod.resetWasmEngine?.()
  } catch {
    /* ignore */
  }
  await rm(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const isNullOf = async (column, row) => {
  // isXrb1CellNull 未从 bundle-entry 重导出时，用列语义判断
  if (column.type === 'null') return true
  if (column.type === 'utf8') return column.values[row] === null
  if (column.type === 'mixed') return column.kinds[row] === 0 || column.kinds[row] === 5
  if (!column.validity) return false
  return ((column.validity[row >> 3] >> (row & 7)) & 1) === 0
}

async function collectWithNulls(engine, descriptor, options) {
  const batches = []
  for await (const batch of mod.iterateExportRelation(engine, descriptor, options)) batches.push(batch)
  const columnCount = descriptor.columnCount
  const values = Array.from({ length: columnCount }, () => [])
  const nulls = Array.from({ length: columnCount }, () => [])
  for (const batch of batches) {
    for (let col = 0; col < columnCount; col += 1) {
      const column = batch.columns[col]
      for (let row = 0; row < batch.rowCount; row += 1) {
        const isNull = await isNullOf(column, row)
        nulls[col].push(isNull)
        if (column.type === 'mixed' || column.type === 'utf8') values[col].push(column.values[row])
        else if (column.type === 'null') values[col].push(null)
        else values[col].push(isNull ? null : column.values[row])
      }
    }
  }
  return { batches, values, nulls }
}

test('worker 路径：exportNext 二进制 transfer/free + 包装层校验 + maxBytes/cancel', async () => {
  mod.setScope({ pluginId: 'xlsx', tempDir: workRoot, dataDir: workRoot })
  const engine = await mod.loadWasmEngine(workRoot)
  assert.ok(engine, 'wasm 引擎应可用')
  assert.equal(engine.background, true, '主线程应走 worker_threads 路径')
  assert.equal(engine.exportAbiVersion?.(), 1)
  assert.equal(typeof engine.exportNext, 'function')

  const guestPath = await engine.writeTemp('semantic.xlsx', await readFile(fixturePath))
  const meta = await engine.invoke({
    version: 1,
    requestId: 'open-1',
    command: 'open',
    path: guestPath,
    progressive: false,
  })
  const dataSheet = meta.sheets.find((sheet) => sheet.name === 'Data')
  assert.ok(dataSheet)

  const descriptor = await mod.beginExportRelation(engine, {
    sessionId: meta.sessionId,
    sheetId: dataSheet.id,
    range: { startRow: 0, endRow: 5, startColumn: 0, endColumn: 4 },
    options: {
      includeFormula: true,
      includeCachedValue: true,
      preserveErrors: true,
      includeStyleIndex: true,
      dateSystem: 'auto',
    },
    columnTypes: [
      { column: 0, type: 'float64' },
      { column: 1, type: 'utf8' },
      { column: 2, type: 'float64' },
      { column: 3, type: 'mixed' },
      { column: 4, type: 'mixed' },
    ],
    batchRows: 3,
    maxBytes: 64 * 1024,
  })
  assert.equal(descriptor.totalRows, 6)
  assert.equal(descriptor.columnCount, 10)

  const { batches, values, nulls } = await collectWithNulls(engine, descriptor)
  assert.equal(batches.length, 2)
  assert.deepEqual(
    batches.map((batch) => [batch.sequence, batch.rowOffset, batch.rowCount, batch.done]),
    [
      [0, 0, 3, false],
      [1, 3, 3, true],
    ],
  )
  assert.equal(values[1][5], '')
  assert.equal(nulls[1][5], false)
  assert.equal(values[3][1], 201)
  assert.equal(nulls[3][2], true)
  assert.equal(values[0][1], 45000)
  assert.deepEqual(values[5], [0n, 1n, 1n, 0n, 1n, 0n])
  assert.deepEqual(values[8], [0n, 0n, 0n, 0n, 0n, 0n])
  const side = batches.flatMap((batch) => batch.sideRecords)
  assert.ok(side.some((record) => record.kind === mod.Xrb1SideKind?.Formula) || side.length > 0)
  assert.ok(side.some((record) => record.aux === '=C2*2'))

  // maxBytes 覆盖：worker 路径多帧且每帧 ≤ 1536
  const override = await mod.beginExportRelation(engine, {
    sessionId: meta.sessionId,
    sheetId: dataSheet.id,
    range: { startRow: 0, endRow: 5, startColumn: 0, endColumn: 4 },
    options: { includeStyleIndex: true },
    batchRows: 6,
    maxBytes: 64 * 1024,
  })
  const shrunk = await collectWithNulls(engine, override, { maxBytes: 1536 })
  assert.ok(shrunk.batches.length > 1, 'maxBytes=1536 应触发多帧')
  assert.equal(shrunk.batches.reduce((sum, batch) => sum + batch.rowCount, 0), 6)
  assert.equal(shrunk.values[0][1], 45000)
  assert.deepEqual(shrunk.values[5], [0n, 1n, 1n, 0n, 1n, 0n])

  // cancel：下一帧为 cancelled 终态
  const cancelled = await mod.beginExportRelation(engine, {
    sessionId: meta.sessionId,
    sheetId: dataSheet.id,
    range: { startRow: 0, endRow: 5, startColumn: 0, endColumn: 4 },
    batchRows: 2,
  })
  await mod.cancelExportRelation(engine, cancelled.exportId)
  const cancelFrames = []
  for await (const batch of mod.iterateExportRelation(engine, cancelled)) cancelFrames.push(batch)
  assert.equal(cancelFrames.length, 1)
  assert.equal(cancelFrames[0].status, 'cancelled')
  assert.equal(cancelFrames[0].done, true)

  await mod.releaseExportRelation(engine, descriptor.exportId)
  await mod.releaseExportRelation(engine, override.exportId)
  await mod.releaseExportRelation(engine, cancelled.exportId)
  mod.resetWasmEngine()
})

test('exportNext 超时：pending Promise 必须 reject，worker 可重启恢复', async () => {
  const scope = { pluginId: 'xlsx', tempDir: workRoot, dataDir: workRoot }
  mod.setScope(scope)
  mod.resetWasmEngine()
  const engine = await mod.loadWasmEngine(workRoot)
  assert.ok(engine)
  assert.equal(engine.background, true)

  const guestPath = await engine.writeTemp('large.xlsx', await readFile(largePath))
  const meta = await engine.invoke({
    version: 1,
    requestId: 'open-large',
    command: 'open',
    path: guestPath,
    progressive: false,
  })
  const sheet = meta.sheets[0]
  const descriptor = await mod.beginExportRelation(engine, {
    sessionId: meta.sessionId,
    sheetId: sheet.id,
    range: { startRow: 0, endRow: 4999, startColumn: 0, endColumn: 19 },
    batchRows: 8192,
    maxBytes: 16 * 1024 * 1024,
    columnTypes: Array.from({ length: 20 }, (_, column) => ({ column, type: 'float64' })),
  })

  // 注入极短 exportNext 超时
  mod.setScope({
    ...scope,
    settings: {
      get: (key, fallback) =>
        key === 'xlsx.limits' ? { timeouts: { exportNext: 1 } } : fallback,
    },
  })
  const started = Date.now()
  await assert.rejects(
    () => engine.exportNext(descriptor.exportId, descriptor.maxBytes),
    (error) => {
      assert.equal(error.code, 'engine.timeout', `实际错误：${error.code} ${error.message}`)
      return true
    },
  )
  assert.ok(Date.now() - started < 5000)

  // 恢复默认 limits，worker 应能重建
  mod.setScope(scope)
  const restarted = await mod.loadWasmEngine(workRoot)
  assert.ok(restarted, '超时清理后应能重建引擎')
  assert.notEqual(restarted, engine)
  assert.equal(restarted.background, true)
  assert.equal(restarted.exportAbiVersion?.(), 1)
  const guest2 = await restarted.writeTemp('semantic.xlsx', await readFile(fixturePath))
  const meta2 = await restarted.invoke({
    version: 1,
    requestId: 'open-2',
    command: 'open',
    path: guest2,
    progressive: false,
  })
  const dataSheet = meta2.sheets.find((sheet2) => sheet2.name === 'Data')
  const d2 = await mod.beginExportRelation(restarted, {
    sessionId: meta2.sessionId,
    sheetId: dataSheet.id,
    range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 },
  })
  const frames = await mod.collectExportRelation(restarted, d2)
  assert.equal(frames.length, 1)
  assert.equal(frames[0].status, 'ok')
  await mod.releaseExportRelation(restarted, d2.exportId)
  mod.resetWasmEngine()
})

test('进程内回退引擎 exportNext 路径（worker_thread 内 isMainThread=false）', async () => {
  const runner = join(workRoot, 'inproc-runner.mjs')
  await writeFile(
    runner,
    `
import { parentPort, workerData } from 'node:worker_threads'
import { readFile } from 'node:fs/promises'
const mod = await import(workerData.bundleUrl)
mod.setScope({ pluginId: 'xlsx', tempDir: workerData.tempDir, dataDir: workerData.tempDir })
try {
  const engine = await mod.loadWasmEngine(workerData.tempDir)
  const guest = await engine.writeTemp('semantic.xlsx', await readFile(workerData.fixturePath))
  const meta = await engine.invoke({
    version: 1,
    requestId: 'open-inproc',
    command: 'open',
    path: guest,
    progressive: false,
  })
  const dataSheet = meta.sheets.find((sheet) => sheet.name === 'Data')
  const descriptor = await mod.beginExportRelation(engine, {
    sessionId: meta.sessionId,
    sheetId: dataSheet.id,
    range: { startRow: 0, endRow: 5, startColumn: 0, endColumn: 4 },
    batchRows: 4,
  })
  const batches = await mod.collectExportRelation(engine, descriptor)
  await mod.releaseExportRelation(engine, descriptor.exportId)
  parentPort.postMessage({
    ok: true,
    background: engine.background,
    exportAbiVersion: engine.exportAbiVersion(),
    rows: batches.reduce((sum, batch) => sum + batch.rowCount, 0),
    frames: batches.length,
    status: batches[0]?.status,
    done: batches[batches.length - 1]?.done,
  })
  mod.resetWasmEngine()
} catch (error) {
  parentPort.postMessage({ ok: false, error: String(error?.stack ?? error) })
}
`,
  )
  const result = await new Promise((resolve, reject) => {
    const worker = new Worker(pathToFileURL(runner), {
      workerData: {
        bundleUrl: pathToFileURL(bundlePath).href,
        tempDir: workRoot,
        fixturePath,
      },
    })
    const timer = setTimeout(() => {
      void worker.terminate()
      reject(new Error('进程内引擎测试超时'))
    }, 20_000)
    worker.on('message', (message) => {
      clearTimeout(timer)
      void worker.terminate()
      resolve(message)
    })
    worker.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
  assert.equal(result.ok, true, result.error)
  assert.equal(result.background, false, 'worker_thread 内应走进程内 WASI 回退')
  assert.equal(result.exportAbiVersion, 1)
  assert.equal(result.rows, 6)
  assert.equal(result.frames, 2)
  assert.equal(result.status, 'ok')
  assert.equal(result.done, true)
})
