// 自动图文集：条目存储与选区取内容（纯逻辑 + 编辑器级插入）
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()
const renderer = await loadRenderer()
const { loadAutoText, saveAutoText, entryFromSelection, withEntry, withoutEntry, insertAutoText } =
  await bundleEntry('src/editor/auto-text.ts', 'auto-text')
const { Editor, TextSelection } = renderer

let editor
after(() => editor?.destroy())

const make = (text) => {
  editor?.destroy()
  editor = new Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [{ type: 'docParagraph', content: text ? [{ type: 'text', text }] : [] }],
    },
  })
  return editor
}

test('名字重复时覆盖，删除按名字，顺序是最近在前', () => {
  const a = { name: '甲', slice: [], text: '甲', savedAt: 1 }
  const b = { name: '乙', slice: [], text: '乙', savedAt: 2 }
  const a2 = { name: '甲', slice: [], text: '甲2', savedAt: 3 }
  const list = withEntry(withEntry([], a), b)
  assert.deepEqual(list.map((e) => e.name), ['乙', '甲'])
  const replaced = withEntry(list, a2)
  assert.deepEqual(replaced.map((e) => `${e.name}:${e.text}`), ['甲:甲2', '乙:乙'])
  assert.deepEqual(withoutEntry(replaced, '甲').map((e) => e.name), ['乙'])
})

test('存储往返：坏数据不炸，非数组回落空', () => {
  saveAutoText([{ name: 'x', slice: [], text: 'x', savedAt: 5 }])
  assert.equal(loadAutoText().length, 1)
  globalThis.localStorage.setItem('docx.autoText', '{bad')
  assert.deepEqual(loadAutoText(), [])
  globalThis.localStorage.setItem('docx.autoText', '{}')
  assert.deepEqual(loadAutoText(), [])
  globalThis.localStorage.removeItem('docx.autoText')
})

test('空选区取不到条目；有选区取到文本片段', () => {
  make('hello world')
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1)))
  assert.equal(entryFromSelection(editor, '名'), null)
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1, 6)),
  )
  const entry = entryFromSelection(editor, '  名  ', 42)
  assert.equal(entry.name, '名')
  assert.equal(entry.text, 'hello')
  assert.equal(entry.savedAt, 42)
  assert.ok(Array.isArray(entry.slice))
})

test('插入：内容落回文档尾部（替换选区）', () => {
  make('start ')
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 7, 7)),
  )
  const entry = { name: '片段', slice: [{ type: 'text', text: 'ABC' }], text: 'ABC', savedAt: 1 }
  assert.equal(insertAutoText(editor, entry), true)
  assert.equal(editor.state.doc.textContent, 'start ABC')
})

test('插入：空内容返回 false，不改文档', () => {
  make('x')
  const before = editor.getJSON()
  assert.equal(insertAutoText(editor, { name: 'e', slice: [], text: '', savedAt: 1 }), false)
  assert.deepEqual(editor.getJSON(), before)
})

// ─── 文档自带的自动图文集（word/glossary/document.xml 的 autoTxt 画廊） ───
import { strToU8 } from 'fflate'
import { buildDocx } from './fixtures.mjs'

const { documentAutoText, insertDocumentAutoText } = await bundleEntry(
  'src/editor/auto-text.ts',
  'auto-text-glossary',
)

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const gr = (text, rPr = '') =>
  `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ''}<w:t xml:space="preserve">${text}</w:t></w:r>`
const gpart = (name, gallery, body) =>
  `<w:docPart><w:docPartPr><w:name w:val="${name}"/><w:category><w:name w:val="General"/>` +
  `<w:gallery w:val="${gallery}"/></w:category><w:behaviors><w:behavior w:val="content"/></w:behaviors>` +
  `</w:docPartPr><w:docPartBody>${body}</w:docPartBody></w:docPart>`

const RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
  '<Relationship Id="rId90" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/glossaryDocument" Target="glossary/document.xml"/>' +
  '</Relationships>'

const GLOSSARY =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:glossaryDocument ${W}><w:docParts>` +
  gpart('Sign off', 'autoTxt', `<w:p>${gr('Kind regards, ')}${gr('R&amp;D', '<w:b/>')}</w:p>`) +
  gpart('A placeholder', 'placeholder', `<w:p>${gr('Click here')}</w:p>`) +
  gpart('Address', 'autoTxt', `<w:p>${gr('1 Main Street')}</w:p><w:p>${gr('Springfield')}</w:p>`) +
  '</w:docParts></w:glossaryDocument>'

const glossaryDocx = () =>
  buildDocx({
    extra: {
      'word/_rels/document.xml.rels': strToU8(RELS),
      'word/glossary/document.xml': strToU8(GLOSSARY),
    },
  })

test('文档 glossary：只列 autoTxt 画廊的条目（placeholder 不列），带 from=document', async () => {
  const entries = await documentAutoText(glossaryDocx())
  assert.deepEqual(
    entries.map((e) => [e.name, e.text, e.from]),
    [
      ['Sign off', 'Kind regards, R&D', 'document'],
      ['Address', '1 Main Street\nSpringfield', 'document'],
    ],
  )
  // 没有 glossary 部件：空列表，不抛
  assert.deepEqual(await documentAutoText(buildDocx()), [])
})

test('插入文档 glossary 条目：单段按行内插，带原格式（加粗保留）', async () => {
  make('start ')
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 7, 7)),
  )
  assert.equal(await insertDocumentAutoText(editor, glossaryDocx(), 'Sign off'), true)
  const json = editor.getJSON()
  const nodes = json.content[0].content
  assert.equal(json.content.length, 1, '行内插入不应新增段落')
  assert.equal(nodes.map((n) => n.text).join(''), 'start Kind regards, R&D')
  const bold = nodes.find((n) => n.text === 'R&D')
  assert.ok(
    bold.marks?.some((m) => m.type === 'bold'),
    '条目里的加粗应跟着进来',
  )
})

test('插入文档 glossary 条目：多段按块插（两段落在文档里）', async () => {
  make('前')
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 2, 2)),
  )
  assert.equal(await insertDocumentAutoText(editor, glossaryDocx(), 'Address'), true)
  const text = editor.state.doc.textContent
  assert.match(text, /1 Main Street/)
  assert.match(text, /Springfield/)
})

test('插入文档 glossary 条目：名字不存在返回 false，文档不变', async () => {
  make('x')
  const before = editor.getJSON()
  assert.equal(await insertDocumentAutoText(editor, glossaryDocx(), 'A placeholder'), false)
  assert.equal(await insertDocumentAutoText(editor, buildDocx(), 'Sign off'), false)
  assert.deepEqual(editor.getJSON(), before)
})
