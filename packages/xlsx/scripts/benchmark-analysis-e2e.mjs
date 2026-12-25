#!/usr/bin/env node
// ─── P2-1 端到端分析基准：schema → profile → aggregate（冷/热/缓存）─────
//
// 用法：
//   node packages/xlsx/scripts/benchmark-analysis-e2e.mjs
//   node packages/xlsx/scripts/benchmark-analysis-e2e.mjs --rows 500000 --cols 20
//   node packages/xlsx/scripts/benchmark-analysis-e2e.mjs --file big.xlsx --out .tmp/report.json
//
// 通过正式 dist/engine.js 的 xlsx.read 命令测量：
//   cold: 全新 wasm session + 空 AnalysisCache（L1/L2/L3 全冷）
//   hot:  同进程同缓存再次执行（L1/L2/L3 命中）
//   l2:   resetAnalysis 后新 DuckDB + 新查询 spec（L3 miss，L2 Relation 命中）
// 输出阶段耗时、RSS、缓存统计与结果校验。

import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const now = () => performance.now()
const round = (value, digits = 1) => Number(Number(value).toFixed(digits))
const mb = (bytes) => round(bytes / 1048576, 1)

function parseArgs(argv) {
  const value = (name, fallback) => {
    const at = argv.indexOf(name)
    return at >= 0 && argv[at + 1] && !argv[at + 1].startsWith('--') ? argv[at + 1] : fallback
  }
  const flag = (name) => argv.includes(name)
  const number = (name, fallback) => {
    const parsed = Number(value(name, fallback))
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
  }
  const rows = number('--rows', 500_000)
  const cols = number('--cols', 20)
  return {
    rows,
    cols,
    file: value('--file', ''),
    out: value('--out', join(root, '.tmp', `analysis-p2-1-${rows}x${cols}.json`)),
    keepTemp: flag('--keep-temp'),
  }
}

const args = parseArgs(process.argv.slice(2))
const startedAt = Date.now()
const tempRoot = await mkdtemp(join(tmpdir(), 'xlsx-analysis-e2e-'))
const workDir = join(tempRoot, 'work')
const cacheDir = join(tempRoot, 'cache')
await mkdir(workDir, { recursive: true })
await mkdir(cacheDir, { recursive: true })

let peakRssBytes = 0
const sampler = setInterval(() => {
  peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss)
}, 50)
sampler.unref?.()

const metrics = {
  phase: 'P2-1',
  generatedAt: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  args,
  memory: {},
  cold: {},
  hot: {},
  l2: {},
  cache: {},
  checks: {},
}

let mod = null
try {
  const enginePath = join(root, 'dist/engine.js')
  await stat(enginePath).catch(() => {
    throw new Error('缺少 dist/engine.js：先运行 pnpm --filter @workstudio/plugin-xlsx build')
  })
  mod = await import(pathToFileURL(enginePath).href)
  const { workstudio } = mod
  workstudio.lifecycle.activate({
    pluginId: 'xlsx',
    tempDir: workDir,
    dataDir: cacheDir,
    files: { resolveSave: () => join(workDir, 'unused.xlsx') },
    events: { emit: () => undefined },
  })

  let filePath = args.file ? resolve(args.file) : ''
  let generatedInfo = null
  if (!filePath) {
    const { generateLargeXlsx } = await import(
      pathToFileURL(join(root, 'scripts/generate-large-xlsx.mjs')).href
    )
    const headers = Array.from({ length: args.cols }, (_, index) => `c${index}`)
    filePath = join(workDir, `fixture-${args.rows}x${args.cols}.xlsx`)
    const genStart = now()
    generatedInfo = await generateLargeXlsx(filePath, {
      rows: args.rows,
      cols: args.cols,
      header: headers,
    })
    metrics.fixture = {
      generated: true,
      ms: round(generatedInfo.ms ?? now() - genStart),
      dataRows: generatedInfo.dataRows,
      totalRows: generatedInfo.rows,
      cols: generatedInfo.cols,
      bytes: generatedInfo.bytes,
      bytesMb: mb(generatedInfo.bytes),
    }
  } else {
    const info = await stat(filePath)
    metrics.fixture = { generated: false, bytes: info.size, bytesMb: mb(info.size) }
  }
  const ref = pathToFileURL(filePath).href
  const read = (input) => workstudio.commands['xlsx.read'].run(input, {})
  const headers = Array.from({ length: args.cols }, (_, index) => `c${index}`)
  const columnOverrides = Object.fromEntries(
    headers.map((_, index) => [`c${index}`, { aggregatable: true }]),
  )
  const schemaInput = {
    ref,
    what: 'schema',
    sheet: 'S',
    spec: { overrides: { columns: columnOverrides } },
  }
  const profileInput = { ref, what: 'profile', sheet: 'S' }
  const aggregateInput = {
    ref,
    what: 'aggregate',
    sheet: 'S',
    spec: {
      measures: [
        { col: 'c0', agg: 'sum', as: 'sum_c0' },
        { col: '*', agg: 'count', as: 'n' },
      ],
    },
  }

  const rss = () => mb(process.memoryUsage().rss)
  metrics.memory.baselineRssMb = rss()
  const timed = async (label, fn) => {
    const start = now()
    const value = await fn()
    const ms = round(now() - start)
    metrics.memory[`after_${label}_rss_mb`] = rss()
    return { ms, value }
  }

  // ── Cold run ──────────────────────────────────────────────────────────
  const coldStart = now()
  const coldSchema = await timed('cold_schema', () => read(schemaInput))
  const coldProfile = await timed('cold_profile', () => read(profileInput))
  const coldAggregate = await timed('cold_aggregate', () => read(aggregateInput))
  metrics.cold = {
    totalMs: round(now() - coldStart),
    schema: {
      ms: coldSchema.ms,
      cached: coldSchema.value.data.cached ?? false,
      regions: coldSchema.value.data.regions?.length ?? 1,
      columns: coldSchema.value.data.columns.length,
      headerRows: coldSchema.value.data.headerRows,
    },
    profile: {
      ms: coldProfile.ms,
      cached: coldProfile.value.data.cached ?? false,
      rowCount: coldProfile.value.data.rowCount,
      scannedRows: coldProfile.value.data.scannedRows,
      sampled: coldProfile.value.data.sampled,
      columns: coldProfile.value.data.columns.length,
    },
    aggregate: {
      ms: coldAggregate.ms,
      cached: coldAggregate.value.data.cached ?? false,
      sql: coldAggregate.value.data.sql,
      row: coldAggregate.value.data.rows[0],
    },
  }
  metrics.cache.afterCold = await mod.__xlsxTest.cacheStats()

  // ── Hot run（L1/L2/L3 命中）───────────────────────────────────────────
  const hotStart = now()
  const hotSchema = await timed('hot_schema', () => read(schemaInput))
  const hotProfile = await timed('hot_profile', () => read(profileInput))
  const hotAggregate = await timed('hot_aggregate', () => read(aggregateInput))
  metrics.hot = {
    totalMs: round(now() - hotStart),
    schema: {
      ms: hotSchema.ms,
      cached: hotSchema.value.data.cached ?? false,
    },
    profile: {
      ms: hotProfile.ms,
      cached: hotProfile.value.data.cached ?? false,
    },
    aggregate: {
      ms: hotAggregate.ms,
      cached: hotAggregate.value.data.cached ?? false,
    },
  }

  // ── L2 命中（resetAnalysis 清 DuckDB/内存 relation；L1/L2/L3 缓存仍在盘上）
  await mod.__xlsxTest.resetAnalysis()
  const l2Input = {
    ref,
    what: 'aggregate',
    sheet: 'S',
    spec: {
      overrides: { columns: columnOverrides },
      measures: [
        { col: 'c1', agg: 'avg', as: 'avg_c1' },
        { col: '*', agg: 'count', as: 'n' },
      ],
    },
  }
  const l2Run = await timed('l2_aggregate', () => read(l2Input))
  metrics.l2 = {
    aggregate: {
      ms: l2Run.ms,
      cached: l2Run.value.data.cached ?? false,
      row: l2Run.value.data.rows[0],
    },
  }
  metrics.cache.afterL2 = await mod.__xlsxTest.cacheStats()
  metrics.memory.peakRssMb = mb(peakRssBytes)

  const coldRow = coldAggregate.value.data.rows[0] ?? {}
  const hotRow = hotAggregate.value.data.rows[0] ?? {}
  const l2Row = l2Run.value.data.rows[0] ?? {}
  const expectedCount = args.file ? null : args.rows
  let expectedSum = null
  if (!args.file) {
    let sum = 0
    for (let r = 1; r <= args.rows; r += 1) sum += (r * 31) % 100000
    expectedSum = sum
  }
  metrics.checks = {
    countMatches: expectedCount === null ? Number(coldRow.n) : Number(coldRow.n) === expectedCount,
    sumMatches:
      expectedSum === null ? null : Number(coldRow.sum_c0) === expectedSum,
    hotSameCount: Number(hotRow.n) === Number(coldRow.n),
    l2SameCount: Number(l2Row.n) === Number(coldRow.n),
    hotCacheHits: {
      schema: metrics.hot.schema.cached,
      profile: metrics.hot.profile.cached,
      aggregate: metrics.hot.aggregate.cached,
    },
    expectedCount,
    expectedSum,
    actualCount: Number(coldRow.n),
    actualSum: Number(coldRow.sum_c0),
  }
  if (!metrics.checks.countMatches || !metrics.checks.hotSameCount || !metrics.checks.l2SameCount)
    throw new Error(`基准结果校验失败：${JSON.stringify(metrics.checks)}`)
  if (metrics.checks.sumMatches === false)
    throw new Error(`sum 校验失败：expected=${expectedSum} actual=${coldRow.sum_c0}`)

  await mkdir(dirname(args.out), { recursive: true })
  await writeFile(args.out, `${JSON.stringify(metrics, null, 2)}\n`)
  console.log(
    JSON.stringify(
      {
        out: args.out,
        rows: args.rows,
        cols: args.cols,
        coldMs: metrics.cold.totalMs,
        hotMs: metrics.hot.totalMs,
        l2Ms: metrics.l2.aggregate.ms,
        cold: {
          schema: metrics.cold.schema.ms,
          profile: metrics.cold.profile.ms,
          aggregate: metrics.cold.aggregate.ms,
        },
        hot: {
          schema: metrics.hot.schema.ms,
          profile: metrics.hot.profile.ms,
          aggregate: metrics.hot.aggregate.ms,
          cached: metrics.checks.hotCacheHits,
        },
        peakRssMb: metrics.memory.peakRssMb,
        checks: metrics.checks,
      },
      null,
      2,
    ),
  )
} finally {
  clearInterval(sampler)
  try {
    await mod?.__xlsxTest?.resetAnalysis?.()
    mod?.workstudio?.lifecycle?.deactivate?.()
    await new Promise((resolve) => setTimeout(resolve, 20))
  } catch {
    /* ignore */
  }
  if (!args.keepTemp) await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
}
