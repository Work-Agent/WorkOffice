// ─── CSV 导入的数值推断：业务编号不能被静默改写 ─────────────────────
//
// 现场缺陷：库位编号列 1E3 / 2E4 打开后变成 1000 / 20000（Number("1E3")），
// B06 仍是文本。上游 genoffice 的 isNumericCell 对科学计数法、尾零小数（1.20）、
// ".5"/"1." 都做 Number()。插件在 src/genoffice 里 fork 了 csv-import，
// 规则收紧为：只把「数值写回去和原文逐字符相同」的纯十进制串当数字：
//   - 指数形式（1E3 / 2E4 / 1e3 / 1E / 1.20E+3）一律文本
//   - 前导零（00123 / 007）、"+" 号（+86）、超 15 位整数文本
//   - 尾零 / 精度丢失 / "-0"（1.20 / 1.0 / .5 / 1. / -0 / 长小数）文本
//   - 普通十进制（123 / 1.5 / -3.5 / 0）仍是数值
// 打开（引擎物化基线）与 Data › From Text/CSV（渲染器）共用同一份 isNumericCell。

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'
import { build } from 'esbuild'

import { esbuildGenoffice } from '../scripts/genoffice-resolve.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { workstudio } = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const page = workstudio.commands['xlsx.page']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-csv-numeric-'))
const bundleDir = await mkdtemp(join(tmpdir(), 'xlsx-csv-numeric-mod-'))
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
  events: { emit: () => undefined },
})

after(async () => {
  await rm(tempDir, { recursive: true, force: true })
  await rm(bundleDir, { recursive: true, force: true })
})

const pageCall = (ref, op, input = {}) =>
  page.run({ ref, pageId: 'page-csv-num', op, input: JSON.stringify(input) }, {})
const read = (ref, what, extra = {}) => workstudio.commands['xlsx.read'].run({ ref, what, ...extra }, {})

/** 写一份 UTF-8 BOM 的 CSV，返回 ref / 页面读模型（cells 保留数值/文本类型）。 */
async function openCsv(name, rows) {
  const path = join(tempDir, name)
  const text = rows.map((row) => row.join(',')).join('\n') + '\n'
  await writeFile(path, new TextEncoder().encode('\uFEFF' + text))
  const ref = pathToFileURL(path).href
  const meta = await pageCall(ref, 'meta')
  assert.equal(meta.format, 'csv')
  const sheetId = meta.sheets[0].id
  const attach = async () => {
    const opened = await pageCall(ref, 'open')
    const attached = await pageCall(ref, 'attach', { pageId: 'page-csv-num' })
    return { opened, attached }
  }
  const readRange = async (range) =>
    (await pageCall(ref, 'range', { sheetId, range })).cells.map((cell) => cell.value)
  return { path, text, ref, sheetId, meta, attach, readRange }
}

test('缺陷回归：库位编号 1E3 / 2E4 保持文本，不被当成科学计数法', async () => {
  const rows = [
    ['库位编号', '盘点状态'],
    ['1E3', '待盘点'],
    ['2E4', '待盘点'],
    ['B06', '待盘点'],
  ]
  const csv = await openCsv('库位盘点.csv', rows)

  // 无页面的 xlsx.read（agent 面，直读物化基线）：投影出来是 1E3 / 2E4，不是 1000 / 20000
  const range = await read(csv.ref, 'range', { sheet: '库位盘点', range: 'A1:B4' })
  assert.match(range.text, /^2\t1E3\t待盘点$/m)
  assert.match(range.text, /^3\t2E4\t待盘点$/m)
  assert.doesNotMatch(range.text, /\b1000\b|\b20000\b/)
  // 统一搜索：查编号命中，查被转换后的数值 0 命中
  const found = await read(csv.ref, 'find', { query: '1E3' })
  assert.match(found.text, /hits=1/)
  assert.equal(found.data?.hits?.[0]?.address, 'A2')
  const miss = await read(csv.ref, 'find', { query: '1000' })
  assert.match(miss.text, /hits=0/)

  // 页面读模型：类型必须是 string，原文一字不改
  const { opened, attached } = await csv.attach()
  assert.deepEqual(await csv.readRange('A1:B4'), [
    '库位编号', '盘点状态',
    '1E3', '待盘点',
    '2E4', '待盘点',
    'B06', '待盘点',
  ])

  // 保存路径：页面提交的 CSV 文本原样落盘，编号不被改写
  const ctx = {
    fs: {
      read: async () => new Uint8Array(await readFile(csv.path)),
      write: async (target, bytes) => writeFile(fileURLToPath(target), bytes),
    },
    changed: () => undefined,
  }
  const edited = '库位编号,盘点状态\n1E3,已盘点\n2E4,待盘点\nB06,待盘点\n'
  await page.run(
    {
      ref: csv.ref,
      pageId: 'page-csv-num',
      op: 'save',
      token: attached.token,
      input: { baseHash: opened.hash, csvText: edited },
    },
    ctx,
  )
  assert.equal(await readFile(csv.path, 'utf8'), '\uFEFF' + edited)
})

test('数值推断矩阵：只把「数值写回去和原文相同」的纯十进制当数字', async () => {
  const tokens = [
    '1E3', '2E4', 'B06', '00123', '1.20', '1e3', '1E', '+86', '007',
    '123', '1.5', '-3.5', '0', '1.0', '-0', '.5', '1.', '9007199254740993',
    '1.234567890123456789', '2.5e-3', '1.20E+3', '0.5', '-12',
  ]
  const csv = await openCsv('数值推断.csv', [tokens])
  await csv.attach()
  const values = await csv.readRange(`A1:${String.fromCharCode(64 + tokens.length)}1`)
  assert.equal(values.length, tokens.length)

  const numeric = new Set(['123', '1.5', '-3.5', '0', '0.5', '-12'])
  tokens.forEach((token, index) => {
    const value = values[index]
    if (numeric.has(token)) {
      assert.equal(typeof value, 'number', `${token} 应为数值（实际 ${JSON.stringify(value)}）`)
      assert.equal(value, Number(token), `${token} 数值不对`)
    } else {
      assert.equal(typeof value, 'string', `${token} 应保持文本（实际 ${JSON.stringify(value)}）`)
      assert.equal(value, token, `${token} 原文被改写成了 ${JSON.stringify(value)}`)
    }
  })
})

test('xlsx.create(csv)：与文件打开同一套数值推断', async () => {
  const path = join(tempDir, 'created.xlsx')
  const ref = pathToFileURL(path).href
  const ctx = {
    fs: {
      read: async () => new Uint8Array(await readFile(path)),
      write: async (target, bytes) => writeFile(fileURLToPath(target), bytes),
    },
    changed: () => undefined,
  }
  await workstudio.commands['xlsx.create'].run(
    { ref, name: '库位', csv: '编号,数量\n1E3,12\n00123,1.20\nB06,3.5\n' },
    ctx,
  )
  const meta = await pageCall(ref, 'meta')
  assert.equal(meta.sheets[0].name, '库位')
  await pageCall(ref, 'open')
  await pageCall(ref, 'attach', { pageId: 'page-csv-num' })
  const sheetId = meta.sheets[0].id
  const cells = (await pageCall(ref, 'range', { sheetId, range: 'A1:B4' })).cells.map((cell) => cell.value)
  assert.deepEqual(cells, ['编号', '数量', '1E3', 12, '00123', '1.20', 'B06', 3.5])
})

test('解析器覆盖：isNumericCell 走插件本地 fork（引擎与渲染器共用）', async () => {
  const outfile = join(bundleDir, 'csv-import.mjs')
  await build({
    stdin: {
      contents: "export { isNumericCell } from '@genoffice/xlsx-gateway/gateway/csv-import'\n",
      resolveDir: root,
      loader: 'js',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile,
    logLevel: 'error',
    plugins: [esbuildGenoffice()],
  })
  const { isNumericCell } = await import(pathToFileURL(outfile).href)
  for (const token of ['1E3', '2E4', '1e3', '1E', '1.20', '1.0', '00123', '+86', '.5', '1.', '-0', '1.20E+3'])
    assert.equal(isNumericCell(token), false, `${token} 必须保持文本`)
  for (const token of ['0', '123', '-12', '1.5', '-3.5', '0.5'])
    assert.equal(isNumericCell(token), true, `${token} 应为数值`)
})
