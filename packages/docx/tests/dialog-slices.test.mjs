// 调整宽度 / 标记目录项 / 日期和时间（三个上游对话框背后的逻辑）
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()
const renderer = await loadRenderer()

const entry = join(root, `tests/.dialog-slices-entry-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { fitTextOf, setFitText } from '../src/editor/editor/asian-layout'",
    "export { markTocEntry, tocEntryInstruction } from '../src/editor/editor/index-entry'",
    "export { dateTimePicturesFor, formatDatePicture, toFullWidth } from '../src/editor/editor/date-picture'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.dialog-slices-entry-${process.pid}.ts`, 'dialog-slices')
await rm(entry, { force: true })
const { fitTextOf, setFitText, markTocEntry, tocEntryInstruction, dateTimePicturesFor, formatDatePicture, toFullWidth } = mod

let editor
after(() => editor?.destroy())
const make = () => {
  editor?.destroy()
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [
        { type: 'docParagraph', content: [{ type: 'text', text: '调整宽度文本' }] },
      ],
    },
  })
  return editor
}
const selectAll = () => {
  const { TextSelection } = renderer
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1, 1 + '调整宽度文本'.length)),
  )
}
const textMarks = () => {
  const marks = []
  editor.state.doc.descendants((node) => {
    if (node.isText) marks.push(...node.marks)
  })
  return marks
}

test('调整宽度：setFitText 写 docTextStyle.fitText，0 取消', () => {
  make()
  selectAll()
  assert.equal(setFitText(editor, 2400), true)
  const mark = textMarks().find((m) => m.type.name === 'docTextStyle')
  assert.ok(mark)
  assert.equal(mark.attrs.fitText, 2400)
  assert.equal(fitTextOf(editor), 2400)
  setFitText(editor, 0)
  assert.equal(fitTextOf(editor), 0)
})

test('标记目录项：markTocEntry 插入带 TC 指令的 docXeMark 节点', () => {
  make()
  markTocEntry(editor, 2, { text: '条目文字', id: 'B', level: 2 })
  let tc = null
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'docXeMark') tc = node.attrs.tc
  })
  assert.equal(tc, '"条目文字" \\f B \\l 2')
  assert.equal(tocEntryInstruction({ text: '条目', id: 'C', level: 1 }), '"条目" \\l 1')
})

test('日期和时间：格式列表 / 按语言格式化 / 全角', () => {
  const pictures = dateTimePicturesFor('en-US')
  assert.ok(pictures.length > 0)
  const date = new Date('2026-03-05T12:00:00Z')
  const text = formatDatePicture(date, pictures[0], 'en-US')
  assert.ok(text.length > 0)
  assert.ok(toFullWidth('2026-3-5').length > 0)
  assert.notEqual(toFullWidth('2026-3-5'), '2026-3-5')
})
