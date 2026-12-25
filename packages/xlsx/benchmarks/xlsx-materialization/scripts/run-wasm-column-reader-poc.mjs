#!/usr/bin/env node
// WASM benchmark harness for the XCH2 Direct Column Reader prototype.
// Uses a benchmark-only wasm build (build-wasm.mjs --bench-overlay) on real
// XLSX Engine chunk cache files, inside a worker_thread like production wasm.ts.

import { spawnSync } from 'node:child_process'
import { copyFile, mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

const here = dirname(fileURLToPath(import.meta.url))
const benchRoot = resolve(here, '..')
const root = resolve(benchRoot, '../../..')

function parseArgs(argv) {
  const value = (name, fallback) => {
    const at = argv.indexOf(name)
    return at >= 0 && argv[at + 1] && !argv[at + 1].startsWith('--') ? argv[at + 1] : fallback
  }
  const flag = (name) => argv.includes(name)
  const number = (name, fallback) => {
    const parsed = Number(value(name, fallback))
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback
  }
  return {
    wasm: resolve(process.cwd(), value('--wasm', join(benchRoot, '.build/xlsx-engine-bench.wasm'))),
    file: value('--file', ''),
    rows: number('--rows', 500_000),
    cols: number('--cols', 20),
    dataset: value('--dataset', 'numeric'),
    batchRows: number('--batch-rows', 2048),
    warmup: number('--warmup', 3),
    runs: number('--runs', 10),
    startRow: value('--start-row', '') ? Number(value('--start-row', '')) : 0,
    endRow: value('--end-row', '') ? Number(value('--end-row', '')) : null,
    variants: value('--variants', 'c0,c1,c2,c2a')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
    out: value('--out', ''),
    keepTemp: flag('--keep-temp'),
    rebuild: flag('--rebuild'),
    noStyle: flag('--no-style'),
    debug: flag('--debug'),
    preGrowPages: number('--pre-grow-pages', 0),
    seed: number('--seed', 1),
    noShuffle: flag('--no-shuffle'),
    parityOnly: flag('--parity-only'),
    quiet: flag('--quiet'),
  }
}

const args = parseArgs(process.argv.slice(2))
const now = () => performance.now()
const round = (value, digits = 1) => Number(Number(value).toFixed(digits))
const log = (...parts) => {
  if (!args.quiet) console.error('[wasm-poc]', ...parts)
}

async function createWorkerInvoker(wasmPath, workDir) {
  const worker = new Worker(new URL('./wasm-bench-worker.mjs', import.meta.url), {
    workerData: { wasmPath, workDir },
  })
  let seq = 0
  let memoryBytes = 0
  const pending = new Map()
  let resolveReady
  let rejectReady
  const ready = new Promise((resolvePromise, rejectPromise) => {
    resolveReady = resolvePromise
    rejectReady = rejectPromise
  })
  let exited = false
  const failAll = (error) => {
    if (!exited) {
      exited = true
      rejectReady(error)
    }
    for (const entry of pending.values()) entry.reject(error)
    pending.clear()
  }
  worker.on('message', (message) => {
    if (message?.type === 'ready') {
      memoryBytes = message.memoryBytes
      resolveReady()
      return
    }
    const entry = pending.get(message?.id)
    if (!entry) return
    pending.delete(message.id)
    memoryBytes = message.memoryBytes ?? memoryBytes
    if (message.ok) entry.resolve(message.result)
    else entry.reject(new Error(message.error))
  })
  worker.on('error', (error) => failAll(error instanceof Error ? error : new Error(String(error))))
  worker.on('exit', (code) => {
    if (code !== 0 && !exited) failAll(new Error(`bench worker exited ${code}`))
  })
  await ready
  return {
    invoke: (request) => {
      const id = ++seq
      return new Promise((resolvePromise, rejectPromise) => {
        const entry = { resolve: resolvePromise, reject: rejectPromise }
        pending.set(id, entry)
        worker.postMessage({ id, request })
      })
    },
    grow: (pages) => {
      const id = ++seq
      return new Promise((resolvePromise, rejectPromise) => {
        pending.set(id, { resolve: resolvePromise, reject: rejectPromise })
        worker.postMessage({ id, type: 'grow', pages })
      })
    },
    memoryBytes: () => memoryBytes,
    terminate: () => {
      exited = true
      return worker.terminate().catch(() => undefined)
    },
  }
}

function summarize(samples) {
  if (samples.length === 0) return { runs: 0 }
  const sorted = [...samples].sort((a, b) => a - b)
  const pick = (p) => sorted[Math.min(sorted.length - 1, Math.round((sorted.length - 1) * p))]
  const sum = sorted.reduce((a, b) => a + b, 0)
  return {
    runs: sorted.length,
    p50Ms: round(pick(0.5)),
    p90Ms: round(pick(0.9)),
    minMs: round(sorted[0]),
    maxMs: round(sorted[sorted.length - 1]),
    meanMs: round(sum / sorted.length),
  }
}

function seededRandom(seed) {
  let state = (Number(seed) || 1) >>> 0
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return ((state >>> 0) % 1_000_000) / 1_000_000
  }
}

function shuffledOrder(items, random) {
  const copy = [...items]
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1))
    ;[copy[index], copy[swap]] = [copy[swap], copy[index]]
  }
  return copy
}

function datasetConfig(dataset) {
  if (dataset === 'numeric') {
    return {
      options: {
        includeFormula: false,
        includeCachedValue: true,
        preserveErrors: false,
        includeStyleIndex: false,
      },
      columnType: () => 'float64',
    }
  }
  if (dataset === 'mixed') {
    const types = [
      'int64', 'float64', 'int64', 'float64', 'int64', 'float64', 'int64', 'float64',
      'int64', 'float64', 'utf8', 'utf8', 'utf8', 'utf8', 'bool', 'int64', 'mixed',
      'int64', 'float64', 'utf8',
    ]
    return {
      options: {
        includeFormula: false,
        includeCachedValue: true,
        preserveErrors: true,
        includeStyleIndex: true,
      },
      columnType: (column) => types[column % types.length],
    }
  }
  if (dataset === 'strings') {
    return {
      options: {
        includeFormula: false,
        includeCachedValue: true,
        preserveErrors: true,
        includeStyleIndex: false,
      },
      columnType: () => 'utf8',
    }
  }
  throw new Error(`unknown dataset: ${dataset}`)
}

async function ensureWasm() {
  const exists = await stat(args.wasm).then(() => true).catch(() => false)
  if (!exists || args.rebuild) {
    log('building benchmark-only wasm ...')
    const result = spawnSync(
      process.execPath,
      [join(root, 'packages/xlsx/scripts/build-wasm.mjs'), '--bench-overlay', '--out', args.wasm],
      { cwd: root, stdio: 'inherit' },
    )
    if (result.status !== 0) throw new Error(`bench wasm build failed (${result.status})`)
  }
}

async function main() {
  const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-wasm-poc-'))
  const config = datasetConfig(args.dataset)
  const metrics = {
    phase: 'wasm-column-reader-poc',
    native: false,
    timingDefinitions: {
      wasmTotalMs: 'WASM 内完整导出的真实墙钟时间：逐帧计时之和（含 window/path lookup 与所有帧内工作，不含 prepare_sheet/index wait，不含 benchmark-only xrb1 hash）',
      wasmPhaseSumMs: '非重叠顶层阶段耗时之和（C0: chunkRead+aos+columnBuild+encode; C1: chunkRead+columnBuild+encode; C2: columnBuild; C2a: columnBuild+frameInputConvert+encode）',
      phaseOverheadMs: 'wasmTotalMs - wasmPhaseSumMs（frame loop、window/path lookup 等未归入相位的导出开销）',
      xrb1HashMs: 'benchmark-only FNV-1a 校验 hash 耗时，不计入 wasmTotalMs/wasmPhaseSumMs',
      handlerWallMs: 'wasm handler 总耗时（含 prepare_sheet、导出、hash、JSON 构造），首调还含 index wait（另见 indexWaitMs）',
      jsCallWallMs: '主线程发起请求到 worker 返回结果的墙钟时间（含 worker 往返/序列化）',
      nestedPhases: 'C2/C2a 的 directFileIoMs/directScanMs/directSideSortMs 是 columnBuildMs 内部细分，不能再次相加',
      memory: 'wasmLinearMemory* 指 memory.buffer.byteLength 的观测高水位（64KiB pages），不是 allocator live bytes，也不是 JS Buffer/TypedArray 峰值',
    },
    host: { node: process.version, platform: process.platform, arch: process.arch },
    args,
  }
  let invoker = null
  try {
    await ensureWasm()
    let xlsxPath = join(tempDir, 'book.xlsx')
    if (args.file) {
      await copyFile(resolve(process.cwd(), args.file), xlsxPath)
      const info = await stat(xlsxPath)
      metrics.fixture = { generated: false, bytes: info.size, dataset: args.dataset }
    } else if (args.dataset === 'numeric') {
      const { generateLargeXlsx } = await import(
        new URL('../../../scripts/generate-large-xlsx.mjs', import.meta.url)
      )
      const started = now()
      const info = await generateLargeXlsx(xlsxPath, { rows: args.rows, cols: args.cols })
      metrics.fixture = {
        generated: true,
        dataset: 'numeric',
        rows: args.rows,
        cols: args.cols,
        bytes: info.bytes,
        generateMs: round(now() - started),
      }
    } else {
      const { generateMaterializationXlsx } = await import(
        new URL('./generate-materialization-xlsx.mjs', import.meta.url)
      )
      const started = now()
      const info = await generateMaterializationXlsx(xlsxPath, {
        rows: args.rows,
        cols: args.cols,
        dataset: args.dataset,
      })
      metrics.fixture = {
        generated: true,
        dataset: args.dataset,
        rows: args.rows,
        cols: args.cols,
        bytes: info.bytes,
        generateMs: round(now() - started),
      }
    }
    log(`fixture ${metrics.fixture.bytes} bytes, opening wasm in worker ...`)
    const wasmBytes = readFileSync(args.wasm)
    metrics.wasm = {
      path: args.wasm,
      bytes: wasmBytes.length,
      sha256: createHash('sha256').update(wasmBytes).digest('hex'),
    }
    invoker = await createWorkerInvoker(args.wasm, tempDir)
    if (args.preGrowPages > 0) {
      await invoker.grow(args.preGrowPages)
      log(`pre-grow ${args.preGrowPages} pages -> ${round(invoker.memoryBytes() / 1048576, 1)}MB`)
    }
    const openStarted = now()
    const meta = await invoker.invoke({
      command: 'open',
      path: '/tmp/book.xlsx',
      progressive: false,
    })
    metrics.openMs = round(now() - openStarted)
    const sheet = meta.sheets?.[0]
    if (!sheet) throw new Error('workbook has no sheets')
    log(`opened session=${meta.sessionId} sheet=${sheet.name} rows=${sheet.rowCount} cols=${sheet.columnCount}`)
    const rows = args.file ? Math.min(args.rows, sheet.rowCount) : args.rows
    const cols = args.file ? Math.min(args.cols, sheet.columnCount) : args.cols
    const endRow =
      args.endRow !== null && Number.isFinite(args.endRow)
        ? Math.min(args.endRow, sheet.rowCount - 1)
        : (args.file ? sheet.rowCount : rows) - 1
    const endColumn = (args.file ? sheet.columnCount : cols) - 1
    const columns = Array.from({ length: cols }, (_, index) => index)
    const columnTypes = columns.map((column) => ({ column, type: config.columnType(column) }))
    const requestBase = {
      command: 'bench_column_reader',
      sessionId: meta.sessionId,
      sheetId: sheet.id,
      range: { startRow: args.startRow, endRow, startColumn: 0, endColumn },
      columns,
      columnTypes,
      options: args.noStyle ? { ...config.options, includeStyleIndex: false } : config.options,
      batchRows: args.batchRows,
      ...(args.debug ? { debug: true } : {}),
    }

    const variants = args.parityOnly ? ['c0_c2a_parity'] : args.variants
    metrics.order = { shuffle: !args.noShuffle, seed: args.seed }
    metrics.memory = {
      wasmLinearMemoryAfterOpenBytes: invoker.memoryBytes(),
      wasmLinearMemoryHighWaterObservedBytes: invoker.memoryBytes(),
    }
    let firstIndexWaitMs = null
    const results = {}
    for (const variant of variants) results[variant] = { samples: [] }

    const invokeOne = async (variant) => {
      const jsStarted = now()
      const result = await invoker.invoke({ ...requestBase, variant })
      const jsWall = now() - jsStarted
      result.jsCallWallMs = round(jsWall)
      if (typeof result.wasmTotalMs === 'number') {
        result.jsBoundaryOverheadMs = round(jsWall - result.wasmTotalMs)
      }
      if (result.indexWaitMs !== undefined && firstIndexWaitMs === null) {
        firstIndexWaitMs = result.indexWaitMs
      }
      metrics.memory.wasmLinearMemoryHighWaterObservedBytes = Math.max(
        metrics.memory.wasmLinearMemoryHighWaterObservedBytes,
        invoker.memoryBytes(),
      )
      result.wasmLinearMemoryAfterBytes = invoker.memoryBytes()
      return result
    }

    const random = seededRandom(args.seed)
    const failures = []
    const recordFailure = (phase, roundIndex, variant, error) => {
      const message = error instanceof Error ? error.message : String(error)
      failures.push({ phase, round: roundIndex, variant, error: message })
      log(`FAILED ${phase} round=${roundIndex} variant=${variant}: ${message}`)
    }

    if (args.parityOnly) {
      metrics.parityMode = 'full-byte-frame-compare'
      const result = await invokeOne('c0_c2a_parity')
      metrics.parityResult = result
      metrics.results = { c0_c2a_parity: { samples: [result] } }
      metrics.parity = {
        checked: result.frames,
        allEqual: result.allEqual,
        firstMismatchFrame: result.firstMismatchFrame,
        encodedBytes: result.encodedBytes,
        mode: 'per-frame-vec-equality',
      }
      metrics.indexWaitMs = result.indexWaitMs ?? firstIndexWaitMs
      metrics.memory.wasmLinearMemoryHighWaterObservedMb = round(
        metrics.memory.wasmLinearMemoryHighWaterObservedBytes / 1048576,
        1,
      )
      const text = JSON.stringify(metrics, null, 2)
      if (args.out) {
        const outPath = resolve(process.cwd(), args.out)
        await mkdir(dirname(outPath), { recursive: true })
        await writeFile(outPath, `${text}\n`)
        log(`wrote ${outPath}`)
      } else {
        console.log(text)
      }
      if (!result.allEqual) throw new Error(`byte parity mismatch at frame ${result.firstMismatchFrame}`)
      return
    }

    for (let warm = 0; warm < args.warmup; warm += 1) {
      const order = args.noShuffle ? [...variants] : shuffledOrder(variants, random)
      metrics.warmupOrders = metrics.warmupOrders ?? []
      metrics.warmupOrders.push(order)
      for (const variant of order) {
        try {
          const result = await invokeOne(variant)
          log(
            `warmup ${warm + 1}/${args.warmup} ${variant}: wasmTotal=${result.wasmTotalMs}ms phaseSum=${result.wasmPhaseSumMs}ms jsWall=${result.jsCallWallMs}ms`,
          )
        } catch (error) {
          recordFailure('warmup', warm + 1, variant, error)
        }
      }
    }
    metrics.runOrders = []
    for (let roundIndex = 0; roundIndex < args.runs; roundIndex += 1) {
      const order = args.noShuffle ? [...variants] : shuffledOrder(variants, random)
      metrics.runOrders.push(order)
      for (let orderIndex = 0; orderIndex < order.length; orderIndex += 1) {
        const variant = order[orderIndex]
        const beforeMemory = invoker.memoryBytes()
        try {
          const result = await invokeOne(variant)
          result.round = roundIndex + 1
          result.orderIndex = orderIndex
          result.wasmLinearMemoryBeforeBytes = beforeMemory
          results[variant].samples.push(result)
          log(
            `run ${roundIndex + 1}/${args.runs} ${variant}: wasmTotal=${result.wasmTotalMs}ms phaseSum=${result.wasmPhaseSumMs}ms jsWall=${result.jsCallWallMs}ms mem=${round(invoker.memoryBytes() / 1048576, 1)}MB`,
          )
        } catch (error) {
          recordFailure('run', roundIndex + 1, variant, error)
        }
      }
    }
    metrics.failures = failures

    const parity = { checked: 0, hashes: {}, bytes: {} }
    for (const variant of variants) {
      const samples = results[variant].samples
      const total = samples.map((item) => item.wasmTotalMs)
      const phaseSum = samples.map((item) => item.wasmPhaseSumMs)
      const preEncode = samples.map((item) => item.preEncodeMs)
      const convert = samples.map((item) => item.frameInputConvertMs)
      const encode = samples.map((item) => item.encodeMs)
      const hash = samples.map((item) => item.xrb1HashMs)
      const walls = samples.map((item) => item.jsCallWallMs)
      const boundary = samples.map((item) => item.jsBoundaryOverheadMs)
      results[variant].summary = {
        wasmTotalMs: summarize(total),
        wasmPhaseSumMs: summarize(phaseSum),
        preEncodeMs: summarize(preEncode),
        frameInputConvertMs: summarize(convert),
        encodeMs: summarize(encode),
        xrb1HashMs: summarize(hash),
        jsCallWallMs: summarize(walls),
        jsBoundaryOverheadMs: summarize(boundary),
      }
      const hashes = new Set(samples.map((item) => item.xrb1Fnv1a64).filter(Boolean))
      const byteCounts = new Set(samples.map((item) => item.encodedBytes).filter((value) => value > 0))
      if (hashes.size > 0) {
        parity.hashes[variant] = [...hashes]
        parity.bytes[variant] = [...byteCounts]
      }
    }
    const completeVariants = variants.filter((variant) => !['c2', 'c0_load', 'c0_relation'].includes(variant))
    const hashValues = new Set(completeVariants.flatMap((variant) => parity.hashes[variant] ?? []))
    const byteValues = new Set(completeVariants.flatMap((variant) => parity.bytes[variant] ?? []))
    parity.checked = completeVariants.length
    parity.allEqual = completeVariants.length > 0 && hashValues.size === 1 && byteValues.size === 1
    metrics.parity = parity
    metrics.indexWaitMs = firstIndexWaitMs
    metrics.memory.wasmLinearMemoryHighWaterObservedMb = round(
      metrics.memory.wasmLinearMemoryHighWaterObservedBytes / 1048576,
      1,
    )
    metrics.results = results

    const c0 = results.c0?.summary?.wasmTotalMs?.p50Ms
    const c2a = results.c2a?.summary?.wasmTotalMs?.p50Ms
    metrics.delta = {
      c0WasmTotalP50Ms: c0 ?? null,
      c2aWasmTotalP50Ms: c2a ?? null,
      c2aSavingPct: c0 && c2a ? round((1 - c2a / c0) * 100, 2) : null,
    }

    const text = JSON.stringify(metrics, null, 2)
    if (args.out) {
      const outPath = resolve(process.cwd(), args.out)
      await mkdir(dirname(outPath), { recursive: true })
      await writeFile(outPath, `${text}\n`)
      log(`wrote ${outPath}`)
    } else {
      console.log(text)
    }
    if (!parity.allEqual) {
      throw new Error(`XRB1 parity mismatch: ${JSON.stringify(parity)}`)
    }
    if (failures.length > 0) {
      throw new Error(`benchmark runs had ${failures.length} failure(s): ${JSON.stringify(failures.slice(0, 3))}`)
    }
  } catch (error) {
    console.error('[wasm-poc] failed:', error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  } finally {
    if (invoker) await invoker.terminate()
    if (!args.keepTemp) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

await main()
