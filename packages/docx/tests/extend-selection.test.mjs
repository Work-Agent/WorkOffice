// 扩展选择模式（F8 / Shift+F8）：词→句→段→文档，键盘扩展与 Esc 退出
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()
const renderer = await loadRenderer()
const entry = join(root, `tests/.extend-selection-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export {",
    "  extendModeOn, leaveExtendMode, growSelection, shrinkSelection, unitRange, extendModeKey,",
    "} from '../src/editor/editor/extend-selection'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.extend-selection-${process.pid}.ts`, 'extend-selection')
await rm(entry, { force: true })

let editor
after(() => editor?.destroy())

const text = 'alpha beta. Gamma delta'
const make = () => {
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [
        { type: 'docParagraph', content: [{ type: 'text', text }] },
        { type: 'docParagraph', content: [{ type: 'text', text: 'second' }] },
      ],
    },
  })
  editor.commands.setTextSelection(3)
  return editor
}
const selected = () => editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to)

test('unitRange：词/句/段落/文档范围', () => {
  make()
  const doc = editor.state.doc
  // pos 3 在 "alpha" 中间
  assert.deepEqual(mod.unitRange(doc, 3, 1), [1, 6])
  assert.deepEqual(mod.unitRange(doc, 3, 2), [1, 13])
  assert.deepEqual(mod.unitRange(doc, 3, 3), [1, 24])
  const whole = mod.unitRange(doc, 3, 4)
  assert.ok(doc.textBetween(whole[0], whole[1], '\n').includes('second'))
})

test('grow/shrink：F8 进入模式并逐级扩展，Shift+F8 回退', () => {
  make()
  assert.equal(mod.extendModeOn(), false)
  mod.growSelection(editor)
  assert.equal(mod.extendModeOn(editor), true)
  assert.equal(selected(), '')
  mod.growSelection(editor)
  assert.equal(selected(), 'alpha')
  mod.growSelection(editor)
  assert.equal(selected(), 'alpha beta. ')
  mod.growSelection(editor)
  assert.equal(selected(), text)
  mod.growSelection(editor)
  assert.ok(selected().includes('second'))
  mod.shrinkSelection(editor)
  assert.equal(selected(), text)
  mod.shrinkSelection(editor)
  assert.equal(selected(), 'alpha beta. ')
  mod.leaveExtendMode()
  assert.equal(mod.extendModeOn(), false)
})

test('键盘：Esc 退出；字符扩展到下一个出现位置', () => {
  make()
  mod.growSelection(editor)
  // F8 第二次进入词选区
  mod.growSelection(editor)
  assert.equal(selected(), 'alpha')
  const ev = new KeyboardEvent('keydown', { key: 'b' })
  Object.defineProperty(ev, 'target', { value: editor.view.dom })
  assert.equal(mod.extendModeKey(ev, null, () => {}), true)
  assert.equal(selected(), 'alpha b')
  const esc = new KeyboardEvent('keydown', { key: 'Escape' })
  Object.defineProperty(esc, 'target', { value: editor.view.dom })
  assert.equal(mod.extendModeKey(esc, null, () => {}), true)
  assert.equal(mod.extendModeOn(), false)
})
