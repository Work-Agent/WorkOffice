// 编辑器级回归：拖放配对成 move（w:moveFrom / w:moveTo），接受/拒绝时两端联动。
// 这条“move 边界回归”以前只能手测，现在有了 jsdom + tiptap 的 harness。
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer } from './editor-harness.mjs'

installDom()
const renderer = await loadRenderer()
const { Editor, TextSelection, collectRevisions, acceptCurrentRevision, rejectCurrentRevision } =
  renderer

const content = {
  type: 'doc',
  content: [
    { type: 'docParagraph', content: [{ type: 'text', text: 'Alpha beta gamma' }] },
    { type: 'docParagraph', content: [{ type: 'text', text: 'Delta epsilon' }] },
  ],
}

let editor
before(() => {
  editor = new Editor({
    extensions: renderer.editorExtensions,
    content,
    element: document.createElement('div'),
  })
  editor.storage.trackChanges.enabled = true
  editor.storage.trackChanges.author = 'Tester'
  editor.storage.trackChanges.trackFormatting = true
  editor.storage.trackChanges.trackMoves = true
})

after(() => editor?.destroy())

const bodyText = () => editor.state.doc.textBetween(0, editor.state.doc.content.size, ' ')

/** 文本节点内部命中的绝对位置 */
const findText = (needle) => {
  let found = -1
  editor.state.doc.descendants((node, pos) => {
    if (found >= 0) return false
    if (!node.isText || !node.text) return true
    const i = node.text.indexOf(needle)
    if (i >= 0) {
      found = pos + i
      return false
    }
    return true
  })
  assert.ok(found >= 0, `找不到文本 ${needle}（当前：${bodyText()}）`)
  return found
}

/** 把文本从原位置拖到 anchor 之后，一个事务内完成（recorder 看成 drop → move） */
const dragText = (needle, afterNeedle) => {
  const from = findText(needle)
  const tr = editor.state.tr.delete(from, from + needle.length)
  const anchor = (() => {
    let found = -1
    tr.doc.descendants((node, pos) => {
      if (found >= 0) return false
      if (!node.isText || !node.text) return true
      const i = node.text.indexOf(afterNeedle)
      if (i >= 0) {
        found = pos + i + afterNeedle.length
        return false
      }
      return true
    })
    return found
  })()
  assert.ok(anchor >= 0, `找不到锚点 ${afterNeedle}`)
  tr.insertText(needle, anchor)
  tr.setMeta('uiEvent', 'drop')
  editor.view.dispatch(tr)
}

/** 按审阅窗格的路径逐条处理（每轮重取最后一条，位置不会失效） */
const resolveAll = (mode) => {
  for (let guard = 0; guard < 30; guard += 1) {
    const revs = collectRevisions(editor.state.doc)
    const rev = revs[revs.length - 1]
    if (!rev) return
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, rev.from, rev.to)),
    )
    if (mode === 'accept') acceptCurrentRevision(editor)
    else rejectCurrentRevision(editor)
  }
  assert.fail('修订没有收敛')
}

test('拖放同一段文本：记成一对 move，两端共享 moveId', () => {
  dragText('beta ', 'epsilon')
  const revs = collectRevisions(editor.state.doc)
  const moved = revs.filter((r) => r.kind === 'moveFrom' || r.kind === 'moveTo')
  assert.equal(
    moved.length,
    2,
    `应有 moveFrom + moveTo，实际 ${JSON.stringify(revs.map((r) => r.kind))}`,
  )
  assert.equal(moved[0].kind, 'moveFrom')
  assert.equal(moved[1].kind, 'moveTo')
  assert.ok(moved[0].moveId && moved[0].moveId === moved[1].moveId, 'moveId 两端应一致')
  assert.equal(moved[0].author, 'Tester')
})

test('拒绝 move：文本回到原处', () => {
  resolveAll('reject')
  assert.equal(collectRevisions(editor.state.doc).length, 0, '拒绝后不应残留修订')
  const body = bodyText().replace(/\s+/g, ' ').trim()
  assert.equal(body, 'Alpha beta gamma Delta epsilon', `两段都应恢复原样：${body}`)
})

test('接受 move：文本留在目标处，不残留修订', () => {
  dragText('gamma', 'epsilon')
  const revs = collectRevisions(editor.state.doc)
  assert.ok(
    revs.some((r) => r.kind === 'moveFrom') && revs.some((r) => r.kind === 'moveTo'),
    '应记录一对 move',
  )
  resolveAll('accept')
  assert.equal(collectRevisions(editor.state.doc).length, 0, '接受后不应残留修订')
  const body = bodyText().replace(/\s+/g, ' ').trim()
  assert.equal(body, 'Alpha beta Delta epsilongamma', `接受后应是目标状态：${body}`)
})

test('关掉 trackMoves：同样的拖放不再记成 move，只是删除 + 插入', () => {
  editor.storage.trackChanges.trackMoves = false
  dragText('Alpha ', 'beta')
  const kinds = collectRevisions(editor.state.doc).map((r) => r.kind)
  assert.ok(!kinds.includes('moveFrom') && !kinds.includes('moveTo'), `不应有 move：${kinds}`)
  assert.ok(kinds.includes('ins') && kinds.includes('del'), `应是 ins + del：${kinds}`)
  resolveAll('reject')
  editor.storage.trackChanges.trackMoves = true
  assert.ok(bodyText().replace(/\s+/g, ' ').includes('Alpha beta'), bodyText())
})
