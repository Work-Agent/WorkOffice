// P1-3：profile 采样/样例、aggregate cursor/高基数、pivot 多度量/bucket/having/orderBy
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import { writeExportRelationFixture } from './helpers/export-relation-fixture.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const mod = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const { workstudio } = mod
const readCmd = workstudio.commands['xlsx.read']
const createCmd = workstudio.commands['xlsx.create']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-query-extras-'))
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
  events: { emit: () => undefined },
})
after(async () => {
  await mod.__xlsxTest?.resetAnalysis?.().catch(() => undefined)
  workstudio.lifecycle.deactivate?.()
  await new Promise((resolve) => setTimeout(resolve, 20))
  await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const ctxFor = (path) => ({
  fs: {
    read: async () => new Uint8Array(await readFile(path)),
    write: async (target, bytes) => writeFile(new URL(target), bytes),
  },
  changed: () => undefined,
})

async function makeWorkbook(name, rows) {
  const path = join(tempDir, name)
  const ref = pathToFileURL(path).href
  await createCmd.run({ ref, sheets: [{ name: 'S', rows }] }, ctxFor(path))
  return { ref, path }
}

const read = (input) => readCmd.run(input, {})

test('profile：sample/exact 采样策略、topValues/numeric/date 样例与缓存隔离', async () => {
  const rows = [['地区', '金额(元)', '日期']]
  const regions = ['华东', '华北', '华东', '华南', '华北', '华东', '华南', '华北', '华东', '华北']
  for (let i = 0; i < 10; i += 1) rows.push([regions[i], (i + 1) * 10, 45000 + i])
  const { ref } = await makeWorkbook('profile-sample.xlsx', rows)

  const sampled = await read({
    ref,
    what: 'profile',
    sheet: 'S',
    spec: { sample: 3 },
  })
  assert.equal(sampled.data.sampled, true)
  assert.equal(sampled.data.rowCount, 10)
  assert.equal(sampled.data.scannedRows, 3)
  assert.equal(sampled.data.coverage.kind, 'sampled')
  assert.equal(sampled.data.coverage.complete, false)
  assert.ok(sampled.data.warnings.some((warning) => warning.startsWith('profile.sampled:3/10')))
  const sampledAmount = sampled.data.columns.find((column) => column.id === 'c1')
  assert.equal(sampledAmount.rowCount, 3)
  assert.equal(sampledAmount.numeric.sampled, true)
  assert.equal(sampledAmount.numeric.min, 10)
  assert.equal(sampledAmount.numeric.max, 100)
  const sampledRegion = sampled.data.columns.find((column) => column.id === 'c0')
  assert.ok(Array.isArray(sampledRegion.topValues))
  assert.ok(sampledRegion.topValues.length > 0)
  const sampledDate = sampled.data.columns.find((column) => column.id === 'c2')
  assert.deepEqual(sampledDate.date, { min: '2023-03-15', max: '2023-03-24' })

  const exact = await read({ ref, what: 'profile', sheet: 'S' })
  assert.equal(exact.data.sampled, false)
  assert.equal(exact.data.coverage.kind, 'exact')
  assert.equal(exact.data.rowCount, 10)
  const exactAmount = exact.data.columns.find((column) => column.id === 'c1')
  assert.equal(exactAmount.rowCount, 10)
  assert.equal(exactAmount.numeric.sampled, false)
  assert.equal(exactAmount.numeric.sum, 550)
  assert.equal(exactAmount.numeric.mean, 55)
  assert.equal(exact.cached, undefined)

  await assert.rejects(
    () =>
      read({
        ref,
        what: 'profile',
        sheet: 'S',
        spec: { sample: 2, exact: true },
      }),
    /sample 与 exact/,
  )
  await assert.rejects(
    () => read({ ref, what: 'profile', sheet: 'S', spec: { sample: 0 } }),
    /sample/,
  )

  // 错误样例（真实夹具：错误值 + 公式错误）
  const fixture = join(tempDir, 'profile-fixture.xlsx')
  await writeExportRelationFixture(fixture)
  const fixtureRef = pathToFileURL(fixture).href
  const errorsProfile = await read({
    ref: fixtureRef,
    what: 'profile',
    sheet: 'Data',
    cols: 'D',
  })
  const formulaCol = errorsProfile.data.columns[0]
  assert.ok(formulaCol.formulaCells >= 3)
  assert.ok(Array.isArray(formulaCol.errors) && formulaCol.errors.length >= 1)
  assert.match(formulaCol.errors[0].address, /^D\d+$/)
  assert.match(formulaCol.errors[0].locator, /^xlsx:cell:Data!D\d+$/)
})

test('aggregate：分组结果 cursor 分页、冲突校验与高基数 warning', async () => {
  const { ref } = await makeWorkbook('agg-page.xlsx', [
    ['地区', '金额(元)'],
    ['A', 10],
    ['B', 20],
    ['C', 30],
    ['D', 40],
    ['E', 50],
  ])
  const baseSpec = {
    groupBy: [{ col: 'c0', as: 'region' }],
    measures: [{ col: 'c1', agg: 'sum', as: 'total' }],
    orderBy: [{ col: 'region', dir: 'asc' }],
    limit: 2,
  }
  const first = await read({ ref, what: 'aggregate', sheet: 'S', spec: baseSpec })
  assert.equal(first.data.rows.length, 2)
  assert.equal(first.data.truncated, true)
  assert.ok(typeof first.data.nextCursor === 'string')
  assert.ok(first.text.includes('nextCursor='))
  assert.equal(first.data.sql.includes('LIMIT 2'), true)

  const second = await read({
    ref,
    what: 'aggregate',
    sheet: 'S',
    spec: { ...baseSpec, cursor: first.data.nextCursor },
  })
  assert.equal(second.data.rows.length, 2)
  assert.equal(second.data.truncated, true)
  assert.ok(second.data.nextCursor)

  const third = await read({
    ref,
    what: 'aggregate',
    sheet: 'S',
    spec: { ...baseSpec, cursor: second.data.nextCursor },
  })
  assert.equal(third.data.rows.length, 1)
  assert.equal(third.data.truncated, false)
  assert.equal(third.data.nextCursor, undefined)

  const all = [...first.data.rows, ...second.data.rows, ...third.data.rows].map(
    (row) => [row.region, Number(row.total)],
  )
  assert.deepEqual(all, [
    ['A', 10],
    ['B', 20],
    ['C', 30],
    ['D', 40],
    ['E', 50],
  ])

  await assert.rejects(
    () =>
      read({
        ref,
        what: 'aggregate',
        sheet: 'S',
        spec: { ...baseSpec, limit: 3, cursor: first.data.nextCursor },
      }),
    /limit 冲突/,
  )
  await assert.rejects(
    () =>
      read({
        ref,
        what: 'aggregate',
        sheet: 'S',
        spec: { ...baseSpec, measures: [{ col: 'c1', agg: 'count', as: 'total' }], cursor: first.data.nextCursor },
      }),
    /cursor 与当前查询|不匹配/,
  )

  // 高基数分组（>500 组）触发 warning
  const bigRows = [['编号', '金额(元)']]
  for (let i = 0; i < 520; i += 1) bigRows.push([`id-${i}`, i + 1])
  const { ref: bigRef } = await makeWorkbook('agg-big-groups.xlsx', bigRows)
  const high = await read({
    ref: bigRef,
    what: 'aggregate',
    sheet: 'S',
    spec: {
      groupBy: [{ col: 'c0', as: 'id' }],
      measures: [{ col: 'c1', agg: 'sum', as: 'total' }],
      limit: 1000,
    },
  })
  assert.equal(high.data.rows.length, 520)
  assert.ok(
    high.data.warnings.some((warning) => warning.startsWith('aggregate.high-cardinality-group:')),
  )
})

test('pivot：多度量 + 日期 bucket 列 + having/orderBy 生成列', async () => {
  const { ref } = await makeWorkbook('pivot-ext.xlsx', [
    ['日期', '品类', '销售额(元)', '数量(件)'],
    [45000, 'A', 100, 1],
    [45010, 'B', 200, 2],
    [45030, 'A', 300, 3],
    [45040, 'B', 400, 4],
  ])
  const result = await read({
    ref,
    what: 'aggregate',
    sheet: 'S',
    spec: {
      groupBy: [{ col: 'c1', as: 'category' }],
      measures: [
        { col: 'c2', agg: 'sum', as: 'sales' },
        { col: 'c3', agg: 'sum', as: 'qty' },
      ],
      pivot: {
        rows: ['c1'],
        cols: [{ col: 'c0', bucket: 'month' }],
        measure: ['sales', 'qty'],
      },
      having: [{ col: 'sales_2023_03', op: 'gt', value: 150 }],
      orderBy: [{ col: 'sales_2023_03', dir: 'desc' }],
    },
  })
  assert.deepEqual(result.data.pivot.generatedColumns, [
    'sales_2023_03',
    'sales_2023_04',
    'qty_2023_03',
    'qty_2023_04',
  ])
  assert.deepEqual(result.data.pivot.measure, ['sales', 'qty'])
  assert.equal(result.data.rows.length, 1)
  const row = result.data.rows[0]
  assert.equal(row.category, 'B')
  assert.equal(Number(row.sales_2023_03), 200)
  assert.equal(Number(row.sales_2023_04), 400)
  assert.equal(Number(row.qty_2023_03), 2)
  assert.equal(Number(row.qty_2023_04), 4)
  assert.match(result.data.sql, /strftime\(/)
  assert.ok(result.data.sql.includes('HAVING'))
  assert.ok(result.data.sql.includes('ORDER BY'))
})
test('aggregate median：中位数度量（含 caseWhen）与类型校验', async () => {
  const { ref } = await makeWorkbook('median.xlsx', [
    ['地区', '金额(元)'],
    ['华东', 100],
    ['华东', 200],
    ['华东', 300],
    ['华东', 400],
    ['华北', 50],
  ])
  const result = await read({
    ref,
    what: 'aggregate',
    sheet: 'S',
    spec: {
      groupBy: [{ col: 'c0', as: 'region' }],
      measures: [
        { col: 'c1', op: 'median', as: 'med' },
        {
          col: 'c1',
          op: 'median',
          as: 'east_med',
          caseWhen: [{ col: 'c0', value: '华东' }],
        },
      ],
      orderBy: [{ col: 'region', dir: 'asc' }],
    },
  })
  const byRegion = Object.fromEntries(
    result.data.rows.map((row) => [
      row.region,
      [Number(row.med), row.east_med === null ? null : Number(row.east_med)],
    ]),
  )
  assert.deepEqual(byRegion, {
    华北: [50, null],
    华东: [250, 250],
  })
  assert.ok(result.data.sql.includes('MEDIAN('))

  await assert.rejects(
    () =>
      read({
        ref,
        what: 'aggregate',
        sheet: 'S',
        spec: {
          measures: [{ col: 'c0', op: 'median', as: 'bad' }],
        },
      }),
    /not-numeric|不能做 median/,
  )
})
