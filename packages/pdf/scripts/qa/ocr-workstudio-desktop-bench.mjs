// ─── FU-01：WorkStudio 桌面宿主真实 OCR 性能验收 ─────────────────────
//
// 在真实 WorkStudio Electron 宿主中运行构建后的 PDF 插件（真实 IPC、真实
// Tesseract.js Web Worker、Engine 磁盘 Result Store），覆盖：
//   - 自动 OCR 40 页（真实 PDF.js 渲染 + Worker + Host IPC + L2 落盘）
//   - 重启进程后同文档缓存命中（L2 持久化）
//   - 手动强制 100 页 OCR（跳过自动识别，全量强制）
//   - 内存采样（主进程 RSS / Electron app.getAppMetrics workSet / 页面 JS heap）
//
// 用法：
//   pnpm --filter @workstudio/plugin-pdf build
//   node packages/pdf/scripts/qa/ocr-workstudio-desktop-bench.mjs --out <result.json>
//   WORKSTUDIO_ROOT=/path/to/WorkStudio node ...
//
// 依赖：同级 WorkStudio 仓库（out/main、out/preload 已构建）、Electron、
// @playwright/test（从 WorkStudio node_modules 解析）。脚本会把当前构建的
// PDF 插件同步到 WorkStudio/out/plugins/pdf（忽略目录）后再启动应用。

import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PDFDocument, StandardFonts } from 'pdf-lib'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const repoRoot = resolve(root, '../..')
const workStudioRoot = process.env['WORKSTUDIO_ROOT']
  ? resolve(process.env['WORKSTUDIO_ROOT'])
  : resolve(repoRoot, '../WorkStudio')
if (!existsSync(join(workStudioRoot, 'out/main/index.js'))) {
  console.error(`缺少 WorkStudio 构建产物（${join(workStudioRoot, 'out/main/index.js')}）；先构建 WorkStudio。`)
  process.exit(1)
}
const requireFromWorkStudio = createRequire(join(workStudioRoot, 'package.json'))
const { _electron: electron } = requireFromWorkStudio('@playwright/test')
const outArg = process.argv.indexOf('--out')
const outFile = resolve(
  outArg >= 0 && process.argv[outArg + 1]
    ? process.argv[outArg + 1]
    : join(root, '.cache/fu01/desktop-result.json'),
)
mkdirSync(dirname(outFile), { recursive: true })

function syncPluginToWorkStudio() {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const minimal = {
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    author: pkg.author,
    license: pkg.license,
    type: 'module',
    exports: pkg.exports,
    workstudio: pkg.workstudio,
  }
  const target = join(workStudioRoot, 'out/plugins/pdf')
  rmSync(target, { recursive: true, force: true })
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'package.json'), `${JSON.stringify(minimal, null, 2)}\n`)
  cpSync(join(root, 'dist'), join(target, 'dist'), { recursive: true })
  for (const file of ['commands.json', 'api.json', 'api.d.ts']) {
    if (existsSync(join(root, file))) cpSync(join(root, file), join(target, file))
  }
  if (existsSync(join(root, 'skills'))) {
    cpSync(join(root, 'skills'), join(target, 'skills'), { recursive: true })
  }
}

function makeFixtures() {
  const dir = mkdtempSync(join(tmpdir(), 'ws-fu01-fixtures-'))
  const result = {}
  return (async () => {
    const source = await PDFDocument.load(
      await readFileAsync(join(root, 'tests/fixtures/ocr-acceptance.pdf')),
    )
    async function write(name, pages, { nativeText = false } = {}) {
      const doc = await PDFDocument.create()
      const copied = await doc.copyPages(source, Array.from({ length: pages }, () => 0))
      for (const page of copied) doc.addPage(page)
      if (nativeText) {
        const font = await doc.embedFont(StandardFonts.Helvetica)
        for (const page of doc.getPages()) {
          page.drawText('Page native text marker', {
            x: 8,
            y: 8,
            size: 6,
            font,
            opacity: 0,
          })
        }
      }
      const bytes = await doc.save()
      const path = join(dir, name)
      await writeFileAsync(path, bytes)
      result[name] = path
    }
    await write('scan40.pdf', 40)
    await write('scan100-force.pdf', 100, { nativeText: true })
    return { dir, files: result }
  })()
}
const { readFile: readFileAsync, writeFile: writeFileAsync } = await import('node:fs/promises')
const fixtures = await makeFixtures()
const fixtureDir = fixtures.dir

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const dataDir = mkdtempSync(join(tmpdir(), 'ws-fu01-'))
const workspace = join(dataDir, 'workspace')
mkdirSync(workspace, { recursive: true })
const workspaceId = createHash('sha1').update(workspace).digest('hex').slice(0, 12)
mkdirSync(join(dataDir, 'workspaces', workspaceId), { recursive: true })
writeFileSync(
  join(dataDir, 'workspaces', workspaceId, 'workspace.json'),
  JSON.stringify({ name: 'fu01', path: workspace }),
)
writeFileSync(join(dataDir, 'windows.json'), JSON.stringify({ workspaceId }))

const files = {
  scan40: join(workspace, 'scan40.pdf'),
  scan100: join(workspace, 'scan100-force.pdf'),
}
for (const [key, target] of Object.entries(files)) {
  const source = key === 'scan40' ? 'scan40.pdf' : 'scan100-force.pdf'
  writeFileSync(target, readFileSync(fixtures.files[source]))
}

function cacheRootOf(dir) {
  return join(dir, 'plugins', 'data', 'pdf', 'ocr-cache')
}

function diskCacheSummary(dir) {
  const root = cacheRootOf(dir)
  let resultFiles = 0
  let indexFiles = 0
  let bytes = 0
  const walk = (path) => {
    if (!existsSync(path)) return
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name === 'index.json') indexFiles += 1
      else if (entry.name.endsWith('.json')) {
        resultFiles += 1
        bytes += statSync(full).size
      }
    }
  }
  walk(join(root, 'shards'))
  return { resultFiles, indexFiles, bytes }
}

function resultStatsFor(dir, fingerprint) {
  const root = cacheRootOf(dir)
  const rows = []
  let bytes = 0
  const walk = (path) => {
    if (!existsSync(path)) return
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.json') && entry.name !== 'index.json') {
        try {
          const raw = readFileSync(full, 'utf8')
          const data = JSON.parse(raw)
          if (data?.identity?.documentFingerprint === fingerprint) {
            bytes += raw.length
            rows.push({
              pageIndex: data.identity.pageIndex,
              status: data.status,
              source: data.source,
              quality: data.quality?.status ?? null,
              engineBackend: data.engine?.backend ?? null,
              engineVersion: data.engine?.version ?? null,
              text: (data.lines ?? []).map((line) => line.text).join(' ').slice(0, 80),
              lineCount: (data.lines ?? []).length,
              bytes: raw.length,
            })
          }
        } catch {}
      }
    }
  }
  walk(join(root, 'shards'))
  const statuses = {}
  const qualities = {}
  const backends = {}
  for (const row of rows) {
    statuses[row.status] = (statuses[row.status] ?? 0) + 1
    qualities[row.quality] = (qualities[row.quality] ?? 0) + 1
    backends[row.engineBackend] = (backends[row.engineBackend] ?? 0) + 1
  }
  return {
    count: rows.length,
    bytes,
    statuses,
    qualities,
    backends,
    engineVersions: [...new Set(rows.map((row) => row.engineVersion).filter(Boolean))],
    textSample: rows.find((row) => row.text)?.text ?? '',
    lineCountTotal: rows.reduce((sum, row) => sum + row.lineCount, 0),
  }
}

async function launch() {
  const app = await electron.launch({
    colorScheme: null,
    cwd: workStudioRoot,
    args: ['.', `--data-dir=${dataDir}`, `--user-data-dir=${join(dataDir, 'profile')}`],
    env: { ...process.env, WA_DATA_DIR: dataDir, WA_DEBUG_PORT: '' },
  })
  let shell
  for (let i = 0; i < 150; i++) {
    shell = app.windows().find((page) => page.url().includes('/shell'))
    if (
      shell &&
      (await shell
        .evaluate(() => typeof window.workStudio?.subscribe === 'function')
        .catch(() => false))
    ) {
      break
    }
    await sleep(100)
  }
  if (!shell) throw new Error('shell window not ready')
  return { app, shell }
}

async function close(app) {
  await app.evaluate(({ app: electronApp }) => electronApp.exit(0)).catch(() => undefined)
  await sleep(500)
}

async function listPdfWebContents(app) {
  return await app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .filter((wc) => wc.getURL().startsWith('plugin://pdf/content'))
      .map((wc) => ({ id: wc.id, url: wc.getURL() })),
  )
}

async function findPdfWc(app, name) {
  for (let i = 0; i < 100; i++) {
    const list = await listPdfWebContents(app)
    const hit = list.find((item) => item.url.includes(name))
    if (hit) return hit.id
    await sleep(100)
  }
  throw new Error(`pdf webContents not found: ${name}`)
}

async function evalPdf(app, id, code) {
  return await app.evaluate(async ({ webContents }, args) => {
    const wc = webContents.fromId(args.id)
    if (!wc) throw new Error('pdf webContents gone')
    return await wc.executeJavaScript(args.code)
  }, { id, code })
}

async function waitForPdfReady(app, name, pageCount) {
  const id = await findPdfWc(app, name)
  for (let i = 0; i < 200; i++) {
    const text = await evalPdf(app, id, 'document.body.innerText').catch(() => '')
    if (text.includes(`共 ${pageCount} 页`)) return { id, text }
    await sleep(100)
  }
  throw new Error(`pdf page not ready: ${name}`)
}

async function statsOf(app, id) {
  return await evalPdf(
    app,
    id,
    `(async () => {
      const r = await window.workStudio.command('pdf','pdf','ocrCacheStats',{})
      return r.ok ? r.data : { error: r.error?.message ?? 'failed' }
    })()`,
  )
}

async function openPdf(shell, ref, title) {
  return await shell.evaluate(async ({ target, name }) => {
    const registry = await window.workStudio.subscribe('workspace', 'registry')
    const workspaceId = window.workStudio.workspaceId ?? registry.current?.id
    const response = await window.workStudio.command(
      'workspace',
      `${workspaceId}/resources`,
      'action',
      {
        action: 'open',
        node: { key: target, type: 'file', title: name, meta: { ref: target } },
      },
    )
    return response.ok ? response.data : { error: response.error?.message }
  }, { target: ref, name: title })
}

async function closePdfView(shell, viewId) {
  return await shell.evaluate(async (id) => {
    const registry = await window.workStudio.subscribe('workspace', 'registry')
    const workspaceId = window.workStudio.workspaceId ?? registry.current?.id
    return await window.workStudio.command('shell', `${workspaceId}/views`, 'close', {
      id,
      reason: 'user',
    })
  }, viewId)
}

function startSampler(app, pdfId) {
  const samples = []
  let running = true
  const task = (async () => {
    while (running) {
      const at = Date.now()
      try {
        const main = await app.evaluate(({ app: electronApp }) => {
          const memory = process.memoryUsage()
          const metrics = electronApp.getAppMetrics().map((metric) => ({
            pid: metric.pid,
            type: metric.type,
            serviceName: metric.serviceName ?? null,
            workingSetSize: metric.memory.workingSetSize,
            peakWorkingSetSize: metric.memory.peakWorkingSetSize,
            privateBytes: metric.memory.privateBytes ?? null,
          }))
          return {
            main: {
              rss: memory.rss,
              heapUsed: memory.heapUsed,
              heapTotal: memory.heapTotal,
              external: memory.external,
              arrayBuffers: memory.arrayBuffers,
            },
            metrics,
          }
        })
        let rendererHeap = null
        if (pdfId) {
          rendererHeap = await app
            .evaluate(async ({ webContents }, id) => {
              const wc = webContents.fromId(id)
              if (!wc || wc.isDestroyed()) return null
              return await wc.executeJavaScript(
                'performance.memory ? { used: performance.memory.usedJSHeapSize, total: performance.memory.totalJSHeapSize } : null',
              )
            }, pdfId)
            .catch(() => null)
        }
        samples.push({ at, ...main, rendererHeap })
      } catch {}
      await sleep(600)
    }
  })()
  return {
    async stop() {
      running = false
      await task
      const mainRss = samples.map((s) => s.main.rss)
      const totalWorkingSet = samples.map((s) =>
        s.metrics.reduce((sum, m) => sum + (m.workingSetSize || 0) * 1024, 0),
      )
      const rendererWorkingSet = samples.map((s) =>
        s.metrics
          .filter((m) => m.type === 'Tab')
          .reduce((sum, m) => sum + (m.workingSetSize || 0) * 1024, 0),
      )
      const heap = samples.map((s) => s.rendererHeap?.used).filter((x) => typeof x === 'number')
      const peak = (arr) => (arr.length ? Math.max(...arr) : null)
      const last = arr => (arr.length ? arr[arr.length - 1] : null)
      return {
        sampleCount: samples.length,
        mainRssPeakBytes: peak(mainRss),
        mainRssEndBytes: last(mainRss),
        totalWorkingSetPeakBytes: peak(totalWorkingSet),
        totalWorkingSetEndBytes: last(totalWorkingSet),
        rendererWorkingSetPeakBytes: peak(rendererWorkingSet),
        rendererWorkingSetEndBytes: last(rendererWorkingSet),
        rendererJsHeapPeakBytes: peak(heap),
        rendererJsHeapEndBytes: last(heap),
        processCountPeak: samples.length
          ? Math.max(...samples.map((s) => s.metrics.length))
          : 0,
      }
    },
  }
}

async function waitForEntries(app, id, expectedEntries, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const stats = await statsOf(app, id).catch(() => null)
    if (stats?.disk?.entries >= expectedEntries) return stats
    if (Date.now() > deadline) {
      throw new Error(
        `cache entries timeout: expected ${expectedEntries}, stats ${JSON.stringify(stats)}`,
      )
    }
    await sleep(300)
  }
}

const report = {
  generatedAt: new Date().toISOString(),
  host: {},
  scenarios: {},
  result: 'running',
}

try {
  syncPluginToWorkStudio()
  const first = await launch()
  const { app: app1, shell: shell1 } = first
  report.host = await app1.evaluate(({ app: electronApp }) => ({
    appVersion: electronApp.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
  }))
  report.host.nodeRunner = process.version

  // 1) Auto OCR 40 pages
  const ref40 = pathToFileURL(files.scan40).href
  const open40 = await openPdf(shell1, ref40, 'scan40.pdf')
  const { id: id40 } = await waitForPdfReady(app1, 'scan40.pdf', 40)
  const sampler40 = startSampler(app1, id40)
  const t0 = Date.now()
  const stats40 = await waitForEntries(app1, id40, 40, 120_000)
  const auto40Ms = Date.now() - t0
  const mem40 = await sampler40.stop()
  const summary40 = diskCacheSummary(dataDir)
  const fp40 = createHash('sha256').update(readFileSync(files.scan40)).digest('hex')
  report.scenarios.auto40 = {
    passMs: auto40Ms,
    stats: stats40,
    memory: mem40,
    disk: summary40,
    results: resultStatsFor(dataDir, fp40),
  }
  await closePdfView(shell1, open40.id)
  await sleep(500)

  // 2) Restart host and verify persistent L2 cache hit for same 40-page document
  await close(app1)
  const second = await launch()
  const { app: app2, shell: shell2 } = second
  const beforeRestart = diskCacheSummary(dataDir)
  const open40b = await openPdf(shell2, ref40, 'scan40.pdf')
  const { id: id40b } = await waitForPdfReady(app2, 'scan40.pdf', 40)
  const samplerHit = startSampler(app2, id40b)
  const hitStart = Date.now()
  let hitStats = null
  const hitDeadline = hitStart + 60_000
  const baseHits = (await statsOf(app2, id40b)).hits
  while (Date.now() < hitDeadline) {
    const stats = await statsOf(app2, id40b)
    if (stats.hits.exact + stats.hits.compatible >= baseHits.exact + baseHits.compatible + 40) {
      hitStats = stats
      break
    }
    await sleep(150)
  }
  const cacheHitMs = Date.now() - hitStart
  const memHit = await samplerHit.stop()
  const summaryHit = diskCacheSummary(dataDir)
  report.scenarios.cacheHit40AfterRestart = {
    passMs: cacheHitMs,
    stats: hitStats,
    memory: memHit,
    diskBefore: beforeRestart,
    diskAfter: summaryHit,
    newDiskEntries: summaryHit.resultFiles - beforeRestart.resultFiles,
    results: resultStatsFor(dataDir, fp40),
  }
  await closePdfView(shell2, open40b.id)
  await sleep(500)

  // 3) Manual forced OCR over 100 pages (native invisible text skips auto pass)
  const ref100 = pathToFileURL(files.scan100).href
  const open100 = await openPdf(shell2, ref100, 'scan100-force.pdf')
  const { id: id100 } = await waitForPdfReady(app2, 'scan100-force.pdf', 100)
  const before100 = await statsOf(app2, id100)
  const sampler100 = startSampler(app2, id100)
  const clickStart = Date.now()
  let clickResult = null
  for (let attempt = 0; attempt < 120; attempt++) {
    const probe = await evalPdf(
      app2,
      id100,
      `(async () => {
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
        const clickExact = (txt) => {
          const el = [...document.querySelectorAll('button, [role=tab]')].find(
            (node) => (node.textContent || '').trim() === txt,
          )
          if (!el) return false
          el.click()
          return true
        }
        const viewTab = clickExact('视图')
        await wait(120)
        const ocrButton = [...document.querySelectorAll('button')].find(
          (node) => (node.textContent || '').trim() === '识别文字',
        )
        if (!ocrButton) return { viewTab, clicked: false, missing: true }
        if (ocrButton.disabled) return { viewTab, clicked: false, disabled: true }
        ocrButton.click()
        return { viewTab, clicked: true }
      })()`,
    ).catch(() => null)
    if (probe?.clicked) {
      clickResult = probe
      break
    }
    clickResult = probe
    await sleep(300)
  }
  if (!clickResult?.clicked) throw new Error(`manual OCR click failed: ${JSON.stringify(clickResult)}`)
  const stats100 = await waitForEntries(
    app2,
    id100,
    before100.disk.entries + 100,
    180_000,
  )
  const manual100Ms = Date.now() - clickStart
  const mem100 = await sampler100.stop()
  const summary100 = diskCacheSummary(dataDir)
  const fp100 = createHash('sha256').update(readFileSync(files.scan100)).digest('hex')
  report.scenarios.manual100 = {
    passMs: manual100Ms,
    clickResult,
    statsBefore: before100,
    stats: stats100,
    memory: mem100,
    disk: summary100,
    results: resultStatsFor(dataDir, fp100),
  }

  // 4) Cache clear command + final stats
  const clearResult = await evalPdf(
    app2,
    id100,
    `(async () => {
      const r = await window.workStudio.command('pdf','pdf','ocrCacheClear',{ scope: 'memory' })
      const s = await window.workStudio.command('pdf','pdf','ocrCacheStats',{})
      return { clear: r.ok ? r.data : r.error, stats: s.ok ? s.data : s.error }
    })()`,
  )
  report.scenarios.memoryClear = clearResult
  await close(app2)
  report.result = 'passed'
  report.dataDir = dataDir
} catch (error) {
  report.result = 'failed'
  report.error = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error)
} finally {
  writeFileSync(outFile, JSON.stringify(report, null, 2))
  if (process.env['KEEP_FU01_TEMP'] !== '1') {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(fixtureDir, { recursive: true, force: true })
  }
}
const summary = {
  result: report.result,
  outFile,
  host: report.host,
  auto40: report.scenarios.auto40 && {
    passMs: report.scenarios.auto40.passMs,
    results: report.scenarios.auto40.results.count,
    memory: report.scenarios.auto40.memory,
  },
  cacheHit40AfterRestart: report.scenarios.cacheHit40AfterRestart && {
    passMs: report.scenarios.cacheHit40AfterRestart.passMs,
    newDiskEntries: report.scenarios.cacheHit40AfterRestart.newDiskEntries,
    hits: report.scenarios.cacheHit40AfterRestart.stats?.hits,
  },
  manual100: report.scenarios.manual100 && {
    passMs: report.scenarios.manual100.passMs,
    results: report.scenarios.manual100.results.count,
    memory: report.scenarios.manual100.memory,
  },
}
console.log(JSON.stringify(summary, null, 2))
process.exit(report.result === 'passed' ? 0 : 1)
