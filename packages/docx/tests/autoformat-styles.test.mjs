// 键入时自动套用格式：日期行套用 Date 样式、手工标题格式定义/套用标题样式
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()
const renderer = await loadRenderer()
const entry = join(root, `tests/.autoformat-styles-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { isDateLine, dateStyleOnEnter, manualFormatOf, definedStyleOnEnter } from '../src/editor/editor/autoformat-styles'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.autoformat-styles-${process.pid}.ts`, 'autoformat-styles')
await rm(entry, { force: true })

let editor
after(() => editor?.destroy())

const make = (content, at) => {
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content,
  })
  editor.commands.setTextSelection(at)
  return editor
}

test('isDateLine：识别中日韩/英文/数字日期格式', () => {
  for (const s of ['2026-12-15', '2026/1/2', '12/15/2026', 'December 15, 2026', '2026年12月15日'])
    assert.equal(mod.isDateLine(s), true, s)
  assert.equal(mod.isDateLine('hello'), false)
  assert.equal(mod.isDateLine(''), false)
})

test('dateStyleOnEnter：日期行设置 Date 样式并定义该样式、下方生成正文段落', () => {
  make({ type: 'doc', content: [{ type: 'docParagraph', content: [{ type: 'text', text: '2026-12-15' }] }] }, 11)
  const defined = []
  const ok = mod.dateStyleOnEnter(editor, new Map(), (up) => defined.push(up))
  assert.equal(ok, true)
  assert.equal(defined.length, 1)
  assert.equal(defined[0].styleId, 'Date')
  assert.equal(editor.state.doc.child(0).attrs.styleId, 'Date')
  assert.equal(editor.state.doc.childCount, 2)
  assert.equal(editor.state.doc.child(1).textContent, '')
})

test('manualFormatOf / definedStyleOnEnter：整行加粗短句变成标题并定义标题样式', () => {
  make(
    {
      type: 'doc',
      content: [
        {
          type: 'docParagraph',
          content: [{ type: 'text', text: 'Big Heading', marks: [{ type: 'bold' }] }],
        },
      ],
    },
    12,
  )
  const para = editor.state.doc.child(0)
  const format = mod.manualFormatOf(para)
  assert.equal(format.bold, true)
  const defined = []
  const ok = mod.definedStyleOnEnter(editor, new Map(), undefined, (up) => defined.push(up))
  assert.equal(ok, true)
  assert.ok(defined.length === 1)
  assert.match(defined[0].styleId, /Heading/i)
  const heading = editor.state.doc.child(0)
  assert.equal(heading.type.name, 'docHeading')
  assert.equal(heading.attrs.level, 1)
  assert.equal(heading.textContent, 'Big Heading')
})
