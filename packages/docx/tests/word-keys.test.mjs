// Word 键位兼容：锁定/解锁/取消链接域、域间跳转、标题升降级、图文场、返回编辑位置
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()
const renderer = await loadRenderer()
const entry = join(root, `tests/.word-keys-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export {",
    "  setFieldsLocked, unlinkFields, goToField, shiftOutlineLevel,",
    "  cutToSpike, insertSpike, spikeSize, goBack, forgetEditPlaces,",
    "  GoBackExtension, CELL_TARGETS, parseCellMove, goToCell,",
    "} from '../src/editor/editor/word-keys'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.word-keys-${process.pid}.ts`, 'word-keys')
await rm(entry, { force: true })

let editor
after(() => editor?.destroy())

const make = (content, withGoBack = false) => {
  editor = new renderer.Editor({
    extensions: withGoBack ? [...renderer.editorExtensions, mod.GoBackExtension] : renderer.editorExtensions,
    element: document.createElement('div'),
    content,
  })
  return editor
}

const fieldMark = (text, instr) => ({
  type: 'text',
  text,
  marks: [{ type: 'instrField', attrs: { instr, locked: false } }],
})

test('域锁定/解锁/取消链接：写 locked 属性，取消链接移除域标记', () => {
  make({
    type: 'doc',
    content: [
      {
        type: 'docParagraph',
        content: [
          { type: 'text', text: 'A ' },
          fieldMark('1', 'PAGE'),
          { type: 'text', text: ' B ' },
          fieldMark('2', 'NUMPAGES'),
        ],
      },
    ],
  })
  // 选中第一个域
  editor.commands.setTextSelection({ from: 3, to: 4 })
  assert.equal(mod.setFieldsLocked(editor, true), 1)
  const markOf = () => {
    let m = null
    editor.state.doc.descendants((n) => {
      if (n.isText && n.text === '1') m = n.marks.find((x) => x.type.name === 'instrField')
    })
    return m
  }
  assert.equal(markOf().attrs.locked, true)
  assert.equal(mod.setFieldsLocked(editor, false), 1)
  assert.equal(markOf().attrs.locked, false)
  // 取消链接
  controller: {
    editor.commands.setTextSelection({ from: 3, to: 4 })
  }
  assert.equal(mod.unlinkFields(editor), 1)
  assert.equal(markOf(), null)
})

test('域间跳转与标题升降级', () => {
  make({
    type: 'doc',
    content: [
      {
        type: 'docParagraph',
        content: [fieldMark('1', 'PAGE'), { type: 'text', text: 'x' }, fieldMark('2', 'DATE')],
      },
      { type: 'docParagraph', content: [{ type: 'text', text: 'Body' }] },
    ],
  })
  editor.commands.setTextSelection(1)
  assert.equal(mod.goToField(editor, 1), true)
  assert.ok(editor.state.selection.from > 1)
  const atSecond = editor.state.selection.from
  assert.equal(mod.goToField(editor, -1), true)
  assert.ok(editor.state.selection.from < atSecond)
  // 标题提升：正文段落 -> 标题；再提升/降级
  editor.commands.setTextSelection(editor.state.doc.child(0).nodeSize + 2)
  assert.equal(mod.shiftOutlineLevel(editor, 1), true)
  assert.equal(editor.state.doc.child(1).type.name, 'docHeading')
  const lvl1 = editor.state.doc.child(1).attrs.level
  assert.equal(mod.shiftOutlineLevel(editor, 1), true)
  assert.ok(editor.state.doc.child(1).attrs.level > lvl1)
  assert.equal(mod.shiftOutlineLevel(editor, -1), true)
  assert.equal(editor.state.doc.child(1).attrs.level, lvl1)
  assert.equal(editor.state.doc.child(1).type.name, 'docHeading')
})

test('图文场与 Go Back：剪切/插入片段，记录并返回上一编辑位置', () => {
  make(
    {
      type: 'doc',
      content: [
        { type: 'docParagraph', content: [{ type: 'text', text: 'hello world' }] },
        { type: 'docParagraph', content: [{ type: 'text', text: 'tail' }] },
      ],
    },
    true,
  )
  mod.forgetEditPlaces(editor)
  // 选 "hello" 剪切到图文场
  editor.view.dispatch(editor.state.tr.setSelection(renderer.TextSelection.create(editor.state.doc, 1, 6)))
  assert.equal(mod.cutToSpike(editor), true)
  assert.ok(mod.spikeSize() >= 1)
  assert.equal(editor.state.doc.child(0).textContent.trim(), 'world')
  // 文末插入图文场
  const end = editor.state.doc.content.size
  editor.view.dispatch(editor.state.tr.setSelection(renderer.TextSelection.create(editor.state.doc, end - 1)))
  assert.equal(mod.insertSpike(editor), true)
  assert.ok(editor.state.doc.textContent.includes('hello'))
  // Go Back：编辑两次后返回上一编辑位置
  mod.forgetEditPlaces(editor)
  editor.view.dispatch(editor.state.tr.insertText('X', 2))
  editor.view.dispatch(editor.state.tr.insertText('Y', 3))
  editor.commands.setTextSelection(2)
  const before = editor.state.selection.head
  assert.equal(mod.goBack(editor), true)
  assert.notEqual(editor.state.selection.head, before)
})

test('单元格跳转解析：parseCellMove 解析目标与扩展开关', () => {
  assert.deepEqual(mod.parseCellMove('row-start'), { to: 'row-start', extend: false })
  assert.deepEqual(mod.parseCellMove('column-end-extend'), { to: 'column-end', extend: true })
  assert.equal(mod.parseCellMove('bogus'), null)
  assert.deepEqual([...mod.CELL_TARGETS], ['row-start', 'row-end', 'column-start', 'column-end'])
})
