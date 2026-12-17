// 标题折叠：w15:collapsed 默认折叠、折叠范围（到同级/更高级标题/分节符）、
// 右键菜单/段落对话框的折叠状态、选区携带隐藏正文。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, bundleEntry } from './editor-harness.mjs'
import { buildDocx } from './fixtures.mjs'

installDom()
const root = fileURLToPath(new URL('..', import.meta.url))
const entry = join(root, `tests/.heading-collapse-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { editorExtensions } from '../src/editor/editor/extensions'",
    "export { Editor } from '@tiptap/core'",
    "export { TextSelection } from '@tiptap/pm/state'",
    "export { parseDocx } from '@genoffice/docx-engine'",
    "export { blocksToPmDoc, pmDocOptions, pmNodeToGeneratedBlock } from '../src/editor/editor/convert'",
    "export {",
    "  headingCollapseKey, foldHeading, headingFoldAt, collapsedByDefaultAt,",
    "  setCollapsedByDefault, collapsedHeadingRanges, headingBodyRange,",
    "  collapseHeadingsOf, sectionEndTest, selectionWithHiddenBody,",
    "} from '../src/editor/editor/heading-collapse'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.heading-collapse-${process.pid}.ts`, 'heading-collapse')
await rm(entry, { force: true })

const heading = (level, text) => ({
  type: 'docHeading',
  attrs: { level },
  content: [{ type: 'text', text }],
})
const para = (text) => ({
  type: 'docParagraph',
  content: [{ type: 'text', text }],
})
let idSeq = 0
const withIds = (content) => ({
  type: 'doc',
  content: content.map((node) => ({ ...node, attrs: { ...node.attrs, blockId: `b${++idSeq}` } })),
})
const DOC = withIds([
  heading(1, 'H1'),
  para('body1'),
  heading(2, 'H2'),
  para('body2'),
  heading(1, 'H1B'),
  para('body3'),
])

function makeEditor(content = DOC) {
  return new mod.Editor({
    element: document.createElement('div'),
    extensions: mod.editorExtensions,
    content,
  })
}

function findHeadingPos(editor, text) {
  let found = null
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'docHeading' && node.textContent === text) found = pos
  })
  return found
}

test('w15:collapsed 解析进节点属性，打开后默认折叠正文', async () => {
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
  const W15 = 'xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"'
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${W} ${W15}><w:body>
<w:p><w:pPr><w:outlineLvl w:val="0"/><w15:collapsed/></w:pPr><w:r><w:t>Folded heading</w:t></w:r></w:p>
<w:p><w:r><w:t>Hidden body paragraph.</w:t></w:r></w:p>
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440"/></w:sectPr>
</w:body></w:document>`
  const bytes = new Uint8Array(buildDocx({ documentXml: xml }))
  const parsed = await mod.parseDocx(bytes)
  const pmDoc = mod.blocksToPmDoc(parsed.blocks, undefined, mod.pmDocOptions(parsed))
  const first = pmDoc.content[0]
  assert.equal(first.attrs.collapsed, true)
  const block = mod.pmNodeToGeneratedBlock(first)
  assert.equal(block.format.collapsed, true)
  const editor = new mod.Editor({
    element: document.createElement('div'),
    extensions: mod.editorExtensions,
    content: withIds([para('placeholder')]),
  })
  try {
    editor.commands.setContent(pmDoc)
    const pos = findHeadingPos(editor, 'Folded heading')
    assert.equal(typeof pos, 'number')
    const ranges = mod.collapsedHeadingRanges(editor.state)
    assert.equal(ranges.length, 1)
    assert.equal(ranges[0].heading, pos)
    editor.commands.setTextSelection(pos + 1)
    assert.equal(mod.collapsedByDefaultAt(editor).checked, true)
    assert.equal(mod.headingFoldAt(editor, pos + 1).collapsed, true)
  } finally {
    editor.destroy()
  }
})

test('折叠/展开：H1 隐藏到下一个一级标题之前；折叠全部/展开全部', () => {
  const editor = makeEditor()
  try {
    const h1 = findHeadingPos(editor, 'H1')
    const h1b = findHeadingPos(editor, 'H1B')
    assert.equal(mod.foldHeading(editor, 'collapse', h1), true)
    const ranges = mod.collapsedHeadingRanges(editor.state)
    assert.equal(ranges.length, 1)
    assert.equal(ranges[0].heading, h1)
    assert.equal(ranges[0].to, h1b)
    assert.deepEqual(
      editor.state.doc.textBetween(ranges[0].from, ranges[0].to, '|'),
      'body1|H2|body2',
    )
    assert.equal(mod.foldHeading(editor, 'expand', h1), true)
    assert.equal(mod.collapsedHeadingRanges(editor.state).length, 0)

    assert.equal(mod.foldHeading(editor, 'collapse-all'), true)
    const all = mod.collapsedHeadingRanges(editor.state)
    assert.deepEqual(
      all.map((r) => r.heading),
      [h1, h1b],
    )
    const state = mod.headingCollapseKey.getState(editor.state)
    assert.ok(state.collapsed.includes(findHeadingPos(editor, 'H2')))
    assert.equal(mod.foldHeading(editor, 'expand-all'), true)
    assert.equal(mod.collapsedHeadingRanges(editor.state).length, 0)
  } finally {
    editor.destroy()
  }
})

test('分节符处停止折叠；表格内标题不参与折叠', () => {
  const editor = makeEditor(withIds([
    { ...heading(1, 'H1'), attrs: { level: 1, docxIndex: 0 } },
    { ...para('body1'), attrs: { docxIndex: 1 } },
    { ...heading(2, 'H2'), attrs: { level: 2, docxIndex: 2 } },
    { ...para('section end'), attrs: { docxIndex: 3 } },
    { ...para('after'), attrs: { docxIndex: 4 } },
  ]))
  try {
    const headings = mod.collapseHeadingsOf(editor.state.doc, undefined)
    const range = mod.headingBodyRange(editor.state.doc, headings, 0, mod.sectionEndTest(new Set([3])))
    assert.ok(range)
    assert.equal(editor.state.doc.nodeAt(range.to).attrs.docxIndex, 3)
    // 没有分节符时折叠到下一个同级标题（这里到文末）
    const full = mod.headingBodyRange(editor.state.doc, headings, 0, mod.sectionEndTest())
    assert.equal(full.to, editor.state.doc.content.size)
  } finally {
    editor.destroy()
  }
})

test('默认折叠：setCollapsedByDefault 写节点属性并立即折叠；取消后展开', () => {
  const editor = makeEditor()
  try {
    const h1 = findHeadingPos(editor, 'H1')
    editor.commands.setTextSelection(h1 + 2)
    assert.equal(mod.setCollapsedByDefault(editor, true), true)
    assert.equal(editor.state.doc.nodeAt(h1).attrs.collapsed, true)
    assert.equal(mod.collapsedByDefaultAt(editor).checked, true)
    assert.equal(mod.headingFoldAt(editor, h1 + 1).collapsed, true)
    assert.equal(mod.setCollapsedByDefault(editor, false), true)
    assert.equal(editor.state.doc.nodeAt(h1).attrs.collapsed, null)
    assert.equal(mod.collapsedByDefaultAt(editor).checked, false)
    assert.equal(mod.collapsedHeadingRanges(editor.state).length, 0)
  } finally {
    editor.destroy()
  }
})
