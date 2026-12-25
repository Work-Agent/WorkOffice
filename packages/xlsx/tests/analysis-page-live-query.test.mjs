// T7：页面 live 快照 → 同一 Relation → QueryService/ResultProcessor；
// 未保存修改参与 inspect/query/diagnose；跨文件/页面不支持时回退磁盘并带明确 warning。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const mod = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const { workstudio } = mod
const inspectCmd = workstudio.commands['xlsx.inspect']
const queryCmd = workstudio.commands['xlsx.query']
const diagnoseCmd = workstudio.commands['xlsx.diagnose']
const createCmd = workstudio.commands['xlsx.create']
const page = workstudio.commands['xlsx.page']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-page-live-t7-'))
const events = []
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
  events: { emit: (name, data) => events.push({ name, data }) },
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

const diskRows = [
  ['地区', '金额(元)'],
  ['华东', 100],
  ['华北', 200],
]

function snapshotOf(rows) {
  const cells = []
  rows.forEach((row, r) => {
    row.forEach((value, c) => {
      if (value === null || value === undefined) return
      cells.push({ row: r, column: c, value })
    })
  })
  return {
    sheetId: 'sheet-1',
    sheetName: 'S',
    range: {
      startRow: 0,
      endRow: rows.length - 1,
      startColumn: 0,
      endColumn: rows[0].length - 1,
    },
    cells,
  }
}

async function setupPage(name) {
  const path = join(tempDir, name)
  const ref = pathToFileURL(path).href
  await createCmd.run(
    {
      ref,
      sheets: [
        { name: 'S', rows: diskRows },
        { name: 'Other', rows: [['列', '值'], ['a', 1]] },
      ],
    },
    ctxFor(path),
  )
  const pageId = `page-t7-${name}`
  const call = (op, input = {}, token) =>
    page.run(
      { ref, pageId, ...(token ? { token } : {}), op, input: JSON.stringify(input) },
      {},
    )
  await call('meta')
  await call('open')
  const attached = await call('attach', { pageId })
  const meta = await call('meta')
  return { ref, path, pageId, call, token: attached.token, hash: meta.hash }
}

async function waitFor(predicate, label) {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const value = predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`等待超时：${label}`)
}

async function liveCommand(ctx, command, input, options = {}) {
  events.length = 0
  const pending = command.run(input, {})
  const event = await waitFor(
    () => events.find((entry) => entry.name === 'request' && entry.data?.type === 'read'),
    'read request',
  )
  const request = await ctx.call('pending', { id: event.data.id }, ctx.token)
  assert.equal(request.what, input.__what ?? event.data?.what ?? request.what)
  if (options.unsupported) {
    await ctx.call(
      'ack',
      {
        id: event.data.id,
        ok: false,
        payload: JSON.stringify({
          error: { code: 'command.unsupported', message: '页面 live 快照过大' },
        }),
      },
      ctx.token,
    )
    return pending
  }
  await ctx.call(
    'ack',
    {
      id: event.data.id,
      ok: true,
      payload: JSON.stringify({
        data: {
          source: 'page',
          version: ctx.hash,
          docRev: options.docRev ?? 7,
          structureEpoch: options.structureEpoch ?? 3,
          liveSnapshot: options.snapshot ?? snapshotOf(diskRows),
          text: '（页面 live 快照）',
        },
      }),
    },
    ctx.token,
  )
  return pending
}

test('页面 live：query/inspect/diagnose 使用 liveSnapshot，未保存修改参与 SQL 并走统一 Relation/协议', async () => {
  const ctx = await setupPage('live-tools.xlsx')
  const modified = snapshotOf([
    ['地区', '金额(元)'],
    ['华东', 500],
    ['华北', 200],
  ])

  // query：live 修改后的金额 500+200=700（磁盘是 300）。
  const query = await liveCommand(ctx, queryCmd, {
    ref: ctx.ref,
    sql: 'SELECT SUM("c1") AS total FROM "S"',
  }, { snapshot: modified })
  assert.equal(query.data.source, 'page')
  assert.equal(query.data.live, 'page')
  assert.equal(query.data.docRev, 7)
  assert.equal(query.data.structureEpoch, 3)
  assert.equal(query.data.resultProtocol, 'unified-analysis-v1')
  assert.equal(query.data.complete, true)
  assert.equal(Number(query.data.rows[0].total), 700)
  assert.equal(query.data.live, 'page')
  assert.equal(query.data.lineage.live, 'page')
  assert.equal(query.data.quality.status, 'available')
  assert.equal(query.data.quality.needsDiagnose, false)
  assert.ok(!query.data.warnings.includes('live-edits-not-included'))
  assert.match(query.text, /docRev=7 structureEpoch=3\n/)

  // inspect：同一 live 快照反映 2 行数据（不是磁盘未保存版本）。
  const inspect = await liveCommand(ctx, inspectCmd, {
    ref: ctx.ref,
    sheet: 'S',
  }, { snapshot: modified })
  assert.equal(inspect.data.source, 'page')
  assert.equal(inspect.data.live, 'page')
  assert.equal(inspect.data.docRev, 7)
  assert.equal(inspect.data.sheets.length, 1)
  assert.equal(inspect.data.sheets[0].name, 'S')
  assert.equal(inspect.data.sheets[0].rowCount, 2)
  assert.equal(inspect.data.sheets[0].columns.length, 2)
  assert.equal(inspect.data.sheets[0].columns[1].relationType, 'number')
  assert.equal(inspect.data.sheets[0].preview.complete, true)
  assert.ok(!inspect.data.warnings.includes('live-edits-not-included'))

  // diagnose：live 快照中的类型异常直接由统一异常索引给 1-based row / address。
  const anomalySnapshot = snapshotOf([
    ['地区', '金额(元)'],
    ['华东', 500],
    ['华北', 200],
    ['华东', 300],
    ['华北', 400],
    ['华东', 150],
    ['华北', 250],
    ['华东', 350],
    ['华北', 450],
    ['华东', 50],
    ['华北', '坏值'],
  ])
  const diagnose = await liveCommand(
    ctx,
    diagnoseCmd,
    {
      ref: ctx.ref,
      sheet: 'S',
      cols: 'c1',
      overrides: { columns: { c1: { type: 'number' } } },
    },
    { snapshot: anomalySnapshot },
  )
  assert.equal(diagnose.data.source, 'page')
  assert.equal(diagnose.data.live, 'page')
  assert.equal(diagnose.data.totalIssues, 1)
  assert.equal(diagnose.data.issues[0].row, 11)
  assert.equal(diagnose.data.issues[0].rowIndex, 10)
  assert.equal(diagnose.data.issues[0].address, 'B11')
  assert.equal(diagnose.data.issues[0].value, '坏值')
  assert.equal(diagnose.data.issues[0].expectedType, 'number')
  assert.equal(diagnose.data.diagnostics.complete, true)

  // 批量 queries live 也复用同一 live Relation 与统一协议（无磁盘缓存命中）。
  const batch = await liveCommand(ctx, queryCmd, {
    ref: ctx.ref,
    queries: [
      { name: 'total', sql: 'SELECT SUM("c1") AS total FROM "S"' },
      { name: 'rows', sql: 'SELECT COUNT(*) AS n FROM "S"' },
    ],
  }, { snapshot: modified })
  assert.equal(batch.data.source, 'page')
  assert.equal(batch.data.live, 'page')
  assert.equal(batch.data.resultProtocol, 'unified-analysis-v1')
  assert.equal(Number(batch.data.results[0].rows[0].total), 700)
  assert.equal(batch.data.results[1].rows[0].n, 2)
  assert.equal(batch.data.summary.cached, 0)
})

test('页面 live：页面不支持或跨文件 sources 回退磁盘并带 live-edits-not-included', async () => {
  const ctx = await setupPage('fallback-t7.xlsx')
  const modified = snapshotOf([
    ['地区', '金额(元)'],
    ['华东', 500],
    ['华北', 200],
  ])

  // 页面返回 unsupported：query 回退磁盘（磁盘合计 300）并带明确 warning。
  const fallback = await liveCommand(ctx, queryCmd, {
    ref: ctx.ref,
    sql: 'SELECT SUM("c1") AS total FROM "S"',
  }, { unsupported: true })
  assert.equal(fallback.data.source, 'disk')
  assert.equal(fallback.data.live, 'disk-fallback')
  assert.equal(Number(fallback.data.rows[0].total), 300)
  assert.ok(fallback.data.warnings.includes('live-edits-not-included'))
  assert.deepEqual(fallback.data.quality.globalWarnings.includes('live-edits-not-included'), true)
  assert.match(fallback.text, /live=disk-fallback/)

  // inspect 同样回退磁盘并带 warning。
  const inspectFallback = await liveCommand(ctx, inspectCmd, {
    ref: ctx.ref,
    sheet: 'S',
  }, { unsupported: true })
  assert.equal(inspectFallback.data.source, 'disk')
  assert.equal(inspectFallback.data.live, 'disk-fallback')
  assert.ok(inspectFallback.data.warnings.includes('live-edits-not-included'))

  // 跨文件 sources：live 不支持多源，必须回退磁盘且带 warning，结果读取磁盘值 300。
  const crossFile = await liveCommand(ctx, queryCmd, {
    ref: ctx.ref,
    sources: [{ name: 'S', ref: ctx.ref }],
    sql: 'SELECT SUM("c1") AS total FROM "S"',
  }, { snapshot: modified })
  assert.equal(crossFile.data.source, 'disk')
  assert.equal(crossFile.data.live, 'disk-fallback')
  assert.equal(Number(crossFile.data.rows[0].total), 300)
  assert.ok(crossFile.data.warnings.includes('live-edits-not-included'))
  assert.match(crossFile.text, /live=disk-fallback/)

  // 页面 live 查询引用快照未包含的关系（多 Sheet 场景）回退磁盘并带 warning。
  const missingRelation = await liveCommand(ctx, queryCmd, {
    ref: ctx.ref,
    sql: 'SELECT COUNT(*) AS n FROM "Other"',
  }, { snapshot: modified })
  assert.equal(missingRelation.data.source, 'disk')
  assert.equal(missingRelation.data.live, 'disk-fallback')
  assert.ok(missingRelation.data.warnings.includes('live-edits-not-included'))
})
