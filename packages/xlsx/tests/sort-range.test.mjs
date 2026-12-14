import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { workstudio } = await import(pathToFileURL(join(root, 'dist/engine.js')).href)

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-sort-'))
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
})

const ctxFor = (path) => ({
  fs: {
    read: async () => new Uint8Array(await readFile(path)),
    write: async (target, bytes) => writeFile(new URL(target), bytes),
  },
  changed: () => undefined,
})

after(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true })
})

/** 建表 → 排序 → 读回 TSV（公式在 TSV 里是 `=B2*C2` 原文）。 */
async function sortAndRead(name, rows, operation, range = 'A1:D4') {
  const path = join(tempDir, `${name}.xlsx`)
  const ref = pathToFileURL(path).href
  const ctx = ctxFor(path)
  const cmd = (command, input) => workstudio.commands[command].run(input, ctx)
  await cmd('xlsx.create', { ref, sheets: [{ name: '明细', rows }] })
  await cmd('xlsx.apply', {
    ref,
    commands: [{ op: 'sort_range', sheet: '明细', range, ...operation }],
  })
  const read = await cmd('xlsx.read', { ref, what: 'range', sheet: '明细', range })
  return read.text.split('\n').filter((line) => /^\d+\t/.test(line))
}

test('sort_range：相对引用跟着行走（Excel 语义），表头不动', async () => {
  // 数量：A=10 / B=2 / C=4，按 B 升序 → B C A
  const lines = await sortAndRead(
    'relative',
    [
      ['编号', '数量', '单价', '小计'],
      ['A', 10, 3, '=B2*C2'],
      ['B', 2, 5, '=B3*C3'],
      ['C', 4, 2, '=B4*C4'],
    ],
    { byColumn: 'B', order: 'asc', hasHeader: true },
  )
  assert.deepEqual(lines, [
    // 表头：公式若在表头也不参与移动（这里表头是文字）
    '1\t编号\t数量\t单价\t小计',
    '2\tB\t2\t5\t=B2*C2',
    '3\tC\t4\t2\t=B3*C3',
    '4\tA\t10\t3\t=B4*C4',
  ])
})

test('sort_range：$ 锚定的行不跟着走，相对行列照常偏移', async () => {
  // 行 2 → 行 4（+2）、行 3 → 行 2（-1）、行 4 → 行 3（-1）
  const lines = await sortAndRead(
    'absolute',
    [
      ['编号', '数量', '单价', '小计'],
      ['A', 10, 3, '=$B$2*C2'],
      ['B', 2, 5, '=B3*$C$3'],
      ['C', 4, 2, '=B4*C4'],
    ],
    { byColumn: 'B', order: 'asc', hasHeader: true },
  )
  assert.deepEqual(lines, [
    '1\t编号\t数量\t单价\t小计',
    '2\tB\t2\t5\t=B2*$C$3',
    '3\tC\t4\t2\t=B3*C3',
    '4\tA\t10\t3\t=$B$2*C4',
  ])
})

test('sort_range：表头里的公式永不移动', async () => {
  const lines = await sortAndRead(
    'header-formula',
    [
      ['编号', '数量', 3, '=SUM(D2:D3)'],
      ['A', 10, 3, '=B2*C2'],
      ['B', 2, 5, '=B3*C3'],
    ],
    { byColumn: 'B', order: 'asc', hasHeader: true },
    'A1:D3',
  )
  assert.deepEqual(lines, [
    '1\t编号\t数量\t3\t=SUM(D2:D3)',
    '2\tB\t2\t5\t=B2*C2',
    '3\tA\t10\t3\t=B3*C3',
  ])
})

test('sort_range：降序 + 无表头，所有行都参与排序与公式重锚定', async () => {
  const lines = await sortAndRead(
    'desc-noheader',
    [
      ['A', 1, '=B1*2'],
      ['B', 3, '=B2*2'],
      ['C', 2, '=B3*2'],
    ],
    { byColumn: 'B', order: 'desc', hasHeader: false },
    'A1:C3',
  )
  assert.deepEqual(lines, [
    '1\tB\t3\t=B1*2',
    '2\tC\t2\t=B2*2',
    '3\tA\t1\t=B3*2',
  ])
})

test('sort_range：样式跟着行走（与页面侧 Univer 排序一致）', async () => {
  const path = join(tempDir, 'styles.xlsx')
  const ref = pathToFileURL(path).href
  const ctx = ctxFor(path)
  const cmd = (command, input) => workstudio.commands[command].run(input, ctx)
  await cmd('xlsx.create', {
    ref,
    sheets: [
      {
        name: '明细',
        rows: [
          ['编号', '数量', '小计'],
          ['A', 10, '=B2*2'],
          ['B', 2, '=B3*2'],
          ['C', 4, '=B4*2'],
        ],
      },
    ],
  })
  // 只给 A 行（原第 2 行）加粗 + 填充；排序后它应该落到第 4 行。
  await cmd('xlsx.apply', {
    ref,
    commands: [
      {
        op: 'format_range',
        sheet: '明细',
        range: 'A2:C2',
        format: { bold: true, fillColor: '#FFFF00' },
      },
    ],
  })
  await cmd('xlsx.apply', {
    ref,
    commands: [
      { op: 'sort_range', sheet: '明细', range: 'A1:C4', byColumn: 'B', order: 'asc', hasHeader: true },
    ],
  })
  const format = await cmd('xlsx.read', { ref, what: 'format', sheet: '明细', range: 'A2:C4' })
  const byAddress = new Map(format.data.cells.map((cell) => [cell.address, cell.style]))
  // B / C 行原来没有格式：目标行的样式被替换掉（不是把旧样式留在原地）
  assert.equal(byAddress.get('A2')?.bold ?? false, false)
  assert.equal(byAddress.get('A3')?.bold ?? false, false)
  // A 行（带格式）搬到第 4 行，格式跟着走
  assert.equal(byAddress.get('A4')?.bold, true)
  assert.equal(byAddress.get('A4')?.fillColor, '#FFFF00')
})

test('sort_range：同一批里连排两次，样式读的是上一轮搬过去的结果', async () => {
  const path = join(tempDir, 'styles-twice.xlsx')
  const ref = pathToFileURL(path).href
  const ctx = ctxFor(path)
  const cmd = (command, input) => workstudio.commands[command].run(input, ctx)
  await cmd('xlsx.create', {
    ref,
    sheets: [
      {
        name: '明细',
        rows: [
          ['编号', '数量', '小计'],
          ['A', 10, '=B2*2'],
          ['B', 2, '=B3*2'],
          ['C', 4, '=B4*2'],
        ],
      },
    ],
  })
  await cmd('xlsx.apply', {
    ref,
    commands: [
      { op: 'format_range', sheet: '明细', range: 'A2:C2', format: { bold: true } },
      { op: 'sort_range', sheet: '明细', range: 'A1:C4', byColumn: 'B', order: 'asc', hasHeader: true },
      { op: 'sort_range', sheet: '明细', range: 'A1:C4', byColumn: 'B', order: 'desc', hasHeader: true },
    ],
  })
  const values = await cmd('xlsx.read', { ref, what: 'range', sheet: '明细', range: 'A1:C4' })
  assert.deepEqual(
    values.text.split('\n').filter((line) => /^\d+\t/.test(line)),
    [
      '1\t编号\t数量\t小计',
      '2\tA\t10\t=B2*2',
      '3\tC\t4\t=B3*2',
      '4\tB\t2\t=B4*2',
    ],
  )
  const format = await cmd('xlsx.read', { ref, what: 'format', sheet: '明细', range: 'A2:C4' })
  const byAddress = new Map(format.data.cells.map((cell) => [cell.address, cell.style]))
  assert.equal(byAddress.get('A2')?.bold, true)
  assert.equal(byAddress.get('A3')?.bold ?? false, false)
  assert.equal(byAddress.get('A4')?.bold ?? false, false)
})
