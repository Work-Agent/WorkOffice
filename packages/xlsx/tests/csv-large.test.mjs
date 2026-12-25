// ─── 大 CSV（>8MB 或 >15 万格）：物化基线走 wasm 流式打开 ─────────────
//
// 现场：39.2 MB 的 `订单明细表_orders.csv` 打开报 command.too-large
// （文件 39.2 MB > 8 MB：不做整包解析…）。CSV 会先物化成 XLSX 基线，大基线若
// 再在主进程/页面 fast-xml-parser 整包解析就是大 xlsx 的卡死/OOM 重演。
// 修复：小 CSV 维持 TS 整份路径；大 CSV 的 meta/range/find 走 wasm 引擎。

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { workstudio } = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const page = workstudio.commands['xlsx.page']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-csv-large-'))
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.csv') },
})
after(async () => {
  await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const call = (ref, op, input = {}) =>
  page.run({ ref, pageId: 'page-csv-large', op, input: JSON.stringify(input) }, {})

function numericCsv(rows, cols) {
  const header = Array.from({ length: cols }, (_, c) => `列${c}`).join(',')
  const lines = [header]
  for (let r = 1; r <= rows; r += 1) {
    const cells = []
    for (let c = 0; c < cols; c += 1) cells.push(String((r * 31 + c * 7) % 100000))
    lines.push(cells.join(','))
  }
  return `${lines.join('\n')}\n`
}

test('大 CSV（>15 万格，<8MB）：meta 走 wasm 流式，range/find/read 可用', async () => {
  const path = join(tempDir, 'many-cells.csv')
  // 3000 × 60 = 180,000 格，超过 TS 整包解析预算（15 万格）
  await writeFile(path, numericCsv(3000, 60), 'utf8')
  const ref = pathToFileURL(path).href
  const info = await readFile(path)
  assert.ok(info.byteLength < 8 * 1024 * 1024)

  const status = await call(ref, 'status')
  assert.equal(status.format, 'csv')

  const meta = await call(ref, 'meta')
  assert.equal(meta.source, 'wasm', `大 CSV 应走 wasm 流式 meta，got source=${meta.source}`)
  assert.equal(meta.format, 'csv')
  assert.ok(meta.csvDialect && typeof meta.csvDialect.delimiter === 'string')
  assert.equal(meta.sheets.length, 1)
  const sheetId = meta.sheets[0].id
  assert.equal(meta.sheets[0].rowCount, 3001)
  assert.equal(meta.sheets[0].columnCount, 60)

  const range = await call(ref, 'range', {
    sheetId,
    range: { startRow: 0, endRow: 5, startColumn: 0, endColumn: 4 },
  })
  assert.ok(range.cells.length > 0)
  assert.equal(range.cells.find((c) => c.row === 1 && c.column === 0)?.value, 31)

  const found = await call(ref, 'findCells', {
    sheetId,
    query: '31',
    matchEntireCell: true,
    lookIn: 'values',
    limit: 20,
  })
  assert.ok(found.matches.some((m) => m.row === 1 && m.column === 0))

  const context = await workstudio.commands['xlsx.read'].run({ ref, what: 'context' }, {})
  assert.match(context.text, /rows=3001 columns=60/)
})

test('大 CSV（>8MB，<15 万格）：不再误报 command.too-large，可流式打开', async () => {
  const path = join(tempDir, 'orders-big.csv')
  // 4000 × 20 格、每格约 110 字节 → 约 9MB（>8MB TS 预算；格数 8 万不超 15 万）
  const pad = '订单明细-'.repeat(14)
  const lines = [Array.from({ length: 20 }, (_, c) => `字段${c}`).join(',')]
  for (let r = 1; r <= 4000; r += 1) {
    const cells = []
    for (let c = 0; c < 20; c += 1) cells.push(`${pad}${r}-${c}`)
    lines.push(cells.join(','))
  }
  await writeFile(path, `${lines.join('\n')}\n`, 'utf8')
  const bytes = await readFile(path)
  assert.ok(bytes.byteLength > 8 * 1024 * 1024, `夹具应 >8MB（实际 ${bytes.byteLength}）`)
  const ref = pathToFileURL(path).href

  const status = await call(ref, 'status')
  assert.equal(status.format, 'csv')
  assert.ok(status.size > 8 * 1024 * 1024)

  const meta = await call(ref, 'meta')
  assert.equal(meta.source, 'wasm', `>8MB CSV 应走 wasm 流式 meta，got ${meta.source}`)
  assert.equal(meta.format, 'csv')
  assert.ok(meta.baselineSize > 0)
  const sheetId = meta.sheets[0].id
  assert.equal(meta.sheets[0].rowCount, 4001)

  const range = await call(ref, 'range', {
    sheetId,
    range: { startRow: 0, endRow: 1, startColumn: 0, endColumn: 1 },
  })
  assert.ok(range.cells.some((cell) => cell.row === 0 && cell.column === 0))
  assert.ok(String(range.cells.find((cell) => cell.row === 1 && cell.column === 0)?.value).includes('订单明细-'))

  // 投影读：不再整包解析
  const context = await workstudio.commands['xlsx.read'].run({ ref, what: 'context' }, {})
  assert.match(context.text, /rows=4001 columns=20/)
})

test('小 CSV 保持 TS 整份路径（回归）', async () => {
  const path = join(tempDir, 'small.csv')
  await writeFile(path, 'a,b\n1,2\n3,4\n', 'utf8')
  const ref = pathToFileURL(path).href
  const meta = await call(ref, 'meta')
  assert.equal(meta.source, 'ts')
  assert.equal(meta.format, 'csv')
})
