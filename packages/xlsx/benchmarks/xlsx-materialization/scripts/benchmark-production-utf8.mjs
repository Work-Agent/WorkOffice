#!/usr/bin/env node
// B2 production benchmark: default materialize vs raw Utf8 skip, with
// decodeMs / arrowBuildMs / ipcEncodeMs measured as separate phases.
//
// 用法：
//   node --expose-gc packages/xlsx/benchmarks/xlsx-materialization/scripts/benchmark-production-utf8.mjs \
//     --rows 100000,500000 --cols 20 --runs 5

import { resolve } from 'node:path'
import { buildFixture } from '../downstream/fixtures.mjs'
import { diffArrowTables, diffIpcStream } from '../downstream/correctness.mjs'
import {
  RESULTS_DIR,
  environmentInfo,
  loadProductionBundle,
  makeResultEnvelope,
  mb,
  round,
  sampleProcessMemory,
  summarizeValues,
  writeResult,
} from '../downstream/common.mjs'

function parseArgs(argv) {
  const value = (name, fallback) => {
    const at = argv.indexOf(name)
    return at >= 0 && argv[at + 1] && !argv[at + 1].startsWith('--') ? argv[at + 1] : fallback
  }
  const number = (name, fallback) => {
    const parsed = Number(value(name, fallback))
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
  }
  const numberList = (name, fallback) => {
    const raw = value(name, '')
    if (!raw) return fallback
    const items = raw
      .split(',')
      .map((item) => Math.floor(Number(item.trim())))
      .filter((item) => Number.isFinite(item) && item > 0)
    return items.length > 0 ? items : fallback
  }
  return {
    rows: numberList('--rows', [100000, 500000]),
    cols: number('--cols', 20),
    batchRows: number('--batch-rows', 2048),
    runs: number('--runs', 5),
    warmup: number('--warmup', 2),
    outDir: resolve(process.cwd(), value('--out-dir', RESULTS_DIR)),
    quiet: argv.includes('--quiet'),
  }
}

const args = parseArgs(process.argv.slice(2))
const log = (...parts) => {
  if (!args.quiet) console.error('[prod-utf8]', ...parts)
}

function runPass(prod, arrow, fixture, mode) {
  let decodeMs = 0
  let arrowBuildMs = 0
  let ipcEncodeMs = 0
  let ipcBytes = 0
  let rawDirectColumns = 0
  let rawCopiedColumns = 0
  const options = {
    descriptor: fixture.descriptor,
    rangeStartRow: 0,
    maxBytes: 0,
  }
  for (const frame of fixture.frames) {
    options.maxBytes = frame.byteLength
    const decodeOptions =
      mode === 'raw'
        ? { ...options, rawUtf8: true, utf8Materialization: 'skip' }
        : options
    let t0 = performance.now()
    const batch = prod.decodeXrb1Frame(frame, decodeOptions)
    let t1 = performance.now()
    const built = prod.columnarBatchToArrowTable(batch, { columns: fixture.schema })
    let t2 = performance.now()
    const ipc = arrow.tableToIPC(built.table, 'stream')
    let t3 = performance.now()
    decodeMs += t1 - t0
    arrowBuildMs += t2 - t1
    ipcEncodeMs += t3 - t2
    ipcBytes += ipc.byteLength
    if (mode === 'raw') {
      for (const column of built.columns) {
        if (!column.utf8) continue
        if (column.utf8.direct) rawDirectColumns += 1
        else rawCopiedColumns += 1
      }
      if (batch.rawUtf8) {
        for (const view of new Set(batch.rawUtf8.values())) view.lease.release()
      }
    }
  }
  const memory = sampleProcessMemory()
  return {
    decodeMs: round(decodeMs),
    arrowBuildMs: round(arrowBuildMs),
    ipcEncodeMs: round(ipcEncodeMs),
    totalMs: round(decodeMs + arrowBuildMs + ipcEncodeMs),
    ipcBytes,
    ipcMb: mb(ipcBytes),
    rawDirectColumns,
    rawCopiedColumns,
    memory,
  }
}

function verifyParity(prod, arrow, fixture) {
  const gate = {
    mode: 'default-materialize-vs-raw-skip',
    dataset: fixture.dataset,
    rows: fixture.rows,
    cols: fixture.cols,
    batchRows: fixture.batchRows,
    batchesChecked: 0,
    rowsChecked: 0,
    schemaEqual: true,
    rowCountEqual: true,
    nullParity: true,
    numericParity: true,
    int64Precision: true,
    emptyStringVsNull: true,
    stringUtf8BytesParity: true,
    rowOrderPreserved: true,
    ipcRoundtripParity: true,
    allPassed: true,
    firstMismatch: null,
  }
  for (let index = 0; index < fixture.frames.length; index += 1) {
    const frame = fixture.frames[index]
    const options = {
      descriptor: fixture.descriptor,
      rangeStartRow: 0,
      maxBytes: frame.byteLength,
    }
    const defaultBatch = prod.decodeXrb1Frame(frame, options)
    const rawBatch = prod.decodeXrb1Frame(frame, {
      ...options,
      rawUtf8: true,
      utf8Materialization: 'skip',
    })
    const defaultBuilt = prod.columnarBatchToArrowTable(defaultBatch, { columns: fixture.schema })
    const rawBuilt = prod.columnarBatchToArrowTable(rawBatch, { columns: fixture.schema })
    const diff = diffArrowTables(defaultBuilt.table, rawBuilt.table)
    for (const field of [
      'schemaEqual',
      'rowCountEqual',
      'nullParity',
      'numericParity',
      'int64Precision',
      'emptyStringVsNull',
      'stringUtf8BytesParity',
      'rowOrderPreserved',
    ]) {
      if (diff[field] === false) gate[field] = false
    }
    if (!diff.equal) {
      gate.allPassed = false
      gate.ipcRoundtripParity = false
      if (!gate.firstMismatch) gate.firstMismatch = diff.firstMismatch
      break
    }
    if (index === 0 || index === fixture.frames.length - 1) {
      const ipc = arrow.tableToIPC(rawBuilt.table, 'stream')
      const di = diffIpcStream(ipc, defaultBuilt.table)
      if (!di.equal) {
        gate.allPassed = false
        gate.ipcRoundtripParity = false
        if (!gate.firstMismatch) gate.firstMismatch = di.firstMismatch
        break
      }
    }
    if (rawBatch.rawUtf8) {
      for (const view of new Set(rawBatch.rawUtf8.values())) view.lease.release()
    }
    gate.batchesChecked += 1
    gate.rowsChecked += rawBatch.rowCount
  }
  gate.allPassed =
    gate.allPassed &&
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

async function main() {
  const { prod, arrow, tempDir, cleanup } = await loadProductionBundle()
  try {
    const results = []
    for (const rows of args.rows) {
      const tFixture = performance.now()
      const fixture = buildFixture(prod, {
        dataset: 'strings',
        rows,
        cols: args.cols,
        batchRows: args.batchRows,
      })
      const fixtureBuildMs = round(performance.now() - tFixture)
      const correctness = verifyParity(prod, arrow, fixture)
      log('parity', rows, 'rows', correctness.allPassed ? 'OK' : 'FAIL')
      if (!correctness.allPassed) {
        throw new Error(`parity failed: ${JSON.stringify(correctness.firstMismatch)}`)
      }
      for (let i = 0; i < args.warmup; i += 1) {
        runPass(prod, arrow, fixture, 'default')
        runPass(prod, arrow, fixture, 'raw')
      }
      const samples = { default: [], raw: [] }
      for (let i = 0; i < args.runs; i += 1) {
        // 交替顺序，降低顺序偏差。
        const order = i % 2 === 0 ? ['default', 'raw'] : ['raw', 'default']
        for (const mode of order) {
          samples[mode].push(runPass(prod, arrow, fixture, mode))
        }
      }
      const summarize = (mode) => {
        const out = {}
        for (const field of [
          'decodeMs',
          'arrowBuildMs',
          'ipcEncodeMs',
          'totalMs',
          'ipcBytes',
          'rawDirectColumns',
          'rawCopiedColumns',
        ]) {
          out[field] = summarizeValues(samples[mode].map((sample) => sample[field]))
        }
        return out
      }
      const defaultTimings = summarize('default')
      const rawTimings = summarize('raw')
      const delta = {}
      for (const field of ['decodeMs', 'arrowBuildMs', 'ipcEncodeMs', 'totalMs']) {
        const baseMean = defaultTimings[field].mean
        const rawMean = rawTimings[field].mean
        delta[field] = {
          defaultMeanMs: baseMean,
          rawMeanMs: rawMean,
          deltaMs: round(rawMean - baseMean),
          reductionPct: round(((baseMean - rawMean) / baseMean) * 100),
        }
      }
      const result = makeResultEnvelope({
        experiment: 'production-arrow-b2-raw-utf8',
        variant: 'materialize-vs-raw-skip',
        dataset: `strings-${rows}x${args.cols}`,
        environment: environmentInfo({ node: process.version }),
        warmupRuns: args.warmup,
        formalRuns: args.runs,
        order: 'alternating default/raw',
        coldState: 'hot; frames pre-generated outside phase timing',
        timings: { default: defaultTimings, raw: rawTimings, delta },
        memory: {
          note: 'sampleProcessMemory is informational only; B2 is a throughput/phase attribution experiment',
        },
        correctness,
        extra: {
          fixture: {
            rows,
            cols: args.cols,
            batchRows: args.batchRows,
            frameCount: fixture.frames.length,
            frameBytes: fixture.frameBytes,
            fixtureBuildMs,
          },
          phaseNote:
            'decodeMs includes Decoder Utf8 materialization (default) or no-String validation+raw view (raw); arrowBuildMs is ColumnarBatch→Arrow Table only; ipcEncodeMs is arrow.tableToIPC only',
        },
      })
      const filename = `production-arrow-b2-rows${rows}.json`
      const target = await writeResult(result, filename, args.outDir)
      results.push({ rows, target, delta, correctness })
      log(
        rows,
        'total default/raw',
        defaultTimings.totalMs.mean,
        rawTimings.totalMs.mean,
        `(-${delta.totalMs.reductionPct}%)`,
      )
    }
    const summaryTarget = await writeResult(
      {
        protocol: 'xlsx-downstream-performance-v1',
        generatedAt: new Date().toISOString(),
        experiment: 'production-arrow-b2-raw-utf8',
        environment: environmentInfo({ node: process.version }),
        rows: args.rows,
        cols: args.cols,
        batchRows: args.batchRows,
        runs: args.runs,
        warmup: args.warmup,
        results: results.map((item) => ({
          rows: item.rows,
          file: item.target,
          delta: item.delta,
          correctness: item.correctness,
        })),
      },
      'production-arrow-b2-manifest.json',
      args.outDir,
    )
    log('wrote', summaryTarget)
  } finally {
    await cleanup()
  }
}

main().catch((error) => {
  console.error('[prod-utf8] failed:', error)
  process.exitCode = 1
})
