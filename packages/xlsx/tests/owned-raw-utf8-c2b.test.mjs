// C2-B: Relation-owned Raw Utf8 integration PoC tests.
// Owned columns replace JS strings; Arrow/DuckDB direct; SQL/Profile/Aggregate parity;
// budget fallback; L2 fallback; fail-closed and Arrow failure semantics.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import * as enc from './helpers/xrb1-encoder.mjs'

const root = join(fileURLToPath(new URL('..', import.meta.url)))
await mkdir(join(root, '.tmp'), { recursive: true })
const workDir = await mkdtemp(join(root, '.tmp', 'owned-c2b-'))
after(async () => {
  await rm(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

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
  { ordinal: 2, sourceColumn: 2, name: 'note', type: 'utf8' },
]
const schema = {
  sheetId: 'sheet-1',
  sheetName: 'Data',
  range: { startRow: 0, endRow: 9, startColumn: 0, endColumn: 2 },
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
    {
      id: 'c2',
      name: 'note',
      sourceColumn: 2,
      type: 'string',
      role: 'dimension',
      aggregatable: false,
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
const rows = [
  ['name', 0, 'note'],
  ['\uFEFFA', 1, null],
  [null, 2, 'b'],
  ['', 3, 'C'],
  ['中文😀', 4, ''],
  ['dup', 5, '中'],
  ['dup', 6, '😀'],
  ['abc\uFEFF', 7, 'a'],
  ['\uFEFF\uFEFFx', 8, 'a'],
  ['z', 9, 'a'],
]
const groups = [rows.slice(0, 4), rows.slice(4, 10)]
const expectedNames = rows.map((row) =>
  row[0] === null ? null : row[0].replace(/^\uFEFF/, ''),
)
const expectedNotes = rows.map((row) =>
  row[2] === null ? null : row[2].replace(/^\uFEFF/, ''),
)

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
          {
            name: 'note',
            type: 'utf8',
            sourceColumn: 2,
            values: group.map((row) => row[2]),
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
    columnCount: 3,
    totalRows: rows.length,
    columns: descriptorColumns,
    batchRows: 4,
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

function makeStubEngine() {
  return {
    invoke() {
      throw new Error('L2 缓存命中不应调用 invoke')
    },
    exportNext() {
      throw new Error('L2 缓存命中不应调用 exportNext')
    },
  }
}

async function materializeOwned(relationName, extra = {}) {
  const { frames, descriptor } = makeFrames()
  const engine = makeFakeEngine(frames, descriptor)
  const relation = await mod.materializeRelation({
    engine,
    source,
    schema,
    relationName,
    relationStorageMode: 'owned-raw-utf8',
    ...extra,
  })
  return { relation, engine, frames, descriptor }
}

async function materializeBaseline(relationName, extra = {}) {
  const { frames, descriptor } = makeFrames()
  const engine = makeFakeEngine(frames, descriptor)
  const relation = await mod.materializeRelation({
    engine,
    source,
    schema,
    relationName,
    ...extra,
  })
  return { relation, engine, frames, descriptor }
}

function captureOwners() {
  const owners = []
  const original = mod.Xrb1RawFrameOwnerImpl.prototype.retain
  mod.Xrb1RawFrameOwnerImpl.prototype.retain = function patchedRetain() {
    owners.push(this)
    return original.call(this)
  }
  return {
    owners,
    restore() {
      mod.Xrb1RawFrameOwnerImpl.prototype.retain = original
    },
  }
}

function normalize(value) {
  if (typeof value === 'bigint') return value.toString()
  if (Array.isArray(value)) return value.map(normalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v)]))
  }
  return value
}

test('C2-B Relation Owned storage：替换 JS String/无 raw lease/Arrow direct/Query/Profile/Aggregate parity', async () => {
  mod.resetOwnedRawPendingMetrics()
  const capture = captureOwners()
  let owned
  let baseline
  try {
    owned = await materializeOwned('OwnedData')
    baseline = await materializeBaseline('BaseData')
  } finally {
    capture.restore()
  }
  const relation = owned.relation
  assert.equal(relation.storageMode, 'owned-raw-utf8')
  assert.equal(relation.rowCount, rows.length)
  assert.ok(relation.ownedRawBytes > 0)
  assert.equal(relation.ownedRawFallbackReason, undefined)
  assert.equal(relation.warnings.some((w) => w.startsWith('relation.owned-raw-fallback')), false)
  // 所有 decode raw leases 在事务提交后释放；Relation 不留 raw/owner/lease。
  assert.ok(capture.owners.length >= 2)
  assert.ok(capture.owners.every((owner) => owner.activeLeaseCount === 0))
  for (const batch of relation.batches) {
    assert.equal(batch.rawUtf8, undefined)
    assert.equal(batch.rawFrameOwner, undefined)
    for (const column of batch.columns) {
      if (column.type === 'utf8') {
        assert.equal(column.storage, 'owned-raw-utf8')
        assert.equal(column.values, null)
        assert.equal(column.utf8Materialized, false)
        assert.equal(column.raw, undefined)
        assert.equal(column.leases, undefined)
      }
    }
  }
  // metadata nullable / provenance 从 owned validity 判定。
  assert.equal(relation.columns[0].nullable, true)
  assert.equal(relation.columns[1].nullable, false)
  assert.equal(relation.columns[2].nullable, true)
  assert.throws(
    () => mod.relationColumnValues(relation, 'c0'),
    (error) => error.code === 'relation.owned-raw-unsupported',
  )
  const pending = mod.ownedRawPendingMetrics()
  assert.equal(pending.pendingOwnedRawBytes, 0)
  assert.ok(pending.peakPendingOwnedRawBytes > 0)

  // Owned Arrow Direct：无 BOM scan / 共享 buffers；第一帧含 BOM + null。
  const built = mod.columnarBatchToArrowTable(relation.batches[0], { columns: descriptorColumns })
  const info = built.columns[0].utf8
  assert.equal(info.storage, 'owned-raw-utf8')
  assert.equal(info.direct, true)
  assert.equal(info.copied, false)
  assert.equal(info.offsetsShared, true)
  assert.equal(info.dataShared, true)
  assert.equal(info.validityShared, true)
  assert.equal(info.bomCompacted, false)
  assert.equal(info.leaseActive, null)
  // rowFilter 路径：复制重排且值一致（excludedRows 注册会走该路径）。
  const filtered = mod.columnarBatchToArrowTable(relation.batches[0], {
    columns: descriptorColumns,
    rowFilter: (row) => row !== 0,
  })
  assert.equal(filtered.columns[0].utf8.direct, false)
  assert.equal(filtered.columns[0].utf8.copied, true)
  assert.equal(filtered.columns[0].utf8.rowFiltered, true)
  assert.equal(filtered.table.numRows, 3)

  const duck = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    await duck.registerRelation(baseline.relation)
    const ownedInfo = await duck.registerRelation(relation)
    assert.equal(ownedInfo.insertedRows, rows.length - 1) // excluded row 0
    const queries = [
      'SELECT c0, c1, c2 FROM "{T}" ORDER BY c1 NULLS LAST',
      'SELECT c0, c2 FROM "{T}" ORDER BY c1 NULLS FIRST',
      'SELECT c0, c1 FROM "{T}" WHERE c0 = \'dup\' ORDER BY c1',
      "SELECT c0, COUNT(*) AS n FROM \"{T}\" WHERE c0 IN ('A','中文😀','a','') GROUP BY c0 ORDER BY c0",
      'SELECT c0, c2 FROM "{T}" WHERE c0 LIKE \'%a%\' OR c0 IS NULL ORDER BY c1',
      'SELECT c0, c2 FROM "{T}" WHERE c0 LIKE \'a%\' ORDER BY c1',
      'SELECT c2, COUNT(*) AS n, COUNT(DISTINCT c2) AS d FROM "{T}" GROUP BY c2 ORDER BY 1',
      'SELECT COUNT(*) AS n, SUM(c1) AS s, AVG(c1) AS a, MIN(c1) AS mn, MAX(c1) AS mx FROM "{T}"',
      'SELECT DISTINCT c2 FROM "{T}" ORDER BY c2 NULLS LAST',
    ]
    const baseDesc = await duck.query('DESCRIBE "BaseData"')
    const ownedDesc = await duck.query('DESCRIBE "OwnedData"')
    assert.deepEqual(normalize(ownedDesc.rows), normalize(baseDesc.rows))
    for (const template of queries) {
      const baseSql = template.replaceAll('{T}', 'BaseData')
      const ownedSql = template.replaceAll('{T}', 'OwnedData')
      const baseResult = await duck.query(baseSql)
      const ownedResult = await duck.query(ownedSql)
      assert.deepEqual(
        normalize(ownedResult.rows),
        normalize(baseResult.rows),
        `SQL parity failed: ${ownedSql}`,
      )
      assert.deepEqual(ownedResult.columns, baseResult.columns)
    }

    // runProfile：owned 与 materialized 的 profile 列结果一致。
    const baseProfile = await mod.runProfile(duck, baseline.relation)
    const ownedProfile = await mod.runProfile(duck, relation)
    assert.deepEqual(normalize(ownedProfile.data.columns), normalize(baseProfile.data.columns))
    assert.equal(ownedProfile.data.rowCount, baseProfile.data.rowCount)

    // runAggregate：同一 RelationSet / QueryService 路径，结果一致。
    const ownedSet = new mod.RelationSet()
    ownedSet.add(relation)
    const baseSet = new mod.RelationSet()
    baseSet.add(baseline.relation)
    const aggregateSpec = (from) => ({
      from,
      where: [{ column: 'c1', op: 'gt', value: 1 }],
      groupBy: [{ column: 'c0', alias: 'k' }],
      measures: [
        { column: 'c1', op: 'sum', alias: 's' },
        { column: 'c1', op: 'count', alias: 'n' },
      ],
      orderBy: [{ column: 'k', direction: 'asc' }],
    })
    const ownedAgg = await mod.runAggregate(duck, ownedSet, aggregateSpec('OwnedData'))
    const baseAgg = await mod.runAggregate(duck, baseSet, aggregateSpec('BaseData'))
    assert.deepEqual(normalize(ownedAgg.data.rows), normalize(baseAgg.data.rows))
  } finally {
    await duck.close()
  }
})

test('C2-B Owned 事务：预算超限整 Relation fallback materialized，释放 raw leases 并结果一致', async () => {
  mod.resetOwnedRawPendingMetrics()
  const capture = captureOwners()
  let relation
  let engine
  try {
    const result = await materializeOwned('BudgetFallback', {
      ownedRawMaxBytesPerRelation: 8,
    })
    relation = result.relation
    engine = result.engine
  } finally {
    capture.restore()
  }
  assert.equal(relation.storageMode, 'materialized')
  assert.equal(relation.ownedRawBytes, 0)
  assert.equal(relation.ownedRawFallbackReason, 'budget')
  assert.ok(relation.warnings.includes('relation.owned-raw-fallback:budget'))
  assert.equal(engine.released, true)
  assert.ok(capture.owners.length >= 1)
  assert.ok(capture.owners.every((owner) => owner.activeLeaseCount === 0))
  for (const batch of relation.batches) {
    assert.equal(batch.rawUtf8, undefined)
    assert.equal(batch.rawFrameOwner, undefined)
    for (const column of batch.columns) {
      if (column.type === 'utf8') {
        assert.equal(column.storage, undefined)
        assert.equal(column.utf8Materialized, true)
        assert.ok(Array.isArray(column.values))
        assert.equal(column.raw, undefined)
      }
    }
  }
  assert.deepEqual(mod.relationColumnValues(relation, 'c0'), expectedNames)
  const pending = mod.ownedRawPendingMetrics()
  assert.equal(pending.pendingOwnedRawBytes, 0)
  assert.ok(pending.peakPendingOwnedRawBytes > 0)

  // 与 materialized baseline 语义一致
  const baseline = await materializeBaseline('BudgetBaseline')
  const duck = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    await duck.registerRelation(baseline.relation)
    await duck.registerRelation(relation)
    const baseResult = await duck.query(
      'SELECT c0, c1, c2 FROM "BudgetBaseline" ORDER BY c1',
    )
    const result = await duck.query(
      'SELECT c0, c1, c2 FROM "BudgetFallback" ORDER BY c1',
    )
    assert.deepEqual(normalize(result.rows), normalize(baseResult.rows))
  } finally {
    await duck.close()
  }
  assert.deepEqual(mod.relationColumnValues(relation, 'c0'), expectedNames)
  assert.deepEqual(mod.relationColumnValues(relation, 'c2'), expectedNotes)
  assert.deepEqual(
    mod.relationColumnValues(relation, 'c0'),
    mod.relationColumnValues(baseline.relation, 'c0'),
  )
  assert.deepEqual(
    mod.relationColumnValues(relation, 'c2'),
    mod.relationColumnValues(baseline.relation, 'c2'),
  )
})

test('C2-B Owned B3 不兼容：owned 模式不创建 payload；L2 命中保持 materialized fallback', async () => {
  const { frames, descriptor } = makeFrames()
  await assert.rejects(
    () =>
      mod.materializeRelation({
        engine: makeFakeEngine(frames, descriptor),
        source,
        schema,
        relationName: 'Conflict',
        relationStorageMode: 'owned-raw-utf8',
        rawRegistrationPayload: true,
      }),
    (error) => error.code === 'relation.owned-raw-payload-conflict',
  )

  const cache = new mod.AnalysisCache({
    dir: join(workDir, 'cache-l2'),
    maxBytes: 4 * 1024 * 1024,
  })
  const capture = captureOwners()
  try {
    const first = await materializeOwned('L2Owned', { cache })
    assert.equal(first.relation.storageMode, 'owned-raw-utf8')
    assert.equal(first.engine.released, true)
    assert.ok(capture.owners.every((owner) => owner.activeLeaseCount === 0))
  } finally {
    capture.restore()
  }
  const cached = await mod.materializeRelation({
    engine: makeStubEngine(),
    source,
    schema,
    relationName: 'L2Owned',
    cache,
    relationStorageMode: 'owned-raw-utf8',
  })
  assert.equal(cached.storageMode, 'materialized')
  assert.equal(cached.ownedRawBytes, 0)
  assert.equal(cached.ownedRawFallbackReason, 'l2-cache-hit')
  assert.ok(cached.warnings.includes('relation.owned-raw-fallback:l2-cache-hit'))
  for (const batch of cached.batches) {
    assert.equal(batch.rawUtf8, undefined)
    assert.equal(batch.rawFrameOwner, undefined)
    for (const column of batch.columns) {
      if (column.type === 'utf8') {
        assert.equal(column.utf8Materialized, true)
        assert.ok(Array.isArray(column.values))
      }
    }
  }
  assert.deepEqual(mod.relationColumnValues(cached, 'c0'), expectedNames)
})

test('C2-B Owned 失败路径：非法 UTF-8 fail closed 并释放已完成 raw lease/export', async () => {
  const { frames, descriptor } = makeFrames()
  // 第二帧写坏一个 UTF-8 字节：first 帧 raw lease 必须被释放，错误不得降级 fallback。
  const badSecond = frames[1].slice()
  const marker = new TextEncoder().encode('abc')
  let found = -1
  for (let i = 0; i + marker.length <= badSecond.length; i += 1) {
    if (
      badSecond[i] === marker[0] &&
      badSecond[i + 1] === marker[1] &&
      badSecond[i + 2] === marker[2]
    ) {
      found = i
      break
    }
  }
  assert.ok(found >= 0, '应能定位第二帧中的 UTF-8 内容')
  badSecond[found] = 0xff
  const capture = captureOwners()
  let engine
  try {
    engine = makeFakeEngine([frames[0], badSecond], descriptor)
    await assert.rejects(
      () =>
        mod.materializeRelation({
          engine,
          source,
          schema,
          relationName: 'BadUtf8',
          relationStorageMode: 'owned-raw-utf8',
        }),
      (error) => error.code === 'xrb1.invalid-utf8',
    )
  } finally {
    capture.restore()
  }
  assert.equal(engine.released, true)
  assert.ok(capture.owners.length >= 1)
  assert.ok(capture.owners.every((owner) => owner.activeLeaseCount === 0))
  const pending = mod.ownedRawPendingMetrics()
  assert.equal(pending.pendingOwnedRawBytes, 0)
})

test('C2-B Arrow 构建失败：不自动转 materialized、不 mutate Relation；A4 fail-closed 契约保持', async () => {
  const { relation } = await materializeOwned('ArrowFailure')
  const firstBatch = relation.batches[0]
  const ownedColumn = firstBatch.columns[0]
  assert.equal(ownedColumn.storage, 'owned-raw-utf8')
  const badColumn = {
    ...ownedColumn,
    hasNulls: !ownedColumn.hasNulls, // validity 与 hasNulls 不一致 -> Arrow 校验失败
  }
  const badRelation = {
    ...relation,
    name: 'ArrowFailureBad',
    batches: [
      {
        ...firstBatch,
        columns: [badColumn, ...firstBatch.columns.slice(1)],
      },
      ...relation.batches.slice(1),
    ],
  }
  const duck = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    await assert.rejects(
      () => duck.registerRelation(badRelation),
      (error) => error.code === 'xrb1-arrow.owned-raw-invalid',
    )
    // Relation 本身未被 mutate，仍是 own storage；原 relation 可正常注册。
    assert.equal(relation.storageMode, 'owned-raw-utf8')
    assert.equal(relation.batches[0].columns[0].storage, 'owned-raw-utf8')
    assert.equal(relation.batches[0].columns[0].values, null)
    const info = await duck.registerRelation(relation)
    assert.equal(info.insertedRows, rows.length - 1)
  } finally {
    await duck.close()
  }
})
