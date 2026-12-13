// 自动图文集：条目存储与选区取内容（纯逻辑 + 编辑器级插入）
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()
const renderer = await loadRenderer()
const { loadAutoText, saveAutoText, entryFromSelection, withEntry, withoutEntry, insertAutoText } =
  await bundleEntry('src/editor/auto-text.ts', 'auto-text')
const { Editor, TextSelection } = renderer

let editor
after(() => editor?.destroy())

const make = (text) => {
  editor?.destroy()
  editor = new Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [{ type: 'docParagraph', content: text ? [{ type: 'text', text }] : [] }],
    },
  })
  return editor
}

test('名字重复时覆盖，删除按名字，顺序是最近在前', () => {
  const a = { name: '甲', slice: [], text: '甲', savedAt: 1 }
  const b = { name: '乙', slice: [], text: '乙', savedAt: 2 }
  const a2 = { name: '甲', slice: [], text: '甲2', savedAt: 3 }
  const list = withEntry(withEntry([], a), b)
  assert.deepEqual(list.map((e) => e.name), ['乙', '甲'])
  const replaced = withEntry(list, a2)
  assert.deepEqual(replaced.map((e) => `${e.name}:${e.text}`), ['甲:甲2', '乙:乙'])
  assert.deepEqual(withoutEntry(replaced, '甲').map((e) => e.name), ['乙'])
})

test('存储往返：坏数据不炸，非数组回落空', () => {
  saveAutoText([{ name: 'x', slice: [], text: 'x', savedAt: 5 }])
  assert.equal(loadAutoText().length, 1)
  globalThis.localStorage.setItem('docx.autoText', '{bad')
  assert.deepEqual(loadAutoText(), [])
  globalThis.localStorage.setItem('docx.autoText', '{}')
  assert.deepEqual(loadAutoText(), [])
  globalThis.localStorage.removeItem('docx.autoText')
})

test('空选区取不到条目；有选区取到文本片段', () => {
  make('hello world')
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1)))
  assert.equal(entryFromSelection(editor, '名'), null)
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1, 6)),
  )
  const entry = entryFromSelection(editor, '  名  ', 42)
  assert.equal(entry.name, '名')
  assert.equal(entry.text, 'hello')
  assert.equal(entry.savedAt, 42)
  assert.ok(Array.isArray(entry.slice))
})

test('插入：内容落回文档尾部（替换选区）', () => {
  make('start ')
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 7, 7)),
  )
  const entry = { name: '片段', slice: [{ type: 'text', text: 'ABC' }], text: 'ABC', savedAt: 1 }
  assert.equal(insertAutoText(editor, entry), true)
  assert.equal(editor.state.doc.textContent, 'start ABC')
})

test('插入：空内容返回 false，不改文档', () => {
  make('x')
  const before = editor.getJSON()
  assert.equal(insertAutoText(editor, { name: 'e', slice: [], text: '', savedAt: 1 }), false)
  assert.deepEqual(editor.getJSON(), before)
})
