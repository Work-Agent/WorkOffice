#!/usr/bin/env node
// B4 lifecycle verification: Registration Payload isolation, Arrow/IPC lease lifetime,
// frame GC reclamation, failure finally release, and L2 cache-hit fallback.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { RESULTS_DIR, round, sampleProcessMemory } from '../downstream/common.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')
const helper = await import(pathToFileURL(join(root, 'tests/helpers/xrb1-encoder.mjs')).href)
const workDir = await mkdtemp(join(root, '.tmp', 'task-b-lifecycle-'))

const entry = [
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1-arrow.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/relation.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/registration-payload.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/duckdb.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/cache.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/analyzer.ts').replace(/\\/g, '/'))};`,
].join('\n')
const bundlePath = join(workDir, 'bundle.mjs')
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

const schema = [
  {
    id: 'c0',
    name: 'name',
    sourceColumn: 0,
    type: 'string',
    role: 'dimension',
    aggregatable: false,
  },
]
const descriptorColumns = [{ ordinal: 0, sourceColumn: 0, name: 'name', type: 'utf8' }]
const descriptor = {
  sheetId: 'sheet-b4',
  sheetName: 'Data',
  range: { startRow: 0, endRow: 4, startColumn: 0, endColumn: 0 },
  date1904: false,
  totalRows: 5,
  columns: descriptorColumns,
}
const detectedSchema = {
  sheetId: 'sheet-b4',
  sheetName: 'Data',
  range: { startRow: 0, endRow: 4, startColumn: 0, endColumn: 0 },
  headerRows: [],
  summaryRows: [],
  excludedRows: [],
  columns: schema,
  warnings: [],
  questions: [],
  confirmations: [],
  appliedOverrides: [],
}
const source = {
  ref: 'file:///w/b4.xlsx',
  contentHash: 'd'.repeat(64),
  sessionId: 's',
  sheetId: 'sheet-b4',
  sheetName: 'Data',
  range: detectedSchema.range,
}

function makeFrames(values, groups) {
  const frames = []
  let rowOffset = 0
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index]
    frames.push(
      helper.encodeXrb1Frame({
        sequence: index,
        rowOffset,
        last: index === groups.length - 1,
        columns: [{ name: 'name', type: 'utf8', sourceColumn: 0, values: group.map((i) => values[i]) }],
      }),
    )
    rowOffset += group.length
  }
  const desc = {
    ...descriptor,
    exportId: 'export-b4',
    range: {
      startRow: 0,
      endRow: values.length - 1,
      startColumn: 0,
      endColumn: 0,
    },
    totalRows: values.length,
    encoding: 'xrb1',
    exportAbiVersion: 1,
    columnCount: 1,
    batchRows: 2,
    maxBytes: 4 * 1024 * 1024,
    indexing: { complete: true, indexedThroughRow: values.length - 1 },
    warnings: [],
  }
  return { frames, descriptor: desc }
}

function makeFakeEngine(frames, desc) {
  let cursor = 0
  return {
    async invoke(request) {
      if (request.command === 'export_relation_begin') return desc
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

async function forceGc(turns = 10) {
  for (let i = 0; i < turns; i += 1) {
    if (typeof global.gc === 'function') global.gc()
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 8))
  }
}

function rowsOf(table) {
  return table.toArray().map((row) => row.toJSON())
}

async function main() {
  await mkdir(RESULTS_DIR, { recursive: true })
  const report = {
    protocol: 'xlsx-b4-lifecycle-v1',
    generatedAt: new Date().toISOString(),
    gc: typeof global.gc === 'function' ? 'exposed' : 'not-exposed',
    checks: {},
    allPassed: true,
    memory: sampleProcessMemory(),
  }
  const check = (name, passed, detail) => {
    report.checks[name] = { passed, detail }
    if (!passed) report.allPassed = false
  }
  if (typeof global.gc !== 'function') {
    console.error('[B4-lifecycle] 必须使用 --expose-gc 运行')
    process.exit(2)
  }
  const values = ['Alpha', null, '', '中文😀', 'x'.repeat(80)]
  const { frames, descriptor: desc } = makeFrames(values, [
    [0, 1],
    [2, 3, 4],
  ])
  const cache = new mod.AnalysisCache({
    dir: join(workDir, 'cache'),
    maxBytes: 4 * 1024 * 1024,
  })
  // 1) Relation/Payload isolation + existing Vector IPC after release + new Vector rejection
  {
    const handle = await mod.materializeRelation({
      engine: makeFakeEngine(frames, desc),
      source,
      schema: detectedSchema,
      relationName: 'Lifecycle',
      cache,
      rawRegistrationPayload: true,
      registrationFingerprint: 'fp-lifecycle',
    })
    const payload = handle.registrationPayload
    assertOk(payload, 'payload must exist')
    const rawInRelation = handle.relation.batches.some(
      (batch) => batch.rawUtf8 !== undefined || batch.rawFrameOwner !== undefined,
    )
    check('relationDoesNotCarryRawFields', rawInRelation === false, { rawInRelation })
    check(
      'taskLeaseIndependentPerOwner',
      payload.owners.length === 2 &&
        payload.leases.length === 2 &&
        payload.owners.every((owner) => owner.activeLeaseCount === 1),
      {
        owners: payload.owners.length,
        leases: payload.leases.length,
        active: payload.owners.map((owner) => owner.activeLeaseCount),
      },
    )
    const rawMap = payload.rawUtf8ByBatch[0]
    const rawView = rawMap.get(0)
    const batch = handle.relation.batches[0]
    const built = mod.columnarBatchToArrowTable(batch, {
      columns: descriptorColumns,
      rawUtf8: rawMap,
    })
    const expected = batch.columns[0].values
    const builtRows = rowsOf(built.table).map((row) => row.name)
    check(
      'payloadRawArrowParity',
      JSON.stringify(builtRows) === JSON.stringify(expected) && built.columns[0].utf8?.direct === true,
      { builtRows, expected, info: built.columns[0].utf8 },
    )
    const ipc = arrow.tableToIPC(built.table, 'stream')
    payload.release()
    const roundtrip = rowsOf(arrow.tableFromIPC(ipc)).map((row) => row.name)
    check(
      'existingArrowVectorIpcsAfterRelease',
      JSON.stringify(roundtrip) === JSON.stringify(expected),
      { roundtrip, expected },
    )
    let rejected = null
    try {
      // release() 已清空 payload.rawUtf8ByBatch；使用释放前持有的 rawView 验证 lease 拒绝。
      mod.columnarBatchToArrowTable(batch, {
        columns: descriptorColumns,
        rawUtf8: rawView ? new Map([[0, rawView]]) : new Map(),
      })
    } catch (error) {
      rejected = error
    }
    check(
      'releasedLeaseRejectsNewVector',
      rejected?.code === 'xrb1-arrow.lease-released',
      { code: rejected?.code ?? null },
    )
  }
  await forceGc()
  // 2) Frame GC after payload release / Arrow table drop, while Relation remains alive
  {
    async function createScoped() {
      // 独立局部 frame，避免外层 frames 数组保持 frame ArrayBuffer 强引用。
      const localValues = ['Alpha', null, '', '中文😀', 'x'.repeat(80)]
      const localFixture = makeFrames(localValues, [
        [0, 1],
        [2, 3, 4],
      ])
      const handle = await mod.materializeRelation({
        engine: makeFakeEngine(localFixture.frames, localFixture.descriptor),
        source,
        schema: detectedSchema,
        relationName: 'FrameGC',
        rawRegistrationPayload: true,
      })
      const payload = handle.registrationPayload
      assertOk(payload, 'payload must exist for FrameGC')
      const owner = payload.owners[0]
      const weakFrameBuffer = new WeakRef(owner.frameBytes.buffer)
      const rawMap = payload.rawUtf8ByBatch[0]
      const built = mod.columnarBatchToArrowTable(handle.relation.batches[0], {
        columns: descriptorColumns,
        rawUtf8: rawMap,
      })
      const ipc = arrow.tableToIPC(built.table, 'stream')
      const expected = [...handle.relation.batches[0].columns[0].values]
      payload.release()
      const activeAfterRelease = owner.activeLeaseCount
      // 丢弃本地 rawMap/built/owner/payload/handle/frames 引用，仅保留 Relation。
      return {
        relation: handle.relation,
        ipc,
        expected,
        weakFrameBuffer,
        activeAfterRelease,
      }
    }
    const scoped = await createScoped()
    await forceGc()
    const frameReleased = scoped.weakFrameBuffer.deref() === undefined
    const relationAlive = scoped.relation.rowCount === 5 && scoped.relation.batches.length === 2
    const ipcAlive =
      JSON.stringify(rowsOf(arrow.tableFromIPC(scoped.ipc)).map((row) => row.name)) ===
      JSON.stringify(scoped.expected)
    check(
      'frameReclaimedAfterPayloadReleaseWhileRelationAlive',
      frameReleased && relationAlive && scoped.activeAfterRelease === 0,
      {
        frameReleased,
        relationAlive,
        activeAfterRelease: scoped.activeAfterRelease,
        relationRowCount: scoped.relation.rowCount,
      },
    )
    check('ipcIndependentAfterFrameRelease', ipcAlive, { ipcAlive })
  }
  // 3) L2 cache hit fallback (no payload) + no raw fields
  {
    const cached = await mod.materializeRelation({
      engine: {
        invoke() {
          throw new Error('L2 cache hit should not invoke engine')
        },
        exportNext() {
          throw new Error('L2 cache hit should not exportNext')
        },
      },
      source,
      schema: detectedSchema,
      relationName: 'Lifecycle',
      cache,
      rawRegistrationPayload: true,
    })
    check(
      'l2CacheHitFallsBackWithoutPayload',
      cached.registrationPayload === undefined &&
        cached.relation.batches.every(
          (batch) => batch.rawUtf8 === undefined && batch.rawFrameOwner === undefined,
        ),
      { hasPayload: cached.registrationPayload !== undefined },
    )
  }
  // 4) Registration failure path with try/finally releases payload; engine still usable.
  {
    const handleA = await mod.materializeRelation({
      engine: makeFakeEngine(frames, desc),
      source,
      schema: detectedSchema,
      relationName: 'FailureA',
      rawRegistrationPayload: true,
    })
    const handleB = await mod.materializeRelation({
      engine: makeFakeEngine(frames, desc),
      source,
      schema: detectedSchema,
      relationName: 'FailureB',
      rawRegistrationPayload: true,
    })
    const payloadA = handleA.registrationPayload
    const payloadB = handleB.registrationPayload
    assertOk(payloadA && payloadB, 'payloads must exist for failure test')
    const engine = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
    try {
      // 先注册 A（成功），释放 payloadA。
      await engine.registerRelation(handleA.relation, payloadA)
      payloadA.release()
      let failure = null
      try {
        await engine.registerRelation(handleA.relation, payloadB)
      } catch (error) {
        failure = error
      } finally {
        payloadB.release()
      }
      const ownerB = payloadB.owners
      check(
        'failureMismatchRejectedAndFinallyReleased',
        failure?.code === 'relation.registration-payload-mismatch' &&
          payloadB.released === true &&
          ownerB.length === 0,
        { code: failure?.code ?? null, released: payloadB.released },
      )
      const count = await engine.query('SELECT COUNT(*) AS n FROM "FailureA"')
      check(
        'engineUsableAfterFailedPayloadRegistration',
        Number(count.rows[0].n) === 5,
        { rows: Number(count.rows[0].n) },
      )
    } finally {
      await engine.close().catch(() => undefined)
    }
  }
  report.memory = sampleProcessMemory()
  const target = join(RESULTS_DIR, 'production-b4-lifecycle.json')
  await writeFile(target, `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify(report, null, 2))
  if (!report.allPassed) process.exitCode = 1
  await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
}

function assertOk(value, message) {
  if (!value) throw new Error(message)
}

await main()
