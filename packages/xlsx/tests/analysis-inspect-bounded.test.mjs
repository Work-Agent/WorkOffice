// T1.5：inspect 有界预览与多源惰性 —— CSV inspect 不物化整份 XLSX 基线、不打开 wasm 会话；
// 多源 query 只按 SQL 实际引用的 sources 物化。
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const mod = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const { workstudio } = mod
const inspectCmd = workstudio.commands['xlsx.inspect']
const queryCmd = workstudio.commands['xlsx.query']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-inspect-bounded-'))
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

function makeCsv(rows, header = ['地区', '金额(元)', '数量']) {
  const lines = [header.join(',')]
  for (let i = 0; i < rows; i += 1) {
    lines.push([i % 2 === 0 ? '华东' : '华北', 1000 + i, i + 1].join(','))
  }
  return `${lines.join('\n')}\n`
}

test('inspect CSV：只做有界预览与行列统计，不物化 XLSX 基线、不打开 wasm 会话', async () => {
  mod.__xlsxTest.resetSessions?.()
  const path = join(tempDir, 'orders.csv')
  await writeFile(path, makeCsv(120), 'utf8')
  const ref = pathToFileURL(path).href

  const result = await inspectCmd.run({ ref }, {})
  assert.equal(result.data.sheets.length, 1)
  const sheet = result.data.sheets[0]
  assert.equal(sheet.relation, 'orders')
  assert.equal(sheet.rowCount, 120)
  assert.equal(sheet.range, 'A1:C121')
  assert.deepEqual(sheet.headerRows, [1])
  assert.equal(sheet.dataRange, 'A2:C121')
  assert.equal(sheet.columns.length, 3)
  assert.equal(sheet.columns[1].name, '金额(元)')
  assert.equal(sheet.columns[1].relationType, 'number')
  assert.equal(sheet.preview.rows, 100)
  assert.equal(sheet.preview.complete, false)
  assert.equal(sheet.preview.basis, 'preview')
  assert.equal(sheet.columns[1].countsPreviewOnly, true)
  assert.equal(sheet.columns[2].countsPreviewOnly, true)
  // inspect CSV 走轻量预览：不应为结构发现打开 wasm 分析会话。
  assert.deepEqual(mod.__xlsxTest.sessionKeys?.() ?? [], [])
})

test('多源 inspect 全部只预览；query 只物化 SQL 引用的 sources（未引用的坏源不触碰）', async () => {
  mod.__xlsxTest.resetSessions?.()
  const ordersPath = join(tempDir, 'multi-orders.csv')
  const storesPath = join(tempDir, 'multi-stores.csv')
  await writeFile(
    ordersPath,
    makeCsv(40, ['门店ID', '金额(元)', '数量']),
    'utf8',
  )
  await writeFile(
    storesPath,
    '门店ID,区域,门店数\nS0,华东,10\nS1,华北,20\nS2,华南,30\n',
    'utf8',
  )
  const ordersRef = pathToFileURL(ordersPath).href
  const storesRef = pathToFileURL(storesPath).href
  const sources = [
    { name: 'orders', ref: ordersPath },
    { name: 'stores', ref: storesPath },
  ]
  const inspected = await inspectCmd.run({ ref: ordersRef, sources }, {})
  assert.deepEqual(
    inspected.data.sheets.map((sheet) => sheet.relation),
    ['orders', 'stores'],
  )
  assert.equal(inspected.data.sheets[0].preview.rows, 41)
  assert.equal(inspected.data.sheets[0].rowCount, 40)
  assert.equal(inspected.data.sheets[1].rowCount, 3)
  assert.deepEqual(mod.__xlsxTest.sessionKeys?.() ?? [], [])

  // SQL 只引用 orders；未被引用的 missing 源不应被解析/物化（惰性过滤）。
  const lazy = await queryCmd.run(
    {
      ref: ordersRef,
      sources: [
        { name: 'orders', ref: ordersPath },
        { name: 'missing', ref: join(tempDir, 'missing-unused.csv') },
      ],
      sql: 'SELECT COUNT(*) AS n, SUM("c1") AS total FROM "orders"',
    },
    {},
  )
  assert.equal(lazy.data.complete, true)
  assert.equal(lazy.data.rows[0].n, 40)
  assert.equal(lazy.data.execution.referencedRelations.includes('orders'), true)
  assert.equal(lazy.data.execution.referencedRelations.includes('missing'), false)
})
