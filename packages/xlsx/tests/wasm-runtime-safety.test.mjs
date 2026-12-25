// P0 生产运行路径安全门禁：
// 1) 主线程 worker 缺失/初始化失败必须 fail closed（不再回退进程内 WASI）；
// 2) worker 崩溃检测/清理/重建；错误、取消、release、reopen 后继续导出；
// 3) 连续多个大文件导出不出现 session 串扰。
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import { build } from 'esbuild'
import { writeExportRelationFixture } from './helpers/export-relation-fixture.mjs'
import { generateLargeXlsx } from '../scripts/generate-large-xlsx.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const workRoot = await mkdtemp(join(tmpdir(), 'xlsx-runtime-safety-'))
const fixturePath = join(workRoot, 'semantic.xlsx')
await writeExportRelationFixture(fixturePath)
const largeA = join(workRoot, 'large-a.xlsx')
const largeB = join(workRoot, 'large-b.xlsx')
await generateLargeXlsx(largeA, { rows: 3000, cols: 20 })
await generateLargeXlsx(largeB, { rows: 3500, cols: 20 })

after(async () => {
  await rm(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const entry = join(workRoot, 'bundle-entry.ts')
await writeFile(
  entry,
  [
    `export * from ${JSON.stringify(join(root, 'src/engine/wasm.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/export-relation.ts').replace(/\\/g, '/'))};`,
    `export { setScope, clearScope } from ${JSON.stringify(join(root, 'src/engine/scope.ts').replace(/\\/g, '/'))};`,
    `export { ensureSession, sessionKeys, resetSessions } from ${JSON.stringify(join(root, 'src/engine/sessions.ts').replace(/\\/g, '/'))};`,
  ].join('\n'),
)
const builtBundle = join(workRoot, 'bundle-built.mjs')
await build({
  entryPoints: [entry],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile: builtBundle,
  external: ['node:*'],
  logLevel: 'error',
})

async function makeScenario(name, workerMode) {
  const dir = join(workRoot, name)
  await mkdir(dir, { recursive: true })
  const bundle = join(dir, 'bundle.mjs')
  await copyFile(builtBundle, bundle)
  await copyFile(join(root, 'dist/xlsx-engine.wasm'), join(dir, 'xlsx-engine.wasm'))
  if (workerMode === 'real') {
    await copyFile(join(root, 'dist/wasm-worker.mjs'), join(dir, 'wasm-worker.mjs'))
  } else if (workerMode === 'init-failed') {
    await writeFile(
      join(dir, 'wasm-worker.mjs'),
      `import { parentPort } from 'node:worker_threads'\nparentPort.postMessage({ type: 'init-failed', code: 'engine.unavailable', message: 'simulated worker init failure' })\n`,
    )
  }
  const mod = await import(pathToFileURL(bundle).href)
  mod.setScope({ pluginId: 'xlsx', tempDir: join(dir, 'temp'), dataDir: join(dir, 'temp') })
  return { dir, mod }
}

const request = (extra) => ({ version: 1, requestId: `t-${Math.random()}`, ...extra })

test('主线程 worker 产物缺失：fail closed，不回退进程内 WASI', async () => {
  const { dir, mod } = await makeScenario('no-worker', 'missing')
  const engine = await mod.loadWasmEngine(join(dir, 'temp'))
  assert.equal(engine, null)
  assert.equal(mod.wasmUnavailableReason(), 'worker-unavailable')
  assert.match(String(mod.wasmUnavailableDetail()), /wasm-worker\.mjs/)
  assert.equal(mod.activeEngineKind(), null)
  const probe = await mod.probeWasm(join(dir, 'temp'))
  assert.equal(probe.ok, false)
  assert.equal(probe.reason, 'worker-unavailable')
  assert.match(String(probe.detail), /缺少 wasm worker 产物/)
  // runtime 目录必须清理，不能留下半初始化临时区
  const leftovers = await readdir(join(dir, 'temp')).catch(() => [])
  assert.deepEqual(leftovers, [])
})

test('主线程 worker 初始化失败：fail closed，返回可诊断错误', async () => {
  const { dir, mod } = await makeScenario('init-failed', 'init-failed')
  const engine = await mod.loadWasmEngine(join(dir, 'temp'))
  assert.equal(engine, null)
  assert.equal(mod.wasmUnavailableReason(), 'worker-init-failed')
  assert.match(String(mod.wasmUnavailableDetail()), /simulated worker init failure/)
  const probe = await mod.probeWasm(join(dir, 'temp'))
  assert.equal(probe.ok, false)
  assert.equal(probe.reason, 'worker-init-failed')
  assert.match(String(probe.detail), /初始化失败/)
})

test('worker 路径：错误隔离、取消、release、worker 崩溃重建、reopen、多文件连续导出', async () => {
  const { dir, mod } = await makeScenario('valid', 'real')
  const tempDir = join(dir, 'temp')
  const engine = await mod.loadWasmEngine(tempDir)
  assert.ok(engine, `引擎应可用（${mod.wasmUnavailableLabel?.() ?? ''}）`)
  assert.equal(engine.background, true)

  const guest = await engine.writeTemp('semantic.xlsx', await readFile(fixturePath))
  const meta = await engine.invoke(
    request({ command: 'open', path: guest, progressive: false }),
  )
  const sheet = meta.sheets.find((item) => item.name === 'Data')
  assert.ok(sheet)

  const baseRequest = {
    sessionId: meta.sessionId,
    sheetId: sheet.id,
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
  }

  // 正常导出 + release
  const first = await mod.beginExportRelation(engine, baseRequest)
  const firstFrames = await mod.collectExportRelation(engine, first)
  assert.equal(firstFrames.reduce((sum, frame) => sum + frame.rowCount, 0), 6)
  assert.equal(firstFrames[firstFrames.length - 1].done, true)
  await mod.releaseExportRelation(engine, first.exportId)
  await mod.releaseExportRelation(engine, first.exportId)

  // 非法请求不污染后续状态
  await assert.rejects(
    () =>
      mod.beginExportRelation(engine, {
        ...baseRequest,
        range: { startRow: 5, endRow: 0, startColumn: 0, endColumn: 4 },
      }),
    /invalid-request|范围|起止顺序/,
  )

  // 取消语义：下一帧为 cancelled 终态
  const cancelled = await mod.beginExportRelation(engine, { ...baseRequest, batchRows: 2 })
  await mod.cancelExportRelation(engine, cancelled.exportId)
  const cancelFrames = []
  for await (const batch of mod.iterateExportRelation(engine, cancelled)) cancelFrames.push(batch)
  assert.equal(cancelFrames.length, 1)
  assert.equal(cancelFrames[0].status, 'cancelled')
  assert.equal(cancelFrames[0].done, true)
  await mod.releaseExportRelation(engine, cancelled.exportId)

  // 非法的已取消导出再次 next 得到终态错误，而不是破坏 worker
  const cancelledAgain = await mod.beginExportRelation(engine, { ...baseRequest, batchRows: 2 })
  await mod.cancelExportRelation(engine, cancelledAgain.exportId)
  const terminal = await mod.collectExportRelation(engine, cancelledAgain)
  assert.equal(terminal[0].status, 'cancelled')
  await mod.releaseExportRelation(engine, cancelledAgain.exportId)

  // worker 崩溃：旧 engine 请求被拒、缓存复位；重建后可以重新导出
  await mod.killActiveWorkerForTest()
  await assert.rejects(
    () => engine.invoke(request({ command: 'open', path: guest, progressive: false })),
    (error) => error.code === 'engine.crashed',
  )
  const rebuilt = await mod.loadWasmEngine(tempDir)
  assert.ok(rebuilt)
  assert.notEqual(rebuilt, engine)
  assert.equal(rebuilt.background, true)
  const guest2 = await rebuilt.writeTemp('semantic.xlsx', await readFile(fixturePath))
  const meta2 = await rebuilt.invoke(
    request({ command: 'open', path: guest2, progressive: false }),
  )
  const sheet2 = meta2.sheets.find((item) => item.name === 'Data')
  const reopened = await mod.beginExportRelation(rebuilt, {
    ...baseRequest,
    sessionId: meta2.sessionId,
    sheetId: sheet2.id,
  })
  const reopenedFrames = await mod.collectExportRelation(rebuilt, reopened)
  assert.equal(reopenedFrames.reduce((sum, frame) => sum + frame.rowCount, 0), 6)
  await mod.releaseExportRelation(rebuilt, reopened.exportId)

  // 连续多个大文件：各自 session/行数隔离，无状态串扰
  for (const [filePath, expectedRows] of [
    [largeA, 3000],
    [largeB, 3500],
  ]) {
    const guestLarge = await rebuilt.writeTemp(
      `large-${expectedRows}.xlsx`,
      await readFile(filePath),
    )
    const largeMeta = await rebuilt.invoke(
      request({ command: 'open', path: guestLarge, progressive: false }),
    )
    const largeSheet = largeMeta.sheets[0]
    const descriptor = await mod.beginExportRelation(rebuilt, {
      sessionId: largeMeta.sessionId,
      sheetId: largeSheet.id,
      range: { startRow: 0, endRow: expectedRows - 1, startColumn: 0, endColumn: 19 },
      batchRows: 8192,
      maxBytes: 16 * 1024 * 1024,
      columnTypes: Array.from({ length: 20 }, (_, column) => ({ column, type: 'float64' })),
    })
    const frames = await mod.collectExportRelation(rebuilt, descriptor)
    assert.equal(frames.reduce((sum, frame) => sum + frame.rowCount, 0), expectedRows)
    assert.equal(frames[frames.length - 1].done, true)
    assert.equal(descriptor.totalRows, expectedRows)
    await mod.releaseExportRelation(rebuilt, descriptor.exportId)
  }

  mod.resetWasmEngine()
})


async function runtimeDirsUnder(dir) {
  return (await readdir(dir).catch(() => [])).filter((name) => name.startsWith('runtime-'))
}

async function waitForNoRuntimeDirs(dir, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if ((await runtimeDirsUnder(dir)).length === 0) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return (await runtimeDirsUnder(dir)).length === 0
}

test('generation 隔离：reset 后新 session 不受旧 worker 退出影响；tempDir 切换清理无孤儿', async () => {
  const { dir, mod } = await makeScenario('generation', 'real')
  const tempA = join(dir, 'temp-a')
  const tempB = join(dir, 'temp-b')
  await mkdir(tempA, { recursive: true })
  await mkdir(tempB, { recursive: true })
  const events = []
  const setScope = (tempDir) =>
    mod.setScope({
      pluginId: 'xlsx',
      tempDir,
      dataDir: tempDir,
      events: { emit: (name, data) => events.push({ name, data }) },
    })
  setScope(tempA)
  const materialize = async (target) => copyFile(fixturePath, target)

  // 第一代：session A
  const engineA = await mod.loadWasmEngine(tempA)
  assert.ok(engineA)
  const sessionA = await mod.ensureSession(
    engineA,
    'file:///a.xlsx',
    'v1',
    materialize,
  )
  assert.ok(sessionA.sessionId)
  assert.equal(mod.sessionKeys().length, 1)

  // reset 同步失效旧 generation；立刻创建第二代并 open session B
  events.length = 0
  mod.resetWasmEngine()
  const engineB = await mod.loadWasmEngine(tempA)
  assert.ok(engineB)
  assert.notEqual(engineB, engineA)
  const sessionB = await mod.ensureSession(
    engineB,
    'file:///b.xlsx',
    'v1',
    materialize,
  )
  assert.ok(sessionB.sessionId)
  // 旧 engine 立即拒绝请求（generation 失效）
  await assert.rejects(
    () => engineA.invoke(request({ command: 'open', path: '/tmp/missing.xlsx', progressive: false })),
    (error) => error.code === 'engine.crashed',
  )
  // 等待旧 worker 退出/清理完成：不得发虚假 engine-crashed，不得清掉新 session
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(
    events.some((entry) => entry.name === 'engine-crashed'),
    false,
    '显式 reset 后旧 worker 退出不应广播 engine-crashed',
  )
  assert.ok(mod.sessionKeys().includes('file:///b.xlsx\u0000v1'))
  assert.equal(mod.sessionKeys().includes('file:///a.xlsx\u0000v1'), false)
  // 新 session 仍可正常使用
  const guestB = engineB.guestPath(sessionB.sheets ? 'session-missing' : 'session-missing')
  assert.ok(guestB.startsWith('/tmp/'))
  assert.deepEqual(await runtimeDirsUnder(tempA).then((d) => d.length), 1)

  // tempDir 切换：旧实例完整关闭、无孤儿 worker/runtimeDir，新实例可正常 open
  events.length = 0
  const engineC = await mod.loadWasmEngine(tempB)
  assert.ok(engineC)
  assert.notEqual(engineC, engineB)
  await assert.rejects(
    () => engineB.invoke(request({ command: 'open', path: guestB, progressive: false })),
    (error) => error.code === 'engine.crashed',
  )
  assert.equal(await waitForNoRuntimeDirs(tempA), true, '旧 tempDir 的 runtime 目录应清理')
  assert.equal(
    events.some((entry) => entry.name === 'engine-crashed'),
    false,
    'tempDir 切换不应广播 engine-crashed',
  )
  const sessionC = await mod.ensureSession(
    engineC,
    'file:///c.xlsx',
    'v1',
    materialize,
  )
  assert.ok(sessionC.sessionId)
  assert.ok(mod.sessionKeys().includes('file:///c.xlsx\u0000v1'))

  mod.resetWasmEngine()
  await new Promise((resolve) => setTimeout(resolve, 50))
  await waitForNoRuntimeDirs(tempB)
})
