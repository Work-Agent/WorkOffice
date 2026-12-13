// 排序：比较规则 + 表格行 / 段落排序（编辑器级）
//
// `editor/sort-paragraphs.ts` 移植自上游（pin 里没有这个文件），去掉修订记录分支。
// 这里锁住：数值/文本比较、表格按列升/降序、标题行留在原地、段落按分隔符的分域排序、
// 以及「只有一段」时不动的拒绝。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()
const renderer = await loadRenderer()
const { compareParagraphs, compareByKeys, sortFields, sortScope, sortSelection } = await bundleEntry(
  'src/editor/editor/sort-paragraphs.ts',
  'sort',
)
const { Editor, TextSelection } = renderer

const p = (text) => ({ type: 'docParagraph', content: text ? [{ type: 'text', text }] : [] })
const cell = (text) => ({ type: 'docTableCell', content: [p(text)] })
const row = (...texts) => ({ type: 'docTableRow', content: texts.map(cell) })

let editor
const make = (content) => {
  editor?.destroy()
  editor = new Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: { type: 'doc', content },
  })
  return editor
}

const caret = (pos = 1) =>
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, Math.min(pos, editor.state.doc.content.size - 1))),
  )

const texts = () => {
  const out = []
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'docParagraph') {
      out.push(node.textContent)
      return false
    }
    return true
  })
  return out
}

after(() => editor?.destroy())

test('compareParagraphs：数字取文本里的第一个数，没有数字的排前面', () => {
  assert.equal(compareParagraphs('number', '2', '10'), -1)
  assert.equal(compareParagraphs('number', 'abc', '1'), -1)
  assert.equal(compareParagraphs('number', '1,5', '1.4'), 1)
  assert.equal(compareParagraphs('text', 'a', 'b'), -1)
})

test('compareByKeys：第二个键在第一个相同时生效，降序取反', () => {
  const keys = [
    { field: 1, by: 'text', descending: false },
    { field: 2, by: 'number', descending: true },
  ]
  assert.equal(compareByKeys(keys, ['', 'a', '2'], ['', 'a', '10']), 1)
  assert.equal(compareByKeys(keys, ['', 'a', '2'], ['', 'b', '1']), -1)
})

test('sortFields：整段是第 0 个域，分隔后的域从 1 开始', () => {
  assert.deepEqual(sortFields('x\ty', '\t'), ['x\ty', 'x', 'y'])
  assert.deepEqual(sortFields('x', ''), ['x', 'x'])
})

test('表格：按第二列升序，标题行留在原地', () => {
  make([
    {
      type: 'docTable',
      content: [
        row('名', '数'),
        row('b', '2'),
        row('c', '10'),
        row('a', '1'),
      ],
    },
  ])
  caret(1)
  const scope = sortScope(editor.state)
  assert.equal(scope.kind, 'table')
  assert.deepEqual(scope.rows[1], ['b', '2'])
  assert.equal(
    sortSelection(editor, {
      keys: [{ field: 2, by: 'number', descending: false }],
      header: true,
      separator: '',
      caseSensitive: false,
    }),
    null,
  )
  assert.deepEqual(texts(), ['名', '数', 'a', '1', 'b', '2', 'c', '10'])
})

test('表格：降序按文本列', () => {
  make([{ type: 'docTable', content: [row('b'), row('a'), row('c')] }])
  caret(1)
  sortSelection(editor, {
    keys: [{ field: 1, by: 'text', descending: true }],
    header: false,
    separator: '',
    caseSensitive: false,
  })
  assert.deepEqual(texts(), ['c', 'b', 'a'])
})

test('段落：按第二域排序，标题段不动', () => {
  make([p('标题'), p('b\t2'), p('a\t1'), p('c\t3')])
  caret(1)
  assert.equal(sortScope(editor.state).kind, 'paragraphs')
  assert.equal(
    sortSelection(editor, {
      keys: [{ field: 1, by: 'text', descending: false }],
      header: true,
      separator: '\t',
      caseSensitive: false,
    }),
    null,
  )
  assert.deepEqual(texts(), ['标题', 'a\t1', 'b\t2', 'c\t3'])
})

test('段落：只有一段时拒绝，不改内容', () => {
  make([p('only')])
  caret(1)
  const before = editor.getJSON()
  assert.equal(
    sortSelection(editor, {
      keys: [{ field: 0, by: 'text', descending: false }],
      header: false,
      separator: '',
      caseSensitive: false,
    }),
    'needsParagraphs',
  )
  assert.deepEqual(editor.getJSON(), before)
})
