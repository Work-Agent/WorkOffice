#!/usr/bin/env node
// C2-A benchmark: independent Owned Raw Utf8 Column PoC vs materialized decode/Arrow.
// Does NOT integrate Relation/LRU.
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as arrow from 'apache-arrow'
import { build } from 'esbuild'
import { buildFixture } from '../downstream/fixtures.mjs'
import { diffArrowTables, diffIpcStream } from '../downstream/correctness.mjs'
import { createMemorySampler } from '../downstream/duckdb-bench.mjs'
import {
  RESULTS_DIR,
  environmentInfo,
  mb,
  round,
  sampleProcessMemory,
  summarizeValues,
} from '../downstream/common.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')
const now = () => performance.now()

function parseArgs(argv) {
  const value = (name, fallback) => {
    const at = argv.indexOf(name)
    return at >= 0 && argv[at + 1] && !argv[at + 1].startsWith('--') ? argv[at + 1] : fallback
  }
  const numberList = (name, fallback) => {
    const raw = value(name, '')
    if (!raw) return fallback
    const out = raw
      .split(',')
      .map((s) => Math.floor(Number(s.trim())))
      .filter((n) => Number.isFinite(n) && n > 0)
    return out.length ? out : fallback
  }
  return {
    rows: numberList('--rows', [100000, 500000]),
    cols: Math.floor(Number(value('--cols', 20))) || 20,
    batchRows: Math.floor(Number(value('--batch-rows', 2048))) || 2048,
    warmup: Math.max(0, Math.floor(Number(value('--warmup', 1))) || 0),
    runs: Math.max(1, Math.floor(Number(value('--runs', 2))) || 2),
    outDir: resolve(process.cwd(), value('--out-dir', RESULTS_DIR)),
    quiet: argv.includes('--quiet'),
  }
}
const args = parseArgs(process.argv.slice(2))
const log = (...parts) => {
  if (!args.quiet) console.error('[c2a-owned-raw]', ...parts)
}

async function loadBundle(tempDir) {
  const entry = [
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1-arrow.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/owned-raw-utf8.ts').replace(/\\/g, '/'))};`,
  ].join('\n')
  const outfile = join(tempDir, 'c2a-bundle.mjs')
  await build({
    stdin: { contents: entry, resolveDir: root, loader: 'ts' },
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

function countNulls(column) {
  if (!column.validity) return 0
  let count = 0
  for (let row = 0; row < column.rowCount; row += 1) {
    if (((column.validity[row >> 3] >> (row & 7)) & 1) === 0) count += 1
  }
  return count
}

function ownedColumnToArrowData(column) {
  const type = column.encoding === 'large_utf8' ? new arrow.LargeUtf8() : new arrow.Utf8()
  const nullCount = countNulls(column)
  return arrow.makeData({
    type,
    valueOffsets: column.offsets,
    data: column.data,
    nullBitmap: column.validity ?? undefined,
    length: column.rowCount,
    nullCount,
  })
}

function ownedColumnsToArrowTable(columns, schema) {
  const vectors = {}
  for (const column of columns) {
    const name = schema[column.ordinal]?.name ?? `c${column.ordinal}`
    vectors[name] = new arrow.Vector([ownedColumnToArrowData(column)])
  }
  return new arrow.Table(vectors)
}

function memorySnapshot() {
  const usage = process.memoryUsage()
  return {
    rssBytes: usage.rss,
    heapUsedBytes: usage.heapUsed,
    heapTotalBytes: usage.heapTotal,
    externalBytes: usage.external,
    arrayBuffersBytes: usage.arrayBuffers,
  }
}

function stableWithGc() {
  if (typeof global.gc === 'function') global.gc()
  return memorySnapshot()
}

function runBaseline(mod, fixture) {
  const sampler = createMemorySampler({ intervalMs: 5 })
  sampler.start()
  const batches = []
  const tDecode = now()
  for (const frame of fixture.frames) {
    batches.push(
      mod.decodeXrb1Frame(frame, {
        descriptor: fixture.descriptor,
        rangeStartRow: 0,
        maxBytes: frame.byteLength,
      }),
    )
  }
  const decodeMs = now() - tDecode
  const stable = stableWithGc()
  let arrowBuildMs = 0
  let ipcEncodeMs = 0
  let ipcBytes = 0
  for (const batch of batches) {
    const tArrow = now()
    const built = mod.columnarBatchToArrowTable(batch, { columns: fixture.schema })
    arrowBuildMs += now() - tArrow
    const tIpc = now()
    const ipc = arrow.tableToIPC(built.table, 'stream')
    ipcEncodeMs += now() - tIpc
    ipcBytes += ipc.byteLength
  }
  const mem = sampler.stop ? sampler.stop() : Promise.resolve(null)
  return Promise.resolve(mem).then((memory) => ({
    decodeMs: round(decodeMs),
    materializeMs: round(decodeMs),
    arrowBuildMs: round(arrowBuildMs),
    ipcEncodeMs: round(ipcEncodeMs),
    pipelineMs: round(decodeMs + arrowBuildMs + ipcEncodeMs),
    ipcBytes,
    ownedRawBytes: 0,
    stableMemory: stable,
    peaks: memory?.peaks ?? null,
  }))
}

function runOwned(mod, fixture) {
  const sampler = createMemorySampler({ intervalMs: 5 })
  sampler.start()
  const ownedPerFrame = []
  let rawDecodeMs = 0
  let ownedCopyMs = 0
  let ownedRawBytes = 0
  for (const frame of fixture.frames) {
    const tDecode = now()
    const rawBatch = mod.decodeXrb1Frame(frame, {
      descriptor: fixture.descriptor,
      rangeStartRow: 0,
      maxBytes: frame.byteLength,
      rawUtf8: true,
      utf8Materialization: 'skip',
    })
    rawDecodeMs += now() - tDecode
    const columns = []
    for (let ordinal = 0; ordinal < fixture.schema.length; ordinal += 1) {
      const view = rawBatch.rawUtf8?.get(ordinal)
      if (!view) throw new Error(`raw view 缺失：ordinal=${ordinal}`)
      const tCopy = now()
      const owned = mod.buildOwnedRawUtf8Column(view)
      ownedCopyMs += now() - tCopy
      ownedRawBytes += owned.memoryBytes
      columns.push(owned)
    }
    for (const view of new Set(rawBatch.rawUtf8?.values?.() ?? [])) view.lease.release()
    ownedPerFrame.push(columns)
  }
  const stable = stableWithGc()
  let arrowBuildMs = 0
  let ipcEncodeMs = 0
  let ipcBytes = 0
  for (const columns of ownedPerFrame) {
    const tArrow = now()
    const table = ownedColumnsToArrowTable(columns, fixture.schema)
    arrowBuildMs += now() - tArrow
    const tIpc = now()
    const ipc = arrow.tableToIPC(table, 'stream')
    ipcEncodeMs += now() - tIpc
    ipcBytes += ipc.byteLength
  }
  const mem = sampler.stop ? sampler.stop() : Promise.resolve(null)
  return Promise.resolve(mem).then((memory) => ({
    decodeMs: round(rawDecodeMs),
    materializeMs: round(rawDecodeMs + ownedCopyMs),
    ownedCopyMs: round(ownedCopyMs),
    arrowBuildMs: round(arrowBuildMs),
    ipcEncodeMs: round(ipcEncodeMs),
    pipelineMs: round(rawDecodeMs + ownedCopyMs + arrowBuildMs + ipcEncodeMs),
    ipcBytes,
    ownedRawBytes,
    stableMemory: stable,
    peaks: memory?.peaks ?? null,
  }))
}

function verifyParity(mod, fixture) {
  const gate = {
    batchesChecked: 0,
    rowsChecked: 0,
    schemaEqual: true,
    rowCountEqual: true,
    nullParity: true,
    stringUtf8BytesParity: true,
    emptyStringVsNull: true,
    rowOrderPreserved: true,
    ipcRoundtripParity: true,
    allPassed: true,
    firstMismatch: null,
  }
  for (let index = 0; index < fixture.frames.length; index += 1) {
    if (index !== 0 && index !== fixture.frames.length - 1 && index % 25 !== 0) continue
    const frame = fixture.frames[index]
    const defaultBatch = mod.decodeXrb1Frame(frame, {
      descriptor: fixture.descriptor,
      rangeStartRow: 0,
      maxBytes: frame.byteLength,
    })
    const rawBatch = mod.decodeXrb1Frame(frame, {
      descriptor: fixture.descriptor,
      rangeStartRow: 0,
      maxBytes: frame.byteLength,
      rawUtf8: true,
      utf8Materialization: 'skip',
    })
    const ownedColumns = []
    for (let ordinal = 0; ordinal < fixture.schema.length; ordinal += 1) {
      const view = rawBatch.rawUtf8.get(ordinal)
      ownedColumns.push(mod.buildOwnedRawUtf8Column(view))
    }
    for (const view of new Set(rawBatch.rawUtf8.values())) view.lease.release()
    const expected = mod.columnarBatchToArrowTable(defaultBatch, { columns: fixture.schema })
    const actual = ownedColumnsToArrowTable(ownedColumns, fixture.schema)
    const diff = diffArrowTables(expected.table, actual)
    for (const field of [
      'schemaEqual',
      'rowCountEqual',
      'nullParity',
      'stringUtf8BytesParity',
      'emptyStringVsNull',
      'rowOrderPreserved',
    ]) {
      if (diff[field] === false) gate[field] = false
    }
    if (!diff.equal) {
      gate.allPassed = false
      if (!gate.firstMismatch) gate.firstMismatch = diff.firstMismatch
      break
    }
    if (index === 0 || index === fixture.frames.length - 1) {
      const ipc = arrow.tableToIPC(actual, 'stream')
      const di = diffIpcStream(ipc, expected.table)
      if (!di.equal) {
        gate.allPassed = false
        gate.ipcRoundtripParity = false
        if (!gate.firstMismatch) gate.firstMismatch = di.firstMismatch
        break
      }
    }
    gate.batchesChecked += 1
    gate.rowsChecked += defaultBatch.rowCount
  }
  gate.allPassed =
    gate.allPassed &&
    gate.schemaEqual &&
    gate.rowCountEqual &&
    gate.nullParity &&
    gate.stringUtf8BytesParity &&
    gate.emptyStringVsNull &&
    gate.rowOrderPreserved &&
    gate.ipcRoundtripParity
  return gate
}

async function main() {
  await mkdir(args.outDir, { recursive: true })
  const tempDir = await mkdtemp(join(root, '.tmp', 'c2a-owned-raw-'))
  const mod = await loadBundle(tempDir)
  try {
    const results = []
    for (const rows of args.rows) {
      const tFixture = now()
      const fixture = buildFixture(mod, {
        dataset: 'strings',
        rows,
        cols: args.cols,
        batchRows: args.batchRows,
      })
      const fixtureBuildMs = round(now() - tFixture)
      fixture.batches.length = 0
      const correctness = verifyParity(mod, fixture)
      if (!correctness.allPassed) throw new Error(`C2-A parity failed: ${JSON.stringify(correctness.firstMismatch)}`)
      for (let i = 0; i < args.warmup; i += 1) {
        await runBaseline(mod, fixture)
        await runOwned(mod, fixture)
      }
      const samples = { baseline: [], owned: [] }
      for (let i = 0; i < args.runs; i += 1) {
        const order = i % 2 === 0 ? ['baseline', 'owned'] : ['owned', 'baseline']
        for (const variant of order) {
          if (typeof global.gc === 'function') global.gc()
          const result =
            variant === 'baseline' ? await runBaseline(mod, fixture) : await runOwned(mod, fixture)
          samples[variant].push(result)
          if (typeof global.gc === 'function') global.gc()
        }
      }
      const fields = {
        baseline: ['decodeMs', 'materializeMs', 'arrowBuildMs', 'ipcEncodeMs', 'pipelineMs', 'ipcBytes'],
        owned: [
          'decodeMs',
          'materializeMs',
          'ownedCopyMs',
          'arrowBuildMs',
          'ipcEncodeMs',
          'pipelineMs',
          'ipcBytes',
          'ownedRawBytes',
        ],
      }
      const summarize = (variant) => {
        const out = {}
        for (const field of fields[variant]) out[field] = summarizeValues(samples[variant].map((s) => s[field]))
        out.stableMemoryMean = averageMemory(samples[variant].map((s) => s.stableMemory))
        out.peaks = maxPeaks(samples[variant].map((s) => s.peaks))
        return out
      }
      const baseline = summarize('baseline')
      const owned = summarize('owned')
      const baseDecodeArrow = baseline.decodeMs.mean + baseline.arrowBuildMs.mean
      const ownedDecodeCopyArrow = owned.decodeMs.mean + owned.ownedCopyMs.mean + owned.arrowBuildMs.mean
      const baseDecodeArrowCopy = baseline.materializeMs.mean + baseline.arrowBuildMs.mean
      const ownedCopyArrow = owned.ownedCopyMs.mean + owned.arrowBuildMs.mean
      const entry = {
        rows,
        cols: args.cols,
        batchRows: args.batchRows,
        frameCount: fixture.frames.length,
        frameBytes: fixture.frameBytes,
        fixtureBuildMs,
        correctness,
        baseline,
        owned,
        comparison: {
          baselineDecodePlusArrowMs: round(baseDecodeArrow),
          ownedDecodeCopyPlusArrowMs: round(ownedDecodeCopyArrow),
          baselineMaterializePlusArrowMs: round(baseDecodeArrowCopy),
          ownedCopyPlusArrowMs: round(ownedCopyArrow),
          ownedCopyArrowReductionPct: round(
            ((baseDecodeArrowCopy - ownedCopyArrow) / baseDecodeArrowCopy) * 100,
          ),
          pipelineReductionPct: round(
            ((baseline.pipelineMs.mean - owned.pipelineMs.mean) / baseline.pipelineMs.mean) * 100,
          ),
          pipelineDeltaMs: round(owned.pipelineMs.mean - baseline.pipelineMs.mean),
          stableArrayBuffersDeltaMb: round(
            (owned.stableMemoryMean.arrayBuffersBytes - baseline.stableMemoryMean.arrayBuffersBytes) /
              1048576,
          ),
          stableHeapDeltaMb: round(
            (owned.stableMemoryMean.heapUsedBytes - baseline.stableMemoryMean.heapUsedBytes) / 1048576,
          ),
          note:
            'C2-A independent column PoC; no Relation/LRU/DuckDB. Baseline decode materializes strings; owned decodes raw skip + builds canonical owned column. Frames are resident in fixture for both variants; memory deltas include fixture frames equally.',
        },
      }
      results.push(entry)
      log(
        rows,
        `baseline pipeline=${baseline.pipelineMs.mean}ms owned=${owned.pipelineMs.mean}ms (-${entry.comparison.pipelineReductionPct}%)`,
        `ownedCopy=${owned.ownedCopyMs.mean}ms arrow=${owned.arrowBuildMs.mean}ms ownedBytes=${mb(owned.ownedRawBytes.mean)}MB`,
      )
    }
    const report = {
      protocol: 'xlsx-c2a-owned-raw-utf8-v1',
      generatedAt: new Date().toISOString(),
      environment: environmentInfo({ node: process.version }),
      warmup: args.warmup,
      runs: args.runs,
      scope: 'C2-A independent Owned Raw Utf8 Column PoC; no Relation/LRU/DuckDB integration',
      results,
      memory: sampleProcessMemory(),
    }
    const target = join(args.outDir, 'production-c2a-owned-raw-utf8.json')
    await writeFile(target, `${JSON.stringify(report, null, 2)}\n`)
    log('wrote', target)
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function averageMemory(samples) {
  const fields = ['rssBytes', 'heapUsedBytes', 'heapTotalBytes', 'externalBytes', 'arrayBuffersBytes']
  const out = {}
  for (const field of fields) {
    const values = samples.map((s) => s?.[field]).filter((v) => typeof v === 'number')
    out[field] = round(values.reduce((a, b) => a + b, 0) / Math.max(1, values.length))
    out[`${field}Mb`] = mb(out[field])
  }
  return out
}

function maxPeaks(samples) {
  const fields = ['rssBytes', 'heapUsedBytes', 'heapTotalBytes', 'externalBytes', 'arrayBuffersBytes']
  const out = {}
  for (const field of fields) {
    const values = samples.map((s) => s?.[field]).filter((v) => typeof v === 'number')
    out[field] = values.length ? Math.max(...values) : null
    out[`${field}Mb`] = out[field] === null ? null : mb(out[field])
  }
  return out
}

main().catch((error) => {
  console.error('[c2a-owned-raw] failed:', error)
  process.exitCode = 1
})
