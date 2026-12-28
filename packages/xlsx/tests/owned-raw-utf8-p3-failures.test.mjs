// P3-A: tableToIPC failure injection — Arrow table builds succeed, IPC encode throws,
// registration rolls back/recovers, B3 task lease released in finally, Relation stays valid,
// subsequent queries work, no duplicate release/swallow, Owned relation not mutated/fallen back.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import * as enc from './helpers/xrb1-encoder.mjs'

const root = join(fileURLToPath(new URL('..', import.meta.url)))
await mkdir(join(root, '.tmp'), { recursive: true })
const workDir = await mkdtemp(join(root, '.tmp', 'p3-failures-'))
after(async () => {
  globalThis.__P3_ARROW_IPC_CONTROL__ = null
  await rm(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const realArrowPath = fileURLToPath(import.meta.resolve('apache-arrow'))
const arrowShimPath = join(workDir, 'arrow-shim.mjs')
await writeFile(
  arrowShimPath,
  [
    `import * as real from ${JSON.stringify(realArrowPath)}`,
    `export * from ${JSON.stringify(realArrowPath)}`,
    `export function tableToIPC(...args) {`,
    `  const control = globalThis.__P3_ARROW_IPC_CONTROL__`,
    `  if (control) {`,
    `    const call = (control.calls ?? 0) + 1`,
    `    control.calls = call`,
    `    const table = args[0]`,
    `    if (!control.tables) control.tables = []`,
    `    control.tables.push({`,
    `      call,`,
    `      rows: typeof table?.numRows === 'number' ? table.numRows : null,`,
    `      cols: typeof table?.numCols === 'number' ? table.numCols : null,`,
    `    })`,
    `    if (control.failOnCall && call === control.failOnCall) {`,
    `      const error = new Error('injected tableToIPC failure #' + call)`,
    `      error.code = 'test.table-to-ipc-failed'`,
    `      throw error`,
    `    }`,
    `  }`,
    `  return real.tableToIPC(...args)`,
    `}`,
  ].join('\n'),
)

const entry = [
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1-arrow.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/owned-raw-utf8.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/relation.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/raw-frame.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/registration-payload.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/duckdb.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/query-service.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/cache.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/analyzer.ts').replace(/\\/g, '/'))};`,
].join('\n')
const { build } = await import('esbuild')
const bundlePath = join(workDir, 'p3-failures-bundle.mjs')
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
  plugins: [
    {
      name: 'p3-arrow-shim',
      setup(builder) {
        builder.onResolve({ filter: /^apache-arrow$/ }, () => ({ path: arrowShimPath }))
      },
    },
  ],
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
  range: { startRow: 0, endRow: 4, startColumn: 0, endColumn: 1 },
  headerRows: [],
  summaryRows: [],
  excludedRows: [],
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
  contentHash: 'd'.repeat(64),
  sessionId: 'session-1',
  sheetId: 'sheet-1',
  sheetName: 'Data',
  range: schema.range,
}
const rows = [
  ['\uFEFFA', 1],
  [null, 2],
  ['', 3],
  ['中文😀', 4],
  ['dup', 5],
]
const groups = [rows.slice(0, 3), rows.slice(3, 5)]

function makeFrames() {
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
    exportId: 'export-p3',
    sheetId: 'sheet-1',
    sheetName: 'Data',
    range: schema.range,
    encoding: 'xrb1',
    exportAbiVersion: 1,
    date1904: false,
    columnCount: 2,
    totalRows: rows.length,
    columns: descriptorColumns,
    batchRows: 3,
    maxBytes: 4 * 1024 * 1024,
    indexing: { complete: true, indexedThroughRow: rows.length - 1 },
    warnings: [],
  }
  return { frames, descriptor }
}

function makeFakeEngine(frames, descriptor) {
  const pending = frames.slice()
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
      const frame = pending.shift()
      if (!frame) throw new Error('no more frames')
      return frame
    },
  }
}

function expectedNames() {
  return rows.map((row) => (row[0] === null ? null : row[0].replace(/^\uFEFF/, '')))
}

async function materializeRawPayload(relationName) {
  const { frames, descriptor } = makeFrames()
  return mod.materializeRelation({
    engine: makeFakeEngine(frames, descriptor),
    source,
    schema,
    relationName,
    rawRegistrationPayload: true,
    registrationFingerprint: 'p3-fp',
  })
}

async function materializeOwned(relationName) {
  const { frames, descriptor } = makeFrames()
  return mod.materializeRelation({
    engine: makeFakeEngine(frames, descriptor),
    source,
    schema,
    relationName,
    relationStorageMode: 'owned-raw-utf8',
  })
}

function resetIpcControl(failOnCall) {
  globalThis.__P3_ARROW_IPC_CONTROL__ = {
    failOnCall,
    calls: 0,
    tables: [],
  }
  return globalThis.__P3_ARROW_IPC_CONTROL__
}

test('P3-A tableToIPC 失败（B3 payload + 第二个 chunk）：task lease finally 释放、回滚恢复、Relation 仍有效', async () => {
  const handle = await materializeRawPayload('IPCChunkFail')
  const payload = handle.registrationPayload
  assert.ok(payload)
  assert.equal(payload.released, false)
  const owners = [...payload.owners]
  assert.ok(owners.length >= 2)
  assert.ok(owners.every((owner) => owner.activeLeaseCount === 1))
  const relation = handle.relation
  const engine = await mod.DuckDbEngine.create({
    timeoutMs: 20_000,
    registrationChunkRows: 1,
    registrationChunkBytes: 1024 * 1024,
  })
  try {
    await engine.query('CREATE TABLE "IPCChunkFail" AS SELECT 999 AS c0, 888 AS c1')
    await engine.query('CREATE TABLE "p3_stable" AS SELECT 7 AS marker')
    const control = resetIpcControl(2)
    await assert.rejects(
      () => mod.registerRelations(engine, [relation], [payload]),
      (error) => {
        assert.equal(error.code, 'test.table-to-ipc-failed')
        assert.match(error.message, /injected tableToIPC failure #2/)
        return true
      },
    )
    // Arrow Table 构建已经成功并进入 IPC 编码；第二次 tableToIPC 才失败。
    assert.equal(control.calls, 2)
    assert.equal(control.tables.length, 2)
    assert.ok(control.tables.every((table) => typeof table.rows === 'number' && table.rows > 0))
    assert.ok(control.tables.every((table) => table.cols === 2))

    // registerRelations finally 释放 payload task lease；release 幂等。
    assert.equal(payload.released, true)
    assert.ok(owners.every((owner) => owner.activeLeaseCount === 0))
    assert.equal(payload.rawUtf8ByBatch.length, 0)
    assert.equal(payload.leases.length, 0)
    payload.release()
    payload.release()
    assert.equal(payload.released, true)
    assert.ok(owners.every((owner) => owner.activeLeaseCount === 0))

    // Relation 未因注册失败/清理失效：数据、raw 字段剥离、无 raw/owner/lease 引用。
    assert.equal(relation.rowCount, rows.length)
    assert.deepEqual(mod.relationColumnValues(relation, 'c0'), expectedNames())
    assert.deepEqual(
      mod.relationColumnValues(relation, 'c1'),
      rows.map((row) => row[1]),
    )
    for (const batch of relation.batches) {
      assert.equal(batch.rawUtf8, undefined)
      assert.equal(batch.rawFrameOwner, undefined)
    }

    // A4 fail-closed：旧表回滚保留，connection 自动恢复，后续查询/注册正常。
    assert.equal(engine.alive, true)
    assert.ok(engine.warnings.includes('engine.duckdb-connection-recovered'))
    const old = await engine.query('SELECT c0, c1 FROM "IPCChunkFail"')
    assert.equal(old.rows.length, 1)
    assert.equal(Number(old.rows[0].c0), 999)
    assert.equal(Number(old.rows[0].c1), 888)
    const stable = await engine.query('SELECT marker FROM "p3_stable"')
    assert.equal(Number(stable.rows[0].marker), 7)

    // 后续注册同一 Relation（无 payload）成功并可查询，证明旧表替换链路恢复。
    globalThis.__P3_ARROW_IPC_CONTROL__ = null
    const info = await engine.registerRelation(relation)
    assert.equal(info.insertedRows, rows.length)
    const after = await engine.query(
      'SELECT COUNT(*) AS n, SUM(c1) AS s FROM "IPCChunkFail"',
    )
    assert.equal(Number(after.rows[0].n), rows.length)
    assert.equal(Number(after.rows[0].s), 15)
  } finally {
    globalThis.__P3_ARROW_IPC_CONTROL__ = null
    payload?.release()
    await engine.close()
  }
})

test('P3-A tableToIPC 失败（Owned Relation）：不 mutate/不自动 fallback，Relation 仍可用', async () => {
  const relation = await materializeOwned('IPCOwnedFail')
  assert.equal(relation.storageMode, 'owned-raw-utf8')
  assert.ok(relation.ownedRawBytes > 0)
  const ownedBefore = relation.batches.map((batch) =>
    batch.columns.map((column) =>
      column.type === 'utf8'
        ? { ordinal: column.ordinal, memoryBytes: column.memoryBytes, storage: column.storage }
        : { ordinal: column.ordinal, type: column.type },
    ),
  )
  const engine = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    await engine.query('CREATE TABLE "IPCOwnedFail" AS SELECT 5 AS c0')
    const control = resetIpcControl(1)
    await assert.rejects(
      () => engine.registerRelation(relation),
      (error) => error.code === 'test.table-to-ipc-failed',
    )
    assert.equal(control.calls, 1)
    assert.equal(control.tables.length, 1)
    assert.ok(control.tables[0].rows > 0)
    assert.equal(control.tables[0].cols, 2)

    // 不自动回退 materialized、不 mutate Relation/Owned buffers。
    assert.equal(relation.storageMode, 'owned-raw-utf8')
    assert.equal(relation.ownedRawFallbackReason, undefined)
    assert.ok(relation.ownedRawBytes > 0)
    assert.deepEqual(
      relation.batches.map((batch) =>
        batch.columns.map((column) =>
          column.type === 'utf8'
            ? { ordinal: column.ordinal, memoryBytes: column.memoryBytes, storage: column.storage }
            : { ordinal: column.ordinal, type: column.type },
        ),
      ),
      ownedBefore,
    )
    for (const batch of relation.batches) {
      for (const column of batch.columns) {
        if (column.type === 'utf8') {
          assert.equal(column.storage, 'owned-raw-utf8')
          assert.equal(column.values, null)
          assert.equal(column.raw, undefined)
        }
      }
    }
    assert.equal(engine.alive, true)
    assert.ok(engine.warnings.includes('engine.duckdb-connection-recovered'))
    const old = await engine.query('SELECT c0 FROM "IPCOwnedFail"')
    assert.equal(Number(old.rows[0].c0), 5)

    // 后续查询/注册成功，Owned 路径仍可直接注册并返回正确结果。
    globalThis.__P3_ARROW_IPC_CONTROL__ = null
    const info = await engine.registerRelation(relation)
    assert.equal(info.insertedRows, rows.length)
    const after = await engine.query(
      'SELECT COUNT(*) AS n, SUM(c1) AS s FROM "IPCOwnedFail"',
    )
    assert.equal(Number(after.rows[0].n), rows.length)
    assert.equal(Number(after.rows[0].s), 15)
    const byName = await engine.query(
      'SELECT c0 FROM "IPCOwnedFail" ORDER BY c1',
    )
    assert.deepEqual(
      byName.rows.map((row) => row.c0),
      expectedNames().map((value) => value ?? null),
    )
  } finally {
    globalThis.__P3_ARROW_IPC_CONTROL__ = null
    await engine.close()
  }
})
