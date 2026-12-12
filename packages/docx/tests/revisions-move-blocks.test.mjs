// 编辑器级回归：跨块 / 跨表格单元格的 move 边界。
//
// 补齐“跨段落/表格的 move 边界回归”：
//   1. 段落 → 表格单元格：记成一对 move；
//   2. 接受后文字只在单元格里（段落里不残留）；
//   3. 单元格 → 段落：反向也能配对，拒绝后回到单元格。
//
// 表格由 `convert.tableModelToPmNode` 构造（与真实解析同一条路径）：
//   docTable > docTableRow > docTableCell > docParagraph > text
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()
const renderer = await loadRenderer()
const convert = await bundleEntry('src/editor/editor/convert.ts', 'convert')
const { Editor, TextSelection, collectRevisions, acceptCurrentRevision, rejectCurrentRevision } =
  renderer

const tableNode = convert.tableModelToPmNode({
  rows: [[{ paras: ['表格左'] }, { paras: ['表格右'] }]],
  colWidthsTwips: [3000, 3000],
  colWidthsPct: [50, 50],
  autoLayout: true,
})

const content = {
  type: 'doc',
  content: [
    { type: 'docParagraph', content: [{ type: 'text', text: '段落文字 alpha' }] },
    tableNode,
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
  assert.ok(found >= 0, `找不到 ${needle}（当前：${editor.state.doc.textContent}）`)
  return found
}

const resolveAll = (mode) => {
  for (let guard = 0; guard < 40; guard += 1) {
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

/** 段落文本 + 每个单元格的文本 */
const snapshot = () => {
  const paragraphs = []
  const cells = []
  editor.state.doc.forEach((node) => {
    if (node.type.name === 'docParagraph') paragraphs.push(node.textContent)
    if (node.type.name !== 'docTable') return
    node.descendants((child) => {
      if (child.type.name === 'docTableCell') {
        cells.push(child.textContent)
        return false
      }
      return true
    })
  })
  return { paragraphs, cells, text: editor.state.doc.textContent }
}

/** 把 needle 拖到 afterNeedle 之后（一个事务，recorder 看成 drop → move） */
const dragAfter = (needle, afterNeedle) => {
  const from = findText(needle)
  const tr = editor.state.tr.delete(from, from + needle.length)
  let anchor = -1
  tr.doc.descendants((node, pos) => {
    if (anchor >= 0) return false
    if (!node.isText || !node.text) return true
    const i = node.text.indexOf(afterNeedle)
    if (i >= 0) {
      anchor = pos + i + afterNeedle.length
      return false
    }
    return true
  })
  assert.ok(anchor >= 0, `找不到锚点 ${afterNeedle}`)
  tr.insertText(needle, anchor)
  tr.setMeta('uiEvent', 'drop')
  editor.view.dispatch(tr)
}

test('段落 → 表格单元格：记成一对 move', () => {
  const before = snapshot()
  assert.ok(before.paragraphs[0].includes('alpha'), '前置条件：段落里有 alpha')
  dragAfter('alpha', '表格左')
  const kinds = collectRevisions(editor.state.doc).map((r) => r.kind)
  assert.ok(kinds.includes('moveFrom'), `应有 moveFrom：${kinds}`)
  assert.ok(kinds.includes('moveTo'), `应有 moveTo：${kinds}`)
})

test('接受跨块 move：只在单元格里留一份', () => {
  resolveAll('accept')
  const after = snapshot()
  assert.equal(collectRevisions(editor.state.doc).length, 0)
  assert.ok(!after.paragraphs[0].includes('alpha'), `段落里不应再有 alpha：${after.paragraphs}`)
  assert.ok(after.cells.includes('表格左alpha'), `单元格里应有 alpha：${after.cells.join(' | ')}`)
})

test('单元格 → 段落：反向 move 也能配对，拒绝后回到单元格', () => {
  dragAfter('表格右', 'alpha')
  const kinds = collectRevisions(editor.state.doc).map((r) => r.kind)
  assert.ok(kinds.includes('moveFrom') && kinds.includes('moveTo'), `应成对：${kinds}`)

  resolveAll('reject')
  const after = snapshot()
  assert.equal(collectRevisions(editor.state.doc).length, 0)
  assert.ok(after.cells.includes('表格右'), `拒绝后单元格应恢复：${after.cells.join(' | ')}`)
  assert.ok(!after.paragraphs[0].includes('表格右'), `段落里不应残留：${after.paragraphs}`)
  assert.deepEqual(after.cells, ['表格左alpha', '表格右'], `单元格应恢复原样：${after.cells.join(' | ')}`)
})
