#!/usr/bin/env node
// Production Arrow construction benchmark: frozen baseline revision vs current
// working tree (A1/A2 acceptance). Uses deterministic XRB1 fixtures; production
// code is loaded from git revision and working tree via isolated esbuild bundles.
//
// 用法：
//   node --expose-gc packages/xlsx/benchmarks/xlsx-materialization/scripts/benchmark-production-arrow.mjs \
//     --label a1 --rows 100000,500000 --cols 20 --datasets numeric --warmup 3 --runs 10

import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as arrow from 'apache-arrow'
import { build } from 'esbuild'
import { buildFixture, fixtureMeta } from '../downstream/fixtures.mjs'
import { diffArrowTables, diffIpcStream } from '../downstream/correctness.mjs'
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
    label: value('--label', 'a1'),
    baselineRev: value('--baseline-rev', '1dd7a32'),
    rows: numberList('--rows', [100000, 500000]),
    cols: number('--cols', 20),
    batchRows: number('--batch-rows', 2048),
    datasets: list('--datasets', ['numeric']),
    warmup: number('--warmup', 3),
    runs: number('--runs', 10),
    seed: number('--seed', 20261225),
    outDir: resolve(process.cwd(), value('--out-dir', RESULTS_DIR)),
    quiet: argv.includes('--quiet'),
  }
}

const args = parseArgs(process.argv.slice(2))
const log = (...parts) => {
  if (!args.quiet) console.error('[prod-arrow]', ...parts)
}
const now = () => performance.now()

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
  ].join('\n')
  const outfile = join(sourceDir, 'bundle.mjs')
  await build({
    stdin: { contents: entry, resolveDir: sourceDir, loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile,
    external: ['apache-arrow', 'node:*'],
    logLevel: 'silent',
  })
  return import(pathToFileURL(outfile).href)
}

async function loadVariants(baselineRev) {
  const tempDir = await mkdtemp(join(root, '.tmp', 'prod-arrow-'))
  const currentSources = {
    'xrb1.ts': await readFile(join(root, 'src/engine/analysis/xrb1.ts'), 'utf8'),
    'xrb1-arrow.ts': await readFile(join(root, 'src/engine/analysis/xrb1-arrow.ts'), 'utf8'),
    'raw-frame.ts': await readFile(join(root, 'src/engine/analysis/raw-frame.ts'), 'utf8'),
    'utf8-validation.ts': await readFile(
      join(root, 'src/engine/analysis/utf8-validation.ts'),
      'utf8',
    ),
  }
  const baselineSources = {
    'xrb1.ts': gitShow(baselineRev, 'packages/xlsx/src/engine/analysis/xrb1.ts'),
    'xrb1-arrow.ts': gitShow(baselineRev, 'packages/xlsx/src/engine/analysis/xrb1-arrow.ts'),
  }
  const baseline = await loadVariantBundle(tempDir, 'baseline', baselineSources)
  const current = await loadVariantBundle(tempDir, 'current', currentSources)
  return {
    tempDir,
    baseline,
    current,
    async cleanup() {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    },
  }
}

function verifyParity(baseline, current, fixture) {
  const gate = {
    schemaEqual: true,
    rowCountEqual: true,
    nullParity: true,
    numericParity: true,
    int64Precision: true,
    emptyStringVsNull: true,
    stringUtf8BytesParity: true,
    rowOrderPreserved: true,
    ipcRoundtripParity: true,
    batchesChecked: 0,
    firstMismatch: null,
    bufferSharing: {
      columnsChecked: 0,
      numericValuesShared: 0,
      numericValidityShared: 0,
      columnsWithValuesShared: true,
      columnsWithValidityShared: true,
      details: [],
    },
  }
  for (let index = 0; index < fixture.batches.length; index += 1) {
    const batch = fixture.batches[index]
    const base = baseline.columnarBatchToArrowTable(batch, { columns: fixture.schema })
    const cand = current.columnarBatchToArrowTable(batch, { columns: fixture.schema })
    const diff = diffArrowTables(base.table, cand.table)
    for (const field of [
      'schemaEqual',
      'rowCountEqual',
      'nullParity',
      'numericParity',
      'stringUtf8BytesParity',
      'int64Precision',
      'emptyStringVsNull',
      'rowOrderPreserved',
    ]) {
      if (diff[field] === false) gate[field] = false
    }
    if (!diff.equal) {
      if (!gate.firstMismatch) gate.firstMismatch = diff.firstMismatch
      gate.ipcRoundtripParity = false
      break
    }
    if (index === 0 || index === fixture.batches.length - 1) {
      const ipc = arrow.tableToIPC(cand.table, 'stream')
      const di = diffIpcStream(ipc, base.table)
      if (!di.equal) {
        gate.ipcRoundtripParity = false
        if (!gate.firstMismatch) gate.firstMismatch = di.firstMismatch
        break
      }
    }
    if (index === 0) {
      for (let col = 0; col < batch.columns.length; col += 1) {
        const source = batch.columns[col]
        if (source.type !== 'float64' && source.type !== 'int64') continue
        const vector = cand.table.getChildAt(col)
        const data = vector.data[0]
        const valuesShared = data.values?.buffer === source.values.buffer
        const validityShared =
          !source.validity ||
          (data.nullBitmap ? data.nullBitmap.buffer === source.validity.buffer : true)
        gate.bufferSharing.columnsChecked += 1
        if (valuesShared) gate.bufferSharing.numericValuesShared += 1
        if (validityShared) gate.bufferSharing.numericValidityShared += 1
        if (!valuesShared) gate.bufferSharing.columnsWithValuesShared = false
        if (!validityShared) gate.bufferSharing.columnsWithValidityShared = false
        if (gate.bufferSharing.details.length < 4) {
          gate.bufferSharing.details.push({
            ordinal: source.ordinal,
            type: source.type,
            valuesShared,
            validityShared,
          })
        }
      }
    }
    gate.batchesChecked += 1
  }
  gate.allPassed =
    gate.schemaEqual &&
    gate.rowCountEqual &&
    gate.nullParity &&
    gate.numericParity &&
    gate.int64Precision &&
    gate.emptyStringVsNull &&
    gate.stringUtf8BytesParity &&
    gate.rowOrderPreserved &&
    gate.ipcRoundtripParity
  return gate
}

function estimateRetainedBytes(batches) {
  let bytes = 0
  for (const batch of batches) {
    for (const column of batch.columns) {
      if (column.type === 'null') continue
      if (column.type === 'utf8' || column.type === 'mixed') continue
      bytes += column.values.byteLength
      if (column.validity) bytes += column.validity.byteLength
    }
  }
  return bytes
}

function runPass({ prod, fixture }) {
  let arrowBuildMs = 0
  let arrowIpcEncodeMs = 0
  let ipcBytes = 0
  for (const batch of fixture.batches) {
    const tBuild = now()
    const built = prod.columnarBatchToArrowTable(batch, { columns: fixture.schema })
    arrowBuildMs += now() - tBuild
    const tIpc = now()
    const ipc = arrow.tableToIPC(built.table, 'stream')
    arrowIpcEncodeMs += now() - tIpc
    ipcBytes += ipc.byteLength
  }
  return {
    arrowBuildMs,
    arrowIpcEncodeMs,
    arrowTotalMs: arrowBuildMs + arrowIpcEncodeMs,
    ipcBytes,
  }
}

async function main() {
  await mkdir(args.outDir, { recursive: true })
  const env = environmentInfo({ benchmarkLabel: `production-arrow-${args.label}` })
  if (typeof global.gc !== 'function') log('WARN: --expose-gc 未启用')
  const loaded = await loadVariants(args.baselineRev)
  const results = []
  try {
    for (const dataset of args.datasets) {
      for (const rows of args.rows) {
        const fixture = buildFixture(loaded.current, {
          dataset,
          rows,
          cols: args.cols,
          batchRows: args.batchRows,
        })
        const meta = {
          ...fixtureMeta(fixture, { seed: args.seed }),
          baselineRevision: args.baselineRev,
          label: args.label,
        }
        log(
          `fixture ${dataset} ${rows}x${args.cols}: batches=${fixture.batches.length} bytes=${round(fixture.frameBytes / 1048576)}MB gen=${round(fixture.generationMs)}ms decode=${round(fixture.decodeMs)}ms`,
        )
        const correctness = verifyParity(loaded.baseline, loaded.current, fixture)
        if (!correctness.allPassed) {
          throw new Error(`Arrow parity failed for ${dataset}/${rows}: ${correctness.firstMismatch}`)
        }
        const retainedBytes = estimateRetainedBytes(fixture.batches)
        const variants = [
          { name: 'baseline', prod: loaded.baseline },
          { name: args.label, prod: loaded.current },
        ]
        const samples = { baseline: [], [args.label]: [] }
        const memoryRuns = { baseline: [], [args.label]: [] }
        const warmupLog = { baseline: [], [args.label]: [] }
        for (let i = 0; i < args.warmup + args.runs; i += 1) {
          const iterationOrder = i % 2 === 0 ? variants : [...variants].reverse()
          for (const variant of iterationOrder) {
            if (typeof global.gc === 'function') global.gc()
            const sampler = createMemorySampler({ intervalMs: 5 })
            sampler.start()
            const sample = runPass({ prod: variant.prod, fixture })
            const mem = await sampler.stop()
            const record = {
              arrowBuildMs: round(sample.arrowBuildMs),
              arrowIpcEncodeMs: round(sample.arrowIpcEncodeMs),
              arrowTotalMs: round(sample.arrowTotalMs),
              ipcBytes: sample.ipcBytes,
            }
            if (i < args.warmup) {
              warmupLog[variant.name].push(record)
            } else {
              samples[variant.name].push(record)
              memoryRuns[variant.name].push(mem.peaks)
            }
          }
        }
        for (const variant of variants) {
          const formal = samples[variant.name]
          const peaksList = memoryRuns[variant.name]
          const peaks = {
            rssBytes: Math.max(...peaksList.map((item) => item.rssBytes)),
            heapUsedBytes: Math.max(...peaksList.map((item) => item.heapUsedBytes)),
            heapTotalBytes: Math.max(...peaksList.map((item) => item.heapTotalBytes)),
            externalBytes: Math.max(...peaksList.map((item) => item.externalBytes)),
            arrayBuffersBytes: Math.max(...peaksList.map((item) => item.arrayBuffersBytes)),
          }
          const result = makeResultEnvelope({
            experiment: 'production-arrow',
            variant: variant.name,
            dataset: meta,
            environment: env,
            warmupRuns: args.warmup,
            formalRuns: args.runs,
            order: 'baseline/current alternating per iteration (order flips each iteration)',
            coldState:
              'in-process decoded ColumnarBatch resident; Arrow build + IPC encode measured; decode/WASM excluded',
            timings: {
              arrowBuildMs: summarizeValues(formal.map((item) => item.arrowBuildMs)),
              arrowIpcEncodeMs: summarizeValues(formal.map((item) => item.arrowIpcEncodeMs)),
              arrowTotalMs: summarizeValues(formal.map((item) => item.arrowTotalMs)),
              ipcBytes: {
                constant: formal[0]?.ipcBytes ?? null,
                samples: formal.map((item) => item.ipcBytes),
              },
              warmupSamples: warmupLog[variant.name],
            },
            memory: {
              baseline: sampleProcessMemory(),
              peaks,
              peaksMb: {
                rssMb: mb(peaks.rssBytes),
                heapUsedMb: mb(peaks.heapUsedBytes),
                externalMb: mb(peaks.externalBytes),
                arrayBuffersMb: mb(peaks.arrayBuffersBytes),
              },
              perRunPeaks: peaksList,
              retainedRelationBytes: {
                status: 'estimate',
                bytes: retainedBytes,
                mb: mb(retainedBytes),
                method:
                  'sum of decoded numeric/int64/bool payload + validity bytes retained by fixture.batches; excludes JS object/heap overhead',
              },
              duckdbWorkerHeap: {
                status: 'not-applicable',
                reason: 'production Arrow benchmark does not start DuckDB worker',
              },
            },
            correctness: {
              ...correctness,
              ipcEncodingNote:
                'tableToIPC always allocates a new IPC buffer; shared buffer flags refer only to Arrow Vector buffers',
            },
            extra: {
              rawSamples: formal,
              notes: {
                baselineRevision: args.baselineRev,
                productionSource: variant.name === 'baseline' ? `git:${args.baselineRev}` : 'working-tree',
                fixtureDecodeExcludedFromTimings: true,
              },
            },
          })
          const filename = `production-arrow-${args.label}-${dataset}-${rows}-${variant.name}.json`
          await writeResult(result, filename, args.outDir)
          results.push(result)
          log(
            `${dataset}/${rows}/${variant.name}: build p50=${result.timings.arrowBuildMs.p50}ms ipc p50=${result.timings.arrowIpcEncodeMs.p50}ms total p50=${result.timings.arrowTotalMs.p50}ms p95=${result.timings.arrowTotalMs.p95}ms rssPeak=${mb(peaks.rssBytes)}MB`,
          )
        }
        // 释放当前数据集大对象，避免 100K 后 500K 内存累积。
        fixture.frames.length = 0
        fixture.batches.length = 0
        if (typeof global.gc === 'function') global.gc()
      }
    }
  } finally {
    await loaded.cleanup()
  }
  return results
}

await main()
