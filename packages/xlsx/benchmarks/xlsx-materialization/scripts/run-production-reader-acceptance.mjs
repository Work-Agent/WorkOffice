#!/usr/bin/env node
// Production Direct Reader acceptance:
//   --mode parity : exact per-frame XRB1 byte comparison between C0 legacy wasm
//                   and Direct production wasm (streamed through workers).
//   --mode bench  : warmup 3 + formal 20 randomized C0/Direct production export
//                   timing, release profile breakdown, linear memory high-water,
//                   and process JS memory sampling.
// Runtime fixtures are generated deterministically; no binary fixtures are
// committed.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

const here = dirname(fileURLToPath(import.meta.url))
const benchmarkRoot = resolve(here, '..')
const root = resolve(benchmarkRoot, '../../..')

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
    mode: value('--mode', 'parity'),
    dataset: value('--dataset', 'numeric'),
    rows: number('--rows', 500_000),
    cols: number('--cols', 20),
    batchRows: number('--batch-rows', 2048),
    maxBytes: number('--max-bytes', 4 * 1024 * 1024),
    warmup: number('--warmup', 3),
    runs: number('--runs', 20),
    seed: number('--seed', 20261225),
    wasmA: resolve(process.cwd(), value('--wasm-a', join(benchmarkRoot, '../../../../.tmp/xlsx-engine-legacy.wasm'))),
    wasmB: resolve(process.cwd(), value('--wasm-b', join(benchmarkRoot, '../../dist/xlsx-engine.wasm'))),
    file: value('--file', ''),
    out: value('--out', ''),
    keepTemp: flag('--keep-temp'),
    quiet: flag('--quiet'),
  }
}

const args = parseArgs(process.argv.slice(2))
const now = () => performance.now()
const round = (value, digits = 3) => Number(Number(value).toFixed(digits))
const mb = (bytes) => round(bytes / 1048576, 2)
const log = (...parts) => {
  if (!args.quiet) console.error('[prod-accept]', ...parts)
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
  if (dataset === 'rich') {
    const mixed = datasetConfig('mixed')
    return {
      options: mixed.options,
      columnType: (column) => (column === 0 ? 'utf8' : mixed.columnType(column)),
    }
  }
  throw new Error(`unknown dataset: ${dataset}`)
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

function summarize(samples) {
  if (samples.length === 0) return { runs: 0, failures: 0, p50Ms: null, p95Ms: null }
  const sorted = [...samples].sort((a, b) => a - b)
  const pick = (p) => sorted[Math.min(sorted.length - 1, Math.round((sorted.length - 1) * p))]
  const sum = sorted.reduce((total, value) => total + value, 0)
  return {
    runs: sorted.length,
    failures: 0,
    p50Ms: round(pick(0.5)),
    p95Ms: round(pick(0.95)),
    minMs: round(sorted[0]),
    maxMs: round(sorted[sorted.length - 1]),
    meanMs: round(sum / sorted.length),
  }
}

async function generateFixture(filePath, dataset, rows, cols) {
  if (dataset === 'numeric') {
    const { generateLargeXlsx } = await import(
      new URL('../../../scripts/generate-large-xlsx.mjs', import.meta.url)
    )
    return generateLargeXlsx(filePath, { rows, cols })
  }
  const { generateMaterializationXlsx } = await import(
    new URL('./generate-materialization-xlsx.mjs', import.meta.url)
  )
  return generateMaterializationXlsx(filePath, { rows, cols, dataset })
}

async function exportLoop(worker, exportId, maxBytes = 0, options = {}) {
  const memoryBefore = worker.memory()
  const wallStarted = now()
  let wasmTotalMs = 0
  let frames = 0
  let totalBytes = 0
  let runHighWaterBytes = memoryBefore.memoryBytes
  let lastBeforeBytes = memoryBefore.memoryBytes
  let lastAfterBytes = memoryBefore.memoryBytes
  let sessionHighWaterBytes = memoryBefore.sessionHighWaterBytes
  const collectFrames = options.collectFrames === true
  const collected = collectFrames ? [] : null
  const allocBefore = options.withAlloc ? await worker.allocReset() : null
  for (;;) {
    const response = await worker.exportNext(exportId, maxBytes)
    if (!response.frame) {
      return {
        error: response.error ?? { code: 'engine.export-failed', message: 'missing frame' },
        frames,
        totalBytes,
        wasmTotalMs: round(wasmTotalMs),
        jsCallWallMs: round(now() - wallStarted),
        beforeBytes: memoryBefore.memoryBytes,
        afterBytes: lastAfterBytes,
        runHighWaterBytes,
        sessionHighWaterBytes,
        collected,
      }
    }
    wasmTotalMs += response.wasmMs ?? 0
    lastBeforeBytes = response.beforeBytes ?? lastBeforeBytes
    lastAfterBytes = response.afterBytes ?? response.memoryBytes ?? lastAfterBytes
    runHighWaterBytes = Math.max(runHighWaterBytes, lastBeforeBytes, lastAfterBytes, response.memoryBytes ?? 0)
    if (typeof response.sessionHighWaterBytes === 'number') {
      sessionHighWaterBytes = Math.max(sessionHighWaterBytes, response.sessionHighWaterBytes)
    }
    const frame = response.frame
    frames += 1
    totalBytes += frame.byteLength
    if (collectFrames) collected.push(frame)
    const flags = frame[6] | (frame[7] << 8)
    if ((flags & 1) !== 0) break
    if (frames > 100_000) throw new Error('export frame loop exceeded limit')
  }
  const allocAfter = options.withAlloc ? await worker.allocStats() : null
  const allocator =
    options.withAlloc && allocBefore && allocAfter
      ? {
          liveBeforeBytes: allocBefore.liveBytes,
          liveAfterBytes: allocAfter.liveBytes,
          peakBytes: allocAfter.peakBytes,
          totalAllocatedDeltaBytes:
            allocAfter.totalAllocatedBytes - allocBefore.totalAllocatedBytes,
          allocCountDelta: allocAfter.allocCount - allocBefore.allocCount,
          freeCountDelta: allocAfter.freeCount - allocBefore.freeCount,
        }
      : null
  return {
    error: null,
    frames,
    totalBytes,
    wasmTotalMs: round(wasmTotalMs),
    jsCallWallMs: round(now() - wallStarted),
    beforeBytes: memoryBefore.memoryBytes,
    afterBytes: lastAfterBytes,
    runHighWaterBytes,
    sessionHighWaterBytes,
    allocator,
    collected,
  }
}

async function createWorker(wasmPath, workDir) {
  const worker = new Worker(new URL('./production-reader-worker.mjs', import.meta.url), {
    workerData: { wasmPath, workDir },
  })
  let seq = 0
  let memoryBytes = 0
  let sessionHighWaterBytes = 0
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
      sessionHighWaterBytes = message.memoryBytes
      resolveReady(message)
      return
    }
    const entry = pending.get(message?.id)
    if (!entry) return
    pending.delete(message.id)
    if (typeof message.memoryBytes === 'number') memoryBytes = message.memoryBytes
    if (typeof message.sessionHighWaterBytes === 'number') {
      sessionHighWaterBytes = message.sessionHighWaterBytes
    }
    if (!message.ok) {
      const error = new Error(message.error || 'worker request failed')
      error.code = message.code
      entry.reject(error)
    } else if (message.type === 'unused') {
      entry.resolve(message.result)
    } else {
      entry.resolve(message)
    }
  })
  worker.on('error', (error) => failAll(error instanceof Error ? error : new Error(String(error))))
  worker.on('exit', (code) => {
    if (code !== 0 && !exited) failAll(new Error(`production worker exited ${code}`))
  })
  const readyInfo = await ready
  const callRaw = (payload, transferList = []) =>
    new Promise((resolvePromise, rejectPromise) => {
      const id = ++seq
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise })
      worker.postMessage({ id, ...payload }, transferList)
    })
  return {
    readyInfo,
    invoke: async (request) => {
      const response = await callRaw({ type: 'invoke', request })
      return response.result
    },
    exportNext: async (exportId, maxBytes = 0) => {
      const response = await callRaw({ type: 'exportNext', exportId, maxBytes })
      return response
    },
    allocReset: async () => {
      const response = await callRaw({ type: 'allocReset' })
      return response.result
    },
    allocStats: async () => {
      const response = await callRaw({ type: 'allocStats' })
      return response.result
    },
    memory: () => ({ memoryBytes, sessionHighWaterBytes }),
    terminate: async () => {
      exited = true
      await worker.terminate().catch(() => undefined)
    },
  }
}

function beginRequest(meta, sheet, dataset, config, rows, cols, batchRows, maxBytes) {
  const columnTypes = Array.from({ length: cols }, (_, column) => ({
    column,
    type: config.columnType(column),
  }))
  return {
    command: 'export_relation_begin',
    sessionId: meta.sessionId,
    sheetId: sheet.id,
    range: { startRow: 0, endRow: rows - 1, startColumn: 0, endColumn: cols - 1 },
    options: config.options,
    columnTypes,
    batchRows,
    maxBytes,
  }
}

function describeFrame(frame) {
  if (!frame) return null
  return {
    bytes: frame.byteLength,
    last: ((frame[6] | (frame[7] << 8)) & 1) !== 0,
  }
}

async function runParity(workRoot, fixturePath, fixtureInfo) {
  const config = datasetConfig(args.dataset)
  const workA = join(workRoot, 'parity-a')
  const workB = join(workRoot, 'parity-b')
  await mkdir(workA, { recursive: true })
  await mkdir(workB, { recursive: true })
  await copyFile(fixturePath, join(workA, 'book.xlsx'))
  await copyFile(fixturePath, join(workB, 'book.xlsx'))
  const workerA = await createWorker(args.wasmA, workA)
  const workerB = await createWorker(args.wasmB, workB)
  const metrics = {
    phase: 'production-direct-reader-parity',
    mode: 'exact-per-frame-bytes',
    dataset: args.dataset,
    rows: args.rows,
    cols: args.cols,
    fixture: fixtureInfo,
    wasmA: { path: args.wasmA, sha256: createHash('sha256').update(await readFile(args.wasmA)).digest('hex') },
    wasmB: { path: args.wasmB, sha256: createHash('sha256').update(await readFile(args.wasmB)).digest('hex') },
    abi: { a: workerA.readyInfo?.abiVersion ?? null, b: workerB.readyInfo?.abiVersion ?? null },
  }
  try {
    const metaA = await workerA.invoke({ command: 'open', path: '/tmp/book.xlsx', progressive: false })
    const metaB = await workerB.invoke({ command: 'open', path: '/tmp/book.xlsx', progressive: false })
    const sheetA = metaA.sheets?.[0]
    const sheetB = metaB.sheets?.[0]
    assert.ok(sheetA && sheetB)
    const rows = Math.min(args.rows, sheetA.rowCount, sheetB.rowCount)
    const cols = Math.min(args.cols, sheetA.columnCount, sheetB.columnCount)
    const descA = await workerA.invoke(beginRequest(metaA, sheetA, args.dataset, config, rows, cols, args.batchRows, args.maxBytes))
    const descB = await workerB.invoke(beginRequest(metaB, sheetB, args.dataset, config, rows, cols, args.batchRows, args.maxBytes))
    let checked = 0
    let encodedBytes = 0
    let mismatchFrame = null
    for (let index = 0; index < 100_000; index += 1) {
      const [a, b] = await Promise.all([
        workerA.exportNext(descA.exportId, 0),
        workerB.exportNext(descB.exportId, 0),
      ])
      if (!a.frame || !b.frame) {
        throw new Error(
          `parity export failed frame=${index}: A=${JSON.stringify(a.error)} B=${JSON.stringify(b.error)}`,
        )
      }
      const left = Buffer.from(a.frame.buffer, a.frame.byteOffset, a.frame.byteLength)
      const right = Buffer.from(b.frame.buffer, b.frame.byteOffset, b.frame.byteLength)
      if (!left.equals(right)) {
        mismatchFrame = index
        break
      }
      checked += 1
      encodedBytes += left.byteLength
      const lastA = describeFrame(a.frame)?.last ?? false
      const lastB = describeFrame(b.frame)?.last ?? false
      assert.equal(lastA, lastB, `frame ${index} last flag mismatch`)
      if (lastA) break
    }
    await workerA.invoke({ command: 'export_relation_release', exportId: descA.exportId })
    await workerB.invoke({ command: 'export_relation_release', exportId: descB.exportId })
    metrics.parity = { checked, encodedBytes, allEqual: mismatchFrame === null, firstMismatchFrame: mismatchFrame }
    log(`parity ${args.dataset}: checked=${checked} bytes=${encodedBytes} allEqual=${metrics.parity.allEqual}`)
    if (mismatchFrame !== null) throw new Error(`parity mismatch at frame ${mismatchFrame}`)
    return metrics
  } finally {
    await workerA.terminate()
    await workerB.terminate()
  }
}

async function runBench(workRoot, fixturePath, fixtureInfo) {
  const config = datasetConfig(args.dataset)
  const workA = join(workRoot, 'bench-a')
  const workB = join(workRoot, 'bench-b')
  await mkdir(workA, { recursive: true })
  await mkdir(workB, { recursive: true })
  await copyFile(fixturePath, join(workA, 'book.xlsx'))
  await copyFile(fixturePath, join(workB, 'book.xlsx'))
  const workerA = await createWorker(args.wasmA, workA)
  const workerB = await createWorker(args.wasmB, workB)
  const variants = {
    c0: { worker: workerA, wasm: args.wasmA, label: 'legacy-c0' },
    direct: { worker: workerB, wasm: args.wasmB, label: 'direct' },
  }
  const metrics = {
    phase: 'production-direct-reader-benchmark',
    dataset: args.dataset,
    rows: args.rows,
    cols: args.cols,
    batchRows: args.batchRows,
    maxBytes: args.maxBytes,
    warmup: args.warmup,
    runs: args.runs,
    seed: args.seed,
    fixture: fixtureInfo,
    timingDefinitions: {
      wasmTotalMs: 'worker 内 export_relation_next 完整循环墙钟（含 copyOut/free 与帧解析，不含 begin/release/worker IPC）',
      jsCallWallMs: '主线程发起 benchExport 到 worker 返回的端到端墙钟（不含 hash/解码/Arrow/DuckDB）',
      profile: 'release_export profile：loadMs=Direct Reader/旧 load+build，relationMs=旧 build_relation_input（Direct 为 0），encodeMs=XRB1 编码；direct 为 Direct 细项（scan 含流式解析/校验/列构建；richJson 是 scan 的子集）',
      wasmLinearMemory: 'memory.buffer.byteLength 观测高水位，不等于 allocator live bytes 或 JS Buffer 峰值',
    },
    host: { node: process.version, platform: process.platform, arch: process.arch },
    memory: {
      jsProcess: {
        definition: 'process.memoryUsage() 采样峰值（整个 Node 进程含两个 worker，不能当作单 worker allocator live bytes）',
        peakArrayBuffersBytes: 0,
        peakHeapUsedBytes: 0,
        peakExternalBytes: 0,
        peakRssBytes: 0,
        samples: 0,
      },
      wasmLinear: {},
    },
    wasms: {},
  }
  let jsSampler = null
  const sampleJsMemory = () => {
    const usage = process.memoryUsage()
    const memory = metrics.memory.jsProcess
    memory.samples += 1
    memory.peakArrayBuffersBytes = Math.max(memory.peakArrayBuffersBytes, usage.arrayBuffers ?? 0)
    memory.peakHeapUsedBytes = Math.max(memory.peakHeapUsedBytes, usage.heapUsed)
    memory.peakExternalBytes = Math.max(memory.peakExternalBytes, usage.external)
    memory.peakRssBytes = Math.max(memory.peakRssBytes, usage.rss)
  }
  try {
    for (const [name, variant] of Object.entries(variants)) {
      const bytes = await readFile(variant.wasm)
      metrics.wasms[name] = {
        path: variant.wasm,
        label: variant.label,
        size: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        abiVersion: variant.worker.readyInfo?.abiVersion ?? null,
      }
    }
    const openStarted = now()
    const metaA = await workerA.invoke({ command: 'open', path: '/tmp/book.xlsx', progressive: false })
    const metaB = await workerB.invoke({ command: 'open', path: '/tmp/book.xlsx', progressive: false })
    const sheetA = metaA.sheets?.[0]
    const sheetB = metaB.sheets?.[0]
    assert.ok(sheetA && sheetB)
    const rows = Math.min(args.rows, sheetA.rowCount, sheetB.rowCount)
    const cols = Math.min(args.cols, sheetA.columnCount, sheetB.columnCount)
    metrics.openWallMs = round(now() - openStarted)
    metrics.range = { rows, cols }

    const preIndex = {}
    for (const name of ['c0', 'direct']) {
      const variant = variants[name]
      const meta = name === 'c0' ? metaA : metaB
      const sheet = name === 'c0' ? sheetA : sheetB
      const desc = await variant.worker.invoke(
        beginRequest(meta, sheet, args.dataset, config, rows, cols, args.batchRows, args.maxBytes),
      )
      const result = await exportLoop(variant.worker, desc.exportId, 0)
      if (result.error) throw new Error(`${name} pre-index export failed: ${JSON.stringify(result.error)}`)
      const released = await variant.worker.invoke({
        command: 'export_relation_release',
        exportId: desc.exportId,
      })
      preIndex[name] = {
        wasmTotalMs: result.wasmTotalMs,
        jsCallWallMs: result.jsCallWallMs,
        frames: result.frames,
        bytes: result.totalBytes,
        profile: released?.profile ?? null,
      }
    }
    metrics.preIndex = preIndex
    log(`preIndex c0=${preIndex.c0.wasmTotalMs}ms direct=${preIndex.direct.wasmTotalMs}ms`)

    const random = seededRandom(args.seed)
    const orderVariants = ['c0', 'direct']
    const recordFailure = (phase, roundIndex, variant, error) => {
      const failure = {
        phase,
        round: roundIndex,
        variant,
        error: error instanceof Error ? error.message : String(error),
      }
      metrics.failures.push(failure)
      log(`FAILED ${phase} round=${roundIndex} ${variant}: ${failure.error}`)
    }
    metrics.failures = []
    const invokeOne = async (name, phase, roundIndex, orderIndex) => {
      const variant = variants[name]
      const meta = name === 'c0' ? metaA : metaB
      const sheet = name === 'c0' ? sheetA : sheetB
      const desc = await variant.worker.invoke(
        beginRequest(meta, sheet, args.dataset, config, rows, cols, args.batchRows, args.maxBytes),
      )
      const result = await exportLoop(variant.worker, desc.exportId, 0)
      if (result.error) throw new Error(`${name} export failed: ${JSON.stringify(result.error)}`)
      const released = await variant.worker.invoke({
        command: 'export_relation_release',
        exportId: desc.exportId,
      })
      const memory = variant.worker.memory()
      const sample = {
        phase,
        round: roundIndex,
        orderIndex,
        variant: name,
        wasmTotalMs: result.wasmTotalMs,
        jsCallWallMs: result.jsCallWallMs,
        frames: result.frames,
        bytes: result.totalBytes,
        memoryBeforeBytes: result.beforeBytes,
        memoryAfterBytes: result.afterBytes,
        runHighWaterBytes: result.runHighWaterBytes,
        sessionHighWaterBytes: result.sessionHighWaterBytes ?? memory.sessionHighWaterBytes,
        allocator: result.allocator ?? null,
        profile: released?.profile ?? null,
      }
      return sample
    }

    metrics.warmupOrders = []
    metrics.warmupSamples = []
    for (let warm = 0; warm < args.warmup; warm += 1) {
      const order = shuffledOrder(orderVariants, random)
      metrics.warmupOrders.push(order)
      for (let orderIndex = 0; orderIndex < order.length; orderIndex += 1) {
        const name = order[orderIndex]
        try {
          const sample = await invokeOne(name, 'warmup', warm + 1, orderIndex)
          metrics.warmupSamples.push(sample)
          log(`warmup ${warm + 1}/${args.warmup} ${name}: wasm=${sample.wasmTotalMs}ms js=${sample.jsCallWallMs}ms`)
        } catch (error) {
          recordFailure('warmup', warm + 1, name, error)
        }
      }
    }
    metrics.runOrders = []
    const samples = { c0: [], direct: [] }
    jsSampler = setInterval(sampleJsMemory, 50)
    jsSampler.unref?.()
    for (let roundIndex = 0; roundIndex < args.runs; roundIndex += 1) {
      const order = shuffledOrder(orderVariants, random)
      metrics.runOrders.push(order)
      for (let orderIndex = 0; orderIndex < order.length; orderIndex += 1) {
        const name = order[orderIndex]
        const beforeMemory = variants[name].worker.memory()
        try {
          const sample = await invokeOne(name, 'formal', roundIndex + 1, orderIndex)
          sample.sessionHighWaterBeforeBytes = beforeMemory.sessionHighWaterBytes
          samples[name].push(sample)
          log(
            `run ${roundIndex + 1}/${args.runs} ${name}: wasm=${sample.wasmTotalMs}ms js=${sample.jsCallWallMs}ms memHigh=${mb(sample.sessionHighWaterBytes)}MB`,
          )
        } catch (error) {
          recordFailure('formal', roundIndex + 1, name, error)
        }
      }
    }
    sampleJsMemory()
    metrics.rawSamples = samples
    const summaries = {}
    for (const name of orderVariants) {
      const list = samples[name]
      const profileSamples = list.map((sample) => sample.profile ?? {})
      const directSamples = profileSamples.map((profile) => profile.direct ?? {})
      summaries[name] = {
        wasmTotalMs: summarize(list.map((sample) => sample.wasmTotalMs)),
        jsCallWallMs: summarize(list.map((sample) => sample.jsCallWallMs)),
        loadMs: summarize(profileSamples.map((profile) => profile.loadMs ?? 0)),
        relationMs: summarize(profileSamples.map((profile) => profile.relationMs ?? 0)),
        encodeMs: summarize(profileSamples.map((profile) => profile.encodeMs ?? 0)),
        directChunkIoMs: name === 'direct' ? summarize(directSamples.map((profile) => profile.chunkIoMs ?? 0)) : null,
        directScanMs: name === 'direct' ? summarize(directSamples.map((profile) => profile.scanMs ?? 0)) : null,
        directRichJsonMs: name === 'direct' ? summarize(directSamples.map((profile) => profile.richJsonMs ?? 0)) : null,
        directSideSortMs: name === 'direct' ? summarize(directSamples.map((profile) => profile.sideSortMs ?? 0)) : null,
        directConvertMs: name === 'direct' ? summarize(directSamples.map((profile) => profile.convertMs ?? 0)) : null,
        compatFallbacks: list.filter((sample) => sample.profile?.direct?.compatFallback).length,
        linearMemoryRunHighWaterBytes: Math.max(0, ...list.map((sample) => sample.runHighWaterBytes)),
        linearMemorySessionHighWaterBytes: Math.max(0, ...list.map((sample) => sample.sessionHighWaterBytes)),
        runBytes: new Set(list.map((sample) => sample.bytes)).size === 1 ? list[0]?.bytes ?? null : null,
        frames: new Set(list.map((sample) => sample.frames)).size === 1 ? list[0]?.frames ?? null : null,
      }
    }
    metrics.summary = summaries
    metrics.memory.wasmLinear = {
      c0: {
        runHighWaterBytes: summaries.c0.linearMemoryRunHighWaterBytes,
        sessionHighWaterBytes: summaries.c0.linearMemorySessionHighWaterBytes,
      },
      direct: {
        runHighWaterBytes: summaries.direct.linearMemoryRunHighWaterBytes,
        sessionHighWaterBytes: summaries.direct.linearMemorySessionHighWaterBytes,
      },
    }
    metrics.memory.jsProcess.peakArrayBuffersMb = mb(metrics.memory.jsProcess.peakArrayBuffersBytes)
    metrics.memory.jsProcess.peakRssMb = mb(metrics.memory.jsProcess.peakRssBytes)
    const c0 = summaries.c0.wasmTotalMs.p50Ms
    const direct = summaries.direct.wasmTotalMs.p50Ms
    metrics.delta = {
      c0WasmP50Ms: c0,
      directWasmP50Ms: direct,
      wasmSavingPct: c0 && direct ? round((1 - direct / c0) * 100, 2) : null,
      c0JsP50Ms: summaries.c0.jsCallWallMs.p50Ms,
      directJsP50Ms: summaries.direct.jsCallWallMs.p50Ms,
      jsSavingPct:
        summaries.c0.jsCallWallMs.p50Ms && summaries.direct.jsCallWallMs.p50Ms
          ? round((1 - summaries.direct.jsCallWallMs.p50Ms / summaries.c0.jsCallWallMs.p50Ms) * 100, 2)
          : null,
    }
    log(`bench ${args.dataset}: c0=${c0}ms direct=${direct}ms savings=${metrics.delta.wasmSavingPct}%`)
    if (metrics.failures.length > 0) {
      throw new Error(`benchmark had ${metrics.failures.length} failure(s)`)
    }
    return metrics
  } finally {
    if (jsSampler) clearInterval(jsSampler)
    await workerA.terminate()
    await workerB.terminate()
  }
}

async function runMemory(workRoot, fixturePath, fixtureInfo) {
  const config = datasetConfig(args.dataset)
  const workDir = join(workRoot, 'memory')
  await mkdir(workDir, { recursive: true })
  await copyFile(fixturePath, join(workDir, 'book.xlsx'))
  const worker = await createWorker(args.wasmB, workDir)
  const wasmBytes = await readFile(args.wasmB)
  const metrics = {
    phase: 'production-direct-reader-memory',
    mode: 'single-artifact',
    dataset: args.dataset,
    rows: args.rows,
    cols: args.cols,
    batchRows: args.batchRows,
    maxBytes: args.maxBytes,
    warmup: args.warmup,
    runs: args.runs,
    seed: args.seed,
    fixture: fixtureInfo,
    wasm: {
      path: args.wasmB,
      size: wasmBytes.byteLength,
      sha256: createHash('sha256').update(wasmBytes).digest('hex'),
      abiVersion: worker.readyInfo?.abiVersion ?? null,
      allocProfile: worker.readyInfo?.allocProfile === true,
    },
    definitions: {
      wasmLinearMemory:
        'memory.buffer.byteLength 观测高水位（非 allocator live bytes）',
      rustAllocator:
        'alloc-profile 构建的 #[global_allocator] counters：live=当前分配字节、peak=单次 export 循环峰值、totalAllocated=运行期间累计分配字节（含临时对象；仅 Direct 验收构建）',
      jsProcess:
        'process.memoryUsage() 采样峰值（单个 worker）；arrayBuffers/external/heapUsed/rss 不是 Rust allocator live bytes',
    },
    memory: {
      wasmLinear: { runHighWaterBytes: 0, sessionHighWaterBytes: 0 },
      rustAllocator: {
        runPeakBytes: 0,
        liveAfterExportBytes: 0,
        liveAfterReleaseBytes: 0,
        maxTotalAllocatedDeltaBytes: 0,
        maxAllocCountDelta: 0,
      },
      jsProcess: {
        peakArrayBuffersBytes: 0,
        peakHeapUsedBytes: 0,
        peakExternalBytes: 0,
        peakRssBytes: 0,
        samples: 0,
      },
    },
  }
  let jsSampler = null
  const sampleJsMemory = () => {
    const usage = process.memoryUsage()
    const memory = metrics.memory.jsProcess
    memory.samples += 1
    memory.peakArrayBuffersBytes = Math.max(memory.peakArrayBuffersBytes, usage.arrayBuffers ?? 0)
    memory.peakHeapUsedBytes = Math.max(memory.peakHeapUsedBytes, usage.heapUsed)
    memory.peakExternalBytes = Math.max(memory.peakExternalBytes, usage.external)
    memory.peakRssBytes = Math.max(memory.peakRssBytes, usage.rss)
  }
  try {
    const meta = await worker.invoke({ command: 'open', path: '/tmp/book.xlsx', progressive: false })
    const sheet = meta.sheets?.[0]
    assert.ok(sheet)
    const rows = Math.min(args.rows, sheet.rowCount)
    const cols = Math.min(args.cols, sheet.columnCount)
    const pre = await worker.invoke(
      beginRequest(meta, sheet, args.dataset, config, rows, cols, args.batchRows, args.maxBytes),
    )
    const preResult = await exportLoop(worker, pre.exportId, 0)
    if (preResult.error) throw new Error(`memory pre-index failed: ${JSON.stringify(preResult.error)}`)
    await worker.invoke({ command: 'export_relation_release', exportId: pre.exportId })
    metrics.preIndexWasMs = preResult.wasmTotalMs

    const runOne = async (phase, roundIndex) => {
      const desc = await worker.invoke(
        beginRequest(meta, sheet, args.dataset, config, rows, cols, args.batchRows, args.maxBytes),
      )
      const result = await exportLoop(worker, desc.exportId, 0, { withAlloc: true })
      if (result.error) throw new Error(`memory export failed: ${JSON.stringify(result.error)}`)
      const released = await worker.invoke({ command: 'export_relation_release', exportId: desc.exportId })
      const afterRelease = await worker.allocStats()
      return {
        phase,
        round: roundIndex,
        wasmTotalMs: result.wasmTotalMs,
        jsCallWallMs: result.jsCallWallMs,
        frames: result.frames,
        bytes: result.totalBytes,
        runHighWaterBytes: result.runHighWaterBytes,
        sessionHighWaterBytes: result.sessionHighWaterBytes,
        allocator: result.allocator
          ? { ...result.allocator, liveAfterReleaseBytes: afterRelease?.liveBytes ?? null }
          : null,
        profile: released?.profile ?? null,
      }
    }
    jsSampler = setInterval(sampleJsMemory, 50)
    jsSampler.unref?.()
    for (let warm = 0; warm < args.warmup; warm += 1) {
      const sample = await runOne('warmup', warm + 1)
      log(`memory warmup ${warm + 1}/${args.warmup}: wasm=${sample.wasmTotalMs}ms`)
    }
    const samples = []
    for (let roundIndex = 0; roundIndex < args.runs; roundIndex += 1) {
      const sample = await runOne('formal', roundIndex + 1)
      samples.push(sample)
      log(`memory run ${roundIndex + 1}/${args.runs}: wasm=${sample.wasmTotalMs}ms`)
    }
    sampleJsMemory()
    metrics.samples = samples
    const directProfiles = samples.map((sample) => sample.profile?.direct ?? {})
    metrics.summary = {
      wasmTotalMs: summarize(samples.map((sample) => sample.wasmTotalMs)),
      jsCallWallMs: summarize(samples.map((sample) => sample.jsCallWallMs)),
      frames: new Set(samples.map((sample) => sample.frames)).size === 1 ? samples[0]?.frames ?? null : null,
      bytes: new Set(samples.map((sample) => sample.bytes)).size === 1 ? samples[0]?.bytes ?? null : null,
      directChunkIoMs: summarize(directProfiles.map((profile) => profile.chunkIoMs ?? 0)),
      directScanMs: summarize(directProfiles.map((profile) => profile.scanMs ?? 0)),
      directRichJsonMs: summarize(directProfiles.map((profile) => profile.richJsonMs ?? 0)),
      directSideSortMs: summarize(directProfiles.map((profile) => profile.sideSortMs ?? 0)),
      directConvertMs: summarize(directProfiles.map((profile) => profile.convertMs ?? 0)),
    }
    metrics.memory.wasmLinear.runHighWaterBytes = Math.max(0, ...samples.map((sample) => sample.runHighWaterBytes))
    metrics.memory.wasmLinear.sessionHighWaterBytes = Math.max(0, ...samples.map((sample) => sample.sessionHighWaterBytes))
    const allocSamples = samples.map((sample) => sample.allocator).filter(Boolean)
    if (allocSamples.length > 0) {
      metrics.memory.rustAllocator = {
        runPeakBytes: Math.max(...allocSamples.map((sample) => sample.peakBytes)),
        liveAfterExportBytes: Math.max(...allocSamples.map((sample) => sample.liveAfterBytes)),
        liveAfterReleaseBytes: Math.max(
          ...allocSamples.map((sample) => sample.liveAfterReleaseBytes ?? 0),
        ),
        maxTotalAllocatedDeltaBytes: Math.max(
          ...allocSamples.map((sample) => sample.totalAllocatedDeltaBytes),
        ),
        maxAllocCountDelta: Math.max(...allocSamples.map((sample) => sample.allocCountDelta)),
      }
    }
    metrics.memory.jsProcess.peakArrayBuffersMb = mb(metrics.memory.jsProcess.peakArrayBuffersBytes)
    metrics.memory.jsProcess.peakRssMb = mb(metrics.memory.jsProcess.peakRssBytes)
    metrics.memory.jsProcess.peakHeapUsedMb = mb(metrics.memory.jsProcess.peakHeapUsedBytes)
    metrics.memory.wasmLinear.runHighWaterMb = mb(metrics.memory.wasmLinear.runHighWaterBytes)
    metrics.memory.wasmLinear.sessionHighWaterMb = mb(metrics.memory.wasmLinear.sessionHighWaterBytes)
    metrics.memory.rustAllocator.runPeakMb = mb(metrics.memory.rustAllocator.runPeakBytes)
    log(`memory ${args.dataset}: wasmHigh=${metrics.memory.wasmLinear.runHighWaterMb}MB allocPeak=${metrics.memory.rustAllocator.runPeakMb}MB jsAB=${metrics.memory.jsProcess.peakArrayBuffersMb}MB`)
    return metrics
  } finally {
    if (jsSampler) clearInterval(jsSampler)
    await worker.terminate()
  }
}

async function main() {
  const workRoot = await mkdtemp(join(tmpdir(), 'xlsx-prod-accept-'))
  const fixturePath = args.file ? resolve(process.cwd(), args.file) : join(workRoot, 'book.xlsx')
  try {
    let fixtureInfo
    if (!args.file) {
      const started = now()
      const generated = await generateFixture(fixturePath, args.dataset, args.rows, args.cols)
      fixtureInfo = {
        generated: true,
        dataset: args.dataset,
        rows: generated.rows ?? args.rows,
        cols: generated.cols ?? args.cols,
        bytes: generated.bytes,
        generateMs: round(now() - started),
      }
      log(`generated ${args.dataset} ${fixtureInfo.rows}x${fixtureInfo.cols} ${mb(fixtureInfo.bytes)}MB`)
    } else {
      const info = await stat(fixturePath)
      fixtureInfo = { generated: false, dataset: args.dataset, path: fixturePath, bytes: info.size }
    }
    const metrics =
      args.mode === 'parity'
        ? await runParity(workRoot, fixturePath, fixtureInfo)
        : args.mode === 'memory'
          ? await runMemory(workRoot, fixturePath, fixtureInfo)
          : await runBench(workRoot, fixturePath, fixtureInfo)
    metrics.generatedAt = new Date().toISOString()
    const text = `${JSON.stringify(metrics, null, 2)}\n`
    if (args.out) {
      const outPath = resolve(process.cwd(), args.out)
      await mkdir(dirname(outPath), { recursive: true })
      await writeFile(outPath, text)
      log(`wrote ${outPath}`)
    } else {
      console.log(text)
    }
  } finally {
    if (!args.keepTemp) await rm(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {})
  }
}

main().catch((error) => {
  console.error('[prod-accept] failed:', error instanceof Error ? error.stack || error.message : String(error))
  process.exitCode = 1
})
