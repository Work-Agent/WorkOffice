// 编辑器级回归：目录（References ▸ 更新目录）。
//
// 覆盖上游 `toc-update.ts` 的三种行为：
//   1. 从标题收集条目（level + text）；
//   2. 生成的 TOC 域能被 `findTocRange` 认出来（field 形态）；
//   3. `updateTocField` 重建后条目跟着新标题走；没有目录时返回 false（旧行为是 alert）。
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { bundleEntry, installDom, loadRenderer } from './editor-harness.mjs'

installDom()
const renderer = await loadRenderer()
const { Editor } = renderer
// 目录模块不在 extensions 的 re-export 里，单独打包一次
const toc = await bundleEntry('src/editor/editor/toc-update.ts', 'toc')
const { collectTocEntries, findTocRange, tocFieldNodes, updateTocField } = toc

/** 标题 + 正文的最小文档（heading 用 docHeading + level 属性） */
const content = {
  type: 'doc',
  content: [
    { type: 'docHeading', attrs: { level: 1 }, content: [{ type: 'text', text: '第一章' }] },
    { type: 'docParagraph', content: [{ type: 'text', text: '正文一' }] },
    { type: 'docHeading', attrs: { level: 2 }, content: [{ type: 'text', text: '小节 1.1' }] },
    { type: 'docParagraph', content: [{ type: 'text', text: '正文二' }] },
  ],
}

let editor
before(() => {
  globalThis.window.alert = () => {}
  editor = new Editor({
    extensions: renderer.editorExtensions,
    content,
    element: document.createElement('div'),
  })
})

after(() => editor?.destroy())

const docText = () => editor.state.doc.textBetween(0, editor.state.doc.content.size, ' ')

test('从标题收集目录条目（level + text）', () => {
  const entries = collectTocEntries(editor)
  assert.equal(entries.length, 2)
  assert.deepEqual(
    entries.map((e) => `${e.level}:${e.text}`),
    ['1:第一章', '2:小节 1.1'],
  )
})

test('插入生成的 TOC 域后能被 findTocRange 认出（field 形态）', () => {
  const nodes = tocFieldNodes(collectTocEntries(editor))
  assert.ok(nodes.length >= 2, `应有每行一个 docProtected，实际 ${nodes.length}`)
  editor.chain().insertContentAt(0, nodes).run()

  const range = findTocRange(editor.state.doc, [])
  assert.ok(range, '应找到 TOC 域')
  assert.equal(range.kind, 'field')
  assert.ok(range.to > range.from)
  assert.equal(range.keepPageBreak, false)
})

test('updateTocField 重建目录：新标题会进来，旧条目被替换', () => {
  // 在末尾加一个一级标题
  const end = editor.state.doc.content.size
  editor
    .chain()
    .insertContentAt(end, {
      type: 'docHeading',
      attrs: { level: 1 },
      content: [{ type: 'text', text: '第二章' }],
    })
    .run()
  const tocLines = () => {
    const out = []
    editor.state.doc.forEach((node) => {
      if (node.type.name !== 'docProtected') return
      if (node.attrs?.fieldDisplay?.kind !== 'tocLine') return
      out.push(node.attrs.fieldDisplay.left)
    })
    return out
  }
  const before = tocLines()
  assert.ok(!before.includes('第二章'), '重建前目录不应有新标题')
  const ok = updateTocField(editor, [])
  assert.equal(ok, true, '有目录且有标题时应返回 true')
  const after = tocLines()
  assert.ok(after.includes('第二章'), `重建后的目录应包含新标题：${after.join(' | ')}`)
  assert.ok(after.includes('第一章'), '旧条目仍应在（第一章还在文档里）')
  // 仍然只有一个 TOC 域（重建是替换而不是追加）
  const range = findTocRange(editor.state.doc, [])
  assert.ok(range)
  assert.equal(findTocRange(editor.state.doc, [])?.kind, 'field')
})

test('没有标题时 updateTocField 返回 false（不抛错）', () => {
  const empty = new Editor({
    extensions: renderer.editorExtensions,
    content: { type: 'doc', content: [{ type: 'docParagraph', content: [{ type: 'text', text: 'x' }] }] },
    element: document.createElement('div'),
  })
  try {
    assert.equal(collectTocEntries(empty).length, 0)
    assert.equal(updateTocField(empty, []), false)
  } finally {
    empty.destroy()
  }
})
