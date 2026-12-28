// T1 benchmark-only Arrow prototypes correctness gate (production code untouched).
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import * as prototypes from '../benchmarks/xlsx-materialization/downstream/arrow-prototypes.mjs'
import { buildEdgeFixture, buildFixture } from '../benchmarks/xlsx-materialization/downstream/fixtures.mjs'
import { diffArrowTables, diffIpcStream } from '../benchmarks/xlsx-materialization/downstream/correctness.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
await mkdir(join(root, '.tmp'), { recursive: true })
const tempDir = await mkdtemp(join(root, '.tmp', 'downstream-prototypes-'))
after(async () => {
  await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const entry = [
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
  `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1-arrow.ts').replace(/\\/g, '/'))};`,
].join('\n')
const { build } = await import('esbuild')
const bundlePath = join(tempDir, 'production.mjs')
await build({
  stdin: { contents: entry, resolveDir: root, loader: 'ts' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile: bundlePath,
  external: ['apache-arrow', 'node:*'],
  logLevel: 'silent',
})
const prod = await import(pathToFileURL(bundlePath).href)

function assertParity(reference, candidate, options = {}) {
  const diff = diffArrowTables(reference.table, candidate.table, options)
  assert.equal(diff.equal, true, diff.firstMismatch ?? 'table parity mismatch')
  const ipc = prototypes.arrow.tableToIPC(candidate.table, 'stream')
  const ipcDiff = diffIpcStream(ipc, reference.table, options)
  assert.equal(ipcDiff.equal, true, ipcDiff.firstMismatch ?? 'IPC parity mismatch')
  return diff
}

test('T1 Numeric/Null/Int64/Bool 直构：值、null、Int64 精度、IPC 与 buffer 共享', () => {
  const fixture = buildEdgeFixture(prod)
  const baseline = prod.columnarBatchToArrowTable(fixture.batch, {
    columns: fixture.schema,
  })
  const built = prototypes.buildPrototypeTable(prod, fixture.batch, {
    columns: fixture.schema,
    mode: 'numericDirect',
  })
  const diff = assertParity(baseline, built)
  assert.equal(diff.nullParity, true)
  assert.equal(diff.int64Precision, true)
  assert.equal(diff.numericParity, true)
  assert.equal(diff.rowOrderPreserved, true)
  const details = built.meta.bufferSharing.details
  const f = details.find((item) => item.name === 'f')
  const i = details.find((item) => item.name === 'i')
  const b = details.find((item) => item.name === 'b')
  const n = details.find((item) => item.name === 'n')
  assert.equal(f.direct, true)
  assert.equal(f.valuesShared, true, 'Float64Array 应共享底层 ArrayBuffer')
  assert.equal(f.validityShared, true, 'validity bitmap 应共享底层 ArrayBuffer')
  assert.equal(i.valuesShared, true, 'BigInt64Array 应共享底层 ArrayBuffer')
  assert.equal(n.direct, true)
  assert.equal(n.copied, false)
  // decoded bool 被 Decoder 展开为字节数组，直构需要 pack（不是零拷贝），但结果正确。
  assert.equal(b.direct, true)
  // 原始 int64 边界值精确保留
  const rows = built.table.toArray().map((row) => row.toJSON())
  assert.equal(rows[5].i, -9223372036854775808n)
  assert.equal(rows[6].i, 9223372036854775807n)
  assert.equal(rows[4].i, 9007199254740993n)
  assert.equal(rows[3].i, null)
})

test('T1 Utf8 原始 offsets/data 直构：null/空串/Unicode/长串/重复串/rowFilter/字节 parity', () => {
  const fixture = buildEdgeFixture(prod)
  const raw = prototypes.parseRawXrb1Frame(fixture.frame)
  const baseline = prod.columnarBatchToArrowTable(fixture.batch, {
    columns: fixture.schema,
  })
  const built = prototypes.buildPrototypeTable(prod, fixture.batch, {
    columns: fixture.schema,
    rawFrame: raw,
    mode: 'utf8Direct',
  })
  const diff = assertParity(baseline, built)
  assert.equal(diff.nullParity, true)
  assert.equal(diff.stringUtf8BytesParity, true)
  assert.equal(diff.emptyStringVsNull, true)
  const u = built.meta.bufferSharing.details.find(
    (item) => item.sourceType === 'utf8' && item.direct,
  )
  assert.ok(u)
  assert.equal(u.offsetsShared, true, 'Utf8 offsets 应共享 XRB1 frame ArrayBuffer')
  assert.equal(u.valuesShared, true, 'Utf8 data 应共享 XRB1 frame ArrayBuffer')
  assert.equal(u.validityShared, true, 'Utf8 validity 应共享 XRB1 frame ArrayBuffer')
  assert.equal(u.copied, false)

  const rows = built.table.toArray().map((row) => row.toJSON())
  assert.equal(rows[0].u, '')
  assert.equal(rows[1].u, null)
  assert.equal(rows[2].u, '中文😀')
  assert.equal(rows[4].u, rows[5].u) // 重复字符串
  assert.equal(rows[8].u, null)
  assert.equal(rows[9].u, '')

  // rowFilter / excludedRows：必须保留 null 与空串区别，且过滤路径不共享 frame buffer。
  const rowFilter = (row) => row !== 1 && row !== 4 && row !== 8 && row !== 9
  const baseFiltered = prod.columnarBatchToArrowTable(fixture.batch, {
    columns: fixture.schema,
    rowFilter,
  })
  const filtered = prototypes.buildPrototypeTable(prod, fixture.batch, {
    columns: fixture.schema,
    rawFrame: raw,
    mode: 'utf8Direct',
    rowFilter,
  })
  const fd = assertParity(baseFiltered, filtered)
  assert.equal(fd.nullParity, true)
  assert.equal(fd.stringUtf8BytesParity, true)
  const fu = filtered.meta.bufferSharing.details.find(
    (item) => item.sourceType === 'utf8' && item.direct,
  )
  assert.equal(fu.copied, true)
  assert.equal(fu.offsetsShared, false)
  assert.equal(fu.valuesShared, false)
  const filteredRows = filtered.table.toArray().map((row) => row.toJSON())
  assert.equal(filteredRows.some((row) => row.u === null), false)
  assert.equal(filteredRows.some((row) => row.u === ''), true)
})

test('T1 LargeUtf8 直构：逻辑字符串/UTF-8 bytes/null parity，offsets 需复制 BigInt64', () => {
  const fixture = buildEdgeFixture(prod)
  const raw = prototypes.parseRawXrb1Frame(fixture.frame)
  const baseline = prod.columnarBatchToArrowTable(fixture.batch, {
    columns: fixture.schema,
  })
  const built = prototypes.buildPrototypeTable(prod, fixture.batch, {
    columns: fixture.schema,
    rawFrame: raw,
    mode: 'utf8LargeDirect',
  })
  const diff = assertParity(baseline, built, { allowLargeUtf8: true })
  assert.equal(diff.nullParity, true)
  assert.equal(diff.stringUtf8BytesParity, true)
  assert.ok(diff.typeChanges.some((item) => item.candidate === 'LargeUtf8' && item.expected))
  const large = built.table.schema.fields.find((field) => field.type.toString() === 'LargeUtf8')
  assert.ok(large, '应生成 LargeUtf8 字段')
  const u = built.meta.bufferSharing.details.find(
    (item) => item.sourceType === 'utf8' && item.direct,
  )
  assert.equal(u.offsetsShared, false, 'u32 -> BigInt64 offsets 不能零拷贝')
  assert.equal(u.valuesShared, true)
  assert.equal(u.copied, true)
})

test('T1 Mixed 列语义：纯型 Mixed 直构 + 异质 Mixed 回退，保留 Int64/null/error 语义', () => {
  const fixture = buildEdgeFixture(prod)
  const raw = prototypes.parseRawXrb1Frame(fixture.frame)
  const baseline = prod.columnarBatchToArrowTable(fixture.batch, {
    columns: fixture.schema,
  })
  const built = prototypes.buildPrototypeTable(prod, fixture.batch, {
    columns: fixture.schema,
    rawFrame: raw,
    mode: 'directAll',
  })
  const diff = assertParity(baseline, built)
  assert.equal(diff.mixedSemantics, true)
  assert.equal(diff.int64Precision, true)
  assert.equal(diff.nullParity, true)
  const rows = built.table.toArray().map((row) => row.toJSON())
  // 异质 Mixed auto -> Utf8 字符串化
  assert.equal(rows[1].m, '0.25')
  assert.equal(rows[2].m, '9007199254740993')
  assert.equal(rows[3].m, 'true')
  assert.equal(rows[4].m, '混合中文')
  assert.equal(rows[5].m, null) // error kind -> null（side error record）
  assert.equal(rows[6].m, '')
  // 纯 float64 Mixed 直构 -> float64
  assert.equal(rows[0].mf, null)
  assert.equal(rows[1].mf, 1.5)
  // directAll 中 raw bool 应共享 frame bitmap，raw utf8 共享 offsets/data
  const b = built.meta.bufferSharing.details.find((item) => item.name === 'b')
  assert.equal(b.direct, true)
  assert.equal(b.valuesShared, true, 'raw bool bitmap 应共享 frame buffer')
  const mm = built.meta.bufferSharing.details.find((item) => item.name === 'm')
  assert.equal(mm.fallback, true)
  assert.equal(mm.direct, false)
})

test('T1 Table 合并：已有 RecordBatch 零拷贝合并 vs 从 ColumnarBatch 重建 parity', () => {
  const fixture = buildFixture(prod, {
    dataset: 'types',
    rows: 180,
    cols: 8,
    batchRows: 60,
  })
  const tables = fixture.batches.map(
    (batch) => prod.columnarBatchToArrowTable(batch, { columns: fixture.schema }).table,
  )
  const grouped = prototypes.groupExistingTables(tables)
  assert.equal(grouped.sharedPayloadBuffers, true, '已有 RecordBatch 合并应共享 payload buffer')
  assert.equal(grouped.table.numRows, fixture.rows)
  const groupedIpc = prototypes.arrow.tableToIPC(grouped.table, 'stream')
  const groupedRoundtrip = prototypes.arrow.tableFromIPC(groupedIpc)
  const baselineFull = prototypes.groupExistingTables(tables).table
  const diffGrouped = diffArrowTables(baselineFull, groupedRoundtrip)
  assert.equal(diffGrouped.equal, true, diffGrouped.firstMismatch ?? 'grouped IPC parity')

  const merged = prototypes.mergeColumnarBatches(fixture.batches)
  const rebuilt = prod.columnarBatchToArrowTable(merged, { columns: fixture.schema })
  const diffRebuilt = diffArrowTables(baselineFull, rebuilt.table)
  assert.equal(diffRebuilt.equal, true, diffRebuilt.firstMismatch ?? 'rebuilt table parity')
  const rebuiltIpc = prototypes.arrow.tableToIPC(rebuilt.table, 'stream')
  const rebuiltRoundtrip = prototypes.arrow.tableFromIPC(rebuiltIpc)
  assert.equal(diffArrowTables(baselineFull, rebuiltRoundtrip).equal, true)
})
