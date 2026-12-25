// Phase 1 基础设施测试：Relation / RelationSet、AnalysisCache、SQL Compiler。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'

import * as enc from './helpers/xrb1-encoder.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-analysis-phase1-'))
after(async () => {
  await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const entry = [
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/relation.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/cache.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/sql-compiler.ts').replace(/\\/g, '/'))};`,
].join('\n')
const { build } = await import('esbuild')
const built = await build({
  stdin: { contents: entry, resolveDir: root, loader: 'ts' },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  logLevel: 'silent',
})
const mod = await import(
  `data:text/javascript;base64,${Buffer.from(built.outputFiles?.[0]?.text ?? '').toString('base64')}`
)

function makeDecodedBatches() {
  // 5 数据列 + 1 个 styleIndex 伴随列（sourceColumn=0）
  const columns = [
    { name: 'c0', type: 'float64', sourceColumn: 0, values: [45000, 45001, 45002] },
    { name: 'c1', type: 'int64', sourceColumn: 1, values: [100, null, 300] },
    { name: 'c2', type: 'utf8', sourceColumn: 2, values: ['华东', '华北', '华东'] },
    { name: 'c3', type: 'utf8', sourceColumn: 3, values: [null, null, null] },
    { name: 'c4', type: 'mixed', sourceColumn: 4, kinds: [1, 4, 5], values: [1.5, 'ABC', null] },
    { name: '__styleIndex_c0', type: 'int64', sourceColumn: 0, system: 'styleIndex', values: [1n, 1n, 1n] },
  ]
  const frame = enc.encodeXrb1Frame({
    sequence: 0,
    rowOffset: 0,
    last: true,
    columns,
    sideRecords: [
      {
        kind: 'formula',
        flags: enc.FORMULA_FLAG.auxIsFormulaText |
          enc.FORMULA_FLAG.cachedValueExists |
          enc.FORMULA_FLAG.cachedValueExported,
        columnOrdinal: 1,
        rowOffset: 0,
        aux: '=A1*2',
      },
      { kind: 'error', flags: 1, columnOrdinal: 1, rowOffset: 1, aux: '#DIV/0!' },
      { kind: 'type-mismatch', flags: 1, columnOrdinal: 1, rowOffset: 2, aux: '300.5' },
    ],
  })
  // mixed 列 kind5(row2) 需要 side error 配套（补一条）
  const frame2 = enc.encodeXrb1Frame({
    sequence: 1,
    rowOffset: 1,
    last: true,
    columns: [
      { name: 'c0', type: 'float64', sourceColumn: 0, values: [45001, 45002] },
      { name: 'c1', type: 'int64', sourceColumn: 1, values: [null, 300] },
      { name: 'c2', type: 'utf8', sourceColumn: 2, values: ['华北', '华东'] },
      { name: 'c3', type: 'utf8', sourceColumn: 3, values: [null, null] },
      { name: 'c4', type: 'mixed', sourceColumn: 4, kinds: [4, 5], values: ['ABC', null] },
      { name: '__styleIndex_c0', type: 'int64', sourceColumn: 0, system: 'styleIndex', values: [1n, 1n] },
    ],
    sideRecords: [
      { kind: 'error', flags: 1, columnOrdinal: 4, rowOffset: 1, aux: '#N/A' },
      { kind: 'formula', flags: 0, columnOrdinal: 1, rowOffset: 1 },
    ],
  })
  // 为了简单：只用一个 3 行批次（包含 kind5 error 配套）
  const single = enc.encodeXrb1Frame({
    last: true,
    columns: [
      { name: 'c0', type: 'float64', sourceColumn: 0, values: [45000, 45001, 45002] },
      { name: 'c1', type: 'int64', sourceColumn: 1, values: [100, null, 300] },
      { name: 'c2', type: 'utf8', sourceColumn: 2, values: ['华东', '华北', '华东'] },
      { name: 'c3', type: 'utf8', sourceColumn: 3, values: [null, null, null] },
      { name: 'c4', type: 'mixed', sourceColumn: 4, kinds: [1, 4, 5], values: [1.5, 'ABC', null] },
      { name: '__styleIndex_c0', type: 'int64', sourceColumn: 0, system: 'styleIndex', values: [1n, 1n, 1n] },
    ],
    sideRecords: [
      { kind: 'formula', flags: 7, columnOrdinal: 1, rowOffset: 0, aux: '=A1*2' },
      { kind: 'error', flags: 1, columnOrdinal: 1, rowOffset: 1, aux: '#DIV/0!' },
      { kind: 'type-mismatch', flags: 1, columnOrdinal: 1, rowOffset: 2, aux: '300.5' },
      { kind: 'error', flags: 1, columnOrdinal: 4, rowOffset: 2, aux: '#N/A' },
    ],
  })
  void frame
  void frame2
  const descriptor = {
    sheetId: 'sheet-1',
    sheetName: 'Data',
    range: { startRow: 10, endRow: 12, startColumn: 0, endColumn: 4 },
    date1904: false,
    totalRows: 3,
    columns: [
      { ordinal: 0, sourceColumn: 0, name: 'c0', type: 'float64' },
      { ordinal: 1, sourceColumn: 1, name: 'c1', type: 'int64' },
      { ordinal: 2, sourceColumn: 2, name: 'c2', type: 'utf8' },
      { ordinal: 3, sourceColumn: 3, name: 'c3', type: 'utf8' },
      { ordinal: 4, sourceColumn: 4, name: 'c4', type: 'mixed' },
      { ordinal: 5, sourceColumn: 0, name: '__styleIndex_c0', type: 'int64', system: 'styleIndex' },
    ],
  }
  const batch = mod.decodeXrb1Frame(single, { descriptor: { columns: descriptor.columns } })
  return { descriptor, batches: [batch] }
}

test('Relation：稳定 ID / 列名/单位/角色/类型 / provenance / coverage / RelationSet', () => {
  const { descriptor, batches } = makeDecodedBatches()
  const relation = mod.buildRelation({
    name: 'orders',
    ref: 'file:///w/orders.xlsx',
    contentHash: 'a'.repeat(64),
    descriptor,
    batches,
    columnNames: {
      c0: '日期',
      c1: '金额(万元)',
      c2: '地区',
      c3: '备注',
      c4: '混合',
    },
    styleNumberFormats: ['General', 'yyyy-mm-dd'],
    overrides: { c2: { role: 'dimension' } },
    excludedRows: [12],
    coverage: { kind: 'exact' },
  })
  assert.equal(relation.rowCount, 3)
  assert.equal(relation.columns.length, 5)
  const byId = Object.fromEntries(relation.columns.map((column) => [column.id, column]))
  assert.equal(byId.c0.name, '日期')
  assert.equal(byId.c0.role, 'time', 'styleIndex=1 + yyyy-mm-dd 应识别为 time')
  assert.equal(byId.c0.styleColumnOrdinal, 5)
  assert.equal(byId.c1.name, '金额(万元)')
  assert.equal(byId.c1.unit, '万元')
  assert.equal(byId.c1.role, 'measure')
  assert.equal(byId.c1.nullable, true)
  assert.equal(byId.c1.provenance.formulaCount, 1)
  assert.equal(byId.c1.provenance.cachedFormulaExported, 1)
  assert.equal(byId.c1.provenance.errorCount, 1)
  assert.equal(byId.c1.provenance.typeMismatchCount, 1)
  assert.equal(byId.c2.type, 'string')
  assert.equal(byId.c2.role, 'dimension')
  assert.equal(byId.c3.role, 'text')
  assert.equal(byId.c3.type, 'string')
  assert.equal(byId.c3.nullable, true)
  assert.equal(byId.c4.type, 'unknown', '混合 float/string 类型 unknown')
  assert.ok(relation.warnings.some((w) => w.startsWith('relation.column-unknown-type:c4')))
  assert.deepEqual(relation.excludedRows, [12])
  assert.equal(relation.coverage.complete, true)
  assert.equal(relation.coverage.scannedRows, 3)
  assert.equal(relation.sideRecords.length, 4)
  assert.equal(relation.sideRecords[0].absoluteRow, 10)
  assert.equal(relation.sideRecords[2].absoluteRow, 12)
  assert.deepEqual(mod.relationColumnValues(relation, 'c2'), ['华东', '华北', '华东'])
  assert.equal(mod.relationColumn(relation, '金额(万元)').id, 'c1')
  assert.throws(
    () => mod.relationColumn(relation, '不存在'),
    (error) => error.code === 'relation.unknown-column',
  )

  const set = new mod.RelationSet()
  set.add(relation)
  assert.equal(set.size, 1)
  assert.equal(set.require('orders'), relation)
  assert.throws(() => set.add(relation), (error) => error.code === 'relation.duplicate-name')
  assert.throws(() => set.require('nope'), (error) => error.code === 'relation.unknown')
  set.clear()
  assert.equal(set.size, 0)
})

test('Relation：空名称/状态帧/空批次拒绝', () => {
  const { descriptor, batches } = makeDecodedBatches()
  assert.throws(
    () => mod.buildRelation({ name: ' ', ref: 'file:///x', descriptor, batches }),
    (error) => error.code === 'relation.invalid',
  )
  assert.throws(
    () => mod.buildRelation({ name: 'x', ref: 'file:///x', descriptor, batches: [] }),
    (error) => error.code === 'relation.invalid',
  )
  const errorFrame = enc.encodeXrb1Frame({ status: 'error', error: { code: 'export.x', message: 'x' } })
  const errorBatch = mod.decodeXrb1Frame(errorFrame)
  assert.throws(
    () => mod.buildRelation({ name: 'x', ref: 'file:///x', descriptor, batches: [errorBatch] }),
    (error) => error.code === 'relation.invalid',
  )
})

test('AnalysisCache：JSON/bytes、contentHash 失效、LRU 配额、坏缓存当作未命中', async () => {
  const cacheDir = join(tempDir, 'cache')
  const cache = new mod.AnalysisCache({ dir: cacheDir, maxBytes: 256 })
  assert.match(mod.structureCacheKey('a'.repeat(64)), /^structure-[a-z0-9]+-[a-f0-9]+-v1$/)
  assert.match(mod.relationCacheKey('b'.repeat(64)), /^relation-[a-z0-9]+-[a-f0-9]+-v1$/)
  assert.equal(
    mod.queryCacheKey({ relationHash: 'r1', normalizedSpec: '{"a":1}' }),
    mod.queryCacheKey({ relationHash: 'r1', normalizedSpec: '{"a":1}' }),
  )
  assert.notEqual(
    mod.queryCacheKey({ relationHash: 'r1', normalizedSpec: '{"a":1}' }),
    mod.queryCacheKey({ relationHash: 'r1', normalizedSpec: '{"a":2}' }),
  )

  const sKey = mod.structureCacheKey('hash-a')
  const rKey = mod.relationCacheKey('hash-a')
  await cache.putJson(sKey, { sheet: 'S', columns: 2 })
  assert.deepEqual(await cache.getJson(sKey), { sheet: 'S', columns: 2 })
  await cache.putBytes(rKey, new Uint8Array(10).fill(7))
  assert.deepEqual(await cache.getBytes(rKey), new Uint8Array(10).fill(7))
  assert.equal(await cache.has(sKey), true)

  // 坏 JSON 当作未命中并删除
  const badKey = 'query-bad'
  await cache.putBytes(badKey, new TextEncoder().encode('{not-json'))
  assert.equal(await cache.getJson(badKey), null)
  assert.equal(await cache.has(badKey), false)

  // 内容哈希失效：只删 structure/relation
  const qKey = mod.queryCacheKey({ relationHash: 'r1', normalizedSpec: 'x' })
  await cache.putJson(qKey, { ok: true })
  assert.equal(await cache.invalidateContentHash('hash-a'), 2)
  assert.equal(await cache.has(sKey), false)
  assert.equal(await cache.has(rKey), false)
  assert.equal(await cache.has(qKey), true)

  // LRU 配额：独立 cache（maxBytes=40）写 3 个 20 字节文件 → 保留最近两个
  const lruDir = join(tempDir, 'cache-lru')
  const lruCache = new mod.AnalysisCache({ dir: lruDir, maxBytes: 40 })
  await lruCache.putBytes('lru-a', new Uint8Array(20))
  await new Promise((resolve) => setTimeout(resolve, 20))
  await lruCache.putBytes('lru-b', new Uint8Array(20))
  await new Promise((resolve) => setTimeout(resolve, 20))
  // touch lru-a → lru-b 最旧
  await lruCache.getBytes('lru-a')
  await lruCache.putBytes('lru-c', new Uint8Array(20))
  const remaining = (await lruCache.listKeys()).sort()
  assert.deepEqual(remaining, ['lru-a', 'lru-c'])
  const stats = await lruCache.stats()
  assert.equal(stats.entries, 2)
  assert.ok(stats.bytes <= 40)
  const detailed = await lruCache.statsByKind()
  assert.equal(detailed.entries, 2)
  assert.ok(detailed.byKind['lru2']?.entries === 2 || Object.values(detailed.byKind).some((v) => v.entries === 2))

  // maxEntries 清理：保留最近 2 条（显式 mtime 避免依赖计时精度）
  const entriesDir = join(tempDir, 'cache-entries')
  const entriesCache = new mod.AnalysisCache({ dir: entriesDir, maxBytes: 1024, maxEntries: 2 })
  const nowSec = Date.now() / 1000
  await entriesCache.putBytes('k1', new Uint8Array(4))
  await utimes(join(entriesDir, 'k1.bin'), nowSec - 30, nowSec - 30)
  await entriesCache.putBytes('k2', new Uint8Array(4))
  await utimes(join(entriesDir, 'k2.bin'), nowSec - 20, nowSec - 20)
  await entriesCache.putBytes('k3', new Uint8Array(4))
  assert.deepEqual((await entriesCache.listKeys()).sort(), ['k2', 'k3'])

  // TTL 清理：写入新条目时移除过期条目
  const ttlDir = join(tempDir, 'cache-ttl')
  const ttlCache = new mod.AnalysisCache({ dir: ttlDir, maxBytes: 1024, ttlMs: 60_000 })
  await ttlCache.putBytes('old', new Uint8Array(4))
  await utimes(join(ttlDir, 'old.bin'), nowSec - 3600, nowSec - 3600)
  await ttlCache.putBytes('fresh', new Uint8Array(4))
  assert.deepEqual(await ttlCache.listKeys(), ['fresh'])
  await entriesCache.clear()
  await ttlCache.clear()

  // 流式写入器：分块写入 + commit 原子生效；abort 不残留临时文件
  const streamDir = join(tempDir, 'cache-stream')
  const streamCache = new mod.AnalysisCache({ dir: streamDir, maxBytes: 1024 })
  const writer = await streamCache.openWriter('stream-key')
  await writer.write(new Uint8Array([1, 2, 3]))
  await writer.write(new Uint8Array([4, 5]))
  await writer.commit()
  assert.deepEqual(await streamCache.getBytes('stream-key'), new Uint8Array([1, 2, 3, 4, 5]))
  const aborted = await streamCache.openWriter('aborted-key')
  await aborted.write(new Uint8Array([9, 9]))
  await aborted.abort()
  assert.equal(await streamCache.has('aborted-key'), false)
  assert.equal((await readdir(streamDir)).some((name) => name.endsWith('.tmp')), false)
  await streamCache.clear()
  const names = await readdir(lruDir)
  assert.equal(names.some((name) => name.endsWith('.tmp')), false, '原子写不残留 tmp')
  await assert.rejects(
    () => lruCache.getBytes('bad key/../'),
    (error) => error.code === 'analysis-cache.invalid-key',
  )
  await cache.clear()
  await lruCache.clear()
})

test('SQL Compiler：结构化 spec → 安全 SQL（聚合/JOIN/过滤/排序/limit 上限）', () => {
  const catalog = {
    orders: {
      name: 'orders',
      columns: [
        { id: 'c0', name: 'id', role: 'id' },
        { id: 'c1', name: 'customer_id', role: 'dimension' },
        { id: 'c2', name: 'amount', role: 'measure' },
        { id: 'c3', name: 'region', role: 'dimension' },
      ],
    },
    customers: {
      name: 'customers',
      columns: [
        { id: 'c0', name: 'id', role: 'id' },
        { id: 'c1', name: 'region', role: 'dimension' },
        { id: 'c2', name: 'segment', role: 'dimension' },
      ],
    },
  }
  const compiled = mod.compileAnalysisSpec(
    {
      from: 'orders',
      joins: [
        {
          relation: 'customers',
          type: 'left',
          on: [{ left: 'orders.c1', right: 'customers.c0' }],
        },
      ],
      where: [
        { column: 'orders.c3', op: 'eq', value: "华东' OR 1=1 --" },
        { column: 'orders.c2', op: 'gte', value: 100 },
        { column: 'orders.c2', op: 'notIn', values: [0, -1] },
        { column: 'customers.c2', op: 'isNotNull' },
        { column: 'customers.c2', op: 'contains', value: '企业' },
      ],
      groupBy: ['customers.c1'],
      measures: [
        { column: 'orders.c2', op: 'sum', alias: 'total' },
        { column: 'orders.c0', op: 'countDistinct', alias: 'order_cnt' },
        { column: 'orders.c2', op: 'avg' },
      ],
      orderBy: [{ column: 'total', direction: 'desc' }],
      limit: 100,
      offset: 5,
    },
    catalog,
  )
  assert.match(compiled.sql, /^SELECT t1\."c1" AS "c1", SUM\(t0\."c2"\) AS "total", COUNT\(DISTINCT t0\."c0"\) AS "order_cnt", AVG\(t0\."c2"\) AS "avg_c2"/)
  assert.match(compiled.sql, /FROM "orders" AS t0/)
  assert.match(compiled.sql, /LEFT JOIN "customers" AS t1 ON t0\."c1" = t1\."c0"/)
  assert.ok(compiled.sql.includes(`t0."c3" = '华东'' OR 1=1 --'`), '字符串字面量必须转义单引号')
  assert.ok(compiled.sql.includes('t0."c2" >= 100'))
  assert.ok(compiled.sql.includes('t0."c2" NOT IN (0, -1)'))
  assert.ok(compiled.sql.includes('t1."c2" IS NOT NULL'))
  assert.ok(compiled.sql.includes(`strpos(CAST(t1."c2" AS VARCHAR), '企业') > 0`))
  assert.ok(compiled.sql.includes('GROUP BY t1."c1"'))
  assert.ok(compiled.sql.includes('ORDER BY "total" DESC'))
  assert.ok(compiled.sql.endsWith('LIMIT 100 OFFSET 5'))
  assert.deepEqual(compiled.referencedRelations, ['orders', 'customers'])
  assert.equal(compiled.select.length, 4)

  // 无 measure → groupBy 维度输出
  const dims = mod.compileAnalysisSpec(
    { from: 'orders', groupBy: ['orders.region'], orderBy: [{ column: 'orders.region', direction: 'asc' }] },
    catalog,
  )
  assert.match(dims.sql, /SELECT t0\."c3" AS "c3"/)
  assert.match(dims.sql, /GROUP BY t0\."c3"/)
  assert.match(dims.sql, /ORDER BY t0\."c3" ASC/)
  assert.ok(dims.sql.includes('LIMIT 10000'))
  assert.equal(dims.limit, 10000)
})

test('SQL Compiler：错误路径（未知表/列、歧义、注入列、limit 上限、非法过滤）', () => {
  const catalog = {
    orders: {
      name: 'orders',
      columns: [
        { id: 'c0', name: 'amount' },
        { id: 'c1', name: 'region' },
      ],
    },
    other: {
      name: 'other',
      columns: [
        { id: 'c0', name: 'amount' },
        { id: 'c1', name: 'tag' },
      ],
    },
  }
  const expectCode = (spec, code, options) => {
    assert.throws(
      () => mod.compileAnalysisSpec(spec, catalog, options),
      (error) => error instanceof mod.SqlCompileError && error.code === code,
    )
  }
  expectCode({ from: 'missing', groupBy: ['c0'] }, 'analysis.unknown-relation')
  expectCode({ from: 'orders', measures: [{ column: 'c9', op: 'sum' }] }, 'analysis.unknown-column')
  expectCode(
    { from: 'orders', measures: [{ column: 'c0; DROP TABLE x', op: 'sum' }] },
    'analysis.unknown-column',
  )
  expectCode({ from: 'orders', measures: [{ column: 'c0', op: 'sum' }], limit: 10001 }, 'analysis.limit-too-large')
  expectCode({ from: 'orders', measures: [{ column: 'c0', op: 'sum' }], limit: 0 }, 'analysis.invalid-limit')
  expectCode({ from: 'orders', measures: [{ column: 'c0', op: 'sum', alias: 'a' }, { column: 'c1', op: 'count', alias: 'a' }] }, 'analysis.duplicate-alias')
  expectCode({ from: 'orders', measures: [{ column: 'c0', op: 'countDistinct' }], orderBy: [{ column: 'c1' }] }, 'analysis.invalid-order-by')
  expectCode(
    { from: 'orders', joins: [{ relation: 'other', type: 'inner', on: [{ left: 'orders.c0', right: 'other.c0' }] }], measures: [{ column: 'c1', op: 'sum' }] },
    'analysis.ambiguous-column',
  )
  expectCode(
    { from: 'orders', measures: [{ column: 'c0', op: 'sum' }], where: [{ column: 'c0', op: 'contains', value: 3 }] },
    'analysis.invalid-filter',
  )
  expectCode(
    { from: 'orders', measures: [{ column: 'c0', op: 'sum' }], joins: [{ relation: 'orders', type: 'inner', on: [{ left: 'c0', right: 'c0' }] }] },
    'analysis.invalid-spec',
  )
})

test('SQL Compiler：日期分桶（1904）/ having / caseWhen 条件聚合', () => {
  const catalog = {
    dates: {
      name: 'dates',
      date1904: true,
      columns: [
        { id: 'c0', name: '日期', role: 'time' },
        { id: 'c1', name: '地区', role: 'dimension' },
        { id: 'c2', name: '金额', role: 'measure' },
      ],
    },
  }
  const compiled = mod.compileAnalysisSpec(
    {
      from: 'dates',
      groupBy: [{ column: 'c0', bucket: 'month', alias: 'month' }],
      measures: [
        { column: 'c2', op: 'sum', alias: 'total' },
        {
          column: 'c2',
          op: 'sum',
          alias: 'east_total',
          caseWhen: [{ column: 'c1', value: '华东' }],
        },
      ],
      having: [{ column: 'total', op: 'gte', value: 100 }],
      orderBy: [{ column: 'month', direction: 'asc' }],
    },
    catalog,
  )
  assert.ok(compiled.sql.includes("DATE '1904-01-01'"))
  assert.ok(compiled.sql.includes("strftime("))
  assert.ok(compiled.sql.includes("'%Y-%m'"))
  assert.ok(compiled.sql.includes('AS "month"'))
  assert.ok(compiled.sql.includes("CASE WHEN t0.\"c1\" = '华东' THEN t0.\"c2\" END"))
  assert.ok(compiled.sql.includes('HAVING SUM(t0."c2") >= 100'))
  assert.ok(compiled.sql.includes('ORDER BY "month" ASC'))
  assert.throws(
    () =>
      mod.compileAnalysisSpec(
        {
          from: 'dates',
          groupBy: [{ column: 'c0', bucket: 'decade' }],
          measures: [{ column: 'c2', op: 'sum' }],
        },
        catalog,
      ),
    (error) => error instanceof mod.SqlCompileError && error.code === 'analysis.invalid-group-by',
  )
})

