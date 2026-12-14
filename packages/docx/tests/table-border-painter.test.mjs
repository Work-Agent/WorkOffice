// 边框画笔（表格设计 ▸ 边框 ▸ 边框画笔）：编辑器级回归
//
// 这个功能是「界面点一下、引擎那边什么都没有」，所以回归必须落在编辑器的行为：
//   - nearestSide：点在哪条边上（含合并单元格的边）；
//   - paintEdge：写的是两侧单元格的同一条边（折叠边框从两边读都一样），
//     且只写这一条边（别的边不动）；
//   - switchBorderPainter / Esc / 选区离开表格 → 关掉画笔；
//   - 画笔开着时编辑器带 .table-border-painting 类（十字指针）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()

const renderer = await loadRenderer()
const { Editor, TextSelection } = renderer
const painter = await bundleEntry('src/editor/editor/table-border-painter.ts', 'border-painter')
const pens = await bundleEntry('src/editor/components/table-border-pens.tsx', 'table-border-pens')

const cell = (text) => ({
  type: 'docTableCell',
  content: [{ type: 'docParagraph', content: text ? [{ type: 'text', text }] : [] }],
})
const tableDoc = () => ({
  type: 'doc',
  content: [
    {
      type: 'docTable',
      content: [
        { type: 'docTableRow', content: [cell('A1'), cell('B1')] },
        { type: 'docTableRow', content: [cell('A2'), cell('B2')] },
      ],
    },
    { type: 'docParagraph', content: [{ type: 'text', text: 'after' }] },
  ],
})
const openTable = () => new Editor({ extensions: renderer.editorExtensions, content: tableDoc() })

/** the pos of the nth cell's start (the node's own position) */
const cellPos = (editor, index) => {
  const found = []
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'docTableCell') found.push(pos)
  })
  return found[index]
}
/** select inside the nth cell so `isInTable` is true */
const selectCell = (editor, index) => {
  const pos = cellPos(editor, index)
  editor.commands.setTextSelection({ from: pos + 2, to: pos + 2 })
}
const PEN = { style: 'dotted', szEighths: 8, color: 'FF0000' }

test('nearestSide：取离鼠标最近的那条边', () => {
  const box = { left: 0, top: 0, right: 100, bottom: 50 }
  assert.equal(painter.nearestSide(box, 10, 2), 'top')
  assert.equal(painter.nearestSide(box, 50, 49), 'bottom')
  assert.equal(painter.nearestSide(box, 1, 25), 'left')
  assert.equal(painter.nearestSide(box, 98, 25), 'right')
})

test('paintEdge：只在点到的那条边上画，两侧单元格同时拿到同一条线', () => {
  const editor = openTable()
  selectCell(editor, 0)
  const pos = cellPos(editor, 0)
  const tr = painter.paintEdge(editor.view, pos, 'bottom', PEN)
  assert.ok(tr, '可编辑的文档里这一笔应当被接受')
  const below = cellPos(editor, 2)
  const own = editor.state.doc.nodeAt(pos).attrs.borders
  const neighbour = editor.state.doc.nodeAt(below).attrs.borders
  assert.deepEqual(own.bottom, PEN)
  assert.deepEqual(neighbour.top, PEN)
  assert.equal(own.top ?? null, null, '没点到的边不动')
  assert.equal(own.left ?? null, null)
  editor.destroy()
})

test('switchBorderPainter：开关会通知界面，重复设同一个值不重复通知', () => {
  const editor = openTable()
  selectCell(editor, 0)
  const storage = editor.storage.tableBorderPainter
  const seen = []
  storage.onChange = (active) => seen.push(active)
  painter.switchBorderPainter(storage, editor.view, true)
  painter.switchBorderPainter(storage, editor.view, true)
  assert.equal(storage.active, true)
  assert.deepEqual(seen, [true])
  painter.switchBorderPainter(storage, editor.view, false)
  assert.equal(storage.active, false)
  assert.deepEqual(seen, [true, false])
  editor.destroy()
})

test('画笔开着时编辑器带 .table-border-painting；Esc 关掉它', () => {
  const editor = openTable()
  selectCell(editor, 0)
  const storage = editor.storage.tableBorderPainter
  painter.switchBorderPainter(storage, editor.view, true)
  assert.match(editor.view.dom.className, /table-border-painting/)
  editor.view.dom.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
  )
  assert.equal(storage.active, false)
  assert.doesNotMatch(editor.view.dom.className, /table-border-painting/)
  editor.destroy()
})

test('选区离开表格就自动关掉画笔（再点表格是放光标，不是继续画）', () => {
  const editor = openTable()
  selectCell(editor, 0)
  const storage = editor.storage.tableBorderPainter
  painter.switchBorderPainter(storage, editor.view, true)
  const after = editor.state.doc.content.size - 2
  editor.commands.setTextSelection({ from: after, to: after })
  assert.equal(storage.active, false)
  editor.destroy()
})

test('主题边框：三支笔 × 七个颜色，缺主题时用 Office 默认强调色', () => {
  const rows = pens.themeBorderPens(null)
  assert.equal(rows.length, 3)
  assert.equal(rows[0].length, 7)
  assert.deepEqual(rows[0][0], { style: 'single', szEighths: 4, color: '000000' })
  assert.equal(rows[1][0].szEighths, 12)
  assert.equal(rows[2][0].style, 'double')
  const themed = pens.themeBorderPens({ accent1: '123456' })
  assert.equal(themed[0][1].color, '123456')
})

test('线型名：认识的上游线型有名字，文件里带的怪值按单线处理', () => {
  assert.equal(pens.penStyleLabel('dotted'), 'ribbonPenDotted')
  assert.equal(pens.penStyleLabel('dotDotDash'), 'ribbonPenDotDotDash')
  assert.equal(pens.penStyleLabel('wave-from-a-file'), 'ribbonPenSingle')
})
