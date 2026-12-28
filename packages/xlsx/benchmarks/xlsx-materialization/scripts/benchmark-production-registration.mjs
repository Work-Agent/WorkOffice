#!/usr/bin/env node
// Production DuckDB relation registration benchmark: baseline revision vs
// current chunked transactional registration (A4 acceptance).
//
// 用法：
//   node --expose-gc packages/xlsx/benchmarks/xlsx-materialization/scripts/benchmark-production-registration.mjs \
//     --label a4 --baseline-rev 1dd7a32 --rows 100000,500000 --datasets numeric --warmup 3 --runs 10

import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { buildFixture, fixtureMeta } from '../downstream/fixtures.mjs'
import { createMemorySampler } from '../downstream/duckdb-bench.mjs'
import {
  RESULTS_DIR,
  environmentInfo,
  makeResultEnvelope,
  mb,
  round,
  sampleProcessMemory,
  summarizeValues,
  writeResult,
} from '../downstream/common.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')
const repoRoot = resolve(root, '../..')
const now = () => performance.now()

function parseArgs(argv) {
  const value = (name, fallback) => {
    const at = argv.indexOf(name)
    return at >= 0 && argv[at + 1] && !argv[at + 1].startsWith('--') ? argv[at + 1] : fallback
  }
  const number = (name, fallback) => {
    const parsed = Number(value(name, fallback))
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
  }
  const list = (name, fallback) => {
    const raw = value(name, '')
    if (!raw) return fallback
    return raw.split(',').map((item) => item.trim()).filter(Boolean)
  }
  const numberList = (name, fallback) => {
    const items = list(name, null)
    if (!items) return fallback
    return items.map((item) => Math.floor(Number(item))).filter((item) => Number.isFinite(item) && item > 0)
  }
  return {
    label: value('--label', 'a4'),
    baselineRev: value('--baseline-rev', '1dd7a32'),
    rows: numberList('--rows', [100000, 500000]),
    cols: number('--cols', 20),
    batchRows: number('--batch-rows', 2048),
    datasets: list('--datasets', ['numeric']),
    variants: list('--variants', ['baseline', '25k-8mb', '25k-16mb', '50k-8mb', '50k-16mb']),
    warmup: number('--warmup', 3),
    runs: number('--runs', 10),
    seed: number('--seed', 20261225),
    outDir: resolve(process.cwd(), value('--out-dir', RESULTS_DIR)),
    quiet: argv.includes('--quiet'),
  }
}

const args = parseArgs(process.argv.slice(2))
const log = (...parts) => {
  if (!args.quiet) console.error('[prod-registration]', ...parts)
}

function gitShow(rev, path) {
  return execFileSync('git', ['show', `${rev}:${path}`], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  })
}

async function loadVariantBundle(tempDir, name, sourceMap) {
  const sourceDir = join(tempDir, name)
  await mkdir(sourceDir, { recursive: true })
  for (const [file, source] of Object.entries(sourceMap)) {
    await writeFile(join(sourceDir, file), source)
  }
  const entry = [
    `export * from ${JSON.stringify(join(sourceDir, 'xrb1.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(sourceDir, 'xrb1-arrow.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(sourceDir, 'duckdb.ts').replace(/\\/g, '/'))};`,
  ].join('\n')
  const outfile = join(sourceDir, 'bundle.mjs')
  await build({
    stdin: { contents: entry, resolveDir: sourceDir, loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile,
    external: ['node:*'],
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
    logLevel: 'silent',
  })
  return import(pathToFileURL(outfile).href)
}

async function loadVariants(baselineRev) {
  const tempDir = await mkdtemp(join(root, '.tmp', 'prod-registration-'))
  const files = ['xrb1.ts', 'xrb1-arrow.ts', 'duckdb.ts']
  const currentFiles = [...files, 'raw-frame.ts', 'utf8-validation.ts', 'registration-payload.ts']
  const currentSources = Object.fromEntries(
    await Promise.all(
      currentFiles.map(async (file) => [
        file,
        await readFile(join(root, 'src/engine/analysis', file), 'utf8'),
      ]),
    ),
  )
  const baselineSources = Object.fromEntries(
    files.map((file) => [file, gitShow(baselineRev, `packages/xlsx/src/engine/analysis/${file}`)]),
  )
  const baseline = await loadVariantBundle(tempDir, 'baseline', baselineSources)
  const current = await loadVariantBundle(tempDir, 'current', currentSources)
  // relation.ts 依赖 src 内其他模块；直接从真实源码树打包以保留相对路径解析。
  const relationBundle = join(tempDir, 'relation-bundle.mjs')
  await build({
    stdin: {
      contents: `export * from ${JSON.stringify(
        join(root, 'src/engine/analysis/relation.ts').replace(/\\/g, '/'),
      )};`,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile: relationBundle,
    external: ['node:*'],
    logLevel: 'silent',
  })
  const relationMod = await import(pathToFileURL(relationBundle).href)
  return {
    tempDir,
    baseline,
    current,
    relationMod,
    async cleanup() {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    },
  }
}

function estimateRetainedBytes(batches) {
  let bytes = 0
  for (const batch of batches) {
    for (const column of batch.columns) {
      if (column.type === 'null') continue
      if (column.type === 'float64' || column.type === 'int64' || column.type === 'bool') {
        bytes += column.values.byteLength
        if (column.validity) bytes += column.validity.byteLength
      } else if (column.type === 'utf8') {
        if (column.validity) bytes += column.validity.byteLength
        for (const value of column.values) {
          if (typeof value === 'string') bytes += Buffer.byteLength(value, 'utf8')
        }
      } else if (column.type === 'mixed') {
        bytes += column.kinds.byteLength
        for (const value of column.values) {
          if (typeof value === 'string') bytes += Buffer.byteLength(value, 'utf8')
          else if (typeof value === 'bigint' || typeof value === 'number') bytes += 8
          else if (typeof value === 'boolean') bytes += 1
        }
      }
    }
  }
  return bytes
}

function quoteIdent(name) {
  return `"${name.replace(/"/g, '""')}"`
}

function normalizeForJson(value) {
  if (typeof value === 'bigint') {
    const asNumber = Number(value)
    return Number.isSafeInteger(asNumber) ? asNumber : value.toString()
  }
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64')
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map(normalizeForJson)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, normalizeForJson(item)]),
    )
  }
  return value
}

async function describeAndStats(engine, tableName) {
  const desc = await engine.query(`DESCRIBE ${quoteIdent(tableName)}`)
  const description = desc.rows.map((row) => ({
    name: String(row.column_name),
    type: String(row.column_type),
  }))
  const parts = ['COUNT(*) AS __rows']
  for (let i = 0; i < description.length; i += 1) {
    const { name, type } = description[i]
    const quoted = quoteIdent(name)
    if (/CHAR|TEXT|STRING/i.test(type)) {
      parts.push(
        `COUNT(${quoted}) AS c${i}_n`,
        `SUM(length(${quoted})) AS c${i}_len`,
        `MIN(${quoted}) AS c${i}_min`,
        `MAX(${quoted}) AS c${i}_max`,
        `COUNT(DISTINCT ${quoted}) AS c${i}_d`,
      )
    } else if (/BOOL/i.test(type)) {
      parts.push(`COUNT(${quoted}) AS c${i}_n`, `COUNT(*) FILTER (WHERE ${quoted}) AS c${i}_true`)
    } else {
      parts.push(
        `COUNT(${quoted}) AS c${i}_n`,
        `SUM(${quoted}) AS c${i}_sum`,
        `MIN(${quoted}) AS c${i}_min`,
        `MAX(${quoted}) AS c${i}_max`,
        `COUNT(DISTINCT ${quoted}) AS c${i}_d`,
      )
    }
  }
  const result = await engine.query(`SELECT ${parts.join(', ')} FROM ${quoteIdent(tableName)}`)
  return {
    description,
    stats: normalizeForJson(result.rows[0] ?? {}),
  }
}

function variantConfig(name) {
  if (name === 'baseline') return { name, baseline: true, chunkRows: null, chunkBytes: null }
  const match = name.match(/^(\d+)k-(\d+)mb$/)
  if (!match) throw new Error(`未知 variant：${name}`)
  return {
    name,
    baseline: false,
    chunkRows: Number(match[1]) * 1000,
    chunkBytes: Number(match[2]) * 1024 * 1024,
  }
}

async function runVariant({ variant, prod, relation, fixture, expectedRows, warmup, runs }) {
  const engineOptions = {
    timeoutMs: 60_000,
    ...(variant.baseline
      ? {}
      : {
          registrationChunkRows: variant.chunkRows,
          registrationChunkBytes: variant.chunkBytes,
        }),
  }
  const engine = await prod.DuckDbEngine.create(engineOptions)
  const rawAdapter = engine.adapter ?? Reflect.get(engine, 'adapter')
  const adapter =
    rawAdapter && typeof rawAdapter.worker?.getHeapStatistics === 'function'
      ? {
          async heapUsedBytes() {
            try {
              const stats = await rawAdapter.worker.getHeapStatistics()
              return stats?.used_heap_size === undefined ? null : Number(stats.used_heap_size)
            } catch {
              return null
            }
          },
        }
      : null
  const relationForRun = { ...relation, name: 'orders' }
  const formal = []
  const warmupSamples = []
  const memoryRuns = []
  let baselineStats = null
  let lastInfo = null
  try {
    if (typeof global.gc === 'function') global.gc()
    const startMem = sampleProcessMemory()
    for (let i = 0; i < warmup + runs; i += 1) {
      if (typeof global.gc === 'function') global.gc()
      const sampler = createMemorySampler({ adapter, intervalMs: 5 })
      sampler.start()
      const t = now()
      const info = await engine.registerRelation(relationForRun)
      const wallMs = now() - t
      const mem = await sampler.stop()
      lastInfo = info
      const sample = {
        wallMs: round(wallMs),
        infoElapsedMs: info.elapsedMs,
        insertedRows: info.insertedRows,
        batches: info.batches,
        chunks: info.chunks ?? (variant.baseline ? relation.batches.length : null),
        arrowBytes: info.arrowBytes,
        chunkRows: info.chunkRows ?? null,
        chunkIpcBytes: info.chunkIpcBytes ?? null,
        stageMs: info.stageMs ?? null,
      }
      if (i < warmup) warmupSamples.push(sample)
      else {
        formal.push(sample)
        memoryRuns.push(mem)
      }
    }
    const stats = await describeAndStats(engine, 'orders')
    baselineStats = stats
    const correctness = {
      expectedRows,
      insertedRows: lastInfo?.insertedRows,
      rowCount: normalizeForJson(stats.stats.__rows),
      rowCountEqual: Number(stats.stats.__rows) === expectedRows,
      schemaColumns: stats.description.length,
      schemaColumnsEqual: stats.description.length === relation.columns.length,
      stats: stats.stats,
      referenceStats: stats.stats,
    }
    correctness.allPassed =
      correctness.rowCountEqual &&
      correctness.schemaColumnsEqual &&
      Number(lastInfo?.insertedRows) === expectedRows
    const peaks = {
      rssBytes: Math.max(...memoryRuns.map((item) => item.peaks.rssBytes)),
      heapUsedBytes: Math.max(...memoryRuns.map((item) => item.peaks.heapUsedBytes)),
      heapTotalBytes: Math.max(...memoryRuns.map((item) => item.peaks.heapTotalBytes)),
      externalBytes: Math.max(...memoryRuns.map((item) => item.peaks.externalBytes)),
      arrayBuffersBytes: Math.max(...memoryRuns.map((item) => item.peaks.arrayBuffersBytes)),
    }
    const workerHeapValues = memoryRuns
      .map((item) => item.duckdbWorkerHeapPeakBytes)
      .filter((value) => typeof value === 'number')
    const timingFields = [
      'wallMs',
      'infoElapsedMs',
      'insertedRows',
      'batches',
      'chunks',
      'arrowBytes',
    ]
    const timings = {}
    for (const field of timingFields) timings[field] = summarizeValues(formal.map((s) => s[field]))
    if (!variant.baseline) {
      const stageFields = [
        'prepareMs',
        'arrowBuildMs',
        'groupMs',
        'ipcEncodeMs',
        'dropMs',
        'beginMs',
        'insertMs',
        'commitMs',
        'rollbackMs',
        'recoveryMs',
      ]
      timings.stageMs = {}
      for (const field of stageFields) {
        timings.stageMs[field] = summarizeValues(formal.map((s) => s.stageMs?.[field]))
      }
      timings.chunkRows = {
        constant: formal[0]?.chunkRows ?? null,
        note: 'each formal run should have identical chunkRows for fixed input/config',
      }
      timings.chunkIpcBytes = {
        constant: formal[0]?.chunkIpcBytes ?? null,
        notes: 'actual IPC byte length per insert chunk; recorded before buffer transfer',
      }
    } else {
      timings.stageMs = {
        status: 'unavailable',
        reason: 'baseline 1dd7a32 registerRelation does not expose per-stage timings',
      }
      timings.chunkIpcBytes = {
        status: 'unavailable',
        reason: 'baseline 1dd7a32 registerRelation does not expose per-IPC byte arrays; arrowBytes total recorded',
      }
    }
    const result = makeResultEnvelope({
      experiment: 'production-registration',
      variant: variant.name,
      dataset: {
        ...fixture,
        baselineRevision: args.baselineRev,
        label: args.label,
        variantConfig: variant,
      },
      environment: environmentInfo({ benchmarkLabel: `production-registration-${args.label}` }),
      warmupRuns: warmup,
      formalRuns: runs,
      order: `fixed variant order: ${args.variants.join(', ')}; warmup then formal per variant`,
      coldState:
        'fresh DuckDB worker per variant; decoded Relation reused in memory; registration includes precheck+BEGIN+DROP+Arrow build+group+IPC+INSERT+COMMIT; query verification outside timing',
      timings,
      memory: {
        baseline: startMem,
        peaks,
        peaksMb: {
          rssMb: mb(peaks.rssBytes),
          heapUsedMb: mb(peaks.heapUsedBytes),
          externalMb: mb(peaks.externalBytes),
          arrayBuffersMb: mb(peaks.arrayBuffersBytes),
        },
        perRun: memoryRuns.map((item) => ({
          peaks: item.peaks,
          duckdbWorkerHeapPeakBytes: item.duckdbWorkerHeapPeakBytes,
        })),
        duckdbWorkerHeapPeakBytes:
          workerHeapValues.length > 0 ? Math.max(...workerHeapValues) : null,
        duckdbWorkerHeapPeakMb:
          workerHeapValues.length > 0 ? mb(Math.max(...workerHeapValues)) : null,
        retainedRelationBytes: {
          status: 'estimate',
          bytes: estimateRetainedBytes(relation.batches),
          mb: mb(estimateRetainedBytes(relation.batches)),
          method:
            'sum of decoded column payload bytes retained by Relation.batches; excludes JS object/heap overhead and sideRecords',
        },
      },
      correctness,
      extra: {
        rawSamples: formal,
        warmupSamples,
        chunks: {
          count: formal[0]?.chunks ?? null,
          rows: formal[0]?.chunkRows ?? null,
          ipcBytes: formal[0]?.chunkIpcBytes ?? null,
        },
        engine: {
          duckdbVersion: engine.version ?? null,
          assets: engine.assets ?? null,
        },
      },
    })
    return { result, baselineStats }
  } finally {
    await closeEngine(engine)
  }
}

async function closeEngine(engine) {
  if (!engine) return
  try {
    await engine.close()
  } catch {
    /* ignore */
  }
}

async function main() {
  await mkdir(args.outDir, { recursive: true })
  const loaded = await loadVariants(args.baselineRev)
  try {
    for (const dataset of args.datasets) {
      for (const rows of args.rows) {
        const fixture = buildFixture(loaded.current, {
          dataset,
          rows,
          cols: args.cols,
          batchRows: args.batchRows,
        })
        const fixtureProtocol = {
          ...fixtureMeta(fixture, { seed: args.seed }),
          xrb1Fixtures: fixture.frames.length,
        }
        // 注册实验只需要 decoded batches；释放 frames 降低大 fixture 驻留内存。
        fixture.frames.length = 0
        if (typeof global.gc === 'function') global.gc()
        const descriptor = {
          sheetId: 'sheet-1',
          sheetName: 'S',
          range: {
            startRow: 0,
            endRow: Math.max(0, fixture.rows - 1),
            startColumn: 0,
            endColumn: Math.max(0, fixture.cols - 1),
          },
          date1904: false,
          totalRows: fixture.rows,
          columns: fixture.schema,
        }
        const relation = loaded.relationMod.buildRelation({
          name: 'orders',
          ref: `file:///bench/${dataset}-${rows}.xlsx`,
          contentHash: 'f'.repeat(64),
          descriptor,
          batches: fixture.batches,
        })
        const relationColumns = relation.columns.length
        log(
          `fixture ${dataset} ${rows}x${args.cols}: batches=${fixture.batches.length} columns=${relationColumns} retained=${round(estimateRetainedBytes(fixture.batches) / 1048576)}MB`,
        )
        let referenceStats = null
        for (const variantName of args.variants) {
          const variant = variantConfig(variantName)
          const prod = variant.baseline ? loaded.baseline : loaded.current
          const fixtureInfo = { ...fixtureProtocol, dataset: fixtureProtocol.dataset }
          const { result, baselineStats } = await runVariant({
            variant,
            prod,
            relation,
            fixture: fixtureInfo,
            expectedRows: fixture.rows,
            warmup: args.warmup,
            runs: args.runs,
          })
          const statsKey = JSON.stringify(result.correctness.stats)
          if (!referenceStats) referenceStats = statsKey
          else if (statsKey !== referenceStats) {
            result.correctness.statsParity = false
            result.correctness.allPassed = false
          } else {
            result.correctness.statsParity = true
          }
          void baselineStats
          const filename = `production-registration-${args.label}-${dataset}-${rows}-${variantName}.json`
          await writeResult(result, filename, args.outDir)
          log(
            `${dataset}/${rows}/${variantName}: wall p50=${result.timings.wallMs.p50}ms p95=${result.timings.wallMs.p95}ms chunks=${result.chunks.count} insert=${result.timings.stageMs?.insertMs?.p50 ?? 'n/a'}${result.timings.stageMs?.insertMs?.p50 !== undefined ? 'ms' : ''} correct=${result.correctness.allPassed}`,
          )
          if (!result.correctness.allPassed) {
            throw new Error(`registration correctness failed ${dataset}/${rows}/${variantName}`)
          }
        }
        fixture.batches.length = 0
        if (typeof global.gc === 'function') global.gc()
      }
    }
  } finally {
    await loaded.cleanup()
  }
}

await main()
