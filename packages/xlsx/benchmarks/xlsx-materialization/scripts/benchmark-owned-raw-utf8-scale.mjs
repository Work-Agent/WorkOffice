#!/usr/bin/env node
// P1: 500K/1M ×20 Owned Raw Utf8 scale & production-like memory calibration.
// - Fresh frames are generated once, written to disk, and streamed frame-by-frame
//   by a disk-backed fake engine so fixture frames are NOT retained in memory.
// - Each variant runs in an isolated child process for clean RSS/heap/external peaks.
// - Covers baseline materialized, Owned success (budget override), and default
//   256 MiB per-relation budget fallback (+ fallback peak/second-peak timeline).
// Does NOT modify Owned core or cache architecture.
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises'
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
const scriptPath = fileURLToPath(import.meta.url)
const now = () => performance.now()
const MiB = 1024 * 1024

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
    rows: numberList('--rows', [500000, 1000000]),
    cols: Number(value('--cols', 20)) || 20,
    batchRows: Number(value('--batch-rows', 2048)) || 2048,
    variants: list('--variants', [
      'baseline-default',
      'owned-raw-utf8',
      'owned-raw-utf8-512m',
      'owned-raw-utf8-fallback-256m',
    ]),
    warmup: Math.max(0, Number(value('--warmup', 0)) || 0),
    runs: Math.max(1, Number(value('--runs', 1)) || 1),
    outDir: resolve(process.cwd(), value('--out-dir', RESULTS_DIR)),
    child: argv.includes('--child'),
    rowsValue: Number(value('--rows-value', 0)) || 0,
    variant: value('--variant', ''),
    framesFile: value('--frames-file', ''),
    metaFile: value('--meta-file', ''),
    resultFile: value('--result-file', ''),
    bundleFile: value('--bundle-file', ''),
    quiet: argv.includes('--quiet'),
  }
}
const args = parseArgs(process.argv.slice(2))
const log = (...parts) => {
  if (!args.quiet) console.error('[owned-scale]', ...parts)
}

function relationTypeFor(protocolType) {
  if (protocolType === 'float64') return 'number'
  if (protocolType === 'int64') return 'int64'
  if (protocolType === 'bool') return 'boolean'
  if (protocolType === 'utf8') return 'string'
  if (protocolType === 'null') return 'null'
  return 'mixed'
}

function makeAnalysisSchema(fixtureMeta, rows, cols) {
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
    columns: fixtureMeta.schema.map((column) => {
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

async function loadBundle(outfile) {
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

// ─── parent: fixture frames → disk + orchestrates isolated children ────────

async function generateFramesFile(tempDir, rows, cols, batchRows) {
  const bundleFile = join(tempDir, 'owned-scale-bundle.mjs')
  const mod = await loadBundle(bundleFile)
  const tGen = now()
  const fixture = buildFixture(mod, {
    dataset: 'strings',
    rows,
    cols,
    batchRows,
    decode: false,
  })
  const generationMs = now() - tGen
  const framesFile = join(tempDir, `strings-${rows}-${cols}.frames.bin`)
  const handle = await open(framesFile, 'w')
  const frameIndex = []
  let offset = 0
  const tWrite = now()
  try {
    for (let index = 0; index < fixture.frames.length; index += 1) {
      const frame = fixture.frames[index]
      await handle.write(frame)
      frameIndex.push({ offset, length: frame.byteLength, sequence: index })
      offset += frame.byteLength
    }
  } finally {
    await handle.close()
  }
  const writeMs = now() - tWrite
  const meta = {
    rows,
    cols,
    batchRows,
    dataset: 'strings',
    schema: fixture.schema,
    frameCount: fixture.frames.length,
    frameBytes: fixture.frameBytes,
    columnTypes: fixture.columnTypes,
    generationMs: round(generationMs),
    writeMs: round(writeMs),
    framesFile,
    frameIndex,
  }
  fixture.frames.length = 0
  if (typeof global.gc === 'function') global.gc()
  const metaFile = join(tempDir, `strings-${rows}-${cols}.meta.json`)
  await writeFile(metaFile, `${JSON.stringify(meta, null, 2)}\n`)
  return { metaFile, meta, bundleFile }
}

function childArgsForVariant(rows, variant, framesFile, metaFile, bundleFile, resultFile) {
  return [
    '--expose-gc',
    scriptPath,
    '--child',
    '--rows-value',
    String(rows),
    '--variant',
    variant,
    '--frames-file',
    framesFile,
    '--meta-file',
    metaFile,
    '--bundle-file',
    bundleFile,
    '--result-file',
    resultFile,
    '--quiet',
  ]
}

async function runParent() {
  await mkdir(args.outDir, { recursive: true })
  const tempDir = await mkdtemp(join(root, '.tmp', 'owned-scale-'))
  try {
    const summary = {
      protocol: 'xlsx-owned-raw-utf8-scale-v1',
      generatedAt: new Date().toISOString(),
      environment: environmentInfo({ node: process.version }),
      warmup: args.warmup,
      runs: args.runs,
      scope:
        'P1 500K/1M ×20 strings; disk-streamed frames (not retained during runs); isolated child per variant',
      experiments: [],
    }
    for (const rows of args.rows) {
      log(`rows=${rows}: generating frames file...`)
      const { metaFile, meta, bundleFile } = await generateFramesFile(
        tempDir,
        rows,
        args.cols,
        args.batchRows,
      )
      log(
        `rows=${rows}: frames=${meta.frameCount} bytes=${mb(meta.frameBytes)}MB generate=${meta.generationMs}ms write=${meta.writeMs}ms`,
      )
      const variantsForRows = args.variants.filter((variant) => {
        if (rows < 1000000 && variant === 'owned-raw-utf8-fallback-256m') return false
        if (rows < 1000000 && variant === 'owned-raw-utf8-512m') return false
        if (rows >= 1000000 && variant === 'owned-raw-utf8') return false
        return true
      })
      const results = []
      let reference = null
      for (const variant of variantsForRows) {
        const resultFile = join(args.outDir, `production-owned-raw-scale-${rows}-${variant}.json`)
        const child = spawnSync(
          process.execPath,
          childArgsForVariant(rows, variant, meta.framesFile, metaFile, bundleFile, resultFile),
          { stdio: 'inherit', env: { ...process.env } },
        )
        if (child.status !== 0)
          throw new Error(`child failed rows=${rows} variant=${variant} status=${child.status}`)
        const result = JSON.parse(await readFile(resultFile, 'utf8'))
        results.push(result)
        if (!reference) reference = result.verification
        const schemaEqual = JSON.stringify(result.verification.description) === JSON.stringify(reference.description)
        const queryEqual = JSON.stringify(result.verification.query) === JSON.stringify(reference.query)
        result.verification.schemaParity = schemaEqual
        result.verification.queryParity = queryEqual
        result.verification.allPassed = schemaEqual && queryEqual
        if (!result.verification.allPassed)
          throw new Error(
            `parity failed rows=${rows} variant=${variant}: schema=${schemaEqual} query=${queryEqual}`,
          )
        await writeFile(resultFile, `${JSON.stringify(result, null, 2)}\n`)
        log(
          rows,
          variant,
          `e2e=${result.timings.e2eMs}ms mat=${result.timings.materializeMs}ms reg=${result.timings.registerWallMs}ms mode=${result.storageMode} owned=${result.ownedRawBytesMiB}MiB`,
          `stableRss=${result.memorySummary.stableMb.rss}MB peakRss=${result.memorySummary.peaksMb?.rssMb}MB fallback=${result.fallbackReason}`,
        )
      }
      const experiment = {
        rows,
        cols: args.cols,
        batchRows: args.batchRows,
        fixture: {
          frameCount: meta.frameCount,
          frameBytes: meta.frameBytes,
          generationMs: meta.generationMs,
          writeMs: meta.writeMs,
          columnTypes: meta.columnTypes,
        },
        variants: results.map((result) => ({
          variant: result.variant,
          file: `production-owned-raw-scale-${rows}-${result.variant}.json`,
          storageMode: result.storageMode,
          fallbackReason: result.fallbackReason,
          ownedRawBytes: result.ownedRawBytes,
          budgetBytes: result.budgetBytes,
          budgetHeadroomBytes: result.budgetHeadroomBytes,
          timings: result.timings,
          memory: result.memorySummary,
          verification: result.verification,
          frameReadMs: result.frameReadMs,
        })),
      }
      summary.experiments.push(experiment)
    }
    const summaryPath = join(args.outDir, 'production-owned-raw-scale-summary.json')
    await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`)
    log('wrote', summaryPath)
  } finally {
    await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(
      () => undefined,
    )
  }
}

// ─── child: isolated one-variant run with disk-streamed frames ─────────────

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

function memoryWithMb(snapshot) {
  return {
    rssBytes: snapshot.rssBytes,
    heapUsedBytes: snapshot.heapUsedBytes,
    externalBytes: snapshot.externalBytes,
    arrayBuffersBytes: snapshot.arrayBuffersBytes,
    rssMb: mb(snapshot.rssBytes),
    heapUsedMb: mb(snapshot.heapUsedBytes),
    externalMb: mb(snapshot.externalBytes),
    arrayBuffersMb: mb(snapshot.arrayBuffersBytes),
  }
}

function makeDiskEngine({ meta, frameIndex, onFrame }) {
  let handle = null
  let cursor = 0
  let released = false
  let frameReadMs = 0
  return {
    get frameReadMs() {
      return frameReadMs
    },
    async open() {
      handle = await open(meta.framesFile, 'r')
    },
    async close() {
      if (handle) await handle.close().catch(() => undefined)
      handle = null
    },
    async invoke(request) {
      if (request.command === 'export_relation_begin') return meta.descriptor
      if (request.command === 'export_relation_release') {
        released = true
        return {}
      }
      throw new Error(`unexpected invoke ${request.command}`)
    },
    async exportNext() {
      const entry = frameIndex[cursor]
      if (!entry) throw new Error('no more frames')
      cursor += 1
      const buffer = Buffer.allocUnsafe(entry.length)
      const t0 = now()
      await handle.read(buffer, 0, entry.length, entry.offset)
      frameReadMs += now() - t0
      const frame = new Uint8Array(buffer.buffer, buffer.byteOffset, entry.length)
      onFrame?.(cursor)
      return frame
    },
    get released() {
      return released
    },
  }
}

function variantConfig(variant) {
  if (variant === 'baseline-default') return { mode: 'materialized', payload: false }
  if (variant === 'owned-raw-utf8')
    return { mode: 'owned-raw-utf8', ownedRawMaxBytesPerRelation: 256 * MiB }
  if (variant === 'owned-raw-utf8-512m')
    return { mode: 'owned-raw-utf8', ownedRawMaxBytesPerRelation: 512 * MiB }
  if (variant === 'owned-raw-utf8-fallback-256m')
    return { mode: 'owned-raw-utf8', ownedRawMaxBytesPerRelation: 256 * MiB }
  throw new Error(`unknown variant: ${variant}`)
}

async function runChild() {
  const resultFile = args.resultFile
  const meta = JSON.parse(await readFile(args.metaFile, 'utf8'))
  const rows = meta.rows
  const cols = meta.cols
  const schema = makeAnalysisSchema(meta, rows, cols)
  const descriptor = {
    exportId: 'scale-export',
    sheetId: 'sheet-1',
    sheetName: 'S',
    range: schema.range,
    encoding: 'xrb1',
    exportAbiVersion: 1,
    date1904: false,
    columnCount: cols,
    totalRows: rows,
    columns: meta.schema,
    batchRows: meta.batchRows,
    maxBytes: 4 * 1024 * 1024,
    indexing: { complete: true, indexedThroughRow: rows - 1 },
    warnings: [],
  }
  const source = {
    ref: `file:///bench/owned-scale-${rows}.xlsx`,
    contentHash: 'f'.repeat(64),
    sessionId: 'scale-session',
    sheetId: 'sheet-1',
    sheetName: 'S',
    range: schema.range,
  }
  meta.descriptor = descriptor
  meta.framesFile = args.framesFile
  const config = variantConfig(args.variant)
  const mod = await import(pathToFileURL(args.bundleFile).href)
  const timeline = []
  const engine = makeDiskEngine({
    meta,
    frameIndex: meta.frameIndex,
    onFrame(frameIndex) {
      const snapshot = memorySnapshot()
      timeline.push({ frame: frameIndex, ...snapshot })
    },
  })
  await engine.open()
  const duck = await mod.DuckDbEngine.create({
    timeoutMs: 60_000,
    registrationChunkRows: 50_000,
    registrationChunkBytes: 16 * 1024 * 1024,
  })
  const rawAdapter = duck.adapter ?? Reflect.get(duck, 'adapter')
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
  if (typeof global.gc === 'function') global.gc()
  const before = memorySnapshot()
  const sampler = createMemorySampler({ adapter, intervalMs: 5 })
  sampler.start()
  mod.resetOwnedRawPendingMetrics?.()
  const tMat = now()
  let relation
  let payload
  try {
    const materializeOptions = {
      engine,
      source,
      schema,
      relationName: 'scale_orders',
      ...(config.mode === 'owned-raw-utf8'
        ? {
            relationStorageMode: 'owned-raw-utf8',
            ownedRawMaxBytesPerRelation: config.ownedRawMaxBytesPerRelation,
          }
        : {}),
    }
    if (config.payload) {
      const handle = await mod.materializeRelation({
        ...materializeOptions,
        rawRegistrationPayload: true,
        registrationFingerprint: 'scale-fp',
      })
      relation = handle.relation
      payload = handle.registrationPayload
    } else {
      relation = await mod.materializeRelation(materializeOptions)
    }
  } finally {
    await engine.close()
  }
  const materializeMs = now() - tMat
  const frameReadMs = engine.frameReadMs
  const pending = mod.ownedRawPendingMetrics?.() ?? null
  const postMaterialize = memorySnapshot()
  await new Promise((resolve) => setImmediate(resolve))
  if (typeof global.gc === 'function') {
    global.gc()
    global.gc()
  }
  const stable = memorySnapshot()
  const tReg = now()
  let info
  let activeLeaseAfterRelease = null
  try {
    info = await duck.registerRelation(relation, payload)
  } finally {
    if (payload) {
      const owners = [...payload.owners]
      payload.release()
      activeLeaseAfterRelease = owners.map((owner) => owner.activeLeaseCount)
    }
  }
  const registerWallMs = now() - tReg
  const tQuery = now()
  const query = await duck.query(
    'SELECT COUNT(*) AS n, COUNT(DISTINCT c0) AS distinct_c0, MIN(c0) AS min_c0, MAX(c0) AS max_c0 FROM "scale_orders"',
  )
  const queryMs = now() - tQuery
  const description = await duck.query('DESCRIBE "scale_orders"')
  const mem = await sampler.stop()
  const peaks = mem?.peaks ?? null
  const workerHeapPeakBytes = mem?.duckdbWorkerHeapPeakBytes ?? null
  const normalize = (value) => {
    if (typeof value === 'bigint') return value.toString()
    if (Array.isArray(value)) return value.map(normalize)
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v)]))
    }
    return value
  }
  await duck.close().catch(() => undefined)
  const budgetBytes =
    config.mode === 'owned-raw-utf8' ? config.ownedRawMaxBytesPerRelation : null
  const ownedRawBytes = relation.ownedRawBytes ?? 0
  const ownedRawBytesMiB = ownedRawBytes / MiB
  const budgetHeadroomBytes = budgetBytes === null ? null : budgetBytes - ownedRawBytes
  const result = {
    protocol: 'xlsx-owned-raw-utf8-scale-run-v1',
    generatedAt: new Date().toISOString(),
    rows,
    cols,
    variant: args.variant,
    storageMode: relation.storageMode ?? 'materialized',
    fallbackReason: relation.ownedRawFallbackReason ?? null,
    warnings: relation.warnings,
    ownedRawBytes,
    ownedRawBytesMiB: round(ownedRawBytesMiB),
    budgetBytes,
    budgetMiB: budgetBytes === null ? null : round(budgetBytes / MiB),
    budgetHeadroomBytes,
    budgetHeadroomMiB:
      budgetHeadroomBytes === null ? null : round(budgetHeadroomBytes / MiB),
    pendingOwnedRawBytes: pending?.pendingOwnedRawBytes ?? 0,
    peakPendingOwnedRawBytes: pending?.peakPendingOwnedRawBytes ?? 0,
    payloadUsed: Boolean(payload),
    activeLeaseAfterRelease,
    frameReadMs: round(frameReadMs),
    timings: {
      materializeMs: round(materializeMs),
      registerWallMs: round(registerWallMs),
      queryMs: round(queryMs),
      e2eMs: round(materializeMs + registerWallMs + queryMs),
      infoElapsedMs: info.elapsedMs,
      stageMs: Object.fromEntries(
        Object.entries(info.stageMs ?? {}).map(([key, value]) => [key, round(value)]),
      ),
    },
    memory: {
      before: memoryWithMb(before),
      postMaterialize: memoryWithMb(postMaterialize),
      stable: memoryWithMb(stable),
      peaks: peaks,
      peaksMb: peaks
        ? {
            rssMb: peaks.rssBytes === null ? null : mb(peaks.rssBytes),
            heapUsedMb: peaks.heapUsedBytes === null ? null : mb(peaks.heapUsedBytes),
            externalMb: peaks.externalBytes === null ? null : mb(peaks.externalBytes),
            arrayBuffersMb:
              peaks.arrayBuffersBytes === null ? null : mb(peaks.arrayBuffersBytes),
          }
        : null,
      workerHeapPeakBytes,
      workerHeapPeakMb: workerHeapPeakBytes === null ? null : mb(workerHeapPeakBytes),
      timeline,
    },
    verification: {
      description: description.rows.map((row) => ({
        name: String(row.column_name),
        type: String(row.column_type),
      })),
      query: normalize(query.rows[0] ?? {}),
    },
  }
  // compact summary used by parent; full result keeps timeline
  const timelinePeaks = timeline.reduce(
    (acc, entry) => {
      for (const key of ['rssBytes', 'heapUsedBytes', 'externalBytes', 'arrayBuffersBytes']) {
        if (!acc[key] || entry[key] > acc[key].value)
          acc[key] = { value: entry[key], frame: entry.frame }
      }
      return acc
    },
    {},
  )
  result.memorySummary = {
    before: memoryWithMb(before),
    postMaterialize: memoryWithMb(postMaterialize),
    stable: memoryWithMb(stable),
    stableMb: {
      rss: mb(stable.rssBytes),
      heapUsed: mb(stable.heapUsedBytes),
      external: mb(stable.externalBytes),
      arrayBuffers: mb(stable.arrayBuffersBytes),
    },
    deltaStableFromBefore: {
      rssMb: round((stable.rssBytes - before.rssBytes) / 1048576),
      heapUsedMb: round((stable.heapUsedBytes - before.heapUsedBytes) / 1048576),
      externalMb: round((stable.externalBytes - before.externalBytes) / 1048576),
      arrayBuffersMb: round((stable.arrayBuffersBytes - before.arrayBuffersBytes) / 1048576),
    },
    peaksMb: result.memory.peaksMb,
    timelinePeak: timelinePeaks,
    workerHeapPeakMb: result.memory.workerHeapPeakMb,
  }
  await writeFile(resultFile, `${JSON.stringify(result, null, 2)}\n`)
}

if (args.child) {
  runChild().catch((error) => {
    console.error('[owned-scale][child] failed:', error)
    process.exitCode = 1
  })
} else {
  runParent().catch((error) => {
    console.error('[owned-scale] failed:', error)
    process.exitCode = 1
  })
}
