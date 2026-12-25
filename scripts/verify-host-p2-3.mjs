#!/usr/bin/env node
// P2-3 宿主 Electron 实测：冷启动 / 崩溃恢复 / 卸载清理。
//
// 在隔离 data root 中预装当前 packages/xlsx 构建产物，真实启动 WorkStudio
// Electron 应用，验证：
//   1. 冷启动：xlsx 插件激活 ready，命令面 create/read(schema/profile/aggregate) 可用，
//      DuckDB-Wasm 在 dist-only 安装形态下可运行（apache-arrow 已打进 duckdb-node.cjs），
//      分析缓存落在宿主注入的 plugins/data/xlsx/analysis-cache；
//   2. 崩溃恢复：强制终止 Electron 主进程后，用同一 data root 重新启动，
//      xlsx 仍 ready、工作簿与缓存仍可用；
//   3. 卸载清理：安装同内容非内置探针插件，写入 data/tmp 标记文件，
//      purgeData 卸载后 installed/data/tmp 三处目录全部清空。
//
// 用法：node scripts/verify-host-p2-3.mjs
// 依赖相邻仓库 WorkStudio（默认 ../WorkStudio，可用 WORKSTUDIO_ROOT 覆盖）已 build。

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkgRoot = join(root, 'packages/xlsx')
const hostRoot = resolve(process.env.WORKSTUDIO_ROOT ?? join(root, '../WorkStudio'))
const appEntry = join(hostRoot, 'out/main/index.js')
const playwrightEntry = join(hostRoot, 'node_modules/@playwright/test/index.mjs')
if (!existsSync(appEntry) || !existsSync(playwrightEntry)) {
  console.error(`WorkStudio 未构建或缺少 Playwright：${hostRoot}（先在其仓库执行 pnpm build）`)
  process.exit(1)
}
const { _electron: electron } = await import(pathToFileURL(playwrightEntry).href)

function copyPlugin(target, mutatePkg = (pkg) => pkg) {
  mkdirSync(target, { recursive: true })
  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
  writeFileSync(join(target, 'package.json'), JSON.stringify(mutatePkg(pkg), null, 2))
  for (const file of ['commands.json', 'api.json', 'api.d.ts', 'NOTICE', 'LICENSE']) {
    cpSync(join(pkgRoot, file), join(target, file))
  }
  cpSync(join(pkgRoot, 'dist'), join(target, 'dist'), { recursive: true })
  cpSync(join(pkgRoot, 'skills'), join(target, 'skills'), { recursive: true })
  cpSync(join(pkgRoot, 'third-party'), join(target, 'third-party'), { recursive: true })
}

async function shellWindow(app) {
  for (let i = 0; i < 150; i += 1) {
    const page =
      app.windows().find((p) => /^work:\/\/studio\/shell$|shell\/index\.html$/.test(p.url())) ??
      app.windows()[0]
    if (page) {
      const ready = await page
        .evaluate(() => typeof window.workStudio?.subscribe === 'function')
        .catch(() => false)
      if (ready) return page
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('WorkStudio shell window 未就绪')
}

async function launch(dataDir) {
  const app = await electron.launch({
    cwd: hostRoot,
    colorScheme: null,
    args: ['.', `--data-dir=${dataDir}`, `--user-data-dir=${join(dataDir, 'profile')}`],
    env: { ...process.env, WA_DATA_DIR: dataDir, WA_DEBUG_PORT: '' },
  })
  const shell = await shellWindow(app)
  return { app, shell }
}

async function waitExit(proc, timeoutMs) {
  if (proc.exitCode !== null) return true
  return Promise.race([
    new Promise((resolveExit) => {
      proc.once('exit', () => resolveExit(true))
    }),
    new Promise((resolveTimeout) => setTimeout(() => resolveTimeout(false), timeoutMs)),
  ])
}

function killTree(pid) {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* already exited */
    }
  }
}

async function stop(app, crash = false) {
  const proc = app.process()
  if (crash) {
    killTree(proc.pid)
  } else {
    await app.evaluate(({ app: electronApp }) => electronApp.exit(0)).catch(() => undefined)
  }
  const exited = await waitExit(proc, 4000)
  if (!exited || crash) {
    if (proc.exitCode === null) killTree(proc.pid)
    await waitExit(proc, 2000)
  }
  await new Promise((r) => setTimeout(r, 500))
}

async function readInstalled(shell) {
  return shell.evaluate(() => window.workStudio.subscribe('plugin', 'installed'))
}

const pkgVersion = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')).version
const dataDir = mkdtempSync(join(tmpdir(), 'work-studio-xlsx-p23-'))
copyPlugin(join(dataDir, 'plugins/installed/xlsx'))
const probeSource = join(dataDir, '_probe-src')
copyPlugin(probeSource, (pkg) => ({
  ...pkg,
  name: '@workstudio/plugin-xlsx-p23-probe',
  workstudio: { ...pkg.workstudio, id: 'xlsx-p2-3-probe', label: 'xlsx P2-3 probe' },
}))
const probeId = 'xlsx-p2-3-probe'
let app = null
let smokePath = null
try {
  // 1) 冷启动 + 分析命令 + 缓存落盘
  let session = await launch(dataDir)
  app = session.app
  const installed = await readInstalled(session.shell)
  const xlsx = installed.find((item) => item.id === 'xlsx')
  assert.equal(xlsx?.stage, 'ready', 'xlsx 冷启动未 ready')
  assert.equal(xlsx?.version, pkgVersion)
  // 渐进式技能：4 个技能目录都应被宿主装载并识别为同一插件。
  const expectedSkills = [
    'xlsx',
    'xlsx-read',
    'xlsx-write',
    'xlsx-analysis',
    'xlsx-analysis-advanced',
    'xlsx-large-data',
    'xlsx-recovery',
  ]
  let skillsResult = { ok: false, data: [] }
  for (let attempt = 0; attempt < 50; attempt += 1) {
    skillsResult = await session.shell.evaluate(() =>
      window.workStudio.command('agent', 'skills', 'list', {}),
    )
    if (skillsResult.ok) {
      const names = new Set(
        (skillsResult.data ?? []).map((skill) => skill?.name).filter(Boolean),
      )
      if (expectedSkills.every((name) => names.has(name))) break
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  if (skillsResult.ok) {
    const skillNames = new Set(
      (skillsResult.data ?? []).map((skill) => skill?.name).filter(Boolean),
    )
    for (const name of expectedSkills)
      assert.ok(skillNames.has(name), `宿主未装载渐进式技能：${name}`)
  } else {
    // 助手运行时尚未初始化时允许跳过（插件技能的静态校验由 verify.mjs 覆盖）。
    assert.match(String(skillsResult.error?.message ?? ''), /未启动|runtime/i)
  }

  const ws = await session.shell.evaluate(async () => {
    const id = window.workStudio.workspaceId
    const registry = await window.workStudio.subscribe('workspace', 'registry')
    return { id, registry }
  })
  const workspacePath = ws.registry?.current?.path ?? join(dataDir, 'workspaces', ws.id)
  mkdirSync(workspacePath, { recursive: true })
  smokePath = join(workspacePath, `p2-3-smoke-${Date.now()}.xlsx`)
  const ref = pathToFileURL(smokePath).href
  const command = (action, input) =>
    session.shell.evaluate(
      ({ action, input }) => window.workStudio.command('xlsx', 'xlsx', action, input),
      { action, input },
    )
  const created = await command('create', {
    ref,
    sheets: [
      {
        name: 'Data',
        rows: [
          ['region', 'amount'],
          ['east', 10],
          ['west', 20],
          ['east', 5],
          ['total', 35],
        ],
      },
    ],
  })
  assert.equal(created.ok, true, `xlsx.create 失败：${JSON.stringify(created.error)}`)
  const schema = await command('analyze', { ref, what: 'schema', sheet: 'Data' })
  assert.equal(schema.ok, true, `schema 失败：${JSON.stringify(schema.error)}`)
  const overrides = {
    columns: {
      c0: { aggregatable: true },
      c1: { aggregatable: true, unit: '元' },
    },
  }
  const profile = await command('analyze', {
    ref,
    what: 'profile',
    sheet: 'Data',
    spec: { overrides },
  })
  assert.equal(profile.ok, true, `profile 失败：${JSON.stringify(profile.error)}`)
  const aggregate = await command('analyze', {
    ref,
    what: 'aggregate',
    sheet: 'Data',
    spec: {
      groupBy: ['region'],
      measures: [{ column: 'amount', op: 'sum', alias: 'total' }],
      orderBy: [{ column: 'total', direction: 'desc' }],
      overrides,
    },
  })
  assert.equal(aggregate.ok, true, `aggregate 失败：${JSON.stringify(aggregate.error)}`)
  assert.deepEqual(aggregate.data.data.rows, [
    { c0: 'west', total: 20 },
    { c0: 'east', total: 15 },
  ])
  // 跨文件 sources[].ref：两个独立 CSV 在真实宿主进程内 JOIN（只读分析，不依赖页面）
  const ordersCsv = join(workspacePath, `p23-orders-${Date.now()}.csv`)
  const regionsCsv = join(workspacePath, `p23-regions-${Date.now()}.csv`)
  writeFileSync(ordersCsv, '订单ID,地区ID,金额\nA1,R1,100\nA2,R2,200\nA3,R1,50\n', 'utf8')
  writeFileSync(regionsCsv, '地区ID,地区\nR1,华东\nR2,华北\n', 'utf8')
  try {
    const cross = await command('analyze', {
      ref: pathToFileURL(ordersCsv).href,
      what: 'aggregate',
      spec: {
        sources: [
          {
            name: 'orders',
            ref: pathToFileURL(ordersCsv).href,
            overrides: { columns: { c2: { unit: '元' } } },
          },
          { name: 'regions', ref: pathToFileURL(regionsCsv).href },
        ],
        from: 'orders',
        joins: [
          {
            relation: 'regions',
            type: 'inner',
            on: [{ left: 'orders.c1', right: 'regions.c0' }],
          },
        ],
        groupBy: [{ col: 'regions.c1', as: 'region' }],
        measures: [
          { col: 'orders.c2', op: 'sum', as: 'amount' },
          { col: 'orders.c2', op: 'median', as: 'medianAmount' },
        ],
        orderBy: [{ col: 'amount', direction: 'desc' }],
      },
    })
    assert.equal(cross.ok, true, `跨文件 aggregate 失败：${JSON.stringify(cross.error)}`)
    assert.deepEqual(cross.data.data.rows, [
      { region: '华北', amount: 200, medianAmount: 200 },
      { region: '华东', amount: 150, medianAmount: 75 },
    ])
  } finally {
    rmSync(ordersCsv, { force: true })
    rmSync(regionsCsv, { force: true })
  }
  const cacheDir = join(dataDir, 'plugins/data/xlsx/analysis-cache')
  assert.ok(existsSync(cacheDir), '分析缓存目录未落在宿主 dataDir')
  assert.ok(readdirSync(cacheDir).length > 0, '分析缓存为空')

  // 2) 崩溃恢复：强杀 Electron 后用同 data root 重启，插件/工作簿/缓存仍可用
  await stop(app, true)
  app = null
  session = await launch(dataDir)
  app = session.app
  const afterCrash = await readInstalled(session.shell)
  assert.equal(
    afterCrash.find((item) => item.id === 'xlsx')?.stage,
    'ready',
    '崩溃重启后 xlsx 未 ready',
  )
  const context = await session.shell.evaluate(
    ({ ref }) => window.workStudio.command('xlsx', 'xlsx', 'read', { ref, what: 'context' }),
    { ref },
  )
  assert.equal(context.ok, true, `崩溃重启后读工作簿失败：${JSON.stringify(context.error)}`)
  assert.ok(existsSync(cacheDir), '崩溃重启后分析缓存丢失')

  // 3) 卸载清理：非内置探针包（同 xlsx 构建布局）purgeData 后三处目录清空
  const installedProbe = await session.shell.evaluate(
    (source) => window.workStudio.command('plugin', 'installed', 'install', { source }),
    probeSource,
  )
  assert.equal(installedProbe.ok, true, `探针安装失败：${JSON.stringify(installedProbe.error)}`)
  for (let i = 0; i < 50; i += 1) {
    const list = await readInstalled(session.shell)
    if (list.find((item) => item.id === probeId)?.stage === 'ready') break
    await new Promise((r) => setTimeout(r, 100))
  }
  const probe = (await readInstalled(session.shell)).find((item) => item.id === probeId)
  assert.equal(probe?.stage, 'ready', '探针插件未 ready')
  for (const sub of ['plugins/data', 'plugins/tmp']) {
    mkdirSync(join(dataDir, sub, probeId), { recursive: true })
    writeFileSync(join(dataDir, sub, probeId, 'marker.txt'), 'cleanup-marker')
  }
  const removed = await session.shell.evaluate(
    (id) =>
      window.workStudio.command('plugin', 'installed', 'remove', {
        id,
        purgeData: true,
      }),
    probeId,
  )
  assert.equal(removed.ok, true, `卸载失败：${JSON.stringify(removed.error)}`)
  const leftovers = ['plugins/installed', 'plugins/data', 'plugins/tmp']
    .map((sub) => join(dataDir, sub, probeId))
    .filter((path) => existsSync(path))
  assert.deepEqual(leftovers, [], `卸载后仍残留：${leftovers.join(', ')}`)

  await stop(app, false)
  app = null
  console.log('✓ P2-3 宿主 Electron 实测通过：冷启动 / 分析 / 崩溃恢复 / 卸载清理')
  console.log(`  xlsx@${pkgVersion}，data root ${dataDir}`)
} finally {
  if (app) await stop(app, false).catch(() => undefined)
  if (smokePath) rmSync(smokePath, { force: true })
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
