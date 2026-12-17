// 插入 ▸ 对象 ▸ 文件中的文字：整篇 / 书签范围 / 纯文本 / 链接到文件
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, bundleEntry } from './editor-harness.mjs'
import { buildDocx } from './fixtures.mjs'

installDom()
// jsdom 没有 DataTransfer：粘贴管线用 setData 构造合成剪贴板事件
globalThis.DataTransfer ??= class DataTransfer {
  constructor() {
    this.data = new Map()
  }
  setData(type, value) {
    this.data.set(type, String(value))
  }
  getData(type) {
    return this.data.get(type) ?? ''
  }
}
globalThis.ClipboardEvent ??= class ClipboardEvent extends Event {
  constructor(type, init = {}) {
    super(type)
    this.clipboardData = init.clipboardData ?? null
  }
}
const root = fileURLToPath(new URL('..', import.meta.url))
const entry = join(root, `tests/.insert-file-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { editorExtensions } from '../src/editor/editor/extensions'",
    "export { Editor } from '@tiptap/core'",
    "export { TextSelection } from '@tiptap/pm/state'",
    "export { parseDocx, docxBookmarkNames, docxBookmarkRange, docxRootNamespaces } from '@genoffice/docx-engine'",
    "export { insertFileBody, fileBodyPayload } from '../src/editor/editor/insert-file'",
    "export { insertLinkedFileBody } from '../src/editor/link-fields'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.insert-file-${process.pid}.ts`, 'insert-file')
await rm(entry, { force: true })

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const sourceXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${W}><w:body>
<w:p><w:r><w:t>First inserted paragraph.</w:t></w:r></w:p>
<w:p><w:bookmarkStart w:id="1" w:name="Target"/><w:r><w:rPr><w:b/></w:rPr><w:t>Bookmarked text</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>
<w:p><w:r><w:t>After bookmark.</w:t></w:r></w:p>
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440"/></w:sectPr>
</w:body></w:document>`
const sourceBytes = new Uint8Array(buildDocx({ documentXml: sourceXml }))
const parsedSource = await mod.parseDocx(sourceBytes)

function makeEditor(text = 'Start.') {
  const editor = new mod.Editor({
    element: document.createElement('div'),
    extensions: mod.editorExtensions,
    content: {
      type: 'doc',
      content: [{ type: 'docParagraph', content: [{ type: 'text', text }] }],
    },
  })
  editor.commands.setTextSelection(editor.state.doc.content.size - 1)
  return editor
}

test('整篇插入：另一个 .docx 的正文进入光标位置，保留段落', () => {
  const editor = makeEditor('Start.')
  try {
    const leftOut = mod.insertFileBody(editor, { parsed: parsedSource })
    assert.equal(leftOut, 0)
    const text = editor.state.doc.textContent
    assert.match(text, /Start\./)
    assert.match(text, /First inserted paragraph\./)
    assert.match(text, /Bookmarked text/)
    assert.match(text, /After bookmark\./)
    // 来源文档的粗体随正文带入
    let bold = false
    editor.state.doc.descendants((node) => {
      if (node.isText && node.text === 'Bookmarked text' && node.marks.some((m) => m.type.name === 'bold'))
        bold = true
    })
    assert.equal(bold, true)
  } finally {
    editor.destroy()
  }
})

test('书签范围：只插入书签内内容，书签内联段落保持内联', async () => {
  const names = await mod.docxBookmarkNames(sourceBytes)
  assert.ok(names.includes('Target'))
  const range = await mod.docxBookmarkRange(sourceBytes, 'Target')
  assert.ok(range)
  const parsedRange = await mod.parseDocx(range.bytes)
  const editor = makeEditor('Start.')
  try {
    const leftOut = mod.insertFileBody(editor, {
      parsed: parsedRange,
      inline: range.inline,
    })
    assert.equal(leftOut, 0)
    const text = editor.state.doc.textContent
    assert.match(text, /Bookmarked text/)
    assert.doesNotMatch(text, /First inserted paragraph\./)
    assert.doesNotMatch(text, /After bookmark\./)
  } finally {
    editor.destroy()
  }
})

test('仅纯文本：不带走来源粗体等格式', () => {
  const editor = makeEditor('Start.')
  try {
    const leftOut = mod.insertFileBody(editor, { parsed: parsedSource, plain: true })
    assert.equal(leftOut, 0)
    const text = editor.state.doc.textContent
    assert.match(text, /Bookmarked text/)
    let bold = false
    editor.state.doc.descendants((node) => {
      if (node.isText && node.marks.some((m) => m.type.name === 'bold')) bold = true
    })
    assert.equal(bold, false)
  } finally {
    editor.destroy()
  }
})

test('链接到文件：插入范围外包 INCLUDE TEXT 域标记', () => {
  const editor = makeEditor('Start.')
  try {
    const result = mod.insertLinkedFileBody(
      editor,
      { parsed: parsedSource },
      undefined,
      ' INCLUDETEXT "source.docx" ',
    )
    assert.equal(result.leftOut, 0)
    assert.equal(result.linked, true)
    const marks = []
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'docXeMark') marks.push(node.attrs)
    })
    assert.ok(marks.some((attrs) => String(attrs.linkBegin ?? '').includes('INCLUDETEXT "source.docx"')))
    assert.ok(marks.some((attrs) => attrs.linkEnd === true))
    assert.match(editor.state.doc.textContent, /First inserted paragraph\./)
  } finally {
    editor.destroy()
  }
})
