// T5：RelationAnomaly 统一索引 —— 字段结构化、row 1-based + rowIndex、coercible/normalized、
// 预算不足时计数仍精确且明确 diagnosticsComplete=false/omitted，不静默丢失计数。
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
const diagnoseCmd = workstudio.commands['xlsx.diagnose']
const analyzeCmd = workstudio.commands['xlsx.analyze']
const createCmd = workstudio.commands['xlsx.create']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-anomaly-index-'))
const limitsOverride = {}
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
  events: { emit: () => undefined },
  settings: {
    get: (key, fallback) => (key === 'xlsx.limits' ? limitsOverride : fallback),
  },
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

async function makeWorkbook(name, mutate) {
  const path = join(tempDir, name)
  const ref = pathToFileURL(path).href
  const rows = [['地区', '金额(元)', '面积(㎡)']]
  for (let i = 0; i < 120; i += 1) {
    rows.push([
      i % 2 === 0 ? '华东' : '华北',
      i === 115 ? '123.5' : 1000 + i,
      i === 110 ? 'bad-area' : 100 + i,
    ])
  }
  if (mutate) mutate(rows)
  await createCmd.run({ ref, sheets: [{ name: 'Sales', rows }] }, ctxFor(path))
  return { path, ref }
}

test('RelationAnomaly：row 1-based + rowIndex / expected/actual/coercible/normalized/disposition，query/diagnose/profile 复用', async () => {
  const { ref } = await makeWorkbook('anomaly-full.xlsx')

  const query = await queryCmd.run(
    { ref, sql: 'SELECT SUM("c1") AS amount, SUM("c2") AS area FROM "Sales"' },
    {},
  )
  assert.equal(query.data.quality.status, 'available')
  assert.equal(query.data.quality.skippedRows, 2)
  assert.equal(query.data.quality.skippedCells, 2)
  assert.equal(query.data.quality.coercedRows, 0)
  assert.equal(query.data.quality.needsDiagnose, true)
  assert.equal(query.data.quality.affectedIssues.length, 2)
  assert.ok(
    query.data.quality.affectedIssues.some(
      (item) => item.column === 'c1' && item.typeMismatchCount === 1 && item.skippedRows === 1,
    ),
  )
  assert.ok(
    query.data.quality.affectedIssues.some(
      (item) => item.column === 'c2' && item.typeMismatchCount === 1 && item.skippedRows === 1,
    ),
  )

  const c1 = await diagnoseCmd.run({ ref, sheet: 'Sales', cols: 'c1' }, {})
  assert.equal(c1.data.totalIssues, 1)
  assert.equal(c1.data.truncated, false)
  assert.equal(c1.data.diagnostics.complete, true)
  assert.equal(c1.data.diagnostics.truncated, false)
  assert.equal(c1.data.diagnostics.totalCount, 1)
  assert.equal(c1.data.diagnostics.storedCount, 1)
  assert.equal(c1.data.diagnostics.omittedCount, 0)
  assert.equal(c1.data.issues.length, 1)
  const issue1 = c1.data.issues[0]
  assert.equal(issue1.row, 117, 'row 应为 1-based Excel 行号')
  assert.equal(issue1.rowIndex, 116, 'rowIndex 保留 0-based 绝对行号')
  assert.equal(issue1.address, 'B117')
  assert.equal(issue1.column, 'c1')
  assert.equal(issue1.value, '123.5')
  assert.equal(issue1.rawValueTruncated, false)
  assert.equal(issue1.expectedType, 'number')
  assert.equal(issue1.actualType, 'string')
  assert.equal(issue1.normalizedValue, 123.5)
  assert.equal(issue1.coercible, true)
  assert.equal(issue1.disposition, 'skipped')
  assert.equal(issue1.locator, 'xlsx:cell:Sales!B117')

  const c2 = await diagnoseCmd.run({ ref, sheet: 'Sales', cols: 'c2' }, {})
  assert.equal(c2.data.totalIssues, 1)
  const issue2 = c2.data.issues[0]
  assert.equal(issue2.row, 112)
  assert.equal(issue2.rowIndex, 111)
  assert.equal(issue2.address, 'C112')
  assert.equal(issue2.expectedType, 'number')
  assert.equal(issue2.actualType, 'string')
  assert.equal(issue2.rawValueTruncated, false)
  assert.equal(issue2.coercible, false)
  assert.equal(issue2.normalizedValue, null)
  assert.equal(issue2.disposition, 'skipped')

  const profile = await analyzeCmd.run(
    { ref, what: 'profile', sheet: 'Sales', cols: 'c1,c2' },
    {},
  )
  const p1 = profile.data.columns.find((column) => column.id === 'c1')
  const p2 = profile.data.columns.find((column) => column.id === 'c2')
  assert.equal(p1.typeMismatch, 1)
  assert.equal(p2.typeMismatch, 1)
})

test('异常索引内存预算：计数/skippedRows 仍精确，样例截断明确报告 diagnosticsComplete=false，rawValue 截断', async () => {
  limitsOverride.analysisAnomalyIndexMaxItems = 1
  limitsOverride.analysisAnomalyIndexMaxBytes = 4 * 1024 * 1024
  limitsOverride.analysisAnomalyRawValueMaxChars = 4
  try {
    const { ref } = await makeWorkbook('anomaly-budget.xlsx', (rows) => {
      // 两个 c1 类型异常 + 一个长原文；总计数=2，样例预算只保留 1 条。
      rows[111][1] = '异常文本很长很长'
      rows[116][1] = '又一处超长异常值'
    })
    const query = await queryCmd.run(
      { ref, sql: 'SELECT SUM("c1") AS amount FROM "Sales"' },
      {},
    )
    // 索引样例被截断，但 quality 计数/行数仍准确。
    assert.equal(query.data.quality.status, 'available')
    assert.equal(query.data.quality.skippedRows, 2)
    assert.equal(query.data.quality.skippedCells, 2)
    assert.equal(query.data.quality.needsDiagnose, true)
    const issue = query.data.quality.affectedIssues.find((item) => item.column === 'c1')
    assert.equal(issue.typeMismatchCount, 2)
    assert.equal(issue.skippedRows, 2)

    const diagnose = await diagnoseCmd.run({ ref, sheet: 'Sales', cols: 'c1', limit: 10 }, {})
    assert.equal(diagnose.data.totalIssues, 2)
    assert.equal(diagnose.data.columns[0].typeMismatchCount, 2)
    assert.equal(diagnose.data.issues.length, 1)
    assert.equal(diagnose.data.truncated, true)
    assert.equal(diagnose.data.diagnostics.complete, false)
    assert.equal(diagnose.data.diagnostics.truncated, true)
    assert.equal(diagnose.data.diagnostics.totalCount, 2)
    assert.equal(diagnose.data.diagnostics.storedCount, 1)
    assert.equal(diagnose.data.diagnostics.omittedCount, 1)
    assert.ok(diagnose.data.diagnostics.reason)
    assert.ok(diagnose.data.diagnostics.budget.maxItems === 1)
    assert.ok(diagnose.data.diagnostics.budget.rawValueMaxChars === 4)
    assert.ok(diagnose.data.warnings.some((w) => w.startsWith('diagnose.anomaly-index-truncated:')))
    const sample = diagnose.data.issues[0]
    assert.equal(sample.rawValue.length, 4)
    assert.equal(sample.rawValueTruncated, true)

    const profile = await analyzeCmd.run(
      { ref, what: 'profile', sheet: 'Sales', cols: 'c1' },
      {},
    )
    assert.equal(profile.data.columns[0].typeMismatch, 2)
  } finally {
    delete limitsOverride.analysisAnomalyIndexMaxItems
    delete limitsOverride.analysisAnomalyIndexMaxBytes
    delete limitsOverride.analysisAnomalyRawValueMaxChars
  }
})
