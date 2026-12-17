// 公式剪贴板：MathType 域节点 schema/渲染、剪贴板插件注册、文档源块登记
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()
const renderer = await loadRenderer()
const entry = join(root, `tests/.math-clipboard-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { setMathClipboardDocument, pastedMathAttrs, copiedMathKey, pastedMathBookmarks } from '../src/editor/editor/math-clipboard'",
    "export { Fragment } from '@tiptap/pm/model'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.math-clipboard-${process.pid}.ts`, 'math-clipboard')
await rm(entry, { force: true })

let editor
after(() => editor?.destroy())

test('MathType 域节点：schema 保留 text/xml，渲染 data-doc-mathtype-field', () => {
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [
        {
          type: 'docParagraph',
          content: [{ type: 'docMathTypeField', attrs: { text: '(1)', xml: '<w:fldSimple/>' } }],
        },
      ],
    },
  })
  let node = null
  editor.state.doc.descendants((n) => {
    if (n.type.name === 'docMathTypeField') node = n
  })
  assert.ok(node)
  assert.equal(node.attrs.text, '(1)')
  assert.equal(node.attrs.xml, '<w:fldSimple/>')
  const html = editor.view.dom.innerHTML
  assert.match(html, /data-doc-mathtype-field="&lt;w:fldSimple\/&gt;"/)
  assert.match(html, />\(1\)</)
  // 剪贴板插件已注册到文档视图
  assert.equal(typeof editor.view.someProp('transformCopied'), 'function')
})

test('文档源块登记与 MathType 域书签复制：无书签时原样返回片段', () => {
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [
        {
          type: 'docParagraph',
          content: [{ type: 'docMathTypeField', attrs: { text: '(1)', xml: '<w:fldSimple/>' } }],
        },
      ],
    },
  })
  mod.setMathClipboardDocument(editor, [])
  let node = null
  editor.state.doc.descendants((n) => {
    if (n.type.name === 'docMathTypeField') node = n
  })
  const content = mod.Fragment.from(node)
  const out = mod.pastedMathBookmarks(content, editor)
  assert.equal(out, content)
  assert.equal(mod.pastedMathAttrs(undefined, null), false)
  assert.equal(mod.copiedMathKey(node), undefined)
})
