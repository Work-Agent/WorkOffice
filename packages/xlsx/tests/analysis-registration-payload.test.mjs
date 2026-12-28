// B3: Registration Payload lifecycle + Relation/register integration.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import * as enc from './helpers/xrb1-encoder.mjs'

const root = join(fileURLToPath(new URL('..', import.meta.url)))
await mkdir(join(root, '.tmp'), { recursive: true })
const workDir = await mkdtemp(join(root, '.tmp', 'registration-payload-'))
after(async () => {
  await rm(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const entry = [
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1-arrow.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/relation.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/raw-frame.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/registration-payload.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/duckdb.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/query-service.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/cache.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/analyzer.ts').replace(/\\/g, '/'))};`,
].join('\n')
const { build } = await import('esbuild')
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

const descriptorColumns = [
  { ordinal: 0, sourceColumn: 0, name: 'name', type: 'utf8' },
  { ordinal: 1, sourceColumn: 1, name: 'amount', type: 'float64' },
]
const schema = {
  sheetId: 'sheet-1',
  sheetName: 'Data',
  range: { startRow: 0, endRow: 5, startColumn: 0, endColumn: 1 },
  headerRows: [0],
  summaryRows: [],
  excludedRows: [0],
  columns: [
    {
      id: 'c0',
      name: 'name',
      sourceColumn: 0,
      type: 'string',
      role: 'dimension',
      aggregatable: false,
    },
    {
      id: 'c1',
      name: 'amount',
      sourceColumn: 1,
      type: 'number',
      role: 'measure',
      aggregatable: true,
    },
  ],
  warnings: [],
  questions: [],
  confirmations: [],
  appliedOverrides: [],
}
const source = {
  ref: 'file:///w/Data.xlsx',
  contentHash: 'c'.repeat(64),
  sessionId: 'session-1',
  sheetId: 'sheet-1',
  sheetName: 'Data',
  range: schema.range,
}
function makeFrames() {
  const values = [
    ['name', 0],
    ['A', 1],
    ['\uFEFFF', 2], // 首 BOM + 'F'
    ['中😀', 3],
    ['', 4],
  ]
  const groups = [
    values.slice(0, 2),
    values.slice(2, 5),
  ]
  const frames = []
  let rowOffset = 0
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index]
    frames.push(
      enc.encodeXrb1Frame({
        sequence: index,
        rowOffset,
        last: index === groups.length - 1,
        columns: [
          {
            name: 'name',
            type: 'utf8',
            sourceColumn: 0,
            values: group.map((row) => row[0]),
          },
          {
            name: 'amount',
            type: 'float64',
            sourceColumn: 1,
            values: group.map((row) => row[1]),
          },
        ],
      }),
    )
    rowOffset += group.length
  }
  const descriptor = {
    exportId: 'export-1',
    sheetId: 'sheet-1',
    sheetName: 'Data',
    range: schema.range,
    encoding: 'xrb1',
    exportAbiVersion: 1,
    date1904: false,
    columnCount: 2,
    totalRows: 5,
    columns: descriptorColumns,
    batchRows: 2,
    maxBytes: 4 * 1024 * 1024,
    indexing: { complete: true, indexedThroughRow: 4 },
    warnings: [],
  }
  return { frames, descriptor }
}

function makeFakeEngine(frames, descriptor) {
  let cursor = 0
  let released = false
  return {
    get released() {
      return released
    },
    async invoke(request) {
      if (request.command === 'export_relation_begin') return descriptor
      if (request.command === 'export_relation_release') {
        released = true
        return {}
      }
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

function makeStubEngine() {
  return {
    invoke() {
      throw new Error('缓存命中不应调用 invoke')
    },
    exportNext() {
      throw new Error('缓存命中不应调用 exportNext')
    },
  }
}

test('B3 materializeRelation raw handle：任务独立 lease、Relation 剥离 raw 字段、L2 命中无 payload、release 幂等', async () => {
  const cache = new mod.AnalysisCache({
    dir: join(workDir, 'cache'),
    maxBytes: 4 * 1024 * 1024,
  })
  const { frames, descriptor } = makeFrames()
  const engine = makeFakeEngine(frames, descriptor)
  const handle = await mod.materializeRelation({
    engine,
    source,
    schema,
    relationName: 'Data',
    cache,
    rawRegistrationPayload: true,
    registrationFingerprint: 'fp-1',
  })
  assert.equal(handle.relation.name, 'Data')
  assert.equal(handle.relation.rowCount, 5)
  assert.equal(handle.relation.batches.length, 2)
  assert.ok(handle.registrationPayload)
  const payload = handle.registrationPayload
  assert.equal(payload.relationName, 'Data')
  assert.equal(payload.fingerprint, 'fp-1')
  assert.equal(payload.released, false)
  assert.equal(payload.rawUtf8ByBatch.length, 2)
  assert.equal(payload.owners.length, 2)
  assert.equal(payload.leases.length, 2)
  for (const owner of payload.owners) assert.equal(owner.activeLeaseCount, 1)
  const view0 = payload.rawUtf8ByBatch[0].get(0)
  const view1 = payload.rawUtf8ByBatch[1].get(0)
  assert.ok(view0 && view1)
  assert.equal(view0.lease.active, true)
  assert.equal(view1.lease.active, true)
  assert.notEqual(view0.lease, view1.lease)
  // Relation / 缓存对象绝不持有 rawUtf8/rawFrameOwner。
  for (const batch of handle.relation.batches) {
    assert.equal(batch.rawUtf8, undefined)
    assert.equal(batch.rawFrameOwner, undefined)
  }

  // L2 缓存命中：即使请求 rawRegistrationPayload 也回退 JS String 路径，不返回 payload。
  const cachedHandle = await mod.materializeRelation({
    engine: makeStubEngine(),
    source,
    schema,
    relationName: 'Data',
    cache,
    rawRegistrationPayload: true,
  })
  assert.equal(cachedHandle.relation.name, 'Data')
  assert.equal(cachedHandle.relation.rowCount, 5)
  assert.equal(cachedHandle.registrationPayload, undefined)
  for (const batch of cachedHandle.relation.batches) {
    assert.equal(batch.rawUtf8, undefined)
    assert.equal(batch.rawFrameOwner, undefined)
  }

  // release 幂等；释放后 lease inactive、payload 内部引用清空、已有 Relation 仍可用。
  payload.release()
  payload.release()
  assert.equal(payload.released, true)
  assert.equal(payload.owners.length, 0)
  assert.equal(payload.leases.length, 0)
  assert.equal(payload.rawUtf8ByBatch.length, 0)
  assert.equal(handle.relation.rowCount, 5)
  assert.equal(view0.lease.active, false)
  assert.equal(handle.relation.batches[0].columns[0].values[1], 'A')
})

test('B3 registerRelation(relation, payload)：通过 payload raw view 构建 Arrow 并保持 BOM/null/空串/excludedRows parity；release 后 fallback', async () => {
  const { frames, descriptor } = makeFrames()
  const handle = await mod.materializeRelation({
    engine: makeFakeEngine(frames, descriptor),
    source,
    schema,
    relationName: 'DataPayload',
    rawRegistrationPayload: true,
    registrationFingerprint: 'fp-register',
  })
  const payload = handle.registrationPayload
  assert.ok(payload)
  const duck = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    const info = await duck.registerRelation(handle.relation, payload)
    assert.equal(info.table, 'DataPayload')
    assert.equal(info.insertedRows, 4) // 表头 row0 excluded
    const rows = (
      await duck.query('SELECT c0, c1 FROM "DataPayload" ORDER BY c1')
    ).rows.map((row) => [row.c0, Number(row.c1)])
    assert.deepEqual(rows, [
      ['A', 1],
      ['F', 2], // raw payload BOM 压缩必须与默认 TextDecoder 一致
      ['中😀', 3],
      ['', 4],
    ])
    // 注册成功后由调用方 release；已有 DuckDB 表不依赖 frame。
    payload.release()
    assert.equal(payload.released, true)
    const count = (await duck.query('SELECT COUNT(*) AS n FROM "DataPayload"')).rows[0]
    assert.equal(Number(count.n), 4)

    // 缓存/关系 fallback：无 payload 再注册仍能正常工作（JS String/Arrow Builder）。
    const fallbackInfo = await duck.registerRelation(handle.relation)
    assert.equal(fallbackInfo.insertedRows, 4)
    const fallbackRows = (
      await duck.query('SELECT c0 FROM "DataPayload" ORDER BY c1')
    ).rows.map((row) => row.c0)
    assert.deepEqual(fallbackRows, ['A', 'F', '中😀', ''])

    // 已释放 payload 拒绝使用；表保持可用。
    await assert.rejects(
      () => duck.registerRelation(handle.relation, payload),
      (error) => error.code === 'relation.registration-payload-released',
    )
    const still = (await duck.query('SELECT COUNT(*) AS n FROM "DataPayload"')).rows[0]
    assert.equal(Number(still.n), 4)

    // relationName 不匹配的 payload 拒绝（不进入事务，不改已有表）。
    const other = await mod.materializeRelation({
      engine: makeFakeEngine(frames, descriptor),
      source,
      schema,
      relationName: 'OtherRelation',
      rawRegistrationPayload: true,
    })
    assert.ok(other.registrationPayload)
    await assert.rejects(
      () => duck.registerRelation(handle.relation, other.registrationPayload),
      (error) => error.code === 'relation.registration-payload-mismatch',
    )
    other.registrationPayload.release()
    const afterMismatch = (await duck.query('SELECT COUNT(*) AS n FROM "DataPayload"')).rows[0]
    assert.equal(Number(afterMismatch.n), 4)
  } finally {
    await duck.close()
  }
})

test('B3 QueryService / analyzer registerRelations 传递 payload，并在调用方 try/finally 清理', async () => {
  const { frames, descriptor } = makeFrames()
  const handle = await mod.materializeRelation({
    engine: makeFakeEngine(frames, descriptor),
    source,
    schema,
    relationName: 'DataQueryService',
    rawRegistrationPayload: true,
  })
  const payload = handle.registrationPayload
  assert.ok(payload)
  const duck = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    const queryService = new mod.QueryService(duck)
    const registered = await queryService.registerRelations([handle.relation], [payload])
    assert.equal(registered[0].insertedRows, 4)
    payload.release()
    const result = await queryService.execute(
      'SELECT COUNT(*) AS n FROM "DataQueryService"',
    )
    assert.equal(Number(result.rows[0].n), 4)

    // analyzer.registerRelations 同样支持 payloads 并释放。
    const second = await mod.materializeRelation({
      engine: makeFakeEngine(frames, descriptor),
      source,
      schema,
      relationName: 'DataAnalyzerRegister',
      rawRegistrationPayload: true,
    })
    assert.ok(second.registrationPayload)
    const infos = await mod.registerRelations(
      duck,
      [second.relation],
      [second.registrationPayload],
    )
    assert.equal(infos[0].insertedRows, 4)
    assert.equal(second.registrationPayload.released, true)
  } finally {
    await duck.close()
  }
})


test('B3 失败路径：fresh export 中途 decode 失败会释放已捕获 task lease 与导出资源', async () => {
  const { frames, descriptor } = makeFrames()
  const badDescriptor = { ...descriptor, totalRows: 5 }
  const badFrames = [frames[0], new Uint8Array([1, 2, 3, 4])]
  let released = false
  const badEngine = {
    async invoke(request) {
      if (request.command === 'export_relation_begin') return badDescriptor
      if (request.command === 'export_relation_release') {
        released = true
        return {}
      }
      throw new Error(`unexpected invoke ${request.command}`)
    },
    async exportNext() {
      const frame = badFrames.shift()
      if (!frame) throw new Error('no more frames')
      return frame
    },
  }
  const owners = []
  const originalRetain = mod.Xrb1RawFrameOwnerImpl.prototype.retain
  mod.Xrb1RawFrameOwnerImpl.prototype.retain = function patchedRetain() {
    const lease = originalRetain.call(this)
    owners.push(this)
    return lease
  }
  try {
    await assert.rejects(
      () =>
        mod.materializeRelation({
          engine: badEngine,
          source,
          schema,
          relationName: 'DecodeFailure',
          rawRegistrationPayload: true,
        }),
      (error) => typeof error.code === 'string' && error.code.startsWith('xrb1.'),
    )
  } finally {
    mod.Xrb1RawFrameOwnerImpl.prototype.retain = originalRetain
  }
  assert.ok(owners.length >= 1, '应已创建第一帧 payload task lease')
  assert.ok(
    owners.every((owner) => owner.activeLeaseCount === 0),
    'decode 失败后 task lease 必须全部释放',
  )
  assert.equal(released, true, 'decode 失败后必须 release export relation')
})

test('B3 并发同名 payload 注册：engine 注册锁串行化，各自 payload 独立释放且结果确定', async () => {
  const { frames, descriptor } = makeFrames()
  const handleA = await mod.materializeRelation({
    engine: makeFakeEngine(frames, descriptor),
    source,
    schema,
    relationName: 'ConcurrentPayload',
    rawRegistrationPayload: true,
  })
  const handleB = await mod.materializeRelation({
    engine: makeFakeEngine(frames, descriptor),
    source,
    schema,
    relationName: 'ConcurrentPayload',
    rawRegistrationPayload: true,
  })
  const payloadA = handleA.registrationPayload
  const payloadB = handleB.registrationPayload
  assert.ok(payloadA && payloadB)
  assert.notEqual(payloadA, payloadB)
  const ownerA = payloadA.owners[0]
  const ownerB = payloadB.owners[0]
  const duck = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    const results = await Promise.allSettled([
      duck.registerRelation(handleA.relation, payloadA).finally(() => payloadA.release()),
      duck.registerRelation(handleB.relation, payloadB).finally(() => payloadB.release()),
    ])
    assert.ok(results.every((result) => result.status === 'fulfilled'))
    assert.equal(ownerA.activeLeaseCount, 0)
    assert.equal(ownerB.activeLeaseCount, 0)
    assert.equal(payloadA.released, true)
    assert.equal(payloadB.released, true)
    const count = (await duck.query('SELECT COUNT(*) AS n FROM "ConcurrentPayload"')).rows[0]
    assert.equal(Number(count.n), 4)
    const rows = (
      await duck.query('SELECT c0 FROM "ConcurrentPayload" ORDER BY c1')
    ).rows.map((row) => row.c0)
    assert.deepEqual(rows, ['A', 'F', '中😀', ''])
  } finally {
    payloadA.release()
    payloadB.release()
    await duck.close()
  }
})
