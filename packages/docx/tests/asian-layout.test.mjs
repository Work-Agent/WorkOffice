// 中文版式：合并字符（双行合一，可选括号）与纵横混排（w:eastAsianLayout）
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()
const renderer = await loadRenderer()

const entry = join(root, `tests/.ea-layout-entry-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export * from '../src/editor/editor/asian-layout'",
    "export * from '../src/editor/editor/convert'",
    '',
  ].join('\n'),
)
const al = await bundleEntry(`tests/.ea-layout-entry-${process.pid}.ts`, 'ea-layout')
await rm(entry, { force: true })

let editor
after(() => editor?.destroy())
const make = (text, from = 1, to = 1 + text.length) => {
  editor?.destroy()
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: { type: 'doc', content: [{ type: 'docParagraph', content: text ? [{ type: 'text', text }] : [] }] },
  })
  editor.view.dispatch(editor.state.tr.setSelection(renderer.TextSelection.create(editor.state.doc, from, to)))
  return editor
}

test('横竖混排换算：两行宽度取字符数一半向上取整；合并字符样式为半字号 + 定宽', () => {
  assert.equal(al.twoLinesWidthEm('一二三四'), 2)
  assert.equal(al.twoLinesWidthEm('一二三'), 2)
  assert.equal(al.twoLinesWidthEm(''), 1)
  const styles = al.eaLayoutDecls({ combine: true, w: 2 }, 24).join(';')
  assert.match(styles, /display:inline-block/)
  assert.match(styles, /font-size:6pt/)
  assert.match(styles, /width:2em/)
  assert.deepEqual(al.eaLayoutDecls({ vert: true }, 24), [])
  assert.equal(al.parseEaLayoutAttr('{bad'), null)
  assert.equal(al.parseEaLayoutAttr(''), null)
})

test('设置合并字符：选区拿到 combine + 括号 + id + 宽度；纵横混排二者互斥', () => {
  make('双行合一')
  assert.equal(al.setEaLayout(editor, { kind: 'combine', brackets: 'round' }), true)
  const combine = al.eaLayoutOf(editor)
  assert.equal(combine.combine, true)
  assert.equal(combine.brackets, 'round')
  assert.equal(combine.w, 2)
  assert.ok(combine.id > 0)

  assert.equal(al.setEaLayout(editor, { kind: 'vert', fit: true }), true)
  const vert = al.eaLayoutOf(editor)
  assert.equal(vert.vert, true)
  assert.equal(vert.vertCompress, true)
  assert.equal(vert.combine, undefined)

  assert.equal(al.setEaLayout(editor, null), true)
  const none = al.eaLayoutOf(editor)
  assert.equal(none?.combine, undefined)
  assert.equal(none?.vert, undefined)
})

test('没有选区时不改版式（返回 false）', () => {
  make('文字', 1, 1)
  assert.equal(al.setEaLayout(editor, { kind: 'combine', brackets: null }), false)
})

test('读写往返：Run.eaLayout → mark（含宽度 w）→ SavePlan 回到 Run.eaLayout（去掉 w）', () => {
  const blocks = [
    {
      id: 'b1',
      type: 'paragraph',
      docxIndex: 0,
      originalXml: null,
      runs: [
        { text: '双行合一', eaLayout: { combine: true, brackets: 'square', id: 9 } },
        { text: '纵横', eaLayout: { vert: true, vertCompress: true, id: 10 } },
      ],
    },
  ]
  const doc = al.blocksToPmDoc(blocks, [])
  const marks = doc.content[0].content.filter((n) => n.marks?.some((m) => m.type === 'docTextStyle')).map((n) => JSON.parse(n.marks.find((m) => m.type === 'docTextStyle').attrs.eaLayout))
  assert.deepEqual(marks[0], { combine: true, brackets: 'square', id: 9, w: 2 })
  assert.deepEqual(marks[1], { vert: true, vertCompress: true, id: 10 })
  const plan = al.pmDocToSavePlan(doc, blocks)
  const runs = plan.saveBlocks[0].block.runs
  assert.deepEqual(runs[0].eaLayout, { combine: true, brackets: 'square', id: 9 })
  assert.deepEqual(runs[1].eaLayout, { vert: true, vertCompress: true, id: 10 })
})
