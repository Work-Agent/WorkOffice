// 编辑器级回归：空行（软回车）行盒 `text-layout/blank-row-breaks.ts`。
//
// 用例来自上游 `apps/docs/tests/blank-row-breaks.test.ts`（vitest → node:test）。
// 这条规则决定“一个只有软回车的行要不要带自己的字号/字体，还是继承段落”：
//   - 软回车自己带 sizeHalfPoints → sized（自己撑行）
//   - 软回车只带 font / 什么都不带 → inherited（用段落继承的字面）
//   - 分页/分栏符结束它那一行，后面的软回车开新空行
// 顺带验证移植后的模块在 fork 的 schema 上真的命中（节点名 hardBreak、标记 docTextStyle）。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()
const renderer = await loadRenderer()
const { blankRowBreaks } = await bundleEntry(
  'src/editor/text-layout/blank-row-breaks.ts',
  'blank-row',
)
const { Editor } = renderer

const face = {
  type: 'docTextStyle',
  attrs: { font: 'Cambria', fontAscii: 'Cambria', sizeHalfPoints: 24 },
}
const text = (t) => ({ type: 'text', text: t, marks: [face] })
const br = { type: 'hardBreak' }
const sizedBr = (attrs) => ({ ...br, marks: [{ type: 'docTextStyle', attrs }] })

let editor
const make = (paragraphContent, attrs) => {
  editor?.destroy()
  editor = new Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [
        { type: 'docParagraph', ...(attrs ? { attrs } : {}), content: paragraphContent },
      ],
    },
  })
  return editor.state.doc.firstChild
}

after(() => editor?.destroy())

test('按软回车自身的字号/字体分类空行', () => {
  const para = make([
    sizedBr({ sizeHalfPoints: 22 }),
    text('abc'),
    br,
    br,
    br,
    text('def'),
    sizedBr({ font: 'Arial' }),
    sizedBr({ font: 'Arial' }),
  ])
  // 偏移：带字号的 break 在 0；'abc' 1..4、break 4、5、6；'def' 7..10；Arial breaks 10、11
  assert.deepEqual(blankRowBreaks(para), { sized: [0], inherited: [5, 6], leadingEnd: 1 })
})

test('段落不以软回车开头时 leadingEnd 为 0（只有前导软回车才算）', () => {
  const para = make([text('abc'), br, br, { type: 'text', text: 'def' }])
  assert.deepEqual(blankRowBreaks(para), { sized: [], inherited: [4], leadingEnd: 0 })
})

test('分页/分栏符结束它那一行：后面的软回车开新空行', () => {
  const para = make([
    text('abc'),
    { ...br, attrs: { pageBreak: true } },
    br,
    { type: 'text', text: 'def' },
    { ...br, attrs: { colBreak: true } },
    sizedBr({ sizeHalfPoints: 22 }),
  ])
  // 偏移：'abc' 0..3、分页符 3、软回车 4；'def' 5..8、分栏符 8、带字号的软回车 9
  assert.deepEqual(blankRowBreaks(para), { sized: [9], inherited: [4], leadingEnd: 0 })
})

test('前导分页符之后的那一行不再是前导软回车', () => {
  const para = make([
    { ...br, attrs: { pageBreak: true } },
    br,
    text('abc'),
  ])
  assert.deepEqual(blankRowBreaks(para), { sized: [], inherited: [1], leadingEnd: 0 })
})
