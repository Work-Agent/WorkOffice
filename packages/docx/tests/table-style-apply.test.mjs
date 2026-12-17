// 表格样式条件层：套用样式清除自有底纹/边框并写入条件格式层，渲染输出样式
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()
const renderer = await loadRenderer()
const entry = join(root, `tests/.table-style-apply-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { styledCellWithLines, restyleTableCells, applyTableStyle, styleTableAt } from '../src/editor/editor/table-style-apply'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.table-style-apply-${process.pid}.ts`, 'table-style-apply')
await rm(entry, { force: true })

let editor
after(() => editor?.destroy())

const display = {
  fill: 'EEEEEE',
  firstRow: { fill: 'FF0000', bold: true, color: 'FFFFFF' },
  lastRow: { fill: '0000FF' },
  band1Fill: 'FFFFFF',
  band2Fill: 'DDDDDD',
  borders: { top: { style: 'single', szEighths: 8, color: '111111' } },
}

test('styledCellWithLines：把表格线按位置落到单元格四边', () => {
  const at = { row: 0, rows: 2, col: 0, span: 1, cols: 2 }
  const styled = mod.styledCellWithLines(display, { firstRow: true, firstColumn: false, bandedRows: false }, at)
  assert.equal(styled.fill, 'FF0000')
  assert.equal(styled.borders.top.style, 'single')
  // 内部横线只在非首行有 insideH 时出现
  assert.equal(styled.borders.bottom, undefined)
})

test('styleTableAt：清除单元格自有填充/边框，写入 styleFill/styleBorders 并设置 tblLook', () => {
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [
        {
          type: 'docTable',
          content: [0, 1].map(() => ({
            type: 'docTableRow',
            content: [0, 1].map(() => ({
              type: 'docTableCell',
              attrs: { fill: 'ABCDEF', borders: { top: { style: 'single' } } },
              content: [{ type: 'docParagraph', content: [{ type: 'text', text: 'x' }] }],
            })),
          })),
        },
      ],
    },
  })
  const table = editor.state.doc.child(0)
  assert.ok(table)
  const tr = mod.styleTableAt(editor.state.tr, 0, 'Style1', display)
  editor.view.dispatch(tr)
  const after = editor.state.doc.child(0)
  assert.equal(after.attrs.tblStyleId, 'Style1')
  assert.equal(after.attrs.tblLook.firstRow, true)
  assert.equal(after.attrs.bordersFromStyle, true)
  const cell = after.child(0).child(0)
  assert.equal(cell.attrs.fill, null)
  assert.deepEqual(cell.attrs.borders, {})
  assert.equal(cell.attrs.styleFill, 'FF0000')
  assert.equal(cell.attrs.bold, true)
  assert.equal(cell.attrs.color, 'FFFFFF')
  // DOM 渲染使用样式层填充
  const td = editor.view.dom.querySelector('td')
  assert.ok(td)
  assert.match(td.getAttribute('style') ?? '', /background-color/)
})

test('restyleTableCells：按 tblLook 重新计算条件格式（关闭首行后首行变回整表填充）', () => {
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [
        {
          type: 'docTable',
          content: [
            {
              type: 'docTableRow',
              content: [
                { type: 'docTableCell', content: [{ type: 'docParagraph' }] },
                { type: 'docTableCell', content: [{ type: 'docParagraph' }] },
              ],
            },
          ],
        },
      ],
    },
  })
  editor.view.dispatch(
    editor.state.tr.setNodeMarkup(0, undefined, {
      ...editor.state.doc.child(0).attrs,
      tblLook: { firstRow: false, lastRow: false, firstColumn: false, lastColumn: false, bandedRows: false, bandedColumns: false },
    }),
  )
  const table = editor.state.doc.child(0)
  const tr = mod.restyleTableCells(editor.state.tr, table, 1, display)
  editor.view.dispatch(tr)
  const cell = editor.state.doc.child(0).child(0).child(0)
  assert.notEqual(cell.attrs.styleFill, 'FF0000')
})
