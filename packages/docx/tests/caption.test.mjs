// 完整题注：标签库（内置 + 自定义 + 文档已有）、编号格式 / 章节号 / 排除标签、
// 以及「自动插入题注」（表格 / 公式插入后按规则补一条题注）。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()
const renderer = await loadRenderer()
const caption = await bundleEntry('src/editor/caption.ts', 'caption')

let editor
after(() => editor?.destroy())

const make = (content) => {
  editor?.destroy()
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: { type: 'doc', content },
  })
  return editor
}

const paragraph = (text) => ({ type: 'docParagraph', content: [{ type: 'text', text }] })

const captionNode = (xml, left) => ({
  type: 'docProtected',
  attrs: {
    docxIndex: null,
    blockType: 'passthrough',
    label: '题注',
    genXml: xml,
    fieldDisplay: { kind: 'text', left },
  },
})

test('标签库：内置 3 个 + 自定义 + 文档已有，保序去重；新建/删除自定义标签', () => {
  globalThis.localStorage.removeItem('docx.captionLabels')
  const builtin = caption.builtInCaptionLabels()
  assert.equal(builtin.length, 3)
  assert.deepEqual(caption.allCaptionLabels([]), builtin)
  assert.deepEqual(caption.addCaptionLabel('  图表  '), ['图表'])
  assert.deepEqual(caption.addCaptionLabel('图表'), ['图表'], '同名不重复加')
  assert.deepEqual(caption.addCaptionLabel(builtin[0]), ['图表'], '内置标签不重复加')
  const all = caption.allCaptionLabels(['照片', '图表', builtin[0]])
  assert.equal(all[0], builtin[0])
  assert.ok(all.includes('图表'))
  assert.ok(all.includes('照片'))
  assert.equal(all.filter((l) => l === '图表').length, 1)
  assert.deepEqual(caption.deleteCaptionLabel('图表'), [])
  assert.deepEqual(caption.allCaptionLabels([]), builtin)
})

test('编号：nextCaptionNumber 数该标签已有题注的条数 + 1', () => {
  const xml = caption.captionInsertSpec(
    { label: caption.builtInCaptionLabels()[0], text: '', format: 'ARABIC', excludeLabel: false, chapter: null },
    1,
  ).xml
  const label = caption.builtInCaptionLabels()[0]
  make([captionNode(xml, `${label} 1`), captionNode(xml, `${label} 1`), paragraph('正文')])
  assert.equal(caption.nextCaptionNumber(editor, [], label), 3)
  assert.equal(caption.nextCaptionNumber(editor, [], '别的标签'), 1)
})

test('插入规格：编号格式、排除标签、章节号都写进 SEQ / STYLEREF 域', () => {
  const spec = { label: '图', text: '示意', format: 'ROMAN', excludeLabel: false, chapter: null }
  const out = caption.captionInsertSpec(spec, 2)
  assert.match(out.xml, /SEQ 图 \\\* ROMAN/)
  assert.equal(out.display, '图 II 示意')
  assert.match(out.xml, /<w:t xml:space="preserve">图 <\/w:t>/)

  const excluded = caption.captionInsertSpec({ ...spec, excludeLabel: true }, 2)
  assert.doesNotMatch(excluded.xml, /<w:t xml:space="preserve">图 <\/w:t>/)
  assert.equal(excluded.display, 'II 示意')

  const chaptered = caption.captionInsertSpec(
    { ...spec, format: 'ARABIC', chapter: { style: 1, sep: 'period' }, chapter: { style: 1, sep: 'period' } },
    3,
  )
  assert.match(chaptered.xml, /STYLEREF 1 \\s/)
  assert.match(chaptered.xml, /SEQ 图 \\\* ARABIC/)
  assert.match(chaptered.xml, /<w:t>\.<\/w:t>/, '章节号与编号之间是分隔符')
})

test('自动插入题注规则：默认关；存读往返；坏数据回落默认', () => {
  globalThis.localStorage.removeItem('docx.autoCaption')
  const def = caption.autoCaptionRules()
  assert.equal(def.table.on, false)
  assert.equal(def.equation.on, false)
  assert.equal(def.table.position, 'above')
  assert.equal(def.equation.position, 'below')

  caption.saveAutoCaptionRules({
    table: { on: true, label: '数据表', position: 'below', format: 'ROMAN' },
    equation: { on: false, label: '式', position: 'below', format: 'ALPHABETIC' },
  })
  const read = caption.autoCaptionRules()
  assert.deepEqual(read.table, { on: true, label: '数据表', position: 'below', format: 'ROMAN' })
  assert.equal(read.equation.format, 'ALPHABETIC')

  globalThis.localStorage.setItem('docx.autoCaption', '{bad')
  assert.deepEqual(caption.autoCaptionRules().table.on, false)
  globalThis.localStorage.removeItem('docx.autoCaption')
})

test('自动插入题注：规则开着时插表格 → 题注落在表格上方（位置按规则）', () => {
  caption.setAutoCaptionBlocks(() => [])
  caption.saveAutoCaptionRules({
    table: { on: true, label: '数据表', position: 'above', format: 'ARABIC' },
    equation: { on: false, label: '式', position: 'below', format: 'ARABIC' },
  })
  make([paragraph('前')])
  editor.view.dispatch(editor.state.tr.setSelection(renderer.TextSelection.create(editor.state.doc, 2)))
  caption.withAutoCaption(editor, 'table', () => {
    const table = {
      type: 'docTable',
      content: [
        {
          type: 'docTableRow',
          content: [
            { type: 'docTableCell', content: [paragraph('A')] },
            { type: 'docTableCell', content: [paragraph('B')] },
          ],
        },
      ],
    }
    editor.chain().focus().insertContent(table).run()
  })
  const kinds = []
  editor.state.doc.forEach((node) => kinds.push(node.type.name))
  const capIdx = kinds.indexOf('docProtected')
  const tblIdx = kinds.indexOf('docTable')
  assert.ok(capIdx >= 0, '应自动插入题注')
  assert.ok(tblIdx >= 0, '表格应在')
  assert.ok(capIdx < tblIdx, '题注应在表格上方')
  const capNode = editor.state.doc.child(capIdx)
  assert.match(String(capNode.attrs.genXml), /SEQ 数据表/)
  assert.equal(capNode.attrs.fieldDisplay.left, '数据表 1')
  globalThis.localStorage.removeItem('docx.autoCaption')
})

test('自动插入题注：规则关着时什么都不加', () => {
  caption.setAutoCaptionBlocks(() => [])
  globalThis.localStorage.removeItem('docx.autoCaption')
  make([paragraph('前')])
  editor.view.dispatch(editor.state.tr.setSelection(renderer.TextSelection.create(editor.state.doc, 2)))
  caption.withAutoCaption(editor, 'equation', () => {
    editor.chain().focus().insertContent(captionNode('<w:p/>', 'x')).run()
  })
  const kinds = []
  editor.state.doc.forEach((node) => kinds.push(node.type.name))
  assert.equal(kinds.filter((k) => k === 'docProtected').length, 1, '只有插入的那个块，没有额外题注')
})
