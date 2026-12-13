// 拼音指南（Format › 东亚版式 › 拼音指南）
//
// 锁住三件事：
//   - 默认注音样式：基文 10.5pt 时读音 5.5pt、偏移 0（Word 的「基文 −1pt」抬升规则）；
//   - 对话框读到的目标：选中的旧式注音节点给出 base/rt/对齐；
//   - 应用/清除：给读音就写进 xml，读音为空就把注音摘掉。
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()

// 一个临时入口：把编辑器扩展和拼音指南模块打进同一个 bundle，
// 否则会出现第二份 prosemirror（NodeSelection 的 instanceof 判断会失效）。
const entry = join(root, `tests/.phonetic-entry-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export * from '../src/editor/editor/extensions'",
    "export * from '../src/editor/editor/phonetic-guide'",
    "export { Editor } from '@tiptap/core'",
    "export { NodeSelection } from '@tiptap/pm/state'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.phonetic-entry-${process.pid}.ts`, 'phonetic')
await rm(entry, { force: true })

const { Editor, NodeSelection, editorExtensions, rubyReadingOf, rubyReadingCss, rubyTargetOf, applyRuby } =
  mod

const rubyDoc = (base = '漢', rt = 'かん', xml = '') => ({
  type: 'doc',
  content: [
    {
      type: 'docParagraph',
      content: [{ type: 'docRuby', attrs: { base, rt, xml } }, { type: 'text', text: '字' }],
    },
  ],
})

const editorWith = (doc) => new Editor({ extensions: editorExtensions, content: doc })

test('默认注音样式：基文 10.5pt → 读音 5.5pt、偏移 0', () => {
  const reading = rubyReadingOf('')
  assert.equal(reading.font, '')
  assert.equal(reading.sizePt, 5.5)
  assert.equal(reading.offsetPt, 0)
})

test('没有自定义样式时不吐 CSS（页面用默认样式）', () => {
  assert.equal(rubyReadingCss(''), '')
})

test('对话框目标：选中旧注音时给出 base / rt', () => {
  const editor = editorWith(rubyDoc('漢', 'かん'))
  editor.commands.setNodeSelection(1)
  const target = rubyTargetOf(editor.state)
  assert.ok(target, '选中注音节点应当有目标')
  assert.equal(target.base, '漢')
  assert.equal(target.rt, 'かん')
  assert.equal(target.align, null)
  editor.destroy()
})

test('纯文本选区 → 目标是这段文字，读音为空', () => {
  const editor = editorWith({
    type: 'doc',
    content: [{ type: 'docParagraph', content: [{ type: 'text', text: '漢字' }] }],
  })
  editor.commands.setTextSelection({ from: 1, to: 3 })
  const target = rubyTargetOf(editor.state)
  assert.ok(target)
  assert.equal(target.base, '漢字')
  assert.equal(target.rt, '')
  editor.destroy()
})

test('应用读音：写进节点；读音为空时把注音摘掉', () => {
  const editor = editorWith(rubyDoc('漢', 'かん'))
  editor.commands.setNodeSelection(1)
  const target = rubyTargetOf(editor.state)
  assert.ok(target)
  assert.equal(applyRuby(editor, target, { rt: 'かんじ' }, 'ja-JP'), true)

  const nodes = []
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'docRuby') nodes.push(node)
  })
  assert.equal(nodes.length, 1)
  assert.equal(nodes[0].attrs.rt, 'かんじ')
  assert.match(String(nodes[0].attrs.xml), /w:ruby/)

  // 再把它摘掉
  editor.commands.setNodeSelection(1)
  const again = rubyTargetOf(editor.state)
  assert.ok(again)
  assert.equal(applyRuby(editor, again, { rt: '' }, 'ja-JP'), true)
  // 摘掉注音后回到普通文字（基文留在原处）
  const left = []
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'docRuby') left.push(node)
  })
  assert.equal(left.length, 0)
  assert.equal(editor.state.doc.textContent, '漢字')
  editor.destroy()
})
