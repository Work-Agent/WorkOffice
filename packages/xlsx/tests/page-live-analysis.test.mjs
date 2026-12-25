// Phase 3 页面 live 分析：schema/profile/aggregate + 高级 range 走页面 liveSnapshot；
// 页面不支持/快照过大时回退磁盘并标 live-edits-not-included。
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
const page = workstudio.commands['xlsx.page']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-page-live-'))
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

const rows = [
  ['日期', '地区', '金额(元)'],
  [45000, '华东', 100],
  [45030, '华北', 200],
  [45060, '华东', 300],
]

function snapshot() {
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
    range: { startRow: 0, endRow: 3, startColumn: 0, endColumn: 2 },
    cells,
  }
}

async function setupPage(name) {
  const path = join(tempDir, name)
  const ref = pathToFileURL(path).href
  await createCmd.run({ ref, sheets: [{ name: 'S', rows }] }, ctxFor(path))
  const pageId = `page-live-${name}`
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

async function liveRead(ctx, input, options = {}) {
  events.length = 0
  const pending = readCmd.run(input, {})
  const event = await waitFor(
    () => events.find((entry) => entry.name === 'request' && entry.data?.type === 'read'),
    'read request',
  )
  const request = await ctx.call('pending', { id: event.data.id }, ctx.token)
  assert.equal(request.what, input.what)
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
  const docRev = options.docRev ?? 7
  const structureEpoch = options.structureEpoch ?? 3
  const version = options.version ?? ctx.hash
  await ctx.call(
    'ack',
    {
      id: event.data.id,
      ok: true,
      payload: JSON.stringify({
        data: {
          source: 'page',
          version,
          docRev,
          structureEpoch,
          liveSnapshot: options.snapshot ?? snapshot(),
          text: '（页面 live 快照）',
        },
      }),
    },
    ctx.token,
  )
  return pending
}

test('页面 live：schema/profile/aggregate 使用 liveSnapshot 且带页面令牌', async () => {
  const ctx = await setupPage('live.xlsx')
  const schema = await liveRead(ctx, { ref: ctx.ref, what: 'schema', sheet: 'S' })
  assert.equal(schema.data.source, 'page')
  assert.equal(schema.data.live, 'page')
  assert.equal(schema.data.docRev, 7)
  assert.equal(schema.data.structureEpoch, 3)
  assert.deepEqual(schema.data.headerRows, [0])
  assert.deepEqual(
    schema.data.columns.map((column) => column.name),
    ['日期', '地区', '金额(元)'],
  )
  assert.equal(schema.data.columns[0].role, 'time')
  assert.ok(!schema.data.warnings.includes('live-edits-not-included'))
  assert.match(schema.text, /^hash=[0-9a-f]{64} size=\d+ docRev=7 structureEpoch=3\n/)

  const profile = await liveRead(ctx, {
    ref: ctx.ref,
    what: 'profile',
    sheet: 'S',
    cols: 'A,C',
  })
  assert.equal(profile.data.source, 'page')
  assert.equal(profile.data.live, 'page')
  assert.equal(profile.data.rowCount, 3)
  const amount = profile.data.columns.find((column) => column.id === 'c2')
  assert.equal(amount.nonNull, 3)
  assert.equal(Number(amount.min), 100)
  assert.equal(Number(amount.max), 300)

  const aggregate = await liveRead(ctx, {
    ref: ctx.ref,
    what: 'aggregate',
    sheet: 'S',
    spec: {
      groupBy: [{ col: 'c0', bucket: 'month', as: 'month' }],
      measures: [{ col: 'c2', agg: 'sum', as: 'total' }],
      orderBy: [{ col: 'month', dir: 'asc' }],
    },
  })
  assert.equal(aggregate.data.source, 'page')
  assert.equal(aggregate.data.live, 'page')
  assert.deepEqual(
    aggregate.data.rows.map((row) => [row.month, Number(row.total)]),
    [
      ['2023-03', 100],
      ['2023-04', 200],
      ['2023-05', 300],
    ],
  )
  assert.equal(aggregate.data.coverage.kind, 'exact')
  assert.ok(!aggregate.data.warnings.includes('live-edits-not-included'))
})

test('页面 live：range 高级参数走 liveSnapshot，cursor 续读与 docRev 过期校验', async () => {
  const ctx = await setupPage('range-live.xlsx')
  const first = await liveRead(ctx, {
    ref: ctx.ref,
    what: 'range',
    sheet: 'S',
    range: 'A1:C4',
    cols: 'A,C',
    maxRows: 2,
  })
  assert.equal(first.data.source, 'page')
  assert.equal(first.data.live, 'page')
  assert.equal(first.data.complete, false)
  assert.deepEqual(first.data.rows.map((row) => row.row), [1, 2])
  assert.deepEqual(first.data.rows[0].cells, [
    { ref: 'A1', text: '日期' },
    { ref: 'C1', text: '金额(元)' },
  ])
  assert.equal(first.data.docRev, 7)
  assert.ok(typeof first.data.nextCursor === 'string')

  const second = await liveRead(ctx, {
    ref: ctx.ref,
    what: 'range',
    cursor: first.data.nextCursor,
    maxRows: 2,
  })
  assert.deepEqual(second.data.rows.map((row) => row.row), [3, 4])
  assert.equal(second.data.complete, true)
  assert.equal(second.data.source, 'page')
  assert.deepEqual(second.data.rows[1].cells.map((cell) => cell.text), ['45060', '300'])

  // docRev 推进后旧 cursor 必须 stale
  events.length = 0
  const stalePromise = readCmd.run(
    { ref: ctx.ref, what: 'range', cursor: first.data.nextCursor, maxRows: 2 },
    {},
  )
  const event = await waitFor(
    () => events.find((entry) => entry.name === 'request' && entry.data?.type === 'read'),
    'stale cursor request',
  )
  const request = await ctx.call('pending', { id: event.data.id }, ctx.token)
  assert.equal(request.params.range, 'A1:C4', '主进程应从 cursor 解出 range 供页面取快照')
  await ctx.call(
    'ack',
    {
      id: event.data.id,
      ok: true,
      payload: JSON.stringify({
        data: {
          source: 'page',
          version: ctx.hash,
          docRev: 9,
          structureEpoch: 3,
          liveSnapshot: snapshot(),
        },
      }),
    },
    ctx.token,
  )
  await assert.rejects(() => stalePromise, /工作簿已变化|stale/)
})

test('页面 live：页面返回 unsupported 时回退磁盘并标 live-edits-not-included', async () => {
  const ctx = await setupPage('fallback.xlsx')
  const result = await liveRead(
    ctx,
    { ref: ctx.ref, what: 'schema', sheet: 'S' },
    { unsupported: true },
  )
  assert.equal(result.data.source, 'disk')
  assert.equal(result.data.live, 'disk-fallback')
  assert.ok(result.data.warnings.includes('live-edits-not-included'))
  assert.ok(result.text.includes('live=disk-fallback'))
  assert.deepEqual(result.data.headerRows, [0])
})
test('页面 live：普通 range / find 遇到 unsupported 回退磁盘并标 live-edits-not-included', async () => {
  const ctx = await setupPage('fallback-range.xlsx')
  const range = await liveRead(
    ctx,
    { ref: ctx.ref, what: 'range', sheet: 'S', range: 'A1:C4' },
    { unsupported: true },
  )
  assert.ok(range.text.includes('live=disk-fallback'))
  assert.equal(range.data.live, 'disk-fallback')
  assert.ok(range.data.warnings.includes('live-edits-not-included'))
  assert.match(range.text, /华东|45000/)

  const find = await liveRead(
    ctx,
    { ref: ctx.ref, what: 'find', sheet: 'S', query: '华东' },
    { unsupported: true },
  )
  assert.ok(find.text.includes('live=disk-fallback'))
  assert.equal(find.data.live, 'disk-fallback')
  assert.ok(find.data.warnings.includes('live-edits-not-included'))
  assert.ok(JSON.stringify(find.data).includes('华东'))
})
