// P1-2：同工作簿多 Sheet 数据源与 JOIN（inner/left、sources 别名、校验）
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const mod = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const { workstudio } = mod
const readCmd = workstudio.commands['xlsx.read']
const analyzeCmd = workstudio.commands['xlsx.analyze']
const createCmd = workstudio.commands['xlsx.create']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-joins-'))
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

const path = join(tempDir, 'joins.xlsx')
const ref = pathToFileURL(path).href
await createCmd.run(
  {
    ref,
    sheets: [
      {
        name: 'Orders',
        rows: [
          ['订单号', '客户编号', '金额(元)'],
          ['A1', 'C1', 100],
          ['A2', 'C2', 200],
          ['A3', 'C1', 50],
          ['A4', 'C9', 300],
        ],
      },
      {
        name: 'Customers',
        rows: [
          ['客户编号', '地区', '等级', '额度(元)'],
          ['C1', '华东', 'VIP', 1000],
          ['C2', '华北', '普通', 500],
        ],
      },
      {
        name: 'Rates',
        rows: [
          ['客户编号', '返点'],
          ['C1', 10],
          ['C2', 20],
        ],
      },
    ],
  },
  ctxFor(path),
)

const read = (input) => readCmd.run(input, {})
const analyze = (input) => analyzeCmd.run(input, {})

test('aggregate JOIN：按 Sheet 名关联 inner join、分组聚合、缓存与 lineage', async () => {
  const spec = {
    from: 'Orders',
    joins: [
      {
        relation: 'Customers',
        type: 'inner',
        on: [{ left: 'Orders.c1', right: 'Customers.c0' }],
      },
    ],
    groupBy: [{ col: 'Customers.c1', as: 'region' }],
    measures: [
      { col: 'Orders.c2', agg: 'sum', as: 'amount' },
      { col: 'Customers.c3', agg: 'sum', as: 'credit' },
      { col: '*', agg: 'count', as: 'n' },
    ],
  }
  const result = await read({ ref, what: 'aggregate', sheet: 'Orders', spec })
  const byRegion = Object.fromEntries(
    result.data.rows.map((row) => [
      row.region,
      [Number(row.amount), Number(row.credit), Number(row.n)],
    ]),
  )
  assert.deepEqual(byRegion, {
    华东: [150, 2000, 2],
    华北: [200, 500, 1],
  })
  assert.deepEqual(result.data.lineage.referencedRelations.sort(), ['Customers', 'Orders'])
  assert.match(result.data.sql, /INNER JOIN "Customers" AS t1 ON t0\."c1" = t1\."c0"/)

  const cached = await read({ ref, what: 'aggregate', sheet: 'Orders', spec })
  assert.equal(cached.data.cached, true)
  assert.deepEqual(
    cached.data.rows.map((row) => [row.region, Number(row.amount)]).sort(),
    result.data.rows.map((row) => [row.region, Number(row.amount)]).sort(),
  )
})

test('aggregate JOIN：left join 保留未匹配行（null 分组）', async () => {
  const inner = await read({
    ref,
    what: 'aggregate',
    sheet: 'Orders',
    spec: {
      from: 'Orders',
      joins: [
        {
          relation: 'Customers',
          type: 'inner',
          on: [{ left: 'Orders.c1', right: 'Customers.c0' }],
        },
      ],
      measures: [{ col: 'Orders.c2', agg: 'sum', as: 'amount' }],
    },
  })
  assert.equal(Number(inner.data.rows[0].amount), 350)

  const left = await read({
    ref,
    what: 'aggregate',
    sheet: 'Orders',
    spec: {
      from: 'Orders',
      joins: [
        {
          relation: 'Customers',
          type: 'left',
          on: [{ left: 'Orders.c1', right: 'Customers.c0' }],
        },
      ],
      groupBy: [{ col: 'Customers.c1', as: 'region' }],
      measures: [
        { col: 'Orders.c2', agg: 'sum', as: 'amount' },
        { col: '*', agg: 'count', as: 'n' },
      ],
    },
  })
  const byRegion = Object.fromEntries(
    left.data.rows.map((row) => [
      row.region ?? '(null)',
      [Number(row.amount), Number(row.n)],
    ]),
  )
  assert.deepEqual(byRegion, {
    华东: [150, 2],
    华北: [200, 1],
    '(null)': [300, 1],
  })
})

test('aggregate JOIN：sources 别名/range/override 与跨源度量校验', async () => {
  const aliased = await read({
    ref,
    what: 'aggregate',
    sheet: 'Orders',
    spec: {
      from: 'o',
      sources: [
        { name: 'o', sheet: 'Orders' },
        { name: 'c', sheet: 'Customers', range: 'A1:D3' },
      ],
      joins: [
        {
          relation: 'c',
          type: 'inner',
          on: [{ left: 'o.c1', right: 'c.c0' }],
        },
      ],
      groupBy: [{ col: 'c.c1', as: 'region' }],
      measures: [{ col: 'o.c2', agg: 'sum', as: 'amount' }],
    },
  })
  const byRegion = Object.fromEntries(
    aliased.data.rows.map((row) => [row.region, Number(row.amount)]),
  )
  assert.deepEqual(byRegion, { 华东: 150, 华北: 200 })

  // 跨源度量单位未确认 → 拒绝；sources[].overrides 确认后放行
  const baseSpec = {
    from: 'o',
    joins: [
      {
        relation: 'r',
        type: 'inner',
        on: [{ left: 'o.c1', right: 'r.c0' }],
      },
    ],
    measures: [{ col: 'r.c1', agg: 'sum', as: 'rebate' }],
  }
  await assert.rejects(
    () =>
      read({
        ref,
        what: 'aggregate',
        sheet: 'Orders',
        spec: {
          ...baseSpec,
          sources: [
            { name: 'o', sheet: 'Orders' },
            { name: 'r', sheet: 'Rates' },
          ],
        },
      }),
    /unit-unknown|单位|口径/,
  )
  const confirmed = await read({
    ref,
    what: 'aggregate',
    sheet: 'Orders',
    spec: {
      ...baseSpec,
      sources: [
        { name: 'o', sheet: 'Orders' },
        {
          name: 'r',
          sheet: 'Rates',
          overrides: { columns: { c1: { unit: '元' } } },
        },
      ],
    },
  })
  assert.equal(Number(confirmed.data.rows[0].rebate), 40)

  await assert.rejects(
    () =>
      read({
        ref,
        what: 'aggregate',
        sheet: 'Orders',
        spec: {
          from: 'Orders',
          joins: [
            {
              relation: 'MissingSheet',
              type: 'inner',
              on: [{ left: 'Orders.c0', right: 'MissingSheet.c0' }],
            },
          ],
          measures: [{ col: '*', agg: 'count' }],
        },
      }),
    /工作表不存在|unknown-relation/,
  )
})
test('aggregate JOIN：跨文件 sources[].ref（多个独立 CSV、相对路径、缓存失效与 lineage）', async () => {
  const ordersPath = join(tempDir, 'orders.csv')
  const customersPath = join(tempDir, 'customers.csv')
  const storesPath = join(tempDir, 'stores.csv')
  await writeFile(
    ordersPath,
    '订单ID,客户ID,门店ID,金额\nA1,C1,S1,100\nA2,C2,S2,200\nA3,C1,S1,50\nA4,C9,S1,300\n',
    'utf8',
  )
  await writeFile(
    customersPath,
    '客户ID,地区\nC1,华东\nC2,华北\n',
    'utf8',
  )
  await writeFile(
    storesPath,
    '门店ID,区域\nS1,华东\nS2,西北\n',
    'utf8',
  )
  const ordersRef = pathToFileURL(ordersPath).href
  const storesRef = pathToFileURL(storesPath).href
  const spec = {
    sources: [
      {
        name: 'orders',
        ref: ordersRef,
        overrides: { columns: { c3: { unit: '元' } } },
      },
      { name: 'customers', ref: 'customers.csv' },
      { name: 'stores', ref: storesRef },
    ],
    from: 'orders',
    joins: [
      {
        relation: 'customers',
        type: 'inner',
        on: [{ left: 'orders.c1', right: 'customers.c0' }],
      },
      {
        relation: 'stores',
        type: 'inner',
        on: [{ left: 'orders.c2', right: 'stores.c0' }],
      },
    ],
    groupBy: [
      { col: 'customers.c1', as: 'region' },
      { col: 'stores.c1', as: 'storeRegion' },
    ],
    measures: [
      { col: 'orders.c3', agg: 'sum', as: 'amount' },
      { col: '*', agg: 'count', as: 'n' },
    ],
  }
  const result = await analyze({ ref: ordersRef, what: 'aggregate', spec })
  const byRegion = Object.fromEntries(
    result.data.rows.map((row) => [
      `${row.region}/${row.storeRegion}`,
      [Number(row.amount), Number(row.n)],
    ]),
  )
  assert.deepEqual(byRegion, {
    '华东/华东': [150, 2],
    '华北/西北': [200, 1],
  })
  const lineage = JSON.stringify(result.data.lineage)
  for (const name of ['orders', 'customers', 'stores'])
    assert.ok(lineage.includes(name), `lineage 缺少跨文件源 ${name}`)
  assert.match(lineage, /customers\.csv|%E5%AE%A2%E6%88%B7|orders\.csv/)

  const cached = await analyze({ ref: ordersRef, what: 'aggregate', spec })
  assert.equal(cached.data.cached, true)

  // 任一源文件内容变化 → 关系指纹变化 → 旧查询缓存失效并重算
  await writeFile(
    customersPath,
    '客户ID,地区\nC1,华南\nC2,华北\n',
    'utf8',
  )
  const refreshed = await analyze({ ref: ordersRef, what: 'aggregate', spec })
  assert.equal(refreshed.data.cached, undefined)
  const newRegions = Object.fromEntries(
    refreshed.data.rows.map((row) => [
      `${row.region}/${row.storeRegion}`,
      Number(row.amount),
    ]),
  )
  assert.deepEqual(newRegions, { '华南/华东': 150, '华北/西北': 200 })

  await assert.rejects(
    () =>
      analyze({
        ref: ordersRef,
        what: 'aggregate',
        spec: {
          sources: [
            {
              name: 'orders',
              ref: ordersRef,
              overrides: { columns: { c3: { unit: '元' } } },
            },
            { name: 'missing', ref: 'missing.csv' },
          ],
          from: 'orders',
          joins: [
            {
              relation: 'missing',
              type: 'inner',
              on: [{ left: 'orders.c1', right: 'missing.c0' }],
            },
          ],
          groupBy: [{ col: 'missing.c1', as: 'region' }],
          measures: [{ col: '*', agg: 'count', as: 'n' }],
        },
      }),
    /文件不存在|not-found/,
  )
})
