// 表格 ↔ 文本互转（表格工具 ▸ 布局 ▸ 数据 ▸ 转换为文本 / 文本转换成表格）
//
// 转换是纯编辑器改动（引擎 pin 没有这组 op），两端都要能回头：
//   文本 → 表格：每段一行、按分隔符切格，超出栏数的字段续到新行；
//   表格 → 文本：每个单元格一段，分隔符可选段落标记/制表符/逗号/其他字符。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()

const renderer = await loadRenderer()
const { Editor } = renderer
const convert = await bundleEntry('src/editor/editor/table-convert.ts', 'table-convert')

const paragraphsDoc = (lines) => ({
  type: 'doc',
  content: lines.map((text) => ({ type: 'docParagraph', content: [{ type: 'text', text }] })),
})
const newEditor = (lines) => new Editor({ extensions: renderer.editorExtensions, content: paragraphsDoc(lines) })
const selectAll = (editor) =>
  editor.commands.setTextSelection({ from: 1, to: editor.state.doc.content.size - 1 })
const tablesIn = (editor) => {
  const out = []
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'docTable') out.push({ pos, node })
  })
  return out
}
const paragraphsIn = (editor) => {
  const out = []
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'docParagraph') out.push(node.textContent)
  })
  return out
}

test('convertedRows：按栏数算行数——超出栏数的字段续到新行', () => {
  const tab = { kind: 'text', text: '\t' }
  // 5 个字段、2 列 → 3 行；另一段 3 个字段 → 2 行
  assert.equal(convert.convertedRows(['a\tb\tc\td\te', 'f\tg\th'], tab, 2), 5)
  // 段落标记当分隔符：每段一格，cols 段一行
  assert.equal(convert.convertedRows(['one', 'two', 'three'], { kind: 'paragraph' }, 2), 2)
})

test('suggestedColumns：按分隔符数出最多的一行，至少留一列', () => {
  const tab = { kind: 'text', text: '\t' }
  assert.equal(convert.suggestedColumns(['a\tb\tc', 'd\te'], tab), 3)
  const comma = { kind: 'text', text: ',' }
  assert.equal(convert.suggestedColumns(['only one cell'], comma), 1)
  assert.equal(convert.suggestedColumns([], comma), 1)
})

test('文本转换成表格：制表符分隔的两个字段变成两列，段数就是行数', () => {
  const editor = newEditor(['a\tb', 'c\td'])
  selectAll(editor)
  const ok = convert.convertTextToTable(
    editor,
    { cols: 2, separator: { kind: 'text', text: '\t' }, autoFit: 'contents' },
    624,
  )
  assert.equal(ok, true)
  const tables = tablesIn(editor)
  assert.equal(tables.length, 1)
  const rows = []
  tables[0].node.forEach((row) => {
    const cells = []
    row.forEach((cell) => cells.push(cell.textContent))
    rows.push(cells)
  })
  assert.deepEqual(rows, [
    ['a', 'b'],
    ['c', 'd'],
  ])
  editor.destroy()
})

test('文本转换成表格：段落标记当作分隔符时每段一格', () => {
  const editor = newEditor(['one', 'two'])
  selectAll(editor)
  assert.equal(
    convert.convertTextToTable(
      editor,
      { cols: 1, separator: { kind: 'paragraph' }, autoFit: 'contents' },
      624,
    ),
    true,
  )
  assert.equal(tablesIn(editor).length, 1)
  // 表格后面那个空段落是文档末尾的占位，不算转换结果
  assert.deepEqual(paragraphsIn(editor).filter((text) => text !== ''), ['one', 'two'])
  editor.destroy()
})

test('表格转换成文本：每个单元格一段，用给的分隔符连起来', () => {
  const editor = newEditor(['a\tb', 'c\td'])
  selectAll(editor)
  convert.convertTextToTable(
    editor,
    { cols: 2, separator: { kind: 'text', text: '\t' }, autoFit: 'contents' },
    624,
  )
  const table = tablesIn(editor)[0]
  editor.commands.setTextSelection({ from: table.pos + 1, to: table.pos + table.node.nodeSize - 1 })
  assert.equal(
    convert.convertTableToText(editor, { separator: { kind: 'text', text: '\t' }, nested: false }),
    true,
  )
  assert.equal(tablesIn(editor).length, 0, '表格没了')
  assert.deepEqual(
    paragraphsIn(editor).filter((text) => text !== ''),
    ['a\tb', 'c\td'],
    '一行一段，格与格之间是制表符',
  )
  editor.destroy()
})

test('表格转换成文本：用段落标记时每格都单独成段', () => {
  const editor = newEditor(['a\tb'])
  selectAll(editor)
  convert.convertTextToTable(
    editor,
    { cols: 2, separator: { kind: 'text', text: '\t' }, autoFit: 'contents' },
    624,
  )
  const table = tablesIn(editor)[0]
  editor.commands.setTextSelection({ from: table.pos + 1, to: table.pos + table.node.nodeSize - 1 })
  assert.equal(
    convert.convertTableToText(editor, { separator: { kind: 'paragraph' }, nested: false }),
    true,
  )
  assert.deepEqual(
    paragraphsIn(editor).filter((text) => text !== ''),
    ['a', 'b'],
  )
  editor.destroy()
})

test('文本转换成表格：光标在普通段落里没有选中多段时也能识别范围', () => {
  const editor = newEditor(['x\ty'])
  editor.commands.setTextSelection({ from: 1, to: 2 })
  const scope = convert.textToTableScope(editor.state)
  assert.ok(Array.isArray(scope) && scope.length === 1, JSON.stringify(scope))
  editor.destroy()
})
