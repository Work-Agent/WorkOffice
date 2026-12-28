#!/usr/bin/env node
// C2-B E2E PoC benchmark: production materializeRelation -> DuckDB register -> query,
// comparing materialized default / B3 raw-payload / C2 Owned Raw Utf8 (opt-in).
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { buildFixture } from '../downstream/fixtures.mjs'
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
    datasets: list('--datasets', ['strings']),
    variants: list('--variants', ['baseline-default', 'baseline-raw-payload', 'owned-raw-utf8']),
    warmup: Math.max(0, Number(value('--warmup', 1)) || 0),
    runs: Math.max(1, Number(value('--runs', 2)) || 2),
    outDir: resolve(process.cwd(), value('--out-dir', RESULTS_DIR)),
    quiet: argv.includes('--quiet'),
  }
}
const args = parseArgs(process.argv.slice(2))
const log = (...parts) => {
  if (!args.quiet) console.error('[c2b-e2e]', ...parts)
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

async function loadBundle(tempDir) {
  const entry = [
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1-arrow.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/owned-raw-utf8.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/relation.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/registration-payload.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/duckdb.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/cache.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/analyzer.ts').replace(/\\/g, '/'))};`,
  ].join('\n')
  const outfile = join(tempDir, 'c2b-bundle.mjs')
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

function buildRelationFromBatches(mod, fixture, schema, batches) {
  const columnNames = {}
  const overrides = {}
  for (const column of schema.columns) {
    columnNames[column.id] = column.name
    overrides[column.id] = {
      name: column.name,
      role: column.role,
      type: column.type,
      aggregatable: column.aggregatable,
    }
  }
  return mod.buildRelation({
    id: 'c2b_orders',
    name: 'c2b_orders',
    ref: 'file:///bench/c2b.xlsx',
    contentHash: 'f'.repeat(64),
    descriptor: {
      sheetId: 'sheet-1',
      sheetName: 'S',
      range: schema.range,
      date1904: false,
      columns: fixture.schema,
      totalRows: fixture.rows,
    },
    batches,
    columnNames,
    overrides,
    excludedRows: [],
  })
}

function runPhaseProbe(mod, fixture, schema, descriptor, frames) {
  // 独立 phase probe（与 production materializeRelation 同组件/同语义，用于拆分 decode/copy/build）。
  const baseline = {}
  {
    const t0 = now()
    const batches = frames.map((frame) =>
      mod.decodeXrb1Frame(frame, {
        descriptor,
        rangeStartRow: 0,
        maxBytes: frame.byteLength,
      }),
    )
    baseline.decodeMs = round(now() - t0)
    const t1 = now()
    buildRelationFromBatches(mod, fixture, schema, batches)
    baseline.relationBuildMs = round(now() - t1)
  }
  if (typeof global.gc === 'function') global.gc()
  const owned = {}
  {
    let decodeMs = 0
    let ownedCopyMs = 0
    const ownedBatches = []
    let ownedRawBytes = 0
    for (const frame of frames) {
      const t0 = now()
      const batch = mod.decodeXrb1Frame(frame, {
        descriptor,
        rangeStartRow: 0,
        maxBytes: frame.byteLength,
        rawUtf8: true,
        utf8Materialization: 'skip',
      })
      decodeMs += now() - t0
      const tCopy = now()
      const columns = []
      for (const column of batch.columns) {
        if (column.type === 'utf8') {
          const ownedColumn = mod.buildOwnedRawUtf8Column(column.raw)
          ownedRawBytes += ownedColumn.memoryBytes
          columns.push(ownedColumn)
        } else columns.push(column)
      }
      ownedCopyMs += now() - tCopy
      for (const view of new Set(batch.rawUtf8?.values?.() ?? [])) view.lease.release()
      const { rawUtf8: _rawUtf8, rawFrameOwner: _rawFrameOwner, ...rest } = batch
      ownedBatches.push({ ...rest, columns })
    }
    owned.decodeMs = round(decodeMs)
    owned.ownedCopyMs = round(ownedCopyMs)
    const tBuild = now()
    buildRelationFromBatches(mod, fixture, schema, ownedBatches)
    owned.relationBuildMs = round(now() - tBuild)
    owned.ownedRawBytes = ownedRawBytes
  }
  if (typeof global.gc === 'function') global.gc()
  return { baseline, owned }
}

async function runPass({ mod, engine, frames, fixture, source, schema, descriptor, variant }) {
  mod.resetOwnedRawPendingMetrics?.()
  const sampler = createMemorySampler({
    adapter: engine.__heapAdapter ?? null,
    intervalMs: 5,
  })
  sampler.start()
  const t0 = now()
  const materializeOptions = {
    engine: makeFakeEngine(frames, descriptor),
    source,
    schema,
    relationName: 'c2b_orders',
  }
  let relation
  let payload
  if (variant === 'owned-raw-utf8') {
    relation = await mod.materializeRelation({
      ...materializeOptions,
      relationStorageMode: 'owned-raw-utf8',
    })
  } else if (variant === 'baseline-raw-payload') {
    const handle = await mod.materializeRelation({
      ...materializeOptions,
      rawRegistrationPayload: true,
      registrationFingerprint: 'c2b-fp',
    })
    relation = handle.relation
    payload = handle.registrationPayload
  } else {
    relation = await mod.materializeRelation(materializeOptions)
  }
  const materializeMs = now() - t0
  const pendingAfterMaterialize = mod.ownedRawPendingMetrics?.() ?? null
  if (typeof global.gc === 'function') global.gc()
  const stableMemory = sampleProcessMemory()
  const stable = {
    rssBytes: stableMemory.rss ?? stableMemory.rssBytes ?? 0,
    heapUsedBytes: stableMemory.heapUsed ?? stableMemory.heapUsedBytes ?? 0,
    externalBytes: stableMemory.external ?? stableMemory.externalBytes ?? 0,
    arrayBuffersBytes: stableMemory.arrayBuffers ?? stableMemory.arrayBuffersBytes ?? 0,
  }
  const tReg = now()
  let info
  let activeLeaseAfterRelease = null
  try {
    info = await engine.registerRelation(relation, payload)
  } finally {
    if (payload) {
      const owners = [...payload.owners]
      payload.release()
      activeLeaseAfterRelease = owners.map((owner) => owner.activeLeaseCount)
    }
  }
  const registerWallMs = now() - tReg
  const tQuery = now()
  const query = await engine.query(
    'SELECT COUNT(*) AS n, COUNT(DISTINCT c0) AS distinct_c0, MIN(c0) AS min_c0, MAX(c0) AS max_c0 FROM "c2b_orders"',
  )
  const queryMs = now() - tQuery
  const mem = await sampler.stop()
  const peaks = mem?.peaks ?? null
  return {
    metrics: {
      materializeMs: round(materializeMs),
      decodeMs: null, // phase probe provides decomposition; production materializeMs is authoritative
      ownedCopyMs: null,
      relationBuildMs: null,
      registerWallMs: round(registerWallMs),
      infoElapsedMs: info.elapsedMs,
      queryMs: round(queryMs),
      e2eMs: round(materializeMs + registerWallMs + queryMs),
      rowCount: Number(query.rows[0]?.n ?? -1),
      distinctC0: Number(query.rows[0]?.distinct_c0 ?? -1),
      minC0: query.rows[0]?.min_c0 ?? null,
      maxC0: query.rows[0]?.max_c0 ?? null,
      chunks: info.chunks,
      batchCount: info.batches,
      insertedRows: info.insertedRows,
      arrowBytes: info.arrowBytes,
      stageMs: info.stageMs,
      storageMode: relation.storageMode ?? 'materialized',
      ownedRawBytes: relation.ownedRawBytes ?? 0,
      fallbackReason: relation.ownedRawFallbackReason ?? null,
      pendingOwnedRawBytes: pendingAfterMaterialize?.pendingOwnedRawBytes ?? 0,
      peakPendingOwnedRawBytes: pendingAfterMaterialize?.peakPendingOwnedRawBytes ?? 0,
      payloadUsed: Boolean(payload),
      activeLeaseAfterRelease,
      stableMemory: stable,
    },
    peaks,
  }
}

async function verifyTable(engine, tableName, expectedRows) {
  const desc = await engine.query(`DESCRIBE "${tableName}"`)
  const description = desc.rows.map((row) => ({
    name: String(row.column_name),
    type: String(row.column_type),
  }))
  const sample = await engine.query(
    `SELECT * FROM "${tableName}" ORDER BY c1 LIMIT 5`,
  )
  const count = await engine.query(`SELECT COUNT(*) AS n FROM "${tableName}"`)
  const aggregate = await engine.query(
    'SELECT COUNT(*) AS n, COUNT(DISTINCT c0) AS distinct_c0, MIN(c0) AS min_c0, MAX(c0) AS max_c0 FROM "c2b_orders"',
  )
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
    aggregate: normalize(aggregate.rows[0] ?? {}),
  }
}

function summarizePeaks(runs) {
  const fields = ['rssBytes', 'heapUsedBytes', 'externalBytes', 'arrayBuffersBytes']
  const peaks = {}
  for (const field of fields) {
    const values = runs.map((run) => run.peaks?.[field]).filter((v) => typeof v === 'number')
    peaks[field] = values.length ? Math.max(...values) : null
  }
  return {
    ...peaks,
    rssMb: peaks.rssBytes === null ? null : mb(peaks.rssBytes),
    heapUsedMb: peaks.heapUsedBytes === null ? null : mb(peaks.heapUsedBytes),
    externalMb: peaks.externalBytes === null ? null : mb(peaks.externalBytes),
    arrayBuffersMb: peaks.arrayBuffersBytes === null ? null : mb(peaks.arrayBuffersBytes),
  }
}

function averageStable(runs) {
  const fields = ['rssBytes', 'heapUsedBytes', 'externalBytes', 'arrayBuffersBytes']
  const out = {}
  for (const field of fields) {
    const values = runs.map((run) => run.metrics.stableMemory?.[field] ?? 0)
    const mean = values.reduce((a, b) => a + b, 0) / Math.max(1, values.length)
    out[field] = round(mean)
    out[`${field}Mb`] = mb(mean)
  }
  return out
}

async function main() {
  await mkdir(args.outDir, { recursive: true })
  const tempDir = await mkdtemp(join(root, '.tmp', 'prod-c2b-e2e-'))
  const mod = await loadBundle(tempDir)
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
        const schema = makeAnalysisSchema(fixture, rows, args.cols)
        const descriptor = {
          exportId: 'c2b-export',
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
          ref: `file:///bench/c2b-${dataset}-${rows}.xlsx`,
          contentHash: 'f'.repeat(64),
          sessionId: 'c2b-session',
          sheetId: 'sheet-1',
          sheetName: 'S',
          range: schema.range,
        }
        const frames = fixture.frames.slice()
        fixture.batches.length = 0
        if (typeof global.gc === 'function') global.gc()
        log(`fixture ${dataset} ${rows}x${args.cols} frames=${frames.length}`)
        const phaseProbe = runPhaseProbe(
          mod,
          fixture,
          schema,
          { columns: fixture.schema },
          frames,
        )
        if (typeof global.gc === 'function') global.gc()

        let reference = null
        const variantResults = []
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
          engine.__heapAdapter = adapter
          const formal = []
          const warmup = []
          try {
            for (let i = 0; i < args.warmup + args.runs; i += 1) {
              if (typeof global.gc === 'function') global.gc()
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
              const rounded = {
                metrics: {
                  ...pass.metrics,
                  stageMs: pass.metrics.stageMs
                    ? Object.fromEntries(
                        Object.entries(pass.metrics.stageMs).map(([k, v]) => [k, round(v)]),
                      )
                    : null,
                },
                peaks: pass.peaks,
              }
              if (i < args.warmup) warmup.push(rounded)
              else formal.push(rounded)
              if (typeof global.gc === 'function') global.gc()
            }
            const verify = await verifyTable(engine, 'c2b_orders', rows)
            if (!reference) reference = verify
            const schemaEqual =
              JSON.stringify(verify.description) === JSON.stringify(reference.description)
            const sampleEqual =
              JSON.stringify(verify.sampleRows) === JSON.stringify(reference.sampleRows)
            const aggregateEqual =
              JSON.stringify(verify.aggregate) === JSON.stringify(reference.aggregate)
            const correctness = {
              ...verify,
              schemaEqual,
              sampleParity: sampleEqual,
              aggregateParity: aggregateEqual,
              allPassed:
                verify.rowCountEqual && schemaEqual && sampleEqual && aggregateEqual,
            }
            if (!correctness.allPassed) {
              throw new Error(
                `C2-B E2E correctness failed ${dataset}/${rows}/${variant}: ` +
                  `rows=${verify.rowCount}/${rows} schema=${schemaEqual} sample=${sampleEqual} agg=${aggregateEqual}`,
              )
            }
            const fields = [
              'materializeMs',
              'registerWallMs',
              'infoElapsedMs',
              'queryMs',
              'e2eMs',
              'arrowBytes',
              'ownedRawBytes',
            ]
            const timings = {}
            for (const field of fields) {
              timings[field] = summarizeValues(formal.map((sample) => sample.metrics[field]))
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
                formal.map((sample) => sample.metrics.stageMs?.[stage]),
              )
            }
            const result = {
              protocol: 'xlsx-c2b-e2e-v1',
              generatedAt: new Date().toISOString(),
              experiment: 'production-c2b-e2e',
              variant,
              dataset: fixtureMetaInfo,
              environment: environmentInfo({ node: process.version }),
              warmupRuns: args.warmup,
              formalRuns: args.runs,
              timings,
              ownedRawBytes: formal[0]?.metrics.ownedRawBytes ?? 0,
              storageMode: formal[0]?.metrics.storageMode ?? null,
              fallbackReason: formal[0]?.metrics.fallbackReason ?? null,
              pendingOwnedRawBytes: formal[0]?.metrics.pendingOwnedRawBytes ?? 0,
              peakPendingOwnedRawBytes: formal[0]?.metrics.peakPendingOwnedRawBytes ?? 0,
              payloadUsed: formal[0]?.metrics.payloadUsed ?? false,
              activeLeaseAfterRelease: formal[0]?.metrics.activeLeaseAfterRelease ?? null,
              memory: {
                baseline: sampleProcessMemory(),
                stableMean: averageStable(formal),
                peaks: summarizePeaks(formal),
              },
              correctness,
              phaseProbe,
            }
            variantResults.push(result)
            const target = join(
              args.outDir,
              `production-c2b-e2e-${dataset}-${rows}-${variant}.json`,
            )
            await writeFile(target, `${JSON.stringify(result, null, 2)}\n`)
            log(
              variant,
              `materialize=${result.timings.materializeMs.mean}ms register=${result.timings.registerWallMs.mean}ms query=${result.timings.queryMs.mean}ms e2e=${result.timings.e2eMs.mean}ms ownedBytes=${mb(result.ownedRawBytes)}MB`,
            )
          } finally {
            await engine.close().catch(() => undefined)
          }
        }
        const manifest = {
          protocol: 'xlsx-c2b-e2e-manifest-v1',
          generatedAt: new Date().toISOString(),
          dataset: fixtureMetaInfo,
          phaseProbe,
          variants: variantResults.map((result) => ({
            variant: result.variant,
            file: `production-c2b-e2e-${dataset}-${rows}-${result.variant}.json`,
            materializeMs: result.timings.materializeMs.mean,
            registerWallMs: result.timings.registerWallMs.mean,
            queryMs: result.timings.queryMs.mean,
            e2eMs: result.timings.e2eMs.mean,
            ownedRawBytes: result.ownedRawBytes,
            storageMode: result.storageMode,
          })),
        }
        const manifestPath = join(
          args.outDir,
          `production-c2b-e2e-${dataset}-${rows}-manifest.json`,
        )
        await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
        summaryEntries.push(manifest)
      }
    }
    const summaryPath = join(args.outDir, 'production-c2b-e2e-summary.json')
    await writeFile(
      summaryPath,
      `${JSON.stringify(
        {
          protocol: 'xlsx-c2b-e2e-summary-v1',
          generatedAt: new Date().toISOString(),
          environment: environmentInfo({ node: process.version }),
          warmup: args.warmup,
          runs: args.runs,
          experiments: summaryEntries,
        },
        null,
        2,
      )}\n`,
    )
    log('wrote', summaryPath)
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

main().catch((error) => {
  console.error('[c2b-e2e] failed:', error)
  process.exitCode = 1
})
