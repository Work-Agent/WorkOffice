#!/usr/bin/env node
// Production lifecycle verification for Task A:
// - Arrow direct vector buffer sharing + IPC copied ownership
// - Relation does not retain XRB1 frames
// - DuckDbEngine registration does not retain Relation JS payload
// - Relation LRU-style eviction releases payload
// - repeated register + failed register recovery does not accumulate JS retained data
// Run with: node --expose-gc .../verify-production-lifecycle.mjs

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { RESULTS_DIR, mb, round } from '../downstream/common.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')
const repoRoot = resolve(root, '../..')
const now = () => performance.now()

// helper encoder lives under packages/xlsx/tests/helpers; import directly from repo path
const helperUrl = pathToFileURL(join(root, 'tests/helpers/xrb1-encoder.mjs')).href
const helper = await import(helperUrl)

const tempDir = await mkdtemp(join(root, '.tmp', 'prod-lifecycle-'))
const bundlePath = join(tempDir, 'bundle.mjs')
const entry = [
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1-arrow.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/relation.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/duckdb.ts').replace(/\\/g, '/'))};`,
].join('\n')
await build({
  stdin: { contents: entry, resolveDir: root, loader: 'ts' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile: bundlePath,
  external: ['node:*'],
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  logLevel: 'silent',
})
const mod = await import(pathToFileURL(bundlePath).href)
const arrow = mod.arrow

async function forceGc(turns = 8) {
  for (let i = 0; i < turns; i += 1) {
    if (typeof global.gc === 'function') global.gc()
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5))
  }
}

function snapshot() {
  const usage = process.memoryUsage()
  return {
    rssMb: mb(usage.rss),
    heapUsedMb: mb(usage.heapUsed),
    heapTotalMb: mb(usage.heapTotal),
    externalMb: mb(usage.external),
    arrayBuffersMb: mb(usage.arrayBuffers),
    rssBytes: usage.rss,
    heapUsedBytes: usage.heapUsed,
    externalBytes: usage.external,
    arrayBuffersBytes: usage.arrayBuffers,
  }
}

function makeNumericFrames(rows = 3000, batchRows = 500) {
  const schema = [{ ordinal: 0, sourceColumn: 0, name: 'c0', type: 'float64' }]
  const frames = []
  let seq = 0
  for (let start = 0; start < rows; start += batchRows) {
    const count = Math.min(batchRows, rows - start)
    const values = Array.from({ length: count }, (_, i) => start + i + 0.5)
    frames.push(
      helper.encodeXrb1Frame({
        sequence: seq,
        rowOffset: start,
        last: start + count >= rows,
        columns: [{ name: 'c0', type: 'float64', sourceColumn: 0, values }],
      }),
    )
    seq += 1
  }
  const descriptor = {
    sheetId: 's',
    sheetName: 'S',
    range: { startRow: 0, endRow: rows - 1, startColumn: 0, endColumn: 0 },
    date1904: false,
    totalRows: rows,
    columns: schema,
  }
  return { frames, schema, descriptor, rows }
}

function makeMixedFailureFrames() {
  const schema = [{ ordinal: 0, sourceColumn: 0, name: 'm', type: 'mixed' }]
  const frameA = helper.encodeXrb1Frame({
    sequence: 0,
    rowOffset: 0,
    last: false,
    columns: [{ name: 'm', type: 'mixed', sourceColumn: 0, kinds: [1, 1], values: [1.5, 2.5] }],
  })
  const frameB = helper.encodeXrb1Frame({
    sequence: 1,
    rowOffset: 2,
    last: true,
    columns: [{ name: 'm', type: 'mixed', sourceColumn: 0, kinds: [4, 4], values: ['x', 'y'] }],
  })
  const descriptor = {
    sheetId: 's',
    sheetName: 'S',
    range: { startRow: 0, endRow: 3, startColumn: 0, endColumn: 0 },
    date1904: false,
    totalRows: 4,
    columns: schema,
  }
  return { frames: [frameA, frameB], schema, descriptor }
}

function decodeFrames(frames, schema) {
  return frames.map((frame) =>
    mod.decodeXrb1Frame(frame, {
      descriptor: { columns: schema },
      rangeStartRow: 0,
      maxBytes: frame.byteLength,
    }),
  )
}

function createArrowLease() {
  const { frames, schema } = makeNumericFrames(4, 4)
  const batch = decodeFrames([frames[0]], [
    { ordinal: 0, sourceColumn: 0, name: 'c0', type: 'float64' },
  ])[0]
  const built = mod.columnarBatchToArrowTable(batch, { columns: schema })
  const vectorData = built.table.getChildAt(0).data[0]
  const shared = vectorData.values.buffer === batch.columns[0].values.buffer
  const ipc = arrow.tableToIPC(built.table, 'stream')
  return {
    shared,
    ipc,
    ipcBytes: ipc.byteLength,
    weakValues: new WeakRef(batch.columns[0].values),
  }
}

function createRelationLease(name = 'lifecycle_rel') {
  const { frames, schema, descriptor } = makeNumericFrames(2000, 500)
  const batches = decodeFrames(frames, schema)
  const relation = mod.buildRelation({
    name,
    ref: `file:///${name}.xlsx`,
    contentHash: '1'.repeat(64),
    descriptor,
    batches,
  })
  return {
    relation,
    weakFrame: new WeakRef(frames[0]),
    weakValues: new WeakRef(batches[0].columns[0].values),
  }
}

function createLruLease(name) {
  const { frames, schema, descriptor } = makeNumericFrames(1000, 500)
  const batches = decodeFrames(frames, schema)
  const relation = mod.buildRelation({
    name,
    ref: `file:///${name}.xlsx`,
    contentHash: '2'.repeat(64),
    descriptor,
    batches,
  })
  return { relation, weakValues: new WeakRef(batches[0].columns[0].values) }
}

async function runRegisterCycle(engine, cycle) {
  const { frames, schema, descriptor } = makeNumericFrames(1200, 600)
  const batches = decodeFrames(frames, schema)
  const relation = mod.buildRelation({
    name: `repeat_${cycle}`,
    ref: 'file:///repeat.xlsx',
    contentHash: '3'.repeat(64),
    descriptor,
    batches,
  })
  const weakValues = new WeakRef(batches[0].columns[0].values)
  await engine.registerRelation(relation)
  return weakValues
}

async function registerFreshRelation(engine, name) {
  const lease = createRelationLease(name)
  const info = await engine.registerRelation(lease.relation)
  return { info, weakFrame: lease.weakFrame, weakValues: lease.weakValues }
}

async function runFailCycle(engine, cycle, mixedBuilder, mixedSchema) {
  const mixed = mixedBuilder()
  const batches = decodeFrames(mixed.frames, mixedSchema)
  const relation = mod.buildRelation({
    name: `fail_cycle_${cycle}`,
    ref: 'file:///fail.xlsx',
    contentHash: '4'.repeat(64),
    descriptor: mixed.descriptor,
    batches,
  })
  const weakValues = new WeakRef(batches[0].columns[0].values)
  await engine.registerRelation(relation).catch(() => undefined)
  return weakValues
}

async function main() {
  await mkdir(RESULTS_DIR, { recursive: true })
  const report = {
    protocol: 'xlsx-lifecycle-verification-v1',
    generatedAt: new Date().toISOString(),
    gc: typeof global.gc === 'function' ? 'exposed' : 'not-exposed',
    checks: {},
    memory: { samples: [] },
    allPassed: true,
  }
  const fail = (name, detail) => {
    report.allPassed = false
    report.checks[name] = { passed: false, detail }
    console.error(`[lifecycle] FAIL ${name}: ${detail}`)
  }
  const pass = (name, detail) => {
    report.checks[name] = { passed: true, detail }
  }
  if (typeof global.gc !== 'function') {
    console.error('[lifecycle] 必须使用 --expose-gc 运行')
    process.exit(2)
  }
  let engine = null
  try {
    // 1) Arrow direct numeric buffer sharing + IPC copied ownership
    {
      let ipc
      let weakValues
      {
        const lease = createArrowLease()
        report.checks.arrowBufferShared = {
          passed: lease.shared,
          detail: { valuesShared: lease.shared, ipcBytes: lease.ipcBytes },
        }
        ipc = lease.ipc
        weakValues = lease.weakValues
      }
      await forceGc()
      const collected = weakValues.deref() === undefined
      if (collected) pass('arrowVectorReleasedAfterBatchDrop', { collected })
      else fail('arrowVectorReleasedAfterBatchDrop', 'ColumnarBatch values 仍被引用')
      // IPC 是复制后的独立 buffer：batch/Arrow Vector 释放后仍可解析。
      const parsed = arrow.tableFromIPC(ipc)
      const rows = parsed.toArray().map((row) => row.toJSON())
      const ipcAlive = rows.length === 4 && rows[0].c0 === 0.5 && rows[3].c0 === 3.5
      if (ipcAlive) pass('ipcCopiedAndParseableAfterBatchDrop', { rows })
      else fail('ipcCopiedAndParseableAfterBatchDrop', JSON.stringify(rows))
      ipc = null
      await forceGc()
    }

    // 2) Relation does not retain XRB1 frame; relation payload released after drop
    {
      const lease = createRelationLease()
      const weakFrame = lease.weakFrame
      const weakValues = lease.weakValues
      await forceGc()
      if (weakFrame.deref() === undefined) pass('relationDoesNotRetainXrb1Frame', { frameReleased: true })
      else fail('relationDoesNotRetainXrb1Frame', 'XRB1 frame 在 buildRelation 后仍存活')
      if (weakValues.deref() !== undefined) pass('relationKeepsDecodedPayloadAlive', { payloadAlive: true })
      else fail('relationKeepsDecodedPayloadAlive', 'Relation 解码数据过早释放')

      lease.relation = null
      await forceGc()
      if (weakValues.deref() === undefined) {
        pass('relationDropReleasesDecodedPayload', { payloadReleased: true })
      } else {
        fail('relationDropReleasesDecodedPayload', 'Relation 释放后 decoded payload 仍存活')
      }

      engine = await mod.DuckDbEngine.create({
        timeoutMs: 30_000,
        registrationChunkRows: 50_000,
        registrationChunkBytes: 16 * 1024 * 1024,
      })
      const registered = await registerFreshRelation(engine, 'lifecycle_rel')
      const info = registered.info
      const count = await engine.query('SELECT COUNT(*) AS n FROM "lifecycle_rel"')
      if (Number(count.rows[0].n) === 2000 && info.insertedRows === 2000) {
        pass('registrationCompletesWhilePayloadAlive', {
          rows: Number(count.rows[0].n),
          chunks: info.chunks,
        })
      } else {
        fail('registrationCompletesWhilePayloadAlive', JSON.stringify({ info, rows: count.rows }))
      }
      await forceGc()
      const releasedAfterRegister = registered.weakValues.deref() === undefined
      if (releasedAfterRegister) {
        pass('engineDoesNotRetainRelationPayloadAfterRegister', { payloadReleased: true })
      } else {
        fail('engineDoesNotRetainRelationPayloadAfterRegister', 'DuckDbEngine 注册后仍持有 JS Relation payload')
      }
      const stillQueryable = await engine.query('SELECT COUNT(*) AS n FROM "lifecycle_rel"')
      if (Number(stillQueryable.rows[0].n) === 2000) pass('registeredTableIndependentOfRelationPayload', true)
      else fail('registeredTableIndependentOfRelationPayload', '注册后表数据不完整')
    }

    // 3) LRU-style eviction: only retained Relations keep payload; evicted released.
    {
      const r1 = createLruLease('lru1')
      const r2 = createLruLease('lru2')
      const r3 = createLruLease('lru3')
      const cache = [r2.relation, r3.relation]
      // 模拟 LRU 容量 2：r1 已被淘汰，只保留 r2/r3。
      r1.relation = null
      await forceGc()
      const evictedReleased = r1.weakValues.deref() === undefined
      const retainedAlive = r2.weakValues.deref() !== undefined && r3.weakValues.deref() !== undefined
      if (evictedReleased && retainedAlive) {
        pass('lruEvictionReleasesEvictedRelationPayload', { evictedReleased, retainedAlive })
      } else {
        fail('lruEvictionReleasesEvictedRelationPayload', { evictedReleased, retainedAlive })
      }
      // 清理 cache 后所有 Relation payload 可回收。
      cache.length = 0
      r2.relation = null
      r3.relation = null
      await forceGc()
      const allReleased =
        r2.weakValues.deref() === undefined && r3.weakValues.deref() === undefined
      if (allReleased) pass('clearedRelationCacheReleasesAllPayload', { allReleased })
      else fail('clearedRelationCacheReleasesAllPayload', { allReleased })
    }

    // 4) Repeated register + failure recovery: no continuous retention of JS relation payload.
    {
      const memorySamples = []
      const leaks = []
      for (let cycle = 0; cycle < 3; cycle += 1) {
        const weakValues = await runRegisterCycle(engine, cycle)
        await forceGc()
        if (weakValues.deref() !== undefined) leaks.push(`register cycle ${cycle} retained payload`)
        memorySamples.push({ phase: `register-${cycle}`, ...snapshot() })
      }
      // 两次失败/恢复循环（同一 engine，connection 重建）
      for (let cycle = 0; cycle < 2; cycle += 1) {
        const mixed = makeMixedFailureFrames()
        const weakValues = await runFailCycle(
          engine,
          cycle,
          () => mixed,
          mixed.schema,
        )
        await forceGc()
        if (weakValues.deref() !== undefined) leaks.push(`fail cycle ${cycle} retained after GC`)
        memorySamples.push({ phase: `fail-${cycle}`, ...snapshot() })
      }
      await forceGc()
      const finalSample = snapshot()
      memorySamples.push({ phase: 'final', ...finalSample })
      report.memory.samples = memorySamples
      const start = memorySamples[0]
      const growthHeap = finalSample.heapUsedBytes - start.heapUsedBytes
      const growthArrayBuffers = finalSample.arrayBuffersBytes - start.arrayBuffersBytes
      report.memory.summary = {
        cycles: memorySamples.length,
        heapUsedGrowthBytes: growthHeap,
        heapUsedGrowthMb: mb(growthHeap),
        arrayBuffersGrowthBytes: growthArrayBuffers,
        arrayBuffersGrowthMb: mb(growthArrayBuffers),
      }
      if (leaks.length === 0) pass('repeatedRegisterAndRecoveryReleasesPayload', { leaks })
      else fail('repeatedRegisterAndRecoveryReleasesPayload', leaks)
      // 记录增长，但容忍 V8/JIT/worker 噪声；阈值 32MB heap / 16MB arrayBuffers。
      const boundedGrowth = growthHeap < 32 * 1024 * 1024 && growthArrayBuffers < 16 * 1024 * 1024
      if (boundedGrowth) {
        pass('repeatedRegisterMemoryGrowthBounded', {
          heapUsedGrowthMb: mb(growthHeap),
          arrayBuffersGrowthMb: mb(growthArrayBuffers),
        })
      } else {
        fail('repeatedRegisterMemoryGrowthBounded', {
          heapUsedGrowthMb: mb(growthHeap),
          arrayBuffersGrowthMb: mb(growthArrayBuffers),
        })
      }
      const health = await engine.query('SELECT COUNT(*) AS n FROM "repeat_2"')
      if (Number(health.rows[0].n) === 1200) pass('engineHealthyAfterRecoveryCycles', true)
      else fail('engineHealthyAfterRecoveryCycles', JSON.stringify(health.rows))
    }
  } finally {
    if (engine) await engine.close().catch(() => undefined)
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
  report.elapsedMs = round(now())
  await writeFile(
    join(RESULTS_DIR, 'production-lifecycle-a4.json'),
    `${JSON.stringify(report, null, 2)}\n`,
  )
  console.log(JSON.stringify(report, null, 2))
  if (!report.allPassed) process.exit(1)
}

await main()
