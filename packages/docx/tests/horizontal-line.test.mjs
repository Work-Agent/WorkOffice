// 水平线插入：空段落原位插入，非空段落在下方新建段落；写入 VML 规则节点
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()
const renderer = await loadRenderer()
const entry = join(root, `tests/.horizontal-line-${process.pid}.ts`)
await writeFile(
  entry,
  ["export { insertHorizontalLine } from '../src/editor/editor/horizontal-line'", ''].join('\n'),
)
const mod = await bundleEntry(`tests/.horizontal-line-${process.pid}.ts`, 'horizontal-line')
await rm(entry, { force: true })

let editor
after(() => editor?.destroy())

const make = (content) => {
  editor?.destroy()
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content,
  })
  return editor
}

const findRules = () => {
  const rules = []
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'docInlineImage' && node.attrs.rule) rules.push(node)
  })
  return rules
}

test('水平线：空段落内插入规则节点（灰色 1.5pt VML）', () => {
  make({
    type: 'doc',
    content: [{ type: 'docParagraph', content: [] }],
  })
  editor.commands.setTextSelection(1)
  assert.equal(mod.insertHorizontalLine(editor), true)
  const rules = findRules()
  assert.equal(rules.length, 1)
  assert.deepEqual(rules[0].attrs.rule, { colorHex: 'A0A0A0', thicknessPx: 2 })
  assert.match(rules[0].attrs.xml, /o:hr="t"/)
  assert.equal(editor.state.doc.childCount, 1)
})

test('水平线：非空段落在下方新段落插入，不改原段文字', () => {
  make({
    type: 'doc',
    content: [{ type: 'docParagraph', content: [{ type: 'text', text: '正文' }] }],
  })
  editor.commands.setTextSelection(2)
  assert.equal(mod.insertHorizontalLine(editor), true)
  assert.equal(editor.state.doc.childCount, 2)
  assert.equal(editor.state.doc.child(0).textContent, '正文')
  assert.equal(findRules().length, 1)
  assert.equal(editor.state.doc.child(1).type.name, 'docParagraph')
})
