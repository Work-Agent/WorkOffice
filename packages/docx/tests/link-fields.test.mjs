// 链接与域（LinksDialog）：收集链接域/超链接、断开链接、标记待更新
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()
const renderer = await loadRenderer()
const lf = await bundleEntry('src/editor/link-fields.ts', 'link-fields')

let editor
after(() => editor?.destroy())

const INCLUDETEXT_XML =
  '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r>' +
  '<w:r><w:instrText xml:space="preserve"> INCLUDETEXT "C:\\\\a.docx" \\t </w:instrText></w:r>' +
  '<w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
  '<w:r><w:t>结果文本</w:t></w:r>' +
  '<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'

const make = () => {
  editor?.destroy()
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [
        {
          type: 'docProtected',
          attrs: {
            docxIndex: null,
            blockType: 'passthrough',
            genXml: INCLUDETEXT_XML,
            fieldDisplay: { kind: 'text', left: '结果文本' },
          },
        },
        {
          type: 'docParagraph',
          content: [{ type: 'text', text: '超链接文本', marks: [{ type: 'link', attrs: { href: 'https://example.com/a' } }] }],
        },
      ],
    },
  })
  return editor
}

test('收集：INCLUDETEXT 域段落 + 超链接都列出来，源与类型正确', () => {
  make()
  const links = lf.collectDocLinks(editor, [])
  assert.equal(links.length, 2)
  assert.equal(links[0].carrier, 'field')
  assert.equal(links[0].kind, 'document')
  assert.equal(links[0].source, 'C:\\\\a.docx')
  assert.equal(links[0].locked, false)
  assert.equal(links[1].carrier, 'mark')
  assert.equal(links[1].kind, 'hyperlink')
  assert.equal(links[1].source, 'https://example.com/a')
})

test('立即更新：域标成 w:dirty="true"（超链接不动）', () => {
  make()
  const links = lf.collectDocLinks(editor, [])
  assert.equal(lf.markDocLinksDirty(editor, [], links), 1)
  const node = editor.state.doc.child(0)
  assert.match(String(node.attrs.genXml), /w:dirty="true"/)
  // 再点一次不重复写
  assert.equal(lf.markDocLinksDirty(editor, [], lf.collectDocLinks(editor, [])), 0)
})

test('断开链接：域段落变成结果文本，超链接 mark 去掉', () => {
  make()
  const links = lf.collectDocLinks(editor, [])
  assert.equal(lf.breakDocLinks(editor, [], links), 2)
  const node = editor.state.doc.child(0)
  assert.doesNotMatch(String(node.attrs.genXml), /instrText/)
  assert.equal(node.attrs.fieldDisplay.left, '结果文本')
  // 段落里不再带 link mark
  let hasLink = false
  editor.state.doc.descendants((n) => {
    if (n.marks?.some((m) => m.type.name === 'link')) hasLink = true
  })
  assert.equal(hasLink, false)
  assert.equal(lf.collectDocLinks(editor, []).length, 0)
})

test('锁定的域：立即更新不动它；没有链接时断开是空操作', () => {
  editor?.destroy()
  const lockedXml = INCLUDETEXT_XML.replace('w:fldCharType="begin"/>', 'w:fldCharType="begin" w:fldLock="true"/>')
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [
        {
          type: 'docProtected',
          attrs: { docxIndex: null, blockType: 'passthrough', genXml: lockedXml },
        },
      ],
    },
  })
  const links = lf.collectDocLinks(editor, [])
  assert.equal(links[0].locked, true)
  assert.equal(lf.markDocLinksDirty(editor, [], links), 0)
  assert.equal(lf.breakDocLinks(editor, [], []), 0)
})

test('更改源：域指令换源路径；超链接 mark 改 href', () => {
  make()
  const links = lf.collectDocLinks(editor, [])
  const fieldLink = links.find((l) => l.carrier === 'field')
  const markLink = links.find((l) => l.carrier === 'mark')
  assert.equal(lf.changeDocLinkSource(editor, [], fieldLink, 'D:\\b.docx'), true)
  const node = editor.state.doc.child(0)
  assert.match(String(node.attrs.genXml), /D:\\\\b\.docx|D:\\b\.docx/)
  assert.equal(lf.changeDocLinkSource(editor, [], markLink, 'https://example.com/b'), true)
  const links2 = lf.collectDocLinks(editor, [])
  assert.equal(links2.find((l) => l.carrier === 'mark').source, 'https://example.com/b')
  assert.equal(lf.changeDocLinkSource(editor, [], { ...markLink, source: 'none' }, 'x'), false)
})
