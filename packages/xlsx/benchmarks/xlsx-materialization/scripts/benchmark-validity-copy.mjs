#!/usr/bin/env node
// B4: measure B0 validity-copy decode overhead (baseline validity-sharing revision vs current).
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { RESULTS_DIR, environmentInfo, round, sampleProcessMemory, summarizeValues } from '../downstream/common.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')
const repoRoot = resolve(root, '../..')
const helper = await import(pathToFileURL(join(root, 'tests/helpers/xrb1-encoder.mjs')).href)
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
    baselineRev: value('--baseline-rev', '1dd7a32'),
    rows: numberList('--rows', [100000, 500000]),
    cols: Number(value('--cols', 20)) || 20,
    batchRows: Number(value('--batch-rows', 2048)) || 2048,
    datasets: list('--datasets', ['nullable-utf8', 'nullable-float64', 'nonnullable-utf8']),
    warmup: Math.max(0, Number(value('--warmup', 1)) || 0),
    runs: Math.max(1, Number(value('--runs', 3)) || 3),
    outDir: resolve(process.cwd(), value('--out-dir', RESULTS_DIR)),
    quiet: argv.includes('--quiet'),
  }
}
const args = parseArgs(process.argv.slice(2))
const log = (...parts) => {
  if (!args.quiet) console.error('[validity-copy]', ...parts)
}

function gitShow(rev, path) {
  return execFileSync('git', ['show', `${rev}:${path}`], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  })
}

async function loadDecoders(baselineRev) {
  const tempDir = await mkdtemp(join(root, '.tmp', 'validity-copy-'))
  const baseDir = join(tempDir, 'baseline')
  await mkdir(baseDir, { recursive: true })
  await writeFile(
    join(baseDir, 'xrb1.ts'),
    gitShow(baselineRev, 'packages/xlsx/src/engine/analysis/xrb1.ts'),
  )
  const baseOut = join(baseDir, 'bundle.mjs')
  await build({
    stdin: {
      contents: `export * from ${JSON.stringify(join(baseDir, 'xrb1.ts').replace(/\\/g, '/'))};`,
      resolveDir: baseDir,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile: baseOut,
    external: ['node:*'],
    logLevel: 'silent',
  })
  const baseline = await import(pathToFileURL(baseOut).href)
  const curOut = join(tempDir, 'current.mjs')
  await build({
    stdin: {
      contents: `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile: curOut,
    external: ['node:*'],
    logLevel: 'silent',
  })
  const current = await import(pathToFileURL(curOut).href)
  return {
    baseline,
    current,
    async cleanup() {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    },
  }
}

function makeFrames(dataset, rows, cols, batchRows) {
  const schema = Array.from({ length: cols }, (_, ordinal) => ({
    ordinal,
    sourceColumn: ordinal,
    name: `c${ordinal}`,
    type: dataset.includes('float64') ? 'float64' : 'utf8',
  }))
  const frames = []
  let sequence = 0
  let validityBytes = 0
  let nullable = false
  for (let start = 0; start < rows; start += batchRows) {
    const count = Math.min(batchRows, rows - start)
    const columns = []
    for (let col = 0; col < cols; col += 1) {
      const values = new Array(count)
      if (dataset.includes('float64')) {
        for (let i = 0; i < count; i += 1) {
          const row = start + i
          values[i] = dataset.startsWith('nullable') && (row + col * 5) % 19 === 0 ? null : (row * 7 + col) / 3
        }
      } else if (dataset.startsWith('nullable')) {
        for (let i = 0; i < count; i += 1) {
          const row = start + i
          if ((row + col * 13) % 97 === 0) values[i] = null
          else if ((row + col * 7) % 53 === 0) values[i] = ''
          else values[i] = dataset.includes('nonnullable') ? `value-${col}-${row}` : `备注-${col}-${row}-中文`
        }
      } else {
        for (let i = 0; i < count; i += 1) values[i] = `value-${col}-${start + i}`
      }
      const hasNull = values.some((value) => value === null)
      if (hasNull) nullable = true
      columns.push({
        name: schema[col].name,
        type: schema[col].type,
        sourceColumn: col,
        values,
      })
      if (hasNull) validityBytes += Math.ceil(count / 8)
    }
    frames.push(
      helper.encodeXrb1Frame({
        sequence,
        rowOffset: start,
        last: start + count >= rows,
        columns,
      }),
    )
    sequence += 1
  }
  return { frames, schema, validityBytes, nullable }
}

function decodeFrames(decoder, frames, schema) {
  const batches = []
  for (const frame of frames) {
    batches.push(
      decoder.decodeXrb1Frame(frame, {
        descriptor: { columns: schema },
        rangeStartRow: 0,
        maxBytes: frame.byteLength,
      }),
    )
  }
  return batches
}

function runDecode(decoder, frames, schema) {
  const t0 = now()
  const batches = decodeFrames(decoder, frames, schema)
  return { decodeMs: now() - t0, batches }
}

async function main() {
  await mkdir(args.outDir, { recursive: true })
  const loaded = await loadDecoders(args.baselineRev)
  try {
    const results = []
    for (const rows of args.rows) {
      for (const dataset of args.datasets) {
        const fixture = makeFrames(dataset, rows, args.cols, args.batchRows)
        // Verify the actual difference: baseline validity shares frame; current detaches.
        const baseOne = decodeFrames(loaded.baseline, [fixture.frames[0]], fixture.schema)[0]
        const curOne = decodeFrames(loaded.current, [fixture.frames[0]], fixture.schema)[0]
        const baseValidity = baseOne.columns[0].validity
        const curValidity = curOne.columns[0].validity
        const baselineValiditySharesFrame = baseValidity
          ? baseValidity.buffer === fixture.frames[0].buffer
          : null
        const currentValiditySharesFrame = curValidity
          ? curValidity.buffer === fixture.frames[0].buffer
          : null
        baseOne.columns = []
        curOne.columns = []
        if (typeof global.gc === 'function') global.gc()

        const samples = { baseline: [], current: [] }
        for (let i = 0; i < args.warmup + args.runs; i += 1) {
          for (const variant of ['baseline', 'current']) {
            const decoder = loaded[variant]
            if (typeof global.gc === 'function') global.gc()
            const run = runDecode(decoder, fixture.frames, fixture.schema)
            const decodeMs = round(run.decodeMs)
            run.batches.length = 0
            if (typeof global.gc === 'function') global.gc()
            if (i >= args.warmup) samples[variant].push(decodeMs)
          }
        }
        const baseSummary = summarizeValues(samples.baseline)
        const curSummary = summarizeValues(samples.current)
        const deltaMs = round(curSummary.mean - baseSummary.mean)
        const deltaPct = round((deltaMs / baseSummary.mean) * 100)
        const entry = {
          dataset,
          rows,
          cols: args.cols,
          batchRows: args.batchRows,
          frameCount: fixture.frames.length,
          nullable: fixture.nullable,
          validityCopyBytes: fixture.validityBytes,
          validityCopyMb: round(fixture.validityBytes / 1048576, 3),
          baselineValiditySharesFrame,
          currentValiditySharesFrame,
          baselineDecodeMs: baseSummary,
          currentDecodeMs: curSummary,
          deltaMs,
          deltaPct,
        }
        results.push(entry)
        log(
          `${dataset} ${rows}x${args.cols}: baseline p50=${baseSummary.p50}ms current p50=${curSummary.p50}ms delta=${deltaMs}ms (${deltaPct}%) copy=${entry.validityCopyMb}MB`,
        )
      }
    }
    const report = {
      protocol: 'xlsx-b4-validity-copy-v1',
      generatedAt: new Date().toISOString(),
      environment: environmentInfo({ node: process.version }),
      baselineRevision: args.baselineRev,
      warmup: args.warmup,
      runs: args.runs,
      method:
        'baseline rev xrb1.ts (validity subarray sharing frame) vs current xrb1.ts (validity copied to independent Uint8Array); default decode options; frames pre-generated outside timer; GC before each sample',
      results,
      memory: sampleProcessMemory(),
    }
    const target = join(args.outDir, 'production-b4-validity-copy.json')
    await writeFile(target, `${JSON.stringify(report, null, 2)}\n`)
    log('wrote', target)
  } finally {
    await loaded.cleanup()
  }
}

await main()
