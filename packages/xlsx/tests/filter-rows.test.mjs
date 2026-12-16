// 大筛选分页（xlsx.page filterRows）：wasm filter_rows 的掩码 / 值列表 / 增量编辑
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { workstudio } = await import(pathToFileURL(join(root, 'dist/engine.js')).href)

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-filter-'))
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
})

after(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true })
})

const ctxFor = (path) => ({
  fs: {
    read: async () => new Uint8Array(await readFile(path)),
    write: async (target, bytes) => writeFile(new URL(target), bytes),
  },
  changed: () => undefined,
})

const pageCall = (ref, op, input = {}) =>
  workstudio.commands['xlsx.page'].run(
    { ref, pageId: 'page-A', op, input: JSON.stringify(input) },
    ctxFor(new URL(ref)),
  )

test('filterRows：按列隐藏行（base64 位图）与值列表分页', async () => {
  const path = join(tempDir, 'filter.xlsx')
  const ref = pathToFileURL(path).href
  const ctx = ctxFor(path)
  const cmd = (name, input) => workstudio.commands[name].run(input, ctx)

  await cmd('xlsx.create', {
    ref,
    sheets: [
      {
        name: 'S',
        rows: [
          ['名称', '数量'],
          ['a', 1],
          ['b', 2],
          ['a', 3],
          ['c', 4],
        ],
      },
    ],
  })
  const meta = await pageCall(ref, 'meta')
  assert.equal(meta.source, 'wasm')
  const sheetId = meta.sheets[0].id

  const base = {
    sessionId: meta.sessionId,
    sheetId,
    startRow: 1,
    endRow: 4,
    spans: [{ startRow: 1, endRow: 4, fileStartRow: 1 }],
  }

  // 筛选 A 列 = 'a'：只保留第 1、3 行（数据行 1、3 → 隐藏行 2、4）
  const hidden = await pageCall(ref, 'filterRows', {
    ...base,
    criteria: [
      { fileColumn: 0, overrides: [], predicate: { kind: 'values', values: ['a'], blank: false } },
    ],
  })
  assert.equal(hidden.ready, true)
  assert.equal(typeof hidden.hidden, 'string')
  const bytes = Buffer.from(hidden.hidden, 'base64')
  assert.equal(bytes.length, 1)
  // bit0=第 1 行(a)可见，bit1=第 2 行(b)隐藏，bit2=第 3 行(a)可见，bit3=第 4 行(c)隐藏
  assert.equal(bytes[0] & 0b1010, 0b1010)
  assert.equal(bytes[0] & 0b0101, 0)

  // 同一筛选的值列表（B 列）：a 的两行数量 1、3
  const page = await pageCall(ref, 'filterRows', {
    ...base,
    criteria: [
      { fileColumn: 0, overrides: [], predicate: { kind: 'values', values: ['a'], blank: false } },
    ],
    page: { column: { fileColumn: 1, overrides: [] }, query: '', offset: 0, limit: 50 },
  })
  assert.equal(page.ready, true)
  assert.equal(page.page.total, 2)
  assert.deepEqual(
    page.page.values.map((v) => v.text),
    ['1', '3'],
  )
})

test('filterRows：非法请求报错，未筛选时掩码全 0', async () => {
  const path = join(tempDir, 'filter2.xlsx')
  const ref = pathToFileURL(path).href
  const ctx = ctxFor(path)
  const cmd = (name, input) => workstudio.commands[name].run(input, ctx)
  await cmd('xlsx.create', { ref, sheets: [{ name: 'S', rows: [['H'], ['x'], ['y']] }] })
  const meta = await pageCall(ref, 'meta')
  const base = {
    sessionId: meta.sessionId,
    sheetId: meta.sheets[0].id,
    startRow: 1,
    endRow: 2,
    spans: [{ startRow: 1, endRow: 2, fileStartRow: 1 }],
  }
  const all = await pageCall(ref, 'filterRows', { ...base, criteria: [] })
  assert.equal(all.ready, true)
  assert.equal(Buffer.from(all.hidden, 'base64')[0] & 0b11, 0)
  await assert.rejects(() => pageCall(ref, 'filterRows', { ...base, startRow: 5, endRow: 2 }), /非法/)
  await assert.rejects(() => pageCall(ref, 'filterRows', { ...base, sheetId: '' }), /sheetId/)
})
