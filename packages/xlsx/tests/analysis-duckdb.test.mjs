// Phase 2 DuckDB 独立引擎：生命周期/隔离、Arrow 注册、Relation 排除行、查询限额、超时 reject。
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import * as enc from './helpers/xrb1-encoder.mjs'

const root = join(fileURLToPath(new URL('..', import.meta.url)))
await (await import('node:fs/promises')).mkdir(join(root, '.tmp'), { recursive: true })
const workDir = await mkdtemp(join(root, '.tmp', 'duckdb-engine-'))
after(async () => {
  await rm(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const entry = [
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1-arrow.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/relation.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/duckdb.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/sql-compiler.ts').replace(/\\/g, '/'))};`,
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

function makeRelation() {
  const columns = [
    { name: 'c0', type: 'float64', sourceColumn: 0, values: [10, null, 30] },
    { name: 'c1', type: 'utf8', sourceColumn: 1, values: ['华东', '华北', '合计'] },
  ]
  const frame = enc.encodeXrb1Frame({ last: true, columns })
  const descriptor = {
    sheetId: 'sheet-1',
    sheetName: 'S',
    range: { startRow: 10, endRow: 12, startColumn: 0, endColumn: 1 },
    date1904: false,
    totalRows: 3,
    columns: columns.map((c, ordinal) => ({ ordinal, sourceColumn: c.sourceColumn, name: c.name, type: c.type })),
  }
  const batch = mod.decodeXrb1Frame(frame, { descriptor: { columns: descriptor.columns } })
  return mod.buildRelation({
    name: 'sales',
    ref: 'file:///w/sales.xlsx',
    contentHash: 'c'.repeat(64),
    descriptor,
    batches: [batch],
    columnNames: { c0: '金额', c1: '地区' },
    excludedRows: [12], // 绝对行：合计行
  })
}

test('DuckDbEngine：创建/版本/registerRelation 排除 excludedRows/SQL Compiler 查询', async () => {
  const engine = await mod.DuckDbEngine.create({ timeoutMs: 20_000, maxResultRows: 1000 })
  try {
    assert.ok(engine.alive)
    assert.match(engine.version, /^v?\d+\./)
    assert.equal(engine.warnings.length, 0, `不应有设置 warning：${engine.warnings.join('; ')}`)
    const relation = makeRelation()
    const info = await engine.registerRelation(relation)
    assert.equal(info.table, 'sales')
    assert.equal(info.insertedRows, 2, 'excludedRows=[12] 应排除合计行')
    assert.equal(info.batches, 1)

    const count = await engine.query('SELECT COUNT(*) AS n, SUM("c0") AS s FROM "sales"')
    assert.equal(count.columns.sort().join(','), 'n,s')
    assert.equal(Number(count.rows[0].n), 2)
    assert.equal(Number(count.rows[0].s), 10)
    assert.equal(count.truncated, false)

    const set = new mod.RelationSet()
    set.add(relation)
    const compiled = mod.compileAnalysisSpec(
      {
        from: 'sales',
        groupBy: ['sales.c1'],
        measures: [{ column: 'sales.c0', op: 'sum', alias: 'total' }],
        orderBy: [{ column: 'sales.c1', direction: 'asc' }],
      },
      set,
    )
    const grouped = await engine.query(compiled.sql)
    assert.equal(grouped.rows.length, 2)
    assert.deepEqual(
      grouped.rows.map((row) => [row.c1, Number(row.total)]),
      [
        ['华东', 10],
        ['华北', 0],
      ],
    )
    // 查询结果限额截断
    const limited = await engine.query('SELECT * FROM range(100)', { maxRows: 5 })
    assert.equal(limited.rows.length, 5)
    assert.equal(limited.totalRows, 100)
    assert.equal(limited.truncated, true)
    const byteLimited = await engine.query('SELECT * FROM range(100)', { maxBytes: 40 })
    assert.ok(byteLimited.rows.length < 100)
    assert.equal(byteLimited.truncated, true)
  } finally {
    await engine.close()
  }
  assert.equal(engine.alive, false)
})

test('DuckDbEngine：查询超时终止独立 worker 并 reject pending；可重建新实例', async () => {
  const engine = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  await engine.close()
  const engine2 = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    await assert.rejects(
      () =>
        engine2.query('SELECT SUM(range) FROM range(500000000)', {
          timeoutMs: 1,
        }),
      (error) => error.code === 'engine.timeout',
    )
    assert.equal(engine2.alive, false)
    await assert.rejects(
      () => engine2.query('SELECT 1'),
      (error) => error.code === 'engine.duckdb-closed',
    )
  } finally {
    await engine2.close()
  }
  const engine3 = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    const r = await engine3.query('SELECT 42 AS answer')
    assert.equal(Number(r.rows[0].answer), 42)
    assert.equal(engine3.version, engine3.version)
  } finally {
    await engine3.close()
  }
})

test('DuckDbEngine：错误路径映射稳定（非法 SQL/聚合/损坏 Arrow）不泄露内部异常', async () => {
  const engine = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    await assert.rejects(
      () => engine.query('SELECT * FROM missing_table'),
      (error) => {
        assert.equal(error.code, 'engine.duckdb-query-failed')
        assert.doesNotMatch(error.message, /_setThrew/)
        assert.match(error.message, /DuckDB 查询失败/)
        return true
      },
    )
    await assert.rejects(
      () => engine.query("SELECT SUM(c) FROM (VALUES ('abc')) t(c)"),
      (error) => {
        assert.equal(error.code, 'engine.duckdb-query-failed')
        assert.doesNotMatch(error.message, /_setThrew/)
        return true
      },
    )
    if (engine.alive) {
      const ok = await engine.query('SELECT 5 AS n')
      assert.equal(Number(ok.rows[0].n), 5)
    }
    await assert.rejects(
      () => engine.insertArrowIPC('broken', new Uint8Array([1, 2, 3, 4]), { create: true }),
      (error) => {
        assert.equal(error.code, 'engine.duckdb-insert-failed')
        assert.doesNotMatch(error.message, /_setThrew/)
        return true
      },
    )
    const validArrow = mod.columnarBatchToArrowIPC(makeRelation().batches[0], {
      select: [{ ordinal: 0, name: 'c0' }],
    }).ipc
    const truncatedArrow = validArrow.slice(0, Math.max(8, Math.floor(validArrow.byteLength / 2)))
    let insertError = null
    try {
      await engine.insertArrowIPC('broken2', truncatedArrow, { create: true })
    } catch (error) {
      insertError = error
    }
    if (insertError) {
      assert.ok(
        ['engine.duckdb-insert-failed', 'engine.duckdb-crashed', 'engine.duckdb-closed'].includes(
          insertError.code,
        ),
      )
      assert.doesNotMatch(insertError.message, /_setThrew/)
    } else if (engine.alive) {
      await assert.rejects(
        () => engine.query('SELECT * FROM "broken2"'),
        (error) => {
          assert.equal(error.code, 'engine.duckdb-query-failed')
          assert.doesNotMatch(error.message, /_setThrew/)
          return true
        },
      )
    }
    if (engine.alive) {
      const ok = await engine.query('SELECT 6 AS n')
      assert.equal(Number(ok.rows[0].n), 6)
    }
  } finally {
    await engine.close()
  }
  const fresh = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    const ok = await fresh.query('SELECT 7 AS n')
    assert.equal(Number(ok.rows[0].n), 7)
  } finally {
    await fresh.close()
  }
})

test('DuckDbEngine：worker 崩溃 reject pending、标记不可用且新实例恢复', async () => {
  const engine = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    const pending = engine.query('SELECT SUM(range) FROM range(500000000)', {
      timeoutMs: 10_000,
    })
    await new Promise((resolve) => setTimeout(resolve, 25))
    await engine.crashWorkerForTest()
    await assert.rejects(
      () => pending,
      (error) =>
        ['engine.duckdb-crashed', 'engine.duckdb-closed', 'engine.timeout'].includes(error.code),
    )
    assert.equal(engine.alive, false)
    await assert.rejects(
      () => engine.query('SELECT 1'),
      (error) => error.code === 'engine.duckdb-closed',
    )
  } finally {
    await engine.close()
  }
  const fresh = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    const ok = await fresh.query('SELECT 8 AS n')
    assert.equal(Number(ok.rows[0].n), 8)
  } finally {
    await fresh.close()
  }
})
test('DuckDbEngine：dist/duckdb 资产脱离 node_modules 自包含启动（Apache Arrow 已内置）', async () => {
  const src = join(root, 'dist/duckdb')
  const isolated = join(workDir, 'duckdb-isolated')
  await mkdir(isolated, { recursive: true })
  for (const name of ['duckdb-node.cjs', 'duckdb-node-mvp.worker.cjs', 'duckdb-mvp.wasm']) {
    await cp(join(src, name), join(isolated, name))
  }
  // 插件安装包只有 dist/、没有 node_modules：裸 require('apache-arrow') 会炸。
  for (const name of ['duckdb-node.cjs', 'duckdb-node-mvp.worker.cjs']) {
    const text = await readFile(join(isolated, name), 'utf8')
    assert.equal(
      /require\(["']apache-arrow["']\)/.test(text),
      false,
      `${name} 仍把 apache-arrow 作为运行时外部依赖`,
    )
  }
  const engine = await mod.DuckDbEngine.create({
    assetsDir: isolated,
    timeoutMs: 20_000,
  })
  try {
    const result = await engine.query('SELECT 42 AS answer')
    assert.equal(Number(result.rows[0].answer), 42)
  } finally {
    await engine.close()
  }
})
