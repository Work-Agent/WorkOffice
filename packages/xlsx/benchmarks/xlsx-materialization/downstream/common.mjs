// Shared benchmark protocol helpers (benchmark-only).
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { Buffer } from 'node:buffer'
import * as arrow from 'apache-arrow'

const require = createRequire(import.meta.url)
export const DOWNSTREAM_DIR = dirname(fileURLToPath(import.meta.url))
export const MATERIALIZATION_ROOT = resolve(DOWNSTREAM_DIR, '..')
export const XLSX_ROOT = resolve(MATERIALIZATION_ROOT, '..', '..')
export const REPO_ROOT = resolve(XLSX_ROOT, '..', '..')
export const RESULTS_DIR = join(MATERIALIZATION_ROOT, 'results')

export const round = (value, digits = 3) => Number(Number(value).toFixed(digits))
export const mb = (bytes, digits = 2) =>
  bytes === null || bytes === undefined ? null : round(bytes / 1048576, digits)
export const bytesToMb = mb

export function percentile(sorted, p) {
  if (sorted.length === 0) return null
  const index = Math.min(sorted.length - 1, Math.round((sorted.length - 1) * p))
  return sorted[index]
}

export function summarizeValues(values) {
  const clean = values.filter((value) => typeof value === 'number' && Number.isFinite(value))
  if (clean.length === 0) {
    return { status: 'unavailable', reason: 'no numeric samples' }
  }
  const sorted = [...clean].sort((a, b) => a - b)
  const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length
  return {
    runs: sorted.length,
    min: round(sorted[0]),
    max: round(sorted[sorted.length - 1]),
    mean: round(mean),
    p50: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    samples: sorted.map((value) => round(value)),
  }
}

export function summarizeSamples(samples, fields) {
  const out = {}
  for (const field of fields) {
    out[field] = summarizeValues(samples.map((sample) => sample?.[field]))
  }
  return out
}

export function summarizeMemory(runs) {
  const fields = ['rssBytes', 'heapUsedBytes', 'externalBytes', 'arrayBuffersBytes', 'duckdbWorkerHeapPeakBytes']
  const out = {}
  for (const field of fields) {
    const values = runs.map((run) => run?.[field]).filter((value) => typeof value === 'number')
    if (values.length === 0) continue
    out[field] = {
      peakBytes: Math.max(...values),
      peakMb: mb(Math.max(...values)),
      p50Bytes: percentile([...values].sort((a, b) => a - b), 0.5),
      samplesBytes: values,
    }
  }
  return out
}

export function readPackageVersion(pkg, resolveId) {
  try {
    const resolved = require.resolve(resolveId)
    let dir = dirname(resolved)
    for (let depth = 0; depth < 6; depth += 1) {
      try {
        const text = require('node:fs').readFileSync(join(dir, 'package.json'), 'utf8')
        const parsed = JSON.parse(text)
        if (parsed.name === pkg) return parsed.version
      } catch {
        /* keep walking */
      }
      dir = dirname(dir)
    }
  } catch {
    /* ignore */
  }
  return null
}

export function environmentInfo(extra = {}) {
  const gcAvailable = typeof global.gc === 'function'
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpuCount: (() => {
      try {
        return require('node:os').cpus().length
      } catch {
        return null
      }
    })(),
    totalMemMb: (() => {
      try {
        return mb(require('node:os').totalmem())
      } catch {
        return null
      }
    })(),
    arrowVersion: readPackageVersion('apache-arrow', 'apache-arrow'),
    duckdbVersion: readPackageVersion(
      '@duckdb/duckdb-wasm',
      '@duckdb/duckdb-wasm/dist/duckdb-node.cjs',
    ),
    wasm: {
      status: 'not-used',
      reason:
        'T1/T2/T3 downstream experiments use deterministic benchmark-generated XRB1 frames; C2b wasm path is frozen and not part of these measurements',
    },
    gc: gcAvailable ? 'exposed' : 'not-exposed',
    ...extra,
  }
}

export async function loadProductionBundle() {
  await mkdir(join(XLSX_ROOT, '.tmp'), { recursive: true })
  const tempDir = await mkdtemp(join(XLSX_ROOT, '.tmp', 'downstream-bench-'))
  const entry = [
    `export * from ${JSON.stringify(join(XLSX_ROOT, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(XLSX_ROOT, 'src/engine/analysis/xrb1-arrow.ts').replace(/\\/g, '/'))};`,
  ].join('\n')
  const { build } = await import('esbuild')
  const outfile = join(tempDir, 'production-bundle.mjs')
  await build({
    stdin: { contents: entry, resolveDir: XLSX_ROOT, loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile,
    external: ['apache-arrow', 'node:*'],
    logLevel: 'silent',
  })
  const prod = await import(pathToFileURL(outfile).href)
  return {
    prod,
    arrow,
    tempDir,
    async cleanup() {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    },
  }
}

export function fixtureMetaForProtocol(fixture, meta) {
  const hash = createHash('sha256')
  for (const frame of fixture.frames) hash.update(frame)
  return {
    ...meta,
    xrb1FramesSha256: hash.digest('hex'),
  }
}

export function makeResultEnvelope(options) {
  const {
    experiment,
    variant,
    dataset,
    environment,
    warmupRuns,
    formalRuns,
    order,
    coldState,
    timings,
    memory,
    correctness,
    extra,
  } = options
  return {
    protocol: 'xlsx-downstream-performance-v1',
    generatedAt: new Date().toISOString(),
    experiment,
    variant,
    dataset,
    environment,
    run: {
      warmupRuns,
      formalRuns,
      order,
      gc: environment.gc,
      coldState,
    },
    timings,
    memory,
    correctness,
    ...(extra ?? {}),
  }
}

export async function writeResult(result, filename, outDir = RESULTS_DIR) {
  if (!filename) return null
  await mkdir(outDir, { recursive: true })
  const target = resolve(outDir, filename)
  await writeFile(target, `${JSON.stringify(result, null, 2)}\n`)
  return target
}

export function sampleProcessMemory() {
  const usage = process.memoryUsage()
  return {
    rssBytes: usage.rss,
    heapUsedBytes: usage.heapUsed,
    heapTotalBytes: usage.heapTotal,
    externalBytes: usage.external,
    arrayBuffersBytes: usage.arrayBuffers,
  }
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

export function chunkRowsOf(batchTables, targetRows) {
  const chunks = []
  let current = []
  let rows = 0
  for (const table of batchTables) {
    current.push(table)
    rows += table.numRows
    if (rows >= targetRows) {
      chunks.push({ tables: current, rows })
      current = []
      rows = 0
    }
  }
  if (current.length > 0) chunks.push({ tables: current, rows })
  return chunks
}

export function chunkColumnarBatches(batches, targetRows) {
  const chunks = []
  let current = []
  let rows = 0
  for (const batch of batches) {
    current.push(batch)
    rows += batch.rowCount
    if (rows >= targetRows) {
      chunks.push({ batches: current, rows })
      current = []
      rows = 0
    }
  }
  if (current.length > 0) chunks.push({ batches: current, rows })
  return chunks
}

export function stripUndefined(value) {
  if (Array.isArray(value)) return value.map(stripUndefined)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) out[key] = stripUndefined(item)
    }
    return out
  }
  return value
}
