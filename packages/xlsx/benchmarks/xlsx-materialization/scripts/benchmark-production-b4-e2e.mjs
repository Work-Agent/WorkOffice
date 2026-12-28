#!/usr/bin/env node
// B4 E2E benchmark: production materializeRelation → DuckDB register → query,
// comparing default (no payload) vs B3 raw-payload registration.
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { buildFixture } from '../downstream/fixtures.mjs'
import { createMemorySampler } from '../downstream/duckdb-bench.mjs'
import {
  RESULTS_DIR,
  environmentInfo,
  loadProductionBundle,
  mb,
  round,
  sampleProcessMemory,
  summarizeValues,
  writeResult,
} from '../downstream/common.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')
const now = () => performance.now()

function parseArgs(argv) {
  const value = (name, fallback) => {
    const at = argv.indexOf(name)
    return at >= 0 && argv[at + 1] && !argv[at + 1].startsWith('--') ? argv[at + 1] : fallback
  }
  const list = (name, fallback) => {
    const raw = value(name, '')
    if (!raw) return fallback
    return raw.split(',').map((s) => s.trim()).filter(Boolean)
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
    cols: Number(value('--cols', 20)) || 20,
    batchRows: Number(value('--batch-rows', 2048)) || 2048,
    datasets: list('--datasets', ['strings', 'mixed', 'numeric']),
    variants: list('--variants', ['default', 'raw-payload']),
    warmup: Math.max(0, Number(value('--warmup', 1)) || 0),
    runs: Math.max(1, Number(value('--runs', 2)) || 2),
    outDir: resolve(process.cwd(), value('--out-dir', RESULTS_DIR)),
    quiet: argv.includes('--quiet'),
  }
}
const args = parseArgs(process.argv.slice(2))
const log = (...parts) => {
  if (!args.quiet) console.error('[b4-e2e]', ...parts)
}

function relationTypeFor(protocolType) {
  if (protocolType === 'float64') return 'number'
  if (protocolType === 'int64') return 'int64'
  if (protocolType === 'bool') return 'boolean'
  if (protocolType === 'utf8') return 'string'
  if (protocolType === 'null') return 'null'
  return 'mixed'
}

function makeAnalysisSchema(fixture, rows, cols) {
  return {
    sheetId: 'sheet-1',
    sheetName: 'S',
    range: {
      startRow: 0,
      endRow: Math.max(0, rows - 1),
      startColumn: 0,
      endColumn: Math.max(0, cols - 1),
    },
    headerRows: [],
    summaryRows: [],
    excludedRows: [],
    columns: fixture.schema.map((column) => {
      const type = relationTypeFor(column.type)
      return {
        id: `c${column.ordinal}`,
        name: column.name,
        sourceColumn: column.sourceColumn,
        type,
        role: type === 'number' || type === 'int64' ? 'measure' : 'dimension',
        aggregatable: type === 'number' || type === 'int64',
      }
    }),
    warnings: [],
    questions: [],
    confirmations: [],
    appliedOverrides: [],
  }
}

function makeFakeEngine(frames, descriptor) {
  let cursor = 0
  return {
    async invoke(request) {
      if (request.command === 'export_relation_begin') return descriptor
      if (request.command === 'export_relation_release') return {}
      throw new Error(`unexpected invoke ${request.command}`)
    },
    async exportNext() {
      const frame = frames[cursor]
      if (!frame) throw new Error('no more frames')
      cursor += 1
      return frame
    },
  }
}

async function loadB4Bundle(tempDir) {
  const entry = [
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1-arrow.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/relation.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/registration-payload.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/duckdb.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/cache.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/analyzer.ts').replace(/\\/g, '/'))};`,
  ].join('\n')
  const outfile = join(tempDir, 'b4-bundle.mjs')
  await build({
    stdin: { contents: entry, resolveDir: root, loader: 'ts' },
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

async function runPass({ mod, engine, frames, fixture, source, schema, descriptor, variant }) {
  const t0 = now()
  let relation
  let payload
  let payloadReleased = false
  let activeLeaseAfterRelease = null
  const materializeOptions = {
    engine: makeFakeEngine(frames, descriptor),
    source,
    schema,
    relationName: 'b4_orders',
    rawRegistrationPayload: variant === 'raw-payload',
  }
  if (variant === 'raw-payload') {
    const handle = await mod.materializeRelation({
      ...materializeOptions,
      rawRegistrationPayload: true,
      registrationFingerprint: 'b4-fp',
    })
    relation = handle.relation
    payload = handle.registrationPayload
  } else {
    relation = await mod.materializeRelation(materializeOptions)
  }
  const materializeMs = now() - t0
  const tRel = now()
  const relationBuildMs = 0 // included in materializeMs; kept field for envelope compatibility
  const tReg = now()
  let info
  try {
    info = await engine.registerRelation(relation, payload)
  } finally {
    if (payload) {
      const owners = [...payload.owners]
      payload.release()
      payloadReleased = true
      activeLeaseAfterRelease = owners.map((owner) => owner.activeLeaseCount)
    }
  }
  const registerWallMs = now() - tReg
  const tQuery = now()
  const query = await engine.query('SELECT COUNT(*) AS n FROM "b4_orders"')
  const queryMs = now() - tQuery
  const rowCount = Number(query.rows[0]?.n ?? -1)
  return {
    metrics: {
      materializeMs: round(materializeMs),
      decodeMs: null, // included in materializeMs (materializeRelation)
      relationBuildMs,
      registerWallMs: round(registerWallMs),
      infoElapsedMs: info.elapsedMs,
      queryMs: round(queryMs),
      e2eMs: round(materializeMs + registerWallMs + queryMs),
      rowCount,
      chunks: info.chunks,
      batchCount: info.batches,
      insertedRows: info.insertedRows,
      arrowBytes: info.arrowBytes,
      stageMs: info.stageMs,
      payloadReleased,
      activeLeaseAfterRelease,
      materializeMsWithOverhead: round(materializeMs),
    },
    relation,
    payload,
  }
}

async function verifyTable(engine, tableName, expectedRows) {
  const desc = await engine.query(`DESCRIBE "${tableName}"`)
  const description = desc.rows.map((row) => ({
    name: String(row.column_name),
    type: String(row.column_type),
  }))
  const sample = await engine.query(`SELECT * FROM "${tableName}" LIMIT 5`)
  const count = await engine.query(`SELECT COUNT(*) AS n FROM "${tableName}"`)
  const normalize = (value) => {
    if (typeof value === 'bigint') return value.toString()
    if (Array.isArray(value)) return value.map(normalize)
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v)]))
    }
    return value
  }
  return {
    expectedRows,
    rowCount: Number(count.rows[0]?.n ?? -1),
    rowCountEqual: Number(count.rows[0]?.n ?? -1) === expectedRows,
    description,
    sampleRows: sample.rows.map(normalize),
  }
}

async function main() {
  await mkdir(args.outDir, { recursive: true })
  const tempDir = await mkdtemp(join(root, '.tmp', 'prod-b4-e2e-'))
  const mod = await loadB4Bundle(tempDir)
  const arrow = mod.arrow
  const summaryEntries = []
  try {
    for (const rows of args.rows) {
      for (const dataset of args.datasets) {
        const tFixture = now()
        const fixture = buildFixture(mod, {
          dataset,
          rows,
          cols: args.cols,
          batchRows: args.batchRows,
        })
        const fixtureBuildMs = now() - tFixture
        const fixtureMetaInfo = {
          dataset,
          rows,
          cols: args.cols,
          batchRows: args.batchRows,
          frameCount: fixture.frames.length,
          frameBytes: fixture.frameBytes,
          columnTypes: fixture.columnTypes,
          fixtureBuildMs: round(fixtureBuildMs),
        }
        const frames = fixture.frames.slice()
        fixture.batches.length = 0
        const schema = makeAnalysisSchema(fixture, rows, args.cols)
        const descriptor = {
          exportId: 'b4-export',
          sheetId: 'sheet-1',
          sheetName: 'S',
          range: schema.range,
          encoding: 'xrb1',
          exportAbiVersion: 1,
          date1904: false,
          columnCount: args.cols,
          totalRows: rows,
          columns: fixture.schema,
          batchRows: args.batchRows,
          maxBytes: 4 * 1024 * 1024,
          indexing: { complete: true, indexedThroughRow: rows - 1 },
          warnings: [],
        }
        const source = {
          ref: `file:///bench/b4-${dataset}-${rows}.xlsx`,
          contentHash: 'f'.repeat(64),
          sessionId: 'b4-session',
          sheetId: 'sheet-1',
          sheetName: 'S',
          range: schema.range,
        }
        if (typeof global.gc === 'function') global.gc()
        log(`fixture ${dataset} ${rows}x${args.cols} frames=${frames.length}`)
        let referenceDescription = null
        let referenceSample = null
        for (const variant of args.variants) {
          const engine = await mod.DuckDbEngine.create({
            timeoutMs: 60_000,
            registrationChunkRows: 50_000,
            registrationChunkBytes: 16 * 1024 * 1024,
          })
          const rawAdapter = engine.adapter ?? Reflect.get(engine, 'adapter')
          const adapter =
            rawAdapter && typeof rawAdapter.worker?.getHeapStatistics === 'function'
              ? {
                  async heapUsedBytes() {
                    try {
                      const stats = await rawAdapter.worker.getHeapStatistics()
                      return stats?.used_heap_size === undefined
                        ? null
                        : Number(stats.used_heap_size)
                    } catch {
                      return null
                    }
                  },
                }
              : null
          const formal = []
          const warmup = []
          const memoryRuns = []
          try {
            for (let i = 0; i < args.warmup + args.runs; i += 1) {
              if (typeof global.gc === 'function') global.gc()
              const sampler = createMemorySampler({ adapter, intervalMs: 5 })
              sampler.start()
              const pass = await runPass({
                mod,
                engine,
                frames,
                fixture,
                source,
                schema,
                descriptor,
                variant,
              })
              const mem = await sampler.stop()
              const rounded = {
                ...pass.metrics,
                stageMs: pass.metrics.stageMs
                  ? Object.fromEntries(
                      Object.entries(pass.metrics.stageMs).map(([k, v]) => [k, round(v)]),
                    )
                  : null,
              }
              if (i < args.warmup) warmup.push(rounded)
              else {
                formal.push(rounded)
                memoryRuns.push(mem)
              }
              pass.relation = null
              pass.payload = null
              if (typeof global.gc === 'function') global.gc()
            }
            const verify = await verifyTable(engine, 'b4_orders', rows)
            if (referenceDescription === null) {
              referenceDescription = verify.description
              referenceSample = verify.sampleRows
            }
            const schemaEqual =
              JSON.stringify(verify.description) === JSON.stringify(referenceDescription)
            const sampleEqual =
              JSON.stringify(verify.sampleRows) === JSON.stringify(referenceSample)
            const correctness = {
              ...verify,
              schemaEqual,
              sampleParity: sampleEqual,
              allPassed: verify.rowCountEqual && schemaEqual && sampleEqual,
            }
            if (!correctness.allPassed) {
              throw new Error(
                `B4 E2E correctness failed ${dataset}/${rows}/${variant}: rows=${verify.rowCount}/${rows} schema=${schemaEqual} sample=${sampleEqual}`,
              )
            }
            const peaks = {
              rssBytes: Math.max(...memoryRuns.map((item) => item.peaks.rssBytes)),
              heapUsedBytes: Math.max(...memoryRuns.map((item) => item.peaks.heapUsedBytes)),
              externalBytes: Math.max(...memoryRuns.map((item) => item.peaks.externalBytes)),
              arrayBuffersBytes: Math.max(...memoryRuns.map((item) => item.peaks.arrayBuffersBytes)),
            }
            const workerHeapValues = memoryRuns
              .map((item) => item.duckdbWorkerHeapPeakBytes)
              .filter((value) => typeof value === 'number')
            const fields = [
              'materializeMs',
              'registerWallMs',
              'infoElapsedMs',
              'queryMs',
              'e2eMs',
              'arrowBytes',
            ]
            const timings = {}
            for (const field of fields) {
              timings[field] = summarizeValues(formal.map((sample) => sample[field]))
            }
            timings.stageMs = {}
            for (const stage of [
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
            ]) {
              timings.stageMs[stage] = summarizeValues(
                formal.map((sample) => sample.stageMs?.[stage]),
              )
            }
            const result = {
              protocol: 'xlsx-b4-e2e-v1',
              generatedAt: new Date().toISOString(),
              experiment: 'production-b4-e2e',
              variant,
              dataset: fixtureMetaInfo,
              environment: environmentInfo({ node: process.version }),
              warmupRuns: args.warmup,
              formalRuns: args.runs,
              timings,
              memory: {
                baseline: sampleProcessMemory(),
                peaks,
                peaksMb: {
                  rssMb: mb(peaks.rssBytes),
                  heapUsedMb: mb(peaks.heapUsedBytes),
                  externalMb: mb(peaks.externalBytes),
                  arrayBuffersMb: mb(peaks.arrayBuffersBytes),
                },
                duckdbWorkerHeapPeakBytes:
                  workerHeapValues.length > 0 ? Math.max(...workerHeapValues) : null,
                duckdbWorkerHeapPeakMb:
                  workerHeapValues.length > 0 ? mb(Math.max(...workerHeapValues)) : null,
                note: 'B4 records memory; does not claim RSS reduction as acceptance',
              },
              correctness,
              extra: {
                rawSamples: formal,
                warmupSamples: warmup,
                measuredPassCount: formal.length,
                notes: {
                  variant,
                  relationPath: 'materializeRelation (fresh export via fake engine) -> registerRelation -> COUNT query',
                  rawPayloadVariant: variant === 'raw-payload',
                  payloadReleasedAfterRegister: formal.every((sample) => sample.payloadReleased === true),
                  activeLeaseAfterRelease: formal.every(
                    (sample) =>
                      Array.isArray(sample.activeLeaseAfterRelease) &&
                      sample.activeLeaseAfterRelease.every((value) => value === 0),
                  ),
                },
              },
            }
            const filename = `production-b4-e2e-${dataset}-${rows}-${variant}.json`
            await writeResult(result, filename, args.outDir)
            summaryEntries.push({
              dataset,
              rows,
              variant,
              file: filename,
              materializeP50: timings.materializeMs.p50,
              registerWallP50: timings.registerWallMs.p50,
              registerArrowBuildP50: timings.stageMs.arrowBuildMs.p50,
              registerIpcP50: timings.stageMs.ipcEncodeMs.p50,
              queryP50: timings.queryMs.p50,
              e2eP50: timings.e2eMs.p50,
              e2eP95: timings.e2eMs.p95,
              peakRssMb: mb(peaks.rssBytes),
              peakArrayBuffersMb: mb(peaks.arrayBuffersBytes),
              correctnessAllPassed: correctness.allPassed,
              payloadReleasedAfterRegister: formal.every((s) => s.payloadReleased === true),
            })
            log(
              `${dataset}/${rows}/${variant}: materialize=${timings.materializeMs.p50}ms register=${timings.registerWallMs.p50}ms arrowBuild=${timings.stageMs.arrowBuildMs.p50}ms e2e=${timings.e2eMs.p50}ms peakRss=${mb(peaks.rssBytes)}MB ok=${correctness.allPassed}`,
            )
          } finally {
            await engine.close().catch(() => undefined)
            if (typeof global.gc === 'function') global.gc()
          }
        }
        frames.length = 0
        if (typeof global.gc === 'function') global.gc()
      }
    }
    // Per dataset/rows delta summary (default vs raw-payload)
    const deltas = []
    for (const rows of args.rows) {
      for (const dataset of args.datasets) {
        const defaultEntry = summaryEntries.find(
          (e) => e.dataset === dataset && e.rows === rows && e.variant === 'default',
        )
        const rawEntry = summaryEntries.find(
          (e) => e.dataset === dataset && e.rows === rows && e.variant === 'raw-payload',
        )
        if (!defaultEntry || !rawEntry) continue
        const pct = (base, raw) => round(((base - raw) / base) * 100)
        deltas.push({
          dataset,
          rows,
          defaultE2eP50: defaultEntry.e2eP50,
          rawPayloadE2eP50: rawEntry.e2eP50,
          e2eReductionPct: pct(defaultEntry.e2eP50, rawEntry.e2eP50),
          registerReductionPct: pct(defaultEntry.registerWallP50, rawEntry.registerWallP50),
          registerArrowBuildReductionPct: pct(
            defaultEntry.registerArrowBuildP50,
            rawEntry.registerArrowBuildP50,
          ),
          materializeDeltaMs: round(rawEntry.materializeP50 - defaultEntry.materializeP50),
          peakRssDeltaMb: round(rawEntry.peakRssMb - defaultEntry.peakRssMb),
        })
      }
    }
    const manifest = {
      protocol: 'xlsx-b4-e2e-v1',
      generatedAt: new Date().toISOString(),
      environment: environmentInfo({ node: process.version }),
      rows: args.rows,
      datasets: args.datasets,
      variants: args.variants,
      warmup: args.warmup,
      runs: args.runs,
      results: summaryEntries,
      deltas,
    }
    await writeResult(manifest, 'production-b4-e2e-manifest.json', args.outDir)
    log('wrote manifest')
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

main().catch((error) => {
  console.error('[b4-e2e] failed:', error)
  process.exitCode = 1
})
