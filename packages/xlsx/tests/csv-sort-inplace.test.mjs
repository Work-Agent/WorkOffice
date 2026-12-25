// ─── CSV 原地排序（WPS 式临时副本原子替换）+ 首屏预览 ─────────────────
//
// 1. `sortSave { inPlace: true }`：同目录临时副本 → 校验源未变 → 原子替换源文件，
//    不留副本/临时文件；回执给出新 hash，租约与后续 meta 都对上新文件；
//    有未保存修改（lease.dirty）时拒绝。
// 2. 大 CSV 打开后先渲染前 600 行（引擎后台建索引，首窗口不阻塞）；
//    索引完成后自动切回真实引擎结果；meta.name 必须是真实文件名而不是
//    临时会话文件名（session-…xlsx）。

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { workstudio } = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const page = workstudio.commands['xlsx.page']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-sort-inplace-'))
const changed = []
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: (token) => join(tempDir, `out-${token.slice(5)}`) },
  events: { emit: () => undefined },
})

after(async () => {
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

const call = (ref, op, input = {}, token) =>
  page.run(
    { ref, pageId: 'page-inplace', ...(token ? { token } : {}), op, input: JSON.stringify(input) },
    { changed: (target, type) => changed.push({ target, type }) },
  )

async function attach(ref) {
  return (await call(ref, 'attach', { pageId: 'page-inplace' })).token
}

test('sortSave inPlace：临时副本原子替换源 CSV，无副本/临时残留，file.name 正确', async () => {
  const path = join(tempDir, '订单明细表_orders.csv')
  const lines = ['订单号,客户,金额']
  for (let i = 1; i <= 12; i += 1) lines.push(`A${i},客户${i % 5},${(i * 7) % 100}`)
  await writeFile(path, `\uFEFF${lines.join('\r\n')}\r\n`, 'utf8')
  const ref = pathToFileURL(path).href
  const token = await attach(ref)
  const beforeBytes = await readFile(path)
  const beforeHash = createHash('sha256').update(beforeBytes).digest('hex')
  changed.length = 0

  const receipt = await call(
    ref,
    'sortSave',
    { inPlace: true, keys: [{ column: 2, order: 'desc' }], hasHeader: true },
    token,
  )
  assert.equal(receipt.inPlace, true)
  assert.equal(receipt.ref, ref)
  assert.equal(receipt.name, '订单明细表_orders.csv')
  assert.equal(receipt.rows, 12)
  assert.notEqual(receipt.hash, beforeHash)
  assert.equal(changed.length, 1)
  assert.equal(changed[0].target, ref)
  assert.equal(changed[0].type, 'content')

  // 源文件被原地替换（BOM/CRLF 保留，数据按金额降序）
  const afterBytes = await readFile(path)
  assert.equal(createHash('sha256').update(afterBytes).digest('hex'), receipt.hash)
  const text = afterBytes.toString('utf8')
  assert.ok(text.startsWith('\uFEFF'))
  const outLines = text.slice(1).split('\r\n').filter(Boolean)
  assert.equal(outLines.length, 13)
  assert.equal(outLines[0], '订单号,客户,金额')
  let previous = Infinity
  for (const line of outLines.slice(1)) {
    const amount = Number(line.split(',')[2])
    assert.ok(amount <= previous)
    previous = amount
  }
  // 同目录下不应留下 .sorttmp / .tmp 临时文件
  const leftovers = (await readdir(tempDir)).filter((name) => name.includes('sorttmp') || name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [])

  // 重新 meta：新 hash、真实文件名（不是 session-…xlsx 临时会话名）
  const meta = await call(ref, 'meta')
  assert.equal(meta.hash, receipt.hash)
  assert.equal(meta.name, '订单明细表_orders.csv')
  assert.ok(!String(meta.name).startsWith('session-'))

  // 排序可撤销：恢复排序前的字节/hash；备份文件被清理
  assert.equal(typeof receipt.undoToken, 'string')
  const undone = await call(ref, 'sortUndo', { undoToken: receipt.undoToken }, token)
  assert.equal(undone.undone, true)
  assert.equal(undone.ref, ref)
  assert.equal(undone.name, '订单明细表_orders.csv')
  assert.equal(undone.hash, beforeHash)
  assert.deepEqual(await readFile(path), beforeBytes)
  const restoredMeta = await call(ref, 'meta')
  assert.equal(restoredMeta.hash, beforeHash)
  assert.equal(restoredMeta.name, '订单明细表_orders.csv')
  await assert.rejects(
    () => call(ref, 'sortUndo', { undoToken: receipt.undoToken }, token),
    /没有可撤销的排序/,
  )
})

test('sortSave inPlace：撤销令牌非法/文件已改时拒绝', async () => {
  const path = join(tempDir, 'undo-guard.csv')
  await writeFile(path, 'a,b\n2,x\n1,y\n', 'utf8')
  const ref = pathToFileURL(path).href
  const token = await attach(ref)
  const receipt = await call(
    ref,
    'sortSave',
    { inPlace: true, keys: [{ column: 0, order: 'asc' }], hasHeader: true },
    token,
  )
  // 排序后修改了租约（有未保存修改）→ 不允许撤销覆盖
  await call(ref, 'report', { token, dirty: true }, token)
  await assert.rejects(
    () => call(ref, 'sortUndo', { undoToken: receipt.undoToken }, token),
    /未保存修改/,
  )
  await call(ref, 'report', { token, dirty: false }, token)
  await assert.rejects(
    () => call(ref, 'sortUndo', { undoToken: 'nope' }, token),
    /没有可撤销的排序/,
  )
})

test('sortSave inPlace：显式 discardEdits 允许丢弃未保存修改后排序', async () => {
  const path = join(tempDir, 'discard-dirty.csv')
  await writeFile(path, 'a,b\n3,x\n1,y\n2,z\n', 'utf8')
  const ref = pathToFileURL(path).href
  const token = await attach(ref)
  await call(ref, 'report', { token, dirty: true }, token)
  const receipt = await call(
    ref,
    'sortSave',
    {
      inPlace: true,
      discardEdits: true,
      keys: [{ column: 0, order: 'asc' }],
      hasHeader: true,
    },
    token,
  )
  assert.equal(receipt.inPlace, true)
  const lines = (await readFile(path, 'utf8')).trim().split('\n')
  assert.deepEqual(lines, ['a,b', '1,y', '2,z', '3,x'])
})

test('sortSave inPlace：租约 dirty 时拒绝，避免覆盖未保存修改', async () => {
  const path = join(tempDir, 'dirty.csv')
  await writeFile(path, 'a,b\n2,x\n1,y\n', 'utf8')
  const ref = pathToFileURL(path).href
  const token = await attach(ref)
  await call(ref, 'report', { token, dirty: true }, token)
  await assert.rejects(
    () =>
      call(
        ref,
        'sortSave',
        { inPlace: true, keys: [{ column: 0, order: 'asc' }], hasHeader: true },
        token,
      ),
    /未保存修改/,
  )
})

test('大 CSV 首屏预览：先返回前 600 行（毫秒级），索引完成后切回真实结果', async () => {
  const path = join(tempDir, '预览_orders.csv')
  const lines = ['订单号,客户,金额']
  for (let i = 1; i <= 80_000; i += 1) lines.push(`A${i},客户${i % 50},${i * 3}`)
  await writeFile(path, `${lines.join('\n')}\n`, 'utf8')
  const ref = pathToFileURL(path).href
  const meta = await call(ref, 'meta')
  assert.equal(meta.source, 'wasm')
  assert.equal(meta.name, '预览_orders.csv', 'meta.name 不能泄漏引擎会话临时文件名')
  assert.ok(!String(meta.name).startsWith('session-'))
  const sheetId = meta.sheets[0].id

  const started = Date.now()
  const preview = await call(ref, 'range', {
    sheetId,
    range: { startRow: 0, endRow: 10, startColumn: 0, endColumn: 2 },
    mode: 'viewport',
  })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 1000, `首屏预览应立即返回（实际 ${elapsed}ms）`)
  assert.equal(preview.cells.length, 33)
  assert.equal(preview.cells.find((cell) => cell.row === 0 && cell.column === 0)?.value, '订单号')
  const firstAmount = preview.cells.find((cell) => cell.row === 1 && cell.column === 2)
  assert.equal(typeof firstAmount?.value, 'number')
  assert.equal(firstAmount.value, 3)

  // 若索引还在后台建，预览带 indexingComplete:false；随后真实读取必须完整收口
  if (preview.indexingComplete === false) {
    assert.equal(preview.indexedThroughRow, 599)
  }
  let settled = preview
  for (let attempt = 0; attempt < 100 && settled.indexingComplete !== true; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    settled = await call(ref, 'range', {
      sheetId,
      range: { startRow: 0, endRow: 10, startColumn: 0, endColumn: 2 },
      mode: 'viewport',
    })
  }
  assert.equal(settled.indexingComplete, true)
  assert.equal(settled.indexedThroughRow, 80_000)
  assert.equal(settled.cells.length, 33)
  assert.equal(settled.cells.find((cell) => cell.row === 0 && cell.column === 0)?.value, '订单号')
})
