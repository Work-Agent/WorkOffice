import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { workstudio } = await import(pathToFileURL(join(root, 'dist/engine.js')).href)

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-layout-'))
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

test('layout / format：读回合并区、行高、列宽、边框', async () => {
  const path = join(tempDir, 'layout.xlsx')
  const ref = pathToFileURL(path).href
  const ctx = ctxFor(path)
  const cmd = (name, input) => workstudio.commands[name].run(input, ctx)

  await cmd('xlsx.create', {
    sheets: [{ name: 'S', rows: [['A', 'B'], [1, 2], [3, 4]] }],
    ref,
  })
  await cmd('xlsx.apply', {
    ref,
    commands: [
      { op: 'merge_cells', sheet: 'S', range: 'A1:B1' },
      { op: 'set_row_height', sheet: 'S', row: 1, heightPoints: 30 },
      { op: 'set_col_width', sheet: 'S', column: 'A', widthPx: 140 },
      {
        op: 'format_range',
        sheet: 'S',
        range: 'A1:B2',
        format: { bold: true, border: { type: 'all', color: '#FF0000' } },
      },
    ],
  })

  const layout = await cmd('xlsx.read', { ref, what: 'layout', sheet: 'S' })
  assert.equal(layout.data.sheet, 'S')
  assert.deepEqual(layout.data.merges, ['A1:B1'])
  assert.equal(layout.data.rows[0].row, 1)
  assert.equal(layout.data.rows[0].heightPt, 30)
  assert.equal(layout.data.columns[0].column, 'A')
  assert.equal(layout.data.columns[0].widthPx, 140)
  assert.match(layout.text, /merges=1 A1:B1/)

  const format = await cmd('xlsx.read', { ref, what: 'format', sheet: 'S', range: 'A1:B2' })
  assert.equal(format.data.cells.length, 4)
  const first = format.data.cells[0]
  assert.equal(first.address, 'A1')
  assert.equal(first.style.bold, true)
  assert.deepEqual(first.style.borderTop, { style: 'thin', color: '#FF0000' })
  assert.match(format.text, /border-top=thin #FF0000/)

  // 旧 read 输出保持只读值
  const values = await cmd('xlsx.read', { ref, what: 'range', sheet: 'S', range: 'A1:B3' })
  assert.match(values.text, /\tA\tB/)
})

test('format_range 目录暴露 border，并且 copy_range 保留边框', async () => {
  const path = join(tempDir, 'copy.xlsx')
  const ref = pathToFileURL(path).href
  const ctx = ctxFor(path)
  const cmd = (name, input) => workstudio.commands[name].run(input, ctx)

  await cmd('xlsx.create', { ref, sheets: [{ name: 'S', rows: [[1, 2]] }] })
  const guide = await cmd('xlsx.guide', { ref, op: 'format_range' })
  assert.match(JSON.stringify(guide.data), /"border"/)

  await cmd('xlsx.apply', {
    ref,
    commands: [
      {
        op: 'format_range',
        sheet: 'S',
        range: 'A1',
        format: { border: { type: 'bottom', color: '#4472C4' } },
      },
    ],
  })
  // 第二批重新读盘，copy_range 才能看到上一批写入的边框。
  await cmd('xlsx.apply', {
    ref,
    commands: [{ op: 'copy_range', sheet: 'S', source: 'A1', target: 'C1' }],
  })

  const format = await cmd('xlsx.read', { ref, what: 'format', sheet: 'S', range: 'A1:C1' })
  const target = format.data.cells.find((cell) => cell.address === 'C1')
  assert.ok(target, 'copy_range 后 C1 应有显式格式')
  assert.deepEqual(target.style.borderBottom, { style: 'thin', color: '#4472C4' })
})

test('layout / format：默认范围按表尺寸，空区合并与纯样式格也要报出来', async () => {
  // XLS-02 的形状：A1:B4 有值，B6:C6 是空区合并，B8 只有样式。
  // 默认范围若用 valueRowCount/valueColumnCount（A1:B4），合并区和样式格都会被漏掉。
  const path = join(tempDir, 'sparse-layout.xlsx')
  const ref = pathToFileURL(path).href
  const ctx = ctxFor(path)
  const cmd = (name, input) => workstudio.commands[name].run(input, ctx)

  await cmd('xlsx.create', {
    sheets: [
      {
        name: '明细',
        rows: [
          ['标题', '合并值'],
          ['二'],
          ['三'],
          ['四'],
        ],
      },
    ],
    ref,
  })
  await cmd('xlsx.apply', {
    ref,
    commands: [
      { op: 'merge_cells', sheet: '明细', range: 'B6:C6' },
      { op: 'format_range', sheet: '明细', range: 'B8', format: { bold: true } },
    ],
  })

  const layout = await cmd('xlsx.read', { ref, what: 'layout', sheet: '明细' })
  assert.ok(
    layout.data.merges.includes('B6:C6'),
    `空区合并区丢了：${JSON.stringify(layout.data.merges)}\n${layout.text}`,
  )
  const format = await cmd('xlsx.read', { ref, what: 'format', sheet: '明细' })
  const styled = format.data.cells.find((cell) => cell.address === 'B8')
  assert.ok(styled, `纯样式格丢了：${JSON.stringify(format.data.cells)}\n${format.text}`)
  assert.equal(styled.style.bold, true)
})
