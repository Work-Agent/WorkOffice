// T2 DuckDB insert semantics gates (benchmark harness; production code untouched).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as arrow from 'apache-arrow'
import {
  cloneIpcs,
  closeDuckDb,
  openDuckDb,
  queryJsonRows,
} from '../benchmarks/xlsx-materialization/downstream/duckdb-bench.mjs'

function simpleTable(rows) {
  return new arrow.Table({
    a: arrow.vectorFromArray(rows.map((row) => row[0]), new arrow.Float64()),
    s: arrow.vectorFromArray(rows.map((row) => row[1]), new arrow.Utf8()),
    b: arrow.vectorFromArray(rows.map((row) => row[2]), new arrow.Bool()),
  })
}

test('T2 多 RecordBatch IPC 一次 insert：行数/null/空串/布尔保持', async () => {
  const first = simpleTable([
    [1, 'x', true],
    [null, '', false],
  ])
  const second = simpleTable([
    [3, '中文😀', true],
    [4, null, null],
  ])
  // 同一 schema 的两个 RecordBatch 合成一个多 RecordBatch Table
  const schema = first.schema
  const multi = new arrow.Table(schema, [...first.batches, ...second.batches])
  const ipc = arrow.tableToIPC(multi, 'stream')
  assert.ok(ipc.byteLength > 0)
  const duck = await openDuckDb()
  try {
    await duck.conn.insertArrowFromIPCStream(ipc, { name: 'multi_batch', create: true })
    const rows = await queryJsonRows(duck.conn, 'SELECT * FROM multi_batch ORDER BY a NULLS LAST')
    assert.equal(rows.length, 4)
    const stats = await queryJsonRows(
      duck.conn,
      "SELECT COUNT(*) AS n, COUNT(s) AS ns, COUNT(*) FILTER (WHERE s = '') AS empties, COUNT(*) FILTER (WHERE b) AS trues FROM multi_batch",
    )
    assert.equal(Number(stats[0].n), 4)
    assert.equal(Number(stats[0].ns), 3)
    assert.equal(Number(stats[0].empties), 1)
    assert.equal(Number(stats[0].trues), 2)
  } finally {
    await closeDuckDb(duck)
  }
})

test('T2 事务中途失败：回滚恢复旧表；失败后同连接不可写，新连接可恢复', async () => {
  const goodTable = simpleTable([
    [1, 'a', true],
    [2, 'b', false],
  ])
  const goodIpc = arrow.tableToIPC(goodTable, 'stream')
  const badIpc = () => new Uint8Array([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0, 1, 2, 3, 4])
  const duck = await openDuckDb()
  try {
    await duck.conn.query('DROP TABLE IF EXISTS atomic_test')
    await duck.conn.query("CREATE TABLE atomic_test AS SELECT 1 AS old_id, 'old' AS marker")
    await duck.conn.query('BEGIN TRANSACTION')
    await duck.conn.query('DROP TABLE IF EXISTS atomic_test')
    await duck.conn.insertArrowFromIPCStream(cloneIpcs([goodIpc])[0], {
      name: 'atomic_test',
      create: true,
    })
    await assert.rejects(() =>
      duck.conn.insertArrowFromIPCStream(badIpc(), { name: 'atomic_test', create: false }),
    )
    await duck.conn.query('ROLLBACK')
    const oldRows = await queryJsonRows(duck.conn, 'SELECT * FROM atomic_test')
    assert.equal(oldRows.length, 1)
    assert.equal(Number(oldRows[0].old_id), 1)
    // DuckDB-Wasm 1.32.0 异常路径后同 connection 写路径可能 poison（记录为硬门禁）。
    await assert.rejects(
      () =>
        duck.conn.insertArrowFromIPCStream(cloneIpcs([goodIpc])[0], {
          name: 'after_poison',
          create: true,
        }),
      /_setThrew is not defined|DuckDB/,
    )
    // 同一 in-memory DB 的新 connection 应保持可写，旧表仍可访问。
    const conn2 = await duck.db.connect()
    try {
      const oldViaConn2 = await queryJsonRows(conn2, 'SELECT * FROM atomic_test')
      assert.equal(oldViaConn2.length, 1)
      await conn2.insertArrowFromIPCStream(cloneIpcs([goodIpc])[0], {
        name: 'after_poison_recovered',
        create: true,
      })
      const recovered = await queryJsonRows(conn2, 'SELECT COUNT(*) AS n FROM after_poison_recovered')
      assert.equal(Number(recovered[0].n), 2)
      await conn2.query('DROP TABLE IF EXISTS after_poison_recovered').catch(() => undefined)
    } finally {
      await conn2.close().catch(() => undefined)
    }
  } finally {
    await closeDuckDb(duck)
  }
})
