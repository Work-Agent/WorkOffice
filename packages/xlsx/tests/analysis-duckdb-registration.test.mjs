// A4: chunked transactional DuckDB relation registration, recovery & concurrency tests.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import * as enc from './helpers/xrb1-encoder.mjs'

const root = join(fileURLToPath(new URL('..', import.meta.url)))
await mkdir(join(root, '.tmp'), { recursive: true })
const workDir = await mkdtemp(join(root, '.tmp', 'duckdb-registration-'))
after(async () => {
  await rm(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const entry = [
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1-arrow.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/relation.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/duckdb.ts').replace(/\\/g, '/'))};`,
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

function makeNumericRelation(name, rowGroups, options = {}) {
  const schema = [{ ordinal: 0, sourceColumn: 0, name: 'c0', type: 'float64' }]
  const batches = []
  const allValues = []
  let rowOffset = 0
  for (let index = 0; index < rowGroups.length; index += 1) {
    const values = rowGroups[index]
    allValues.push(...values)
    const frame = enc.encodeXrb1Frame({
      sequence: index,
      rowOffset,
      last: index === rowGroups.length - 1,
      columns: [{ name: 'c0', type: 'float64', sourceColumn: 0, values }],
    })
    batches.push(mod.decodeXrb1Frame(frame, { descriptor: { columns: schema } }))
    rowOffset += values.length
  }
  const totalRows = allValues.length
  const startRow = options.startRow ?? 0
  const descriptor = {
    sheetId: 'sheet-1',
    sheetName: 'S',
    range: {
      startRow,
      endRow: startRow + Math.max(0, totalRows - 1),
      startColumn: 0,
      endColumn: 0,
    },
    date1904: false,
    totalRows,
    columns: schema,
  }
  const relation = mod.buildRelation({
    name,
    ref: `file:///w/${name}.xlsx`,
    contentHash: 'a'.repeat(64),
    descriptor,
    batches,
    ...(options.excludedRows ? { excludedRows: options.excludedRows } : {}),
  })
  return { relation, allValues, batches }
}

function makeMixedRelation(name, specs) {
  const schema = [{ ordinal: 0, sourceColumn: 0, name: 'm', type: 'mixed' }]
  const batches = []
  let rowOffset = 0
  for (let index = 0; index < specs.length; index += 1) {
    const spec = specs[index]
    const frame = enc.encodeXrb1Frame({
      sequence: index,
      rowOffset,
      last: index === specs.length - 1,
      columns: [
        {
          name: 'm',
          type: 'mixed',
          sourceColumn: 0,
          kinds: spec.kinds,
          values: spec.values,
        },
      ],
    })
    batches.push(mod.decodeXrb1Frame(frame, { descriptor: { columns: schema } }))
    rowOffset += spec.kinds.length
  }
  const totalRows = rowOffset
  const descriptor = {
    sheetId: 'sheet-1',
    sheetName: 'S',
    range: { startRow: 0, endRow: Math.max(0, totalRows - 1), startColumn: 0, endColumn: 0 },
    date1904: false,
    totalRows,
    columns: schema,
  }
  return mod.buildRelation({
    name,
    ref: `file:///w/${name}.xlsx`,
    contentHash: 'b'.repeat(64),
    descriptor,
    batches,
  })
}

async function tableExists(engine, table) {
  const result = await engine.query(
    `SELECT COUNT(*) AS n FROM duckdb_tables() WHERE table_name = '${table.replace(/'/g, "''")}'`,
  )
  return Number(result.rows[0]?.n ?? 0) > 0
}

test('A4 分块注册：行数上限、双上限、单批超限、excludedRows、统计字段与重复注册替换', async () => {
  const engine = await mod.DuckDbEngine.create({
    timeoutMs: 20_000,
    registrationChunkRows: 4,
    registrationChunkBytes: 1024 * 1024,
  })
  try {
    const groups = []
    for (let i = 0; i < 10; i += 1) groups.push([i * 2, i * 2 + 1])
    const { relation, allValues } = makeNumericRelation('chunked', groups, {
      startRow: 100,
      excludedRows: [104], // absolute row: batch2 row0 (relation row offset 4)
    })
    const info = await engine.registerRelation(relation)
    assert.equal(info.table, 'chunked')
    assert.equal(info.batches, 10)
    assert.equal(info.insertedRows, 19)
    assert.equal(info.chunks, 5)
    assert.deepEqual(info.chunkRows, [4, 3, 4, 4, 4])
    assert.equal(info.chunkRows.reduce((a, b) => a + b, 0), 19)
    assert.equal(info.chunkIpcBytes.length, info.chunks)
    assert.ok(info.chunkIpcBytes.every((bytes) => bytes > 0))
    assert.equal(info.arrowBytes, info.chunkIpcBytes.reduce((a, b) => a + b, 0))
    for (const key of [
      'prepareMs',
      'arrowBuildMs',
      'groupMs',
      'ipcEncodeMs',
      'dropMs',
      'beginMs',
      'insertMs',
      'commitMs',
      'rollbackMs',
      'recoveryMs',
    ]) {
      assert.equal(typeof info.stageMs[key], 'number', key)
      assert.ok(info.stageMs[key] >= 0, key)
    }
    const expectedSum = allValues.reduce((sum, value) => sum + value, 0) - allValues[4]
    const row = (await engine.query('SELECT COUNT(*) AS n, SUM(c0) AS s FROM "chunked"')).rows[0]
    assert.equal(Number(row.n), 19)
    assert.equal(Number(row.s), expectedSum)

    // 同名再次注册：替换而非追加。
    const again = await engine.registerRelation(relation)
    assert.equal(again.insertedRows, 19)
    const replaced = (await engine.query('SELECT COUNT(*) AS n, SUM(c0) AS s FROM "chunked"')).rows[0]
    assert.equal(Number(replaced.n), 19)
    assert.equal(Number(replaced.s), expectedSum)

    // 注册另一个同名小表：替换为 3 行。
    const small = makeNumericRelation('chunked', [[7, 8, 9]])
    await engine.registerRelation(small.relation)
    const replacedSmall = (await engine.query('SELECT COUNT(*) AS n, SUM(c0) AS s FROM "chunked"')).rows[0]
    assert.equal(Number(replacedSmall.n), 3)
    assert.equal(Number(replacedSmall.s), 24)
  } finally {
    await engine.close()
  }

  // 字节上限：估算阈值按字节切分；单个 RecordBatch 超过上限时允许独立成 chunk。
  const byteEngine = await mod.DuckDbEngine.create({
    timeoutMs: 20_000,
    registrationChunkRows: 1000,
    registrationChunkBytes: 1,
  })
  try {
    const groups = Array.from({ length: 6 }, (_, i) => [i * 2, i * 2 + 1])
    const { relation } = makeNumericRelation('byte_chunked', groups)
    const info = await byteEngine.registerRelation(relation)
    assert.equal(info.chunks, 6, '单 batch 超过字节上限时每个 batch 独立成 chunk，不能死循环')
    assert.deepEqual(info.chunkRows, [2, 2, 2, 2, 2, 2])
    assert.ok(info.chunkIpcBytes.every((bytes) => bytes > 1))
    const row = (await byteEngine.query('SELECT COUNT(*) AS n FROM "byte_chunked"')).rows[0]
    assert.equal(Number(row.n), 12)
  } finally {
    await byteEngine.close()
  }

  // 估算字节双上限：6 个 batch，每 batch 估算 ~592B，阈值 1200B -> 每 2 个 batch 一个 chunk。
  const groupedEngine = await mod.DuckDbEngine.create({
    timeoutMs: 20_000,
    registrationChunkRows: 1000,
    registrationChunkBytes: 1200,
  })
  try {
    const groups = Array.from({ length: 6 }, (_, i) => [i * 2, i * 2 + 1])
    const { relation } = makeNumericRelation('dual_chunked', groups)
    const info = await groupedEngine.registerRelation(relation)
    assert.equal(info.chunks, 3)
    assert.deepEqual(info.chunkRows, [4, 4, 4])
    const row = (await groupedEngine.query('SELECT COUNT(*) AS n FROM "dual_chunked"')).rows[0]
    assert.equal(Number(row.n), 12)
  } finally {
    await groupedEngine.close()
  }
})

test('A4 注册中途 Insert 失败：rollback 恢复旧表、无部分表、connection 重建、后续注册恢复', async () => {
  const engine = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    const stable = makeNumericRelation('stable', [[1, 2], [3, 4]])
    await engine.registerRelation(stable.relation)
    await engine.query("CREATE TABLE mixed_fail AS SELECT 9 AS old_id, 'old' AS marker")
    // batch0 推断 Float64；batch1 推断 Utf8 -> 分属不同 schema chunk；
    // 第二个 IPC 向已建 Float64 列插入 Utf8 触发真实 DuckDB 异常路径。
    const mixed = makeMixedRelation('mixed_fail', [
      { kinds: [1, 1], values: [1.5, 2.5] },
      { kinds: [4, 4], values: ['x', 'y'] },
    ])
    await assert.rejects(
      () => engine.registerRelation(mixed),
      (error) => {
        assert.equal(error.code, 'engine.duckdb-insert-failed')
        assert.doesNotMatch(error.message, /_setThrew/)
        return true
      },
    )
    assert.equal(engine.alive, true, 'connection 重建后引擎应保持可用')
    assert.ok(engine.warnings.includes('engine.duckdb-connection-recovered'))
    const old = await engine.query('SELECT * FROM "mixed_fail"')
    assert.equal(old.rows.length, 1)
    assert.equal(Number(old.rows[0].old_id), 9)
    assert.equal(old.rows[0].marker, 'old')
    const stableRows = await engine.query('SELECT COUNT(*) AS n FROM "stable"')
    assert.equal(Number(stableRows.rows[0].n), 4)

    // 没有旧表时失败：回滚后不得留下残留表。
    const mixedNoOld = makeMixedRelation('mixed_no_old', [
      { kinds: [1, 1], values: [1.5, 2.5] },
      { kinds: [4, 4], values: ['x', 'y'] },
    ])
    await assert.rejects(() => engine.registerRelation(mixedNoOld))
    assert.equal(engine.alive, true)
    assert.equal(await tableExists(engine, 'mixed_no_old'), false)

    // 后续注册恢复（同一 engine、新 connection），并可正常覆盖旧表。
    const fixed = makeMixedRelation('mixed_fail', [
      { kinds: [1, 1], values: [10.5, 20.5] },
      { kinds: [1, 1], values: [30.5, 40.5] },
    ])
    const info = await engine.registerRelation(fixed)
    assert.equal(info.insertedRows, 4)
    const after = await engine.query('SELECT COUNT(*) AS n, SUM(c0) AS s FROM "mixed_fail"')
    assert.equal(Number(after.rows[0].n), 4)
    assert.equal(Number(after.rows[0].s), 102)
    assert.equal(Number((await engine.query('SELECT COUNT(*) AS n FROM "stable"')).rows[0].n), 4)
  } finally {
    await engine.close()
  }
})

test('A4 注册过程中本地 Arrow 构建失败：仍有 rollback/恢复、无部分表', async () => {
  const engine = await mod.DuckDbEngine.create({
    timeoutMs: 20_000,
    registrationChunkRows: 2,
    registrationChunkBytes: 1024 * 1024,
  })
  try {
    await engine.query("CREATE TABLE local_fail AS SELECT 7 AS old_id")
    const { relation } = makeNumericRelation('local_fail', [[1, 2], [3, 4]])
    const badBatch = {
      ...relation.batches[1],
      status: 'error',
      error: { code: 'xrb1.test', message: 'bad' },
    }
    const badRelation = { ...relation, batches: [relation.batches[0], badBatch] }
    await assert.rejects(
      () => engine.registerRelation(badRelation),
      (error) => error.code === 'xrb1-arrow.invalid-batch',
    )
    assert.equal(engine.alive, true)
    assert.ok(engine.warnings.includes('engine.duckdb-connection-recovered'))
    const old = await engine.query('SELECT * FROM "local_fail"')
    assert.equal(Number(old.rows[0].old_id), 7)
    // 后续注册仍可恢复
    const good = makeNumericRelation('local_fail', [[5, 6]])
    await engine.registerRelation(good.relation)
    assert.equal(Number((await engine.query('SELECT COUNT(*) AS n FROM "local_fail"')).rows[0].n), 2)
  } finally {
    await engine.close()
  }
})

test('A4 并发注册：同名串行化结果确定，不同表名并发无串扰', async () => {
  const engine = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    const sameA = makeNumericRelation('same_table', [[1, 2, 3, 4, 5]])
    const sameB = makeNumericRelation('same_table', [[100, 200, 300]])
    const [infoA, infoB] = await Promise.all([
      engine.registerRelation(sameA.relation),
      engine.registerRelation(sameB.relation),
    ])
    assert.equal(infoA.insertedRows, 5)
    assert.equal(infoB.insertedRows, 3)
    const finalSame = await engine.query('SELECT COUNT(*) AS n, SUM(c0) AS s FROM "same_table"')
    assert.equal(Number(finalSame.rows[0].n), 3)
    assert.equal(Number(finalSame.rows[0].s), 600)

    const tableA = makeNumericRelation('tbl_a', [[1, 2, 3, 4]])
    const tableB = makeNumericRelation('tbl_b', [[10, 20, 30, 40, 50, 60]])
    const [infoTableA, infoTableB] = await Promise.all([
      engine.registerRelation(tableA.relation),
      engine.registerRelation(tableB.relation),
    ])
    assert.equal(infoTableA.chunks, 1)
    assert.equal(infoTableB.chunks, 1)
    const resultA = await engine.query('SELECT COUNT(*) AS n, SUM(c0) AS s FROM "tbl_a"')
    const resultB = await engine.query('SELECT COUNT(*) AS n, SUM(c0) AS s FROM "tbl_b"')
    assert.equal(Number(resultA.rows[0].n), 4)
    assert.equal(Number(resultA.rows[0].s), 10)
    assert.equal(Number(resultB.rows[0].n), 6)
    assert.equal(Number(resultB.rows[0].s), 210)
  } finally {
    await engine.close()
  }
})

test('A4 connection 重建失败：引擎 fail-closed，不再接受操作；新实例可恢复', async () => {
  const engine = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    await engine.query("CREATE TABLE recovery_fail AS SELECT 1 AS old_id")
    const db = engine.db ?? Reflect.get(engine, 'db')
    assert.ok(db && typeof db.connect === 'function')
    const originalConnect = db.connect.bind(db)
    db.connect = async () => {
      throw new Error('simulated connection recovery failure')
    }
    const mixed = makeMixedRelation('recovery_fail', [
      { kinds: [1, 1], values: [1.5, 2.5] },
      { kinds: [4, 4], values: ['x', 'y'] },
    ])
    await assert.rejects(
      () => engine.registerRelation(mixed),
      (error) => error.code === 'engine.duckdb-recovery-failed',
    )
    assert.equal(engine.alive, false)
    await assert.rejects(
      () => engine.query('SELECT 1 AS n'),
      (error) => error.code === 'engine.duckdb-closed',
    )
    db.connect = originalConnect
  } finally {
    await engine.close()
  }
  const fresh = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    const ok = await fresh.query('SELECT 42 AS n')
    assert.equal(Number(ok.rows[0].n), 42)
  } finally {
    await fresh.close()
  }
})

test('A4 空 Relation / 空批次：relation.empty 拒绝；0 行批次可注册为 0 行表', async () => {
  const engine = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    const schema = [{ ordinal: 0, sourceColumn: 0, name: 'c0', type: 'float64' }]
    const emptyBatch = mod.decodeXrb1Frame(
      enc.encodeXrb1Frame({ last: true, columns: [{ name: 'c0', type: 'float64', values: [] }] }),
      { descriptor: { columns: schema } },
    )
    const descriptor = {
      sheetId: 's',
      sheetName: 'S',
      range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 },
      date1904: false,
      totalRows: 0,
      columns: schema,
    }
    const zeroRows = mod.buildRelation({
      name: 'zero_rows',
      ref: 'file:///z.xlsx',
      contentHash: 'd'.repeat(64),
      descriptor,
      batches: [emptyBatch],
    })
    const noBatches = { ...zeroRows, name: 'empty_rel', batches: [] }
    await assert.rejects(() => engine.registerRelation(noBatches), (error) => error.code === 'relation.empty')
    assert.equal(engine.alive, true)
    assert.equal(await tableExists(engine, 'empty_rel'), false)

    const info = await engine.registerRelation(zeroRows)
    assert.equal(info.insertedRows, 0)
    assert.equal(info.batches, 1)
    assert.equal(info.chunks, 1)
    assert.deepEqual(info.chunkRows, [0])
    const count = await engine.query('SELECT COUNT(*) AS n FROM "zero_rows"')
    assert.equal(Number(count.rows[0].n), 0)
  } finally {
    await engine.close()
  }
})

test('A4 Worker 超时 / 注册中被崩溃：失败关闭且新实例恢复', async () => {
  // Worker 超时：timeoutMs=1 使 registration guard 超时并终止 worker。
  const timeoutEngine = await mod.DuckDbEngine.create({ timeoutMs: 1 })
  try {
    const { relation } = makeNumericRelation('timeout_register', [[1, 2, 3]])
    await assert.rejects(
      () => timeoutEngine.registerRelation(relation),
      (error) =>
        ['engine.timeout', 'engine.duckdb-closed', 'engine.duckdb-crashed'].includes(error.code),
    )
    assert.equal(timeoutEngine.alive, false)
    await assert.rejects(
      () => timeoutEngine.query('SELECT 1 AS n'),
      (error) => error.code === 'engine.duckdb-closed',
    )
  } finally {
    await timeoutEngine.close()
  }

  const crashEngine = await mod.DuckDbEngine.create({
    timeoutMs: 20_000,
    registrationChunkRows: 200,
    registrationChunkBytes: 1024 * 1024,
  })
  try {
    // 60 个 200 行 batch，chunkRows=200 -> 60 个 chunk，确保崩溃发生在注册进行中。
    const bigGroups = Array.from({ length: 60 }, (_, i) =>
      Array.from({ length: 200 }, (_, j) => i * 200 + j),
    )
    const { relation } = makeNumericRelation('crash_register', bigGroups)
    const pending = crashEngine.registerRelation(relation)
    await new Promise((resolve) => setTimeout(resolve, 15))
    await crashEngine.crashWorkerForTest()
    await assert.rejects(
      () => pending,
      (error) => ['engine.duckdb-crashed', 'engine.duckdb-closed', 'engine.timeout'].includes(error.code),
    )
    assert.equal(crashEngine.alive, false)
    await assert.rejects(
      () => crashEngine.query('SELECT 1 AS n'),
      (error) => error.code === 'engine.duckdb-closed',
    )
  } finally {
    await crashEngine.close()
  }

  const fresh = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    const ok = await fresh.query('SELECT 7 AS n')
    assert.equal(Number(ok.rows[0].n), 7)
  } finally {
    await fresh.close()
  }
})
