// Phase 2 编排测试：schema 识别（表头/汇总行/类型/角色/override/cache）+
// 真实 XLSX → Relation → DuckDB → aggregate/profile 信封。
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import * as enc from './helpers/xrb1-encoder.mjs'
import { writeExportRelationFixture } from './helpers/export-relation-fixture.mjs'

const root = join(fileURLToPath(new URL('..', import.meta.url)))
await mkdir(join(root, '.tmp'), { recursive: true })
const workRoot = await mkdtemp(join(root, '.tmp', 'analysis-phase2-'))
after(async () => {
  await rm(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const entry = [
  `export * from ${JSON.stringify(join(root, 'src/engine/wasm.ts').replace(/\\/g, '/'))};`,
  `export { setScope, clearScope } from ${JSON.stringify(join(root, 'src/engine/scope.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/export-relation.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1-arrow.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/relation.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/cache.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/schema.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/sql-compiler.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/duckdb.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/analyzer.ts').replace(/\\/g, '/'))};`,
].join('\n')
const bundlePath = join(workRoot, 'bundle.mjs')
const { build } = await import('esbuild')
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
await copyFile(join(root, 'dist/wasm-worker.mjs'), join(workRoot, 'wasm-worker.mjs'))
await copyFile(join(root, 'dist/xlsx-engine.wasm'), join(workRoot, 'xlsx-engine.wasm'))
const mod = await import(pathToFileURL(bundlePath).href)

function syntheticPreview() {
  const columns = [
    {
      name: 'c0',
      type: 'mixed',
      sourceColumn: 0,
      kinds: [4, 1, 1, 1, 4],
      values: ['日期', 45000, 45001, 45002, '合计'],
    },
    {
      name: 'c1',
      type: 'mixed',
      sourceColumn: 1,
      kinds: [4, 4, 4, 4, 4],
      values: ['地区', '华东', '华北', '华东', ''],
    },
    {
      name: 'c2',
      type: 'mixed',
      sourceColumn: 2,
      kinds: [4, 1, 1, 1, 1],
      values: ['金额(万元)', 100.5, 12.5, 200, 313],
    },
    {
      name: 'c3',
      type: 'mixed',
      sourceColumn: 3,
      kinds: [4, 4, 4, 0, 4],
      values: ['备注', 'a', 'b', null, ''],
    },
    {
      name: 'c4',
      type: 'mixed',
      sourceColumn: 4,
      kinds: [4, 4, 4, 4, 4],
      values: ['编号', 'A001', 'A002', 'A003', ''],
    },
    {
      name: '__styleIndex_c0',
      type: 'int64',
      sourceColumn: 0,
      system: 'styleIndex',
      values: [1n, 1n, 1n, 1n, 1n],
    },
  ]
  const frame = enc.encodeXrb1Frame({ last: true, columns })
  const descriptorColumns = columns.map((column, ordinal) => ({
    ordinal,
    sourceColumn: column.sourceColumn,
    name: column.name,
    type: column.type,
    ...(column.system ? { system: column.system } : {}),
  }))
  const descriptor = {
    sheetId: 'sheet-1',
    sheetName: 'S',
    range: { startRow: 10, endRow: 14, startColumn: 0, endColumn: 4 },
    date1904: false,
    totalRows: 5,
    columns: descriptorColumns,
  }
  const batch = mod.decodeXrb1Frame(frame, { descriptor: { columns: descriptorColumns } })
  return { descriptor, batches: [batch] }
}

test('detectSchema：表头/汇总行/类型/角色/单位/置信度 + overrides', () => {
  const { descriptor, batches } = syntheticPreview()
  const schema = mod.detectSchema({
    descriptor,
    batches,
    styleNumberFormats: ['General', 'yyyy-mm-dd'],
  })
  assert.deepEqual(schema.headerRows, [10])
  assert.deepEqual(schema.summaryRows, [14])
  assert.deepEqual(schema.excludedRows, [10, 14])
  assert.equal(schema.confidence, 0.9)
  assert.ok(schema.evidence.includes('header:first-row-heuristic'))
  assert.ok(schema.evidence.some((item) => item.startsWith('summary:keyword:合计')))
  assert.ok(schema.evidence.includes('style-date:c0'))
  assert.deepEqual(
    schema.columns.map((column) => [column.id, column.name, column.type, column.role, column.unit ?? null]),
    [
      ['c0', '日期', 'number', 'time', null],
      ['c1', '地区', 'string', 'dimension', null],
      ['c2', '金额(万元)', 'number', 'measure', '万元'],
      ['c3', '备注', 'string', 'text', null],
      ['c4', '编号', 'string', 'id', null],
    ],
  )

  const overridden = mod.detectSchema({
    descriptor,
    batches,
    styleNumberFormats: ['General', 'yyyy-mm-dd'],
    overrides: {
      headerRows: [10],
      summaryRows: [12],
      columns: { c2: { name: '销售额', role: 'measure', unit: '元' } },
    },
  })
  assert.deepEqual(overridden.headerRows, [10])
  assert.deepEqual(overridden.summaryRows, [12])
  assert.deepEqual(overridden.excludedRows, [10, 12])
  assert.equal(overridden.confidence, 1)
  assert.ok(overridden.appliedOverrides.includes('headerRows'))
  assert.ok(overridden.appliedOverrides.includes('summaryRows'))
  assert.ok(overridden.appliedOverrides.includes('columns:c2'))
  const c2 = overridden.columns.find((column) => column.id === 'c2')
  assert.equal(c2.name, '销售额')
  assert.equal(c2.unit, '元')
})

test('detectSchema：无表头时给出问题/确认项，不硬猜', () => {
  const columns = [
    { name: 'c0', type: 'float64', sourceColumn: 0, values: [1, 2, 3] },
    { name: 'c1', type: 'float64', sourceColumn: 1, values: [4, 5, 6] },
  ]
  const frame = enc.encodeXrb1Frame({ last: true, columns })
  const descriptorColumns = columns.map((column, ordinal) => ({
    ordinal,
    sourceColumn: column.sourceColumn,
    name: column.name,
    type: column.type,
  }))
  const batch = mod.decodeXrb1Frame(frame, { descriptor: { columns: descriptorColumns } })
  const schema = mod.detectSchema({
    descriptor: {
      sheetId: 's',
      sheetName: 'S',
      range: { startRow: 0, endRow: 2, startColumn: 0, endColumn: 1 },
      date1904: false,
      totalRows: 3,
      columns: descriptorColumns,
    },
    batches: [batch],
  })
  assert.deepEqual(schema.headerRows, [])
  assert.ok(schema.questions.some((question) => /表头/.test(question)))
  assert.ok(schema.confirmations.some((item) => item.id === 'header' && item.blocking === false))
  assert.ok(schema.confirmations.every((item) => item.blocking === false))
  assert.ok(schema.confidence < 0.7)
  assert.equal(schema.columns[0].name, 'column_0')
})

test('端到端：真实 XLSX → schema(cache) → Relation → DuckDB → aggregate/profile 信封', async () => {
  const fixturePath = join(workRoot, 'semantic.xlsx')
  await writeExportRelationFixture(fixturePath)
  mod.setScope({ pluginId: 'xlsx', tempDir: workRoot, dataDir: workRoot })
  mod.resetWasmEngine()
  const engine = await mod.loadWasmEngine(workRoot)
  assert.ok(engine && engine.background === true)
  const guest = await engine.writeTemp('semantic.xlsx', await (await import('node:fs/promises')).readFile(fixturePath))
  const meta = await engine.invoke({
    version: 1,
    requestId: 'open',
    command: 'open',
    path: guest,
    progressive: false,
  })
  const dataSheet = meta.sheets.find((sheet) => sheet.name === 'Data')
  const styleNumberFormats = (meta.styles ?? []).map((style) => style.numberFormat)
  const source = {
    ref: 'file:///w/semantic.xlsx',
    contentHash: 'a'.repeat(64),
    sessionId: meta.sessionId,
    sheetId: dataSheet.id,
    sheetName: 'Data',
    range: { startRow: 0, endRow: 5, startColumn: 0, endColumn: 4 },
    styleNumberFormats,
  }
  const cache = new mod.AnalysisCache({ dir: join(workRoot, 'cache'), maxBytes: 1024 * 1024 })

  const first = await mod.detectAnalysisSchema({ engine, source, cache })
  assert.equal(first.cached, false)
  const schema = first.schema
  assert.deepEqual(schema.headerRows, [0])
  assert.deepEqual(schema.summaryRows, [5])
  assert.deepEqual(schema.excludedRows, [0, 5])
  assert.deepEqual(
    schema.columns.map((column) => column.name),
    ['日期', '地区', '金额', '公式结果', '备注'],
  )
  assert.equal(schema.columns[0].role, 'time')
  assert.equal(schema.columns[4].role, 'text')
  assert.equal((await cache.listKeys()).length, 1)

  const second = await mod.detectAnalysisSchema({ engine, source, cache })
  assert.equal(second.cached, true)
  assert.deepEqual(second.schema.columns.map((column) => column.name), schema.columns.map((c) => c.name))

  const relation = await mod.materializeRelation({
    engine,
    source,
    schema,
    relationName: 'Data',
    cache,
    batchRows: 2,
  })
  assert.equal(relation.name, 'Data')
  assert.equal(relation.rowCount, 6)
  assert.equal(relation.batches.length >= 3, true)
  assert.equal(relation.coverage.complete, true, '多批帧最后一帧 done 也必须判定 coverage=exact')
  assert.deepEqual(relation.excludedRows, [0, 5])
  assert.equal(relation.columns.length, 5)
  assert.ok(relation.columns.every((column) => column.provenance.formulaCount >= 0))
  assert.ok(relation.sideRecords.filter((record) => record.kind === mod.Xrb1SideKind.Formula).length >= 3)
  assert.ok(relation.sideRecords.filter((record) => record.kind === mod.Xrb1SideKind.Error).length >= 2)

  // L2 Relation 落盘缓存：命中时不重新导出（stub engine 任何调用都报错），按新 relationName 重建
  const cacheKeys = await cache.listKeys()
  const relationKey = cacheKeys.find((key) => key.startsWith('relation-'))
  assert.ok(relationKey, `L2 缓存应写入 relation- 键：${cacheKeys.join(', ')}`)
  const stubEngine = {
    invoke() {
      throw new Error('L2 cache hit 不应再调用 export engine')
    },
    exportNext() {
      throw new Error('L2 cache hit 不应再调用 exportNext')
    },
  }
  const fromCache = await mod.materializeRelation({
    engine: stubEngine,
    source,
    schema,
    relationName: 'DataCached',
    cache,
  })
  assert.equal(fromCache.name, 'DataCached')
  assert.equal(fromCache.id, 'DataCached')
  assert.equal(fromCache.rowCount, relation.rowCount)
  assert.deepEqual(
    fromCache.columns.map((column) => [column.id, column.name, column.type, column.role, column.unit]),
    relation.columns.map((column) => [column.id, column.name, column.type, column.role, column.unit]),
  )
  assert.equal(fromCache.sideRecords.length, relation.sideRecords.length)
  assert.deepEqual(
    fromCache.sideRecords.map((record) => [record.kind, record.absoluteRow, record.columnOrdinal]),
    relation.sideRecords.map((record) => [record.kind, record.absoluteRow, record.columnOrdinal]),
  )

  // 缓存损坏 → 当作 miss 重新导出并覆盖写回有效缓存
  await cache.putBytes(relationKey, new Uint8Array([1, 2, 3, 4]))
  const recovered = await mod.materializeRelation({
    engine,
    source,
    schema,
    relationName: 'DataRecovered',
    cache,
  })
  assert.equal(recovered.rowCount, relation.rowCount)
  const repaired = await cache.getBytes(relationKey)
  assert.ok(repaired && repaired.byteLength > 4, '损坏缓存应被重新导出覆盖')

  // 列裁剪：只导出 spec 引用列；L2 缓存按列集隔离（裁剪缓存不能被完整查询误用）
  const subsetCache = new mod.AnalysisCache({ dir: join(workRoot, 'subset-cache'), maxBytes: 1024 * 1024 })
  const subset = await mod.materializeRelation({
    engine,
    source,
    schema,
    relationName: 'DataSubset',
    cache: subsetCache,
    selectSourceColumns: [1, 2],
  })
  assert.deepEqual(
    subset.columns.map((column) => column.id),
    ['c1', 'c2'],
  )
  const fullAgain = await mod.materializeRelation({
    engine,
    source,
    schema,
    relationName: 'DataFull',
    cache: subsetCache,
  })
  assert.equal(fullAgain.columns.length, 5, '完整导出不得命中裁剪过的 L2 缓存')

  const duck = await mod.DuckDbEngine.create({ timeoutMs: 20_000 })
  try {
    const relations = new mod.RelationSet()
    relations.add(relation)
    const registered = await mod.registerRelations(duck, relations)
    assert.equal(registered[0].insertedRows, 4, '表头行 0 与汇总行 5 必须被排除')

    const aggregate = await mod.runAggregate(duck, relations, {
      from: 'Data',
      measures: [
        { column: 'Data.c0', op: 'sum', alias: 'total' },
        { column: '*', op: 'count', alias: 'n' },
      ],
    })
    assert.equal(aggregate.what, 'aggregate')
    assert.equal(Number(aggregate.data.rows[0].n), 4)
    assert.equal(Number(aggregate.data.rows[0].total), 135003)
    assert.equal(aggregate.coverage.kind, 'exact')
    assert.equal(aggregate.coverage.totalRows, 6)
    assert.deepEqual(aggregate.lineage.excludedRows, [0, 5])
    assert.ok(aggregate.data.sql.includes('SUM(t0."c0") AS "total"'))
    assert.ok(aggregate.text.includes('total'))
    assert.ok(Array.isArray(aggregate.warnings))

    const profile = await mod.runProfile(duck, relation, ['c0', 'c1'])
    assert.equal(profile.what, 'profile')
    assert.equal(profile.data.rowCount, 4)
    const p0 = profile.data.columns.find((column) => column.id === 'c0')
    assert.equal(p0.nonNull, 3)
    assert.equal(p0.nullCount, 1)
    assert.equal(p0.distinctCount, 3)
    assert.equal(Number(p0.min), 45000)
    assert.equal(Number(p0.max), 45002)
    const p1 = profile.data.columns.find((column) => column.id === 'c1')
    assert.equal(p1.nonNull, 4)
    assert.equal(p1.distinctCount, 2)

    const envelope = mod.schemaEnvelope(schema)
    assert.equal(envelope.what, 'schema')
    assert.ok(envelope.text.includes('sheet=Data'))
    assert.equal(envelope.coverage.complete, true)
  } finally {
    await duck.close()
    mod.resetWasmEngine()
    mod.clearScope()
  }
})
