#!/usr/bin/env node
// Downstream Arrow / DuckDB performance experiments (T1/T2/T3).
//
// 用法（不改生产代码、不改版本、不重建 WASM）：
//   node --expose-gc packages/xlsx/benchmarks/xlsx-materialization/scripts/run-downstream-benchmark.mjs \
//     --suite all --rows 100000 --cols 20 --warmup 3 --runs 10
//   ... --suite t1 --datasets numeric,mixed,strings,types
//   ... --suite t2 --t2-datasets numeric --chunk-rows 10000,25000,50000,100000 --transaction-chunk-rows 25000,50000
//   ... --suite t3 --t3-datasets numeric

import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  RESULTS_DIR,
  environmentInfo,
  loadProductionBundle,
  round,
} from '../downstream/common.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const downstreamDir = resolve(here, '../downstream')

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
  const list = (name, fallback) => {
    const raw = value(name, '')
    if (!raw) return fallback
    return raw
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  }
  const numberList = (name, fallback) => {
    const items = list(name, null)
    if (!items) return fallback
    const out = items.map((item) => Number(item))
    if (out.some((item) => !Number.isFinite(item) || item <= 0))
      throw new Error(`${name} 需要正整数列表：${items.join(',')}`)
    return out.map((item) => Math.floor(item))
  }
  const suite = value('--suite', 'all')
  if (!['t1', 't2', 't3', 'all'].includes(suite))
    throw new Error(`--suite 只支持 t1|t2|t3|all，收到：${suite}`)
  return {
    suite,
    rows: number('--rows', 100_000),
    cols: number('--cols', 20),
    batchRows: number('--batch-rows', 2048),
    warmup: number('--warmup', 3),
    runs: number('--runs', 10),
    seed: number('--seed', 20261225),
    datasets: list('--datasets', null),
    t2Datasets: list('--t2-datasets', ['numeric']),
    t3Datasets: list('--t3-datasets', ['numeric']),
    chunkRows: numberList('--chunk-rows', [10000, 25000, 50000, 100000]),
    transactionChunkRows: numberList('--transaction-chunk-rows', [25000, 50000]),
    mergeDatasets: list('--merge-datasets', ['numeric']),
    outDir: resolve(process.cwd(), value('--out-dir', RESULTS_DIR)),
    label: value('--label', 'downstream'),
    quiet: flag('--quiet'),
  }
}

const args = parseArgs(process.argv.slice(2))
const log = (...parts) => {
  if (!args.quiet) console.error('[downstream]', ...parts)
}

const startedAt = performance.now()
const env = environmentInfo({
  benchmarkLabel: args.label,
  gcExposed: typeof global.gc === 'function',
})
if (typeof global.gc !== 'function') {
  log('WARN: 未使用 --expose-gc，run.gc 将记录为 not-exposed；建议 node --expose-gc 运行正式实验')
}
await mkdir(args.outDir, { recursive: true })
const loaded = await loadProductionBundle()
const summary = {
  protocol: 'xlsx-downstream-performance-v1',
  generatedAt: new Date().toISOString(),
  suite: args.suite,
  args,
  environment: env,
  experiments: {},
}
try {
  if (args.suite === 't1' || args.suite === 'all') {
    const { runT1 } = await import(pathToFileURL(join(downstreamDir, 'run-t1.mjs')).href)
    const datasets = args.datasets ?? ['numeric', 'mixed', 'strings', 'types']
    log(`T1 start datasets=${datasets.join(',')} rows=${args.rows} cols=${args.cols} warmup=${args.warmup} runs=${args.runs}`)
    const results = await runT1({
      prod: loaded.prod,
      arrow: loaded.arrow,
      args: { ...args, datasets },
      env,
      log,
    })
    summary.experiments.t1 = {
      results: results.length,
      variants: results.map((result) => ({
        dataset: result.dataset.dataset,
        variant: result.variant,
        correctnessPassed: result.correctness.allPassed,
        p50Ms:
          result.timings.arrowTotalMs?.p50 ??
          result.timings.totalMs?.p50 ??
          null,
      })),
    }
    log(`T1 done: ${results.length} result JSON files`)
  }
  if (args.suite === 't2' || args.suite === 'all') {
    const { runT2 } = await import(pathToFileURL(join(downstreamDir, 'run-t2.mjs')).href)
    log(
      `T2 start datasets=${args.t2Datasets.join(',')} rows=${args.rows} cols=${args.cols} warmup=${args.warmup} runs=${args.runs} chunks=${args.chunkRows.join(',')}`,
    )
    const results = await runT2({
      prod: loaded.prod,
      args: { ...args, t2Datasets: args.t2Datasets },
      env,
      log,
    })
    summary.experiments.t2 = {
      results: results.length,
      variants: results.map((result) => ({
        dataset: result.dataset.dataset,
        variant: result.variant,
        correctnessPassed: result.correctness.allPassed,
        p50Ms:
          result.timings.insertMs?.p50 ??
          result.timings.rollbackMs?.p50 ??
          null,
      })),
    }
    log(`T2 done: ${results.length} result JSON files`)
  }
  if (args.suite === 't3' || args.suite === 'all') {
    const { runT3 } = await import(pathToFileURL(join(downstreamDir, 'run-t3.mjs')).href)
    log(
      `T3 start datasets=${args.t3Datasets.join(',')} rows=${args.rows} cols=${args.cols} warmup=${args.warmup} runs=${args.runs}`,
    )
    const results = await runT3({
      prod: loaded.prod,
      args: { ...args, t3Datasets: args.t3Datasets },
      env,
      log,
    })
    summary.experiments.t3 = {
      results: results.length,
      variants: results.map((result) => ({
        dataset: result.dataset.dataset,
        variant: result.variant,
        correctnessPassed: result.correctness.allPassed,
        coldP50Ms: result.timings.cold.workerQueryIpcMs?.p50 ?? null,
        hotP50Ms: result.timings.hot.workerQueryIpcMs?.p50 ?? null,
        hotEndToEndP50Ms: result.timings.hot.queryEndToEndMs?.p50 ?? null,
      })),
    }
    log(`T3 done: ${results.length} result JSON files`)
  }
  summary.elapsedMs = round(performance.now() - startedAt)
  const manifestPath = join(args.outDir, 'downstream-run-manifest.json')
  await writeFile(manifestPath, `${JSON.stringify(summary, null, 2)}\n`)
  log(`manifest: ${manifestPath}`)
} finally {
  await loaded.cleanup()
}
