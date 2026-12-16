// 单元格「边框和底纹」：对话框值 → 表格边框命令（编辑器级回归）。
//
// Word 的对话框在「应用于: 单元格」时给每个选中单元格画逐边线，并写底纹填充。
// 本地走已有的表格边框命令（`editor/table-borders.ts`）与 prosemirror-tables 的
// `setCellAttr`，不新增引擎 op。这里锁住：
//   - 方框：四个边都写上，线型/线宽（1/8 pt）/颜色正确；
//   - 无：四个边都变 none；
//   - 自定义：只勾选的边换线，其余变 none；
//   - 底纹：fill attr 跟随（null = 清除）。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()
const renderer = await loadRenderer()
const { cellBorderPlan, applyCellBordersShading, DEFAULT_CELL_BORDERS } = await bundleEntry(
  'src/editor/cell-borders-shading.ts',
  'cell-bs',
)
const { setCellsBorders } = await bundleEntry('src/editor/editor/table-borders.ts', 'table-borders')
const { Editor } = renderer
const { TextSelection } = renderer

const cell = (text) => ({
  type: 'docTableCell',
  content: [{ type: 'docParagraph', content: text ? [{ type: 'text', text }] : [] }],
})
const makeDoc = () => ({
  type: 'doc',
  content: [
    {
      type: 'docTable',
      content: [
        { type: 'docTableRow', content: [cell('A1'), cell('B1')] },
        { type: 'docTableRow', content: [cell('A2'), cell('B2')] },
      ],
    },
  ],
})

let editor
const make = () => {
  editor?.destroy()
  editor = new Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: makeDoc(),
  })
  // caret into the first cell
  const pos = findCellPos(0)
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos + 2)),
  )
  return editor
}

/** the document position of the nth docTableCell */
function findCellPos(index) {
  let at = -1
  let seen = 0
  // descendants() treats a false return as "do not descend", not "stop":
  // remember the hit instead of stopping at it
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name !== 'docTableCell') return true
    const hit = seen === index
    seen += 1
    if (hit && at < 0) at = pos
    return true
  })
  return at
}

function cells() {
  const out = []
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'docTableCell') out.push(node.attrs)
    return true
  })
  return out
}

after(() => editor?.destroy())

test('cellBorderPlan：方框 → all，线宽按 1/8 pt，颜色小写', () => {
  const plan = cellBorderPlan({ ...DEFAULT_CELL_BORDERS, szPt: 1.5, color: 'C00000' })
  assert.equal(plan.mode, 'all')
  assert.deepEqual(plan.line, { style: 'single', szEighths: 12, color: 'c00000' })
  assert.equal(plan.fill, null)
})

test('cellBorderPlan：无 → none；自定义只保留勾选的边', () => {
  const none = cellBorderPlan({ ...DEFAULT_CELL_BORDERS, mode: 'none' })
  assert.equal(none.mode, 'none')
  const custom = cellBorderPlan({
    ...DEFAULT_CELL_BORDERS,
    mode: 'custom',
    sides: { top: true, bottom: false, left: false, right: false },
  })
  assert.equal(custom.mode, 'custom')
  assert.deepEqual(custom.sides, ['top'])
})

test('cellBorderPlan：空的自定义等同于无', () => {
  const plan = cellBorderPlan({
    ...DEFAULT_CELL_BORDERS,
    mode: 'custom',
    sides: { top: false, bottom: false, left: false, right: false },
  })
  assert.equal(plan.mode, 'none')
})

test('方框：选中单元格四边写入，底纹写成 fill', () => {
  make()
  const ok = applyCellBordersShading(editor, {
    ...DEFAULT_CELL_BORDERS,
    mode: 'box',
    style: 'double',
    szPt: 2.25,
    color: '0000FF',
    shading: 'FFFF00',
  })
  assert.equal(ok, true)
  const first = cells()[0]
  for (const side of ['top', 'bottom', 'left', 'right']) {
    assert.deepEqual(first.borders[side], { style: 'double', szEighths: 18, color: '0000ff' })
  }
  assert.equal(first.fill, 'FFFF00')
})

test('无：四边变 none（无单元格选区时作用于整张表）', () => {
  make()
  assert.equal(applyCellBordersShading(editor, { ...DEFAULT_CELL_BORDERS, mode: 'none' }), true)
  for (const cell of cells()) {
    for (const side of ['top', 'bottom', 'left', 'right']) {
      assert.equal(cell.borders[side].style, 'none')
    }
  }
})

test('自定义：只勾顶部时顶部换线、其余清除', () => {
  make()
  applyCellBordersShading(editor, {
    ...DEFAULT_CELL_BORDERS,
    mode: 'box',
  })
  assert.equal(
    applyCellBordersShading(editor, {
      ...DEFAULT_CELL_BORDERS,
      mode: 'custom',
      sides: { top: true, bottom: false, left: false, right: false },
      style: 'dashed',
      color: '00B050',
    }),
    true,
  )
  const first = cells()[0]
  assert.deepEqual(first.borders.top, { style: 'dashed', szEighths: 4, color: '00b050' })
  for (const side of ['bottom', 'left', 'right']) assert.equal(first.borders[side].style, 'none')
  // fill is cleared by the null shading
  assert.equal(first.fill ?? null, null)
})

test('setCellsBorders 拒绝表格外的位置', () => {
  editor?.destroy()
  editor = new Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: { type: 'doc', content: [{ type: 'docParagraph', content: [] }] },
  })
  let dispatched = false
  const ok = setCellsBorders(['top'], { style: 'single' })(
    editor.state,
    () => {
      dispatched = true
    },
  )
  assert.equal(ok, false)
  assert.equal(dispatched, false)
})

test('应用于：表格 — tblBorders 六边写进表格节点、底纹进 tblFill', () => {
  make()
  const ok = applyCellBordersShading(editor, {
    ...DEFAULT_CELL_BORDERS,
    scope: 'table',
    mode: 'box',
    style: 'dashed',
    szPt: 1.5,
    color: 'C00000',
    shading: 'FFFF00',
  })
  assert.equal(ok, true)
  const table = editor.state.doc.child(0)
  assert.equal(table.type.name, 'docTable')
  const borders = table.attrs.borders
  for (const side of ['top', 'bottom', 'left', 'right', 'insideH', 'insideV']) {
    assert.equal(borders[side].style, 'dashed')
    assert.equal(borders[side].szEighths, 12)
    assert.equal(borders[side].color, 'c00000')
  }
  assert.equal(table.attrs.tblFill, 'FFFF00')
})

test('应用于：表格 — 无边框 + 清除底纹；自定义只写勾选的外边与对应内线', () => {
  make()
  applyCellBordersShading(editor, {
    ...DEFAULT_CELL_BORDERS,
    scope: 'table',
    mode: 'custom',
    sides: { top: true, bottom: false, left: false, right: false },
    shading: null,
  })
  let table = editor.state.doc.child(0)
  assert.equal(table.attrs.borders.top.style, 'single')
  assert.equal(table.attrs.borders.insideH.style, 'single')
  assert.equal(table.attrs.borders.bottom, undefined)
  assert.equal(table.attrs.borders.insideV, undefined)
  assert.equal(table.attrs.tblFill, null)
  applyCellBordersShading(editor, { ...DEFAULT_CELL_BORDERS, scope: 'table', mode: 'none' })
  table = editor.state.doc.child(0)
  assert.equal(table.attrs.borders.top.style, 'none')
  assert.equal(table.attrs.borders.insideV.style, 'none')
})
