// 标签纸主页：创建标签表、NEXT 域链、更新标签、合并标签页
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()
const renderer = await loadRenderer()
const entry = join(root, `tests/.label-sheet-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export {",
    "  labelTableIndex, hasLabelSheet, updateLabels, createLabelSheet, joinLabelSheets,",
    "} from '../src/editor/mail-merge/label-sheet'",
    "export { AVERY_5160, layoutSection, unsupportedLabelBlocks } from '../src/editor/mail-merge/layout'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.label-sheet-${process.pid}.ts`, 'label-sheet')
await rm(entry, { force: true })

let editor
after(() => editor?.destroy())

const make = (text) => {
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: { type: 'doc', content: [{ type: 'docParagraph', content: [{ type: 'text', text }] }] },
  })
  return editor
}

test('创建标签页：段落内容进入表格，其余标签以 NEXT 域开头；布局节纸张', () => {
  make('Address')
  const layout = mod.AVERY_5160
  assert.equal(mod.createLabelSheet(editor, layout), true)
  const json = editor.getJSON()
  assert.equal(json.content[0].type, 'docTable')
  assert.equal(mod.hasLabelSheet(editor.state.doc), true)
  assert.equal(mod.labelTableIndex(json), 0)
  const table = json.content[0]
  const firstRowCells = table.content[0].content
  // 3 列标签 + 2 个槽列 = 5 个单元格
  assert.equal(firstRowCells.length, 5)
  assert.equal(firstRowCells[0].content[0].content[0].text, 'Address')
  assert.ok(JSON.stringify(firstRowCells[2]).includes('"instr":"NEXT"'))
  const sec = mod.layoutSection(layout, null)
  assert.equal(sec.pageWidth, layout.pageWidth)
  assert.equal(sec.pageHeight, layout.pageHeight)
  assert.equal(mod.unsupportedLabelBlocks(json), 1) // 末尾空段落之外只有标签表
})

test('更新标签：第一张标签改写后其余标签同步，且各自保留 NEXT 域', () => {
  make('First')
  mod.createLabelSheet(editor, mod.AVERY_5160)
  // 找到第一张标签内的文本节点并改成 "Changed"
  let pos = null
  editor.state.doc.descendants((node, p) => {
    if (pos === null && node.isText && node.text === 'First') pos = p
  })
  assert.notEqual(pos, null)
  editor.view.dispatch(editor.state.tr.insertText('Changed', pos, pos + 'First'.length))
  assert.equal(mod.updateLabels(editor), true)
  const json = editor.getJSON()
  const cells = json.content[0].content[0].content
  assert.equal(cells[0].content[0].content[0].text, 'Changed')
  assert.ok(JSON.stringify(cells[2]).includes('"instr":"NEXT"'))
  assert.ok(JSON.stringify(cells[2]).includes('Changed'))
})

test('合并标签页：多份合并结果按行拼接；非表格位置返回 null', () => {
  const a = { type: 'doc', content: [{ type: 'docTable', content: [{ type: 'docTableRow', content: [] }] }] }
  const b = { type: 'doc', content: [{ type: 'docTable', content: [{ type: 'docTableRow', content: [] }, { type: 'docTableRow', content: [] }] }] }
  const joined = mod.joinLabelSheets([a, b], 0)
  assert.equal(joined.content[0].content.length, 3)
  assert.equal(mod.joinLabelSheets([{ type: 'doc', content: [{ type: 'docParagraph' }] }], 0), null)
})
