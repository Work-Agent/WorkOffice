// T4：统一 Semantic Validator —— query 与 aggregate 共用 unit/aggregatable/type 门禁。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const mod = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const { workstudio } = mod
const queryCmd = workstudio.commands['xlsx.query']
const analyzeCmd = workstudio.commands['xlsx.analyze']
const createCmd = workstudio.commands['xlsx.create']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-semantics-'))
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

let workbookCounter = 0

async function makeSemanticsWorkbook() {
  workbookCounter += 1
  const path = join(tempDir, `semantics-${workbookCounter}.xlsx`)
  const ref = pathToFileURL(path).href
  await createCmd.run(
    {
      ref,
      sheets: [
        {
          name: 'Semantics',
          rows: [
            ['地区', '数量', '金额(元)', '编号'],
            ['华东', 2, 100, 1001],
            ['华北', 3, 200, 1002],
            ['华东', 4, 300, 1003],
            ['华北', 1, 400, 1004],
          ],
        },
      ],
    },
    ctxFor(path),
  )
  return { path, ref }
}

function aggregateSpec(overrides) {
  return {
    from: 'Semantics',
    measures: [{ col: 'c1', op: 'sum', as: 'total' }],
    ...(overrides ? { overrides } : {}),
  }
}

test('query 与 aggregate 语义门禁一致：unitUnknown / not-aggregatable / not-numeric', async () => {
  const { ref } = await makeSemanticsWorkbook()

  // 数量(c1)：数值列但无单位（unitUnknown）→ 两入口均阻断 unit-unknown。
  await assert.rejects(
    () => queryCmd.run({ ref, sql: 'SELECT SUM("c1") AS total FROM "Semantics"' }, {}),
    (error) => error.code === 'analysis.unit-unknown',
  )
  await assert.rejects(
    () =>
      analyzeCmd.run(
        { ref, what: 'aggregate', sheet: 'Semantics', spec: aggregateSpec() },
        {},
      ),
    (error) => error.code === 'analysis.unit-unknown',
  )

  // 编号(c3)：数值列但 role=id 不可聚合 → 两入口均阻断 not-aggregatable。
  await assert.rejects(
    () => queryCmd.run({ ref, sql: 'SELECT SUM("c3") AS total FROM "Semantics"' }, {}),
    (error) => error.code === 'analysis.not-aggregatable',
  )
  await assert.rejects(
    () =>
      analyzeCmd.run(
        {
          ref,
          what: 'aggregate',
          sheet: 'Semantics',
          spec: { measures: [{ col: 'c3', op: 'sum', as: 'total' }] },
        },
        {},
      ),
    (error) => error.code === 'analysis.not-aggregatable',
  )

  // 地区(c0)：字符串 → 两入口均阻断 not-numeric。
  await assert.rejects(
    () => queryCmd.run({ ref, sql: 'SELECT SUM("c0") AS total FROM "Semantics"' }, {}),
    (error) => error.code === 'analysis.not-numeric',
  )
  await assert.rejects(
    () =>
      analyzeCmd.run(
        {
          ref,
          what: 'aggregate',
          sheet: 'Semantics',
          spec: { measures: [{ col: 'c0', op: 'sum', as: 'total' }] },
        },
        {},
      ),
    (error) => error.code === 'analysis.not-numeric',
  )

  // 聚合函数之外/允许的 op：COUNT/MIN/MAX 不按数值度量阻断。
  const allowed = await queryCmd.run(
    {
      ref,
      sql: 'SELECT COUNT(*) AS n, COUNT("c1") AS qty_n, COUNT(DISTINCT "c0") AS regions, MIN("c0") AS first_region, MAX("c2") AS max_amount FROM "Semantics"',
    },
    {},
  )
  assert.equal(allowed.data.semantics.status, 'available')
  assert.equal(allowed.data.semantics.complete, true)
  assert.equal(allowed.data.semantics.blocking, false)
  assert.deepEqual(allowed.data.semantics.issues, [])
  assert.equal(allowed.data.rows[0].n, 4)
  assert.equal(allowed.data.rows[0].qty_n, 4)
  assert.equal(allowed.data.rows[0].regions, 2)
  assert.equal(allowed.data.rows[0].max_amount, 400)

  // MEDIAN/AVG 同样走统一规则。
  await assert.rejects(
    () => queryCmd.run({ ref, sql: 'SELECT MEDIAN("c1") AS v FROM "Semantics"' }, {}),
    (error) => error.code === 'analysis.unit-unknown',
  )
  await assert.rejects(
    () => queryCmd.run({ ref, sql: 'SELECT AVG("c3") AS v FROM "Semantics"' }, {}),
    (error) => error.code === 'analysis.not-aggregatable',
  )
})

test('overrides 确认后放行并记录 appliedOverrides/confirmations（query 与 aggregate 一致）', async () => {
  const { ref } = await makeSemanticsWorkbook()
  const overrides = { columns: { c1: { unit: '件' } } }

  const query = await queryCmd.run(
    {
      ref,
      sql: 'SELECT SUM("c1") AS total FROM "Semantics"',
      overrides,
    },
    {},
  )
  assert.equal(Number(query.data.rows[0].total), 10)
  assert.equal(query.data.semantics.status, 'available')
  assert.equal(query.data.semantics.complete, true)
  assert.equal(query.data.semantics.blocking, false)
  assert.deepEqual(query.data.semantics.issues, [])
  assert.ok(query.data.semantics.appliedOverrides.includes('columns:c1'))
  assert.ok(query.data.semantics.confirmations.includes('Semantics.c1'))

  const aggregate = await analyzeCmd.run(
    {
      ref,
      what: 'aggregate',
      sheet: 'Semantics',
      spec: aggregateSpec(overrides),
    },
    {},
  )
  assert.equal(Number(aggregate.data.rows[0].total), 10)
  assert.equal(aggregate.data.semantics.status, 'available')
  assert.equal(aggregate.data.semantics.complete, true)
  assert.equal(aggregate.data.semantics.blocking, false)
  assert.ok(aggregate.data.semantics.appliedOverrides.includes('columns:c1'))
  assert.ok(aggregate.data.semantics.confirmations.includes('Semantics.c1'))
  assert.ok(aggregate.data.appliedOverrides.includes('columns:c1'))

  // aggregatable:true 同样视为明确确认口径。
  const queryAgg = await queryCmd.run(
    {
      ref,
      sql: 'SELECT AVG("c1") AS avg_qty FROM "Semantics"',
      overrides: { columns: { c1: { aggregatable: true } } },
    },
    {},
  )
  assert.equal(Number(queryAgg.data.rows[0].avg_qty), 2.5)
  assert.equal(queryAgg.data.semantics.blocking, false)
  assert.ok(queryAgg.data.semantics.confirmations.includes('Semantics.c1'))
})

test('条件聚合/窗口聚合：条件维度不被误判，数值聚合列仍受门禁约束', async () => {
  const { ref } = await makeSemanticsWorkbook()
  const conditional = await queryCmd.run(
    {
      ref,
      sql: `SELECT SUM(CASE WHEN "c0" = '华东' THEN "c2" ELSE 0 END) AS total FROM "Semantics"`,
    },
    {},
  )
  assert.equal(Number(conditional.data.rows[0].total), 400)
  assert.equal(conditional.data.semantics.blocking, false)
  assert.equal(conditional.data.semantics.status, 'available')
  assert.equal(conditional.data.semantics.issues.length, 0)

  // 条件维度（地区 c0）在 WHERE/FILTER 中不参与数值度量校验。
  const filtered = await queryCmd.run(
    {
      ref,
      sql: `SELECT SUM("c2") FILTER (WHERE "c0" = '华东') AS total FROM "Semantics"`,
    },
    {},
  )
  assert.equal(Number(filtered.data.rows[0].total), 400)
  assert.equal(filtered.data.semantics.blocking, false)

  // 窗口聚合仍按聚合列校验：c2 可聚合通过；c1 unitUnknown 阻断。
  const windowOk = await queryCmd.run(
    {
      ref,
      sql: 'SELECT SUM("c2") OVER (PARTITION BY "c0") AS total FROM "Semantics"',
    },
    {},
  )
  assert.equal(windowOk.data.rows.length, 4)
  assert.equal(windowOk.data.semantics.blocking, false)

  await assert.rejects(
    () =>
      queryCmd.run(
        { ref, sql: 'SELECT SUM("c1") OVER () AS total FROM "Semantics"' },
        {},
      ),
    (error) => error.code === 'analysis.unit-unknown',
  )
})
