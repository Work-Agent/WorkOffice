#!/usr/bin/env node
// Production full-chain E2E benchmark (Task A acceptance):
// Relation (XRB1 Decode -> buildRelation) -> Arrow -> IPC -> DuckDB register -> Query
// baseline revision vs current working tree.
//
// 用法：
//   node --expose-gc packages/xlsx/benchmarks/xlsx-materialization/scripts/benchmark-production-e2e.mjs \
//     --label a4 --baseline-rev 1dd7a32 --rows 500000 --datasets numeric,mixed,strings \
//     --warmup 1 --runs 3 --variants baseline,50k-16mb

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
    rows: numberList('--rows', [500000]),
    cols: number('--cols', 20),
    batchRows: number('--batch-rows', 2048),
    datasets: list('--datasets', ['numeric', 'mixed', 'strings']),
    variants: list('--variants', ['baseline', '50k-16mb']),
    warmup: number('--warmup', 1),
    runs: number('--runs', 3),
    seed: number('--seed', 20261225),
    outDir: resolve(process.cwd(), value('--out-dir', RESULTS_DIR)),
    quiet: argv.includes('--quiet'),
  }
}

const args = parseArgs(process.argv.slice(2))
const log = (...parts) => {
  if (!args.quiet) console.error('[prod-e2e]', ...parts)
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
  const tempDir = await mkdtemp(join(root, '.tmp', 'prod-e2e-'))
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

function normalizeForJson(value) {
  if (typeof value === 'bigint') {
    const asNumber = Number(value)
    return Number.isSafeInteger(asNumber) ? asNumber : value.toString()
  }
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64')
  if (Array.isArray(value)) return value.map(normalizeForJson)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, normalizeForJson(item)]),
    )
  }
  return value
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

async function runPass({ mod, relationMod, engine, frames, schema, descriptor, ref, tableName }) {
  const t0 = now()
  const batches = []
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i]
    batches.push(
      mod.decodeXrb1Frame(frame, {
        descriptor: { columns: schema },
        rangeStartRow: 0,
        maxBytes: frame.byteLength,
      }),
    )
  }
  const decodeMs = now() - t0
  const tRel = now()
  const relation = relationMod.buildRelation({
    name: tableName,
    ref,
    contentHash: 'e'.repeat(64),
    descriptor,
    batches,
  })
  const relationBuildMs = now() - tRel
  const tReg = now()
  const info = await engine.registerRelation(relation)
  const registerWallMs = now() - tReg
  const tQuery = now()
  const query = await engine.query(`SELECT COUNT(*) AS n FROM "${tableName}"`)
  const queryMs = now() - tQuery
  const rowCount = Number(query.rows[0]?.n ?? -1)
  return {
    metrics: {
      decodeMs,
      relationBuildMs,
      registerWallMs,
      infoElapsedMs: info.elapsedMs,
      queryMs,
      materializeMs: decodeMs + relationBuildMs + registerWallMs,
      e2eMs: decodeMs + relationBuildMs + registerWallMs + queryMs,
      rowCount,
      chunks: info.chunks ?? (info.batches || null),
      batchCount: info.batches,
      insertedRows: info.insertedRows,
      arrowBytes: info.arrowBytes,
      stageMs: info.stageMs ?? null,
      chunkRows: info.chunkRows ?? null,
      chunkIpcBytes: info.chunkIpcBytes ?? null,
    },
    relation,
    batches,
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
  return {
    expectedRows,
    rowCount: Number(count.rows[0]?.n ?? -1),
    rowCountEqual: Number(count.rows[0]?.n ?? -1) === expectedRows,
    description,
    sampleRows: normalizeForJson(sample.rows),
    schemaColumnsEqual: description.length > 0,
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
        const fixtureInfo = fixtureMeta(fixture, { seed: args.seed })
        const schema = fixture.schema
        const descriptor = {
          sheetId: 'sheet-1',
          sheetName: 'S',
          range: {
            startRow: 0,
            endRow: Math.max(0, rows - 1),
            startColumn: 0,
            endColumn: Math.max(0, args.cols - 1),
          },
          date1904: false,
          totalRows: rows,
          columns: schema,
        }
        const retainedBytes = estimateRetainedBytes(fixture.batches)
        const frames = fixture.frames.slice()
        fixture.batches.length = 0
        if (typeof global.gc === 'function') global.gc()
        log(
          `fixture ${dataset} ${rows}x${args.cols}: frames=${frames.length} frameBytes=${round(fixture.frameBytes / 1048576)}MB retained=${round(retainedBytes / 1048576)}MB`,
        )
        let referenceDescription = null
        let referenceSample = null
        for (const variantName of args.variants) {
          const variant = variantConfig(variantName)
          const prod = variant.baseline ? loaded.baseline : loaded.current
          const engine = await prod.DuckDbEngine.create({
            timeoutMs: 60_000,
            ...(variant.baseline
              ? {}
              : {
                  registrationChunkRows: variant.chunkRows,
                  registrationChunkBytes: variant.chunkBytes,
                }),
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
          let lastPass = null
          try {
            for (let i = 0; i < args.warmup + args.runs; i += 1) {
              if (typeof global.gc === 'function') global.gc()
              const sampler = createMemorySampler({ adapter, intervalMs: 5 })
              sampler.start()
              const pass = await runPass({
                mod: prod,
                relationMod: loaded.relationMod,
                engine,
                frames,
                schema,
                descriptor,
                ref: `file:///bench/${dataset}-${rows}.xlsx`,
                tableName: 'orders',
              })
              const mem = await sampler.stop()
              lastPass = pass
              const rounded = Object.fromEntries(
                Object.entries(pass.metrics).map(([key, value]) => {
                  if (typeof value === 'number') return [key, round(value)]
                  if (key === 'stageMs' && value) {
                    return [
                      key,
                      Object.fromEntries(
                        Object.entries(value).map(([stage, ms]) => [stage, round(ms)]),
                      ),
                    ]
                  }
                  return [key, value]
                }),
              )
              if (i < args.warmup) warmup.push(rounded)
              else {
                formal.push(rounded)
                memoryRuns.push(mem)
              }
              // 显式打断每轮 relation/batches 引用，允许 GC 回收，避免下一轮误计 retained。
              lastPass.relation = null
              lastPass.batches = null
              pass.relation = null
              pass.batches = null
              if (typeof global.gc === 'function') global.gc()
            }
            const verify = await verifyTable(engine, 'orders', rows)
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
                `E2E correctness failed ${dataset}/${rows}/${variantName}: rowCount=${verify.rowCount}/${rows} schema=${schemaEqual} sample=${sampleEqual}`,
              )
            }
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
            const metricFields = [
              'decodeMs',
              'relationBuildMs',
              'registerWallMs',
              'infoElapsedMs',
              'queryMs',
              'materializeMs',
              'e2eMs',
            ]
            const timings = {}
            for (const field of metricFields) {
              timings[field] = summarizeValues(formal.map((s) => s[field]))
            }
            if (!variant.baseline) {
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
                  formal.map((s) => s.stageMs?.[stage]),
                )
              }
            } else {
              timings.stageMs = {
                status: 'unavailable',
                reason: 'baseline 1dd7a32 registerRelation does not expose per-stage timings',
              }
            }
            const result = makeResultEnvelope({
              experiment: 'production-e2e',
              variant: variantName,
              dataset: {
                ...fixtureInfo,
                baselineRevision: args.baselineRev,
                label: args.label,
                retainedDataBytes: retainedBytes,
                retainedDataMb: mb(retainedBytes),
              },
              environment: environmentInfo({ benchmarkLabel: `production-e2e-${args.label}` }),
              warmupRuns: args.warmup,
              formalRuns: args.runs,
              order: `fixed variant order: ${args.variants.join(', ')}; warmup then formal; each pass decodes XRB1 frames -> buildRelation -> register -> COUNT query`,
              coldState:
                'each variant uses a fresh DuckDB engine; frames resident in memory; each formal pass runs full materialization chain (decode+buildRelation+register+query); fixture generation/buildRelation module excluded from decode timer but included relationBuildMs',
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
                  bytes: retainedBytes,
                  mb: mb(retainedBytes),
                  method: 'sum of decoded column payload bytes in fixture.batches before release',
                },
              },
              correctness,
              extra: {
                rawSamples: formal,
                warmupSamples: warmup,
                measuredPassCount: formal.length,
                notes: {
                  frameCount: frames.length,
                  frameBytes: fixture.frameBytes,
                  columnCount: schema.length,
                  warmup: args.warmup,
                  runs: args.runs,
                },
              },
            })
            const filename = `production-e2e-${args.label}-${dataset}-${rows}-${variantName}.json`
            await writeResult(result, filename, args.outDir)
            log(
              `${dataset}/${rows}/${variantName}: decode=${timings.decodeMs.p50}ms rel=${timings.relationBuildMs.p50}ms reg=${timings.registerWallMs.p50}ms query=${timings.queryMs.p50}ms e2e p50=${timings.e2eMs.p50}ms p95=${timings.e2eMs.p95}ms peakRss=${mb(peaks.rssBytes)}MB`,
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
  } finally {
    await loaded.cleanup()
  }
}

await main()
