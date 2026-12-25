// CSV 分析直读列式 Relation：异常计数/诊断行号/严格类型与磁盘基线语义一致。
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const mod = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const { workstudio } = mod
const queryCmd = workstudio.commands['xlsx.query']
const diagnoseCmd = workstudio.commands['xlsx.diagnose']
const inspectCmd = workstudio.commands['xlsx.inspect']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-csv-direct-'))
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

test('CSV 直读：数值列脏值产生 typeMismatch、query skippedRows 与 diagnose 1-based row 一致', async () => {
  const path = join(tempDir, '订单.csv')
  const ref = pathToFileURL(path).href
  await writeFile(
    path,
    '地区,金额(元)\n华东,100\n华北,200\n华东,坏值\n华东,50\n',
    'utf8',
  )
  const overrides = { columns: { c1: { type: 'number', role: 'measure', unit: '元' } } }
  const query = await queryCmd.run(
    { ref, overrides, sql: 'SELECT SUM("c1") AS total FROM "订单"' },
    {},
  )
  assert.equal(query.data.complete, true)
  assert.equal(Number(query.data.rows[0].total), 350)
  assert.equal(query.data.quality.status, 'available')
  assert.equal(query.data.quality.skippedRows, 1)
  assert.equal(query.data.quality.skippedCells, 1)
  assert.equal(query.data.quality.needsDiagnose, true)
  const affected = query.data.quality.affectedIssues.find((item) => item.column === 'c1')
  assert.equal(affected.typeMismatchCount, 1)
  assert.equal(affected.skippedRows, 1)
  assert.deepEqual(mod.__xlsxTest.sessionKeys(), [])

  const diag = await diagnoseCmd.run(
    { ref, sheet: '订单', cols: 'c1', overrides },
    {},
  )
  assert.equal(diag.data.totalIssues, 1)
  assert.equal(diag.data.diagnostics.complete, true)
  const issue = diag.data.issues[0]
  assert.equal(issue.row, 4)
  assert.equal(issue.rowIndex, 3)
  assert.equal(issue.address, 'B4')
  assert.equal(issue.column, 'c1')
  assert.equal(issue.value, '坏值')
  assert.equal(issue.expectedType, 'number')
  assert.equal(issue.actualType, 'string')
  assert.equal(issue.disposition, 'skipped')
  assert.ok(issue.locator.endsWith('!B4'), issue.locator)
  assert.deepEqual(mod.__xlsxTest.sessionKeys(), [])
})

test('CSV 形状快扫：引号内换行/转义引号/空引号行/尾部空行与 csvRows 语义一致', async () => {
  const path = join(tempDir, '引号.csv')
  const ref = pathToFileURL(path).href
  await writeFile(
    path,
    '名称,备注\r\n"多行\r\n内容",2\r\n"引号""测试",3\r\n"",4\r\n\r\n',
    'utf8',
  )
  const inspect = await inspectCmd.run({ ref }, {})
  assert.equal(inspect.data.sheets.length, 1)
  assert.equal(inspect.data.sheets[0].rowCount, 3)
  assert.equal(inspect.data.sheets[0].columns.length, 2)
  assert.equal(inspect.data.sheets[0].preview.rows, 4)
  const query = await queryCmd.run(
    { ref, sql: 'SELECT COUNT(*) AS n FROM "引号"' },
    {},
  )
  assert.equal(Number(query.data.rows[0].n), 3)
})

test('CSV 直读：schema/profile/aggregate 复用同一列式 Relation（不打开 wasm）', async () => {
  const path = join(tempDir, '商品.csv')
  const ref = pathToFileURL(path).href
  await writeFile(
    path,
    '类别,金额(元)\nA,10\nB,20\nA,30\n',
    'utf8',
  )
  const analyzeCmd = workstudio.commands['xlsx.analyze']
  mod.__xlsxTest.resetSessions?.()

  const schema = await analyzeCmd.run({ ref, what: 'schema' }, {})
  assert.deepEqual(
    schema.data.columns.map((column) => column.id),
    ['c0', 'c1'],
  )
  assert.equal(schema.data.columns[1].role, 'measure')
  assert.deepEqual(mod.__xlsxTest.sessionKeys(), [])

  const profile = await analyzeCmd.run(
    { ref, what: 'profile', cols: 'c1' },
    {},
  )
  const amount = profile.data.columns.find((column) => column.id === 'c1')
  assert.equal(profile.data.rowCount, 3)
  assert.equal(Number(amount.min), 10)
  assert.equal(Number(amount.max), 30)
  assert.deepEqual(mod.__xlsxTest.sessionKeys(), [])

  const aggregate = await analyzeCmd.run(
    {
      ref,
      what: 'aggregate',
      spec: {
        groupBy: [{ col: 'c0', as: 'kind' }],
        measures: [{ col: 'c1', op: 'sum', as: 'total' }],
        orderBy: [{ col: 'kind', direction: 'asc' }],
      },
    },
    {},
  )
  assert.deepEqual(
    aggregate.data.rows.map((row) => [row.kind, Number(row.total)]),
    [
      ['A', 40],
      ['B', 20],
    ],
  )
  assert.equal(aggregate.data.complete, true)
  assert.deepEqual(mod.__xlsxTest.sessionKeys(), [])
})
