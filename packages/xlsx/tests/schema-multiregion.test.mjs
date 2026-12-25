// P1-1：多区域 / 非平表 schema、region/view 选择与规范化视图 profile/aggregate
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
const createCmd = workstudio.commands['xlsx.create']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-multiregion-'))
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

async function makeWorkbook(name, sheets) {
  const path = join(tempDir, name)
  const ref = pathToFileURL(path).href
  await createCmd.run(
    {
      ref,
      sheets: sheets.map(([sheet, rows]) => ({ name: sheet, rows })),
    },
    ctxFor(path),
  )
  return ref
}

const read = (input) => readCmd.run(input, {})

test('多区域 schema：并排 flat + key-value，区域选择与视图字段', async () => {
  const ref = await makeWorkbook('multiregion.xlsx', [
    [
      'Multi',
      [
        ['地区', '金额(元)', null, '指标', '状态'],
        ['华东', 100, null, '人数', '充足'],
        ['华北', 200, null, '完成', '正常'],
      ],
    ],
  ])
  const schema = await read({ ref, what: 'schema', sheet: 'Multi' })
  assert.equal(schema.data.primaryRegionId, 'Multi!A1:B3')
  assert.equal(schema.data.regions.length, 2)
  assert.equal(schema.data.regions[0].id, 'Multi!A1:B3')
  assert.equal(schema.data.regions[0].kind, 'flat')
  assert.equal(schema.data.regions[0].views[0].id, 'main')
  assert.equal(schema.data.regions[1].id, 'Multi!D1:E3')
  assert.equal(schema.data.regions[1].kind, 'key-value')
  assert.equal(schema.data.regions[1].views[0].id, 'fields')
  assert.deepEqual(
    schema.data.regions[1].columns.map((column) => column.header),
    ['字段', '值'],
  )

  const primaryAgg = await read({
    ref,
    what: 'aggregate',
    sheet: 'Multi',
    spec: { measures: [{ col: 'c1', agg: 'sum', as: 'total' }] },
  })
  assert.equal(Number(primaryAgg.data.rows[0].total), 300)

  const keyValueProfile = await read({
    ref,
    what: 'profile',
    sheet: 'Multi',
    spec: { region: 'Multi!D1:E3', view: 'fields' },
  })
  assert.equal(keyValueProfile.data.rowCount, 3)
  assert.deepEqual(
    keyValueProfile.data.columns.map((column) => column.name),
    ['字段', '值'],
  )

  const keyValueAgg = await read({
    ref,
    what: 'aggregate',
    sheet: 'Multi',
    spec: {
      region: 'Multi!D1:E3',
      groupBy: ['字段'],
      measures: [{ col: '*', agg: 'count', as: 'n' }],
    },
  })
  assert.equal(keyValueAgg.data.rows.length, 3)

  await assert.rejects(
    () => read({ ref, what: 'profile', sheet: 'Multi', spec: { region: 'NOPE' } }),
    /未知区域/,
  )
  await assert.rejects(
    () =>
      read({
        ref,
        what: 'profile',
        sheet: 'Multi',
        spec: { region: 'Multi!A1:B3', view: 'fields' },
      }),
    /没有视图/,
  )
})

test('matrix：识别矩阵并 melt 后 profile/aggregate', async () => {
  const ref = await makeWorkbook('matrix.xlsx', [
    [
      'Matrix',
      [
        ['地区', 'Q1', 'Q2'],
        ['华东', 100, 150],
        ['华北', 200, 250],
      ],
    ],
  ])
  const schema = await read({ ref, what: 'schema', sheet: 'Matrix' })
  const region = schema.data.regions[0]
  assert.equal(region.kind, 'matrix')
  assert.equal(region.views[0].id, 'melted')
  assert.equal(region.matrix.measure.id, 'c2')
  assert.deepEqual(
    region.columns.map((column) => column.header),
    ['行维度', '列维度', '地区'],
  )

  const profile = await read({ ref, what: 'profile', sheet: 'Matrix' })
  assert.equal(profile.data.rowCount, 4)
  assert.deepEqual(
    profile.data.columns.map((column) => column.name),
    ['行维度', '列维度', '地区'],
  )

  const aggregate = await read({
    ref,
    what: 'aggregate',
    sheet: 'Matrix',
    spec: {
      groupBy: [{ col: 'c0', as: 'region' }],
      measures: [{ col: 'c2', agg: 'sum', as: 'total' }],
      orderBy: [{ col: 'region', dir: 'asc' }],
    },
  })
  const totals = Object.fromEntries(
    aggregate.data.rows.map((row) => [row.region, Number(row.total)]),
  )
  assert.deepEqual(totals, { 华东: 250, 华北: 450 })
})

test('repeated-cards / outline-list：识别并规范化后聚合', async () => {
  const cardsRef = await makeWorkbook('cards.xlsx', [
    [
      'Cards',
      [['周报A'], ['事项1'], ['事项2'], [null], ['周报B'], ['事项3']],
    ],
  ])
  const cardsSchema = await read({ ref: cardsRef, what: 'schema', sheet: 'Cards' })
  const cardsRegion = cardsSchema.data.regions[0]
  assert.equal(cardsRegion.kind, 'repeated-cards')
  assert.equal(cardsRegion.views[0].id, 'records')
  const cardsAgg = await read({
    ref: cardsRef,
    what: 'aggregate',
    sheet: 'Cards',
    spec: {
      groupBy: [{ col: 'c0', as: 'block' }],
      measures: [{ col: '*', agg: 'count', as: 'n' }],
      orderBy: [{ col: 'block', dir: 'asc' }],
    },
  })
  assert.deepEqual(
    cardsAgg.data.rows.map((row) => [Number(row.block), Number(row.n)]),
    [
      [1, 3],
      [2, 2],
    ],
  )

  const outlineRef = await makeWorkbook('outline.xlsx', [
    ['Outline', [['总纲'], ['  子项1'], ['    子子项1'], ['  子项2']]],
  ])
  const outlineSchema = await read({ ref: outlineRef, what: 'schema', sheet: 'Outline' })
  assert.equal(outlineSchema.data.regions[0].kind, 'outline-list')
  assert.equal(outlineSchema.data.regions[0].views[0].id, 'outline')
  const outlineAgg = await read({
    ref: outlineRef,
    what: 'aggregate',
    sheet: 'Outline',
    spec: {
      groupBy: [{ col: 'c0', as: 'level' }],
      measures: [{ col: '*', agg: 'count', as: 'n' }],
      orderBy: [{ col: 'level', dir: 'asc' }],
    },
  })
  assert.deepEqual(
    outlineAgg.data.rows.map((row) => [Number(row.level), Number(row.n)]),
    [
      [1, 1],
      [2, 2],
      [3, 1],
    ],
  )
})
