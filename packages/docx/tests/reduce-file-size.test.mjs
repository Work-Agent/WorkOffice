// 减小文件大小：选中图片源收集、无图片文档 outcome 计数
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'
import { buildDocx } from './fixtures.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()
const renderer = await loadRenderer()
const entry = join(root, `tests/.reduce-file-size-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { selectedPictureSources, REDUCE_PPI } from '../src/editor/reduce-pictures'",
    "export { reducePictures } from '../src/editor/reduce-pictures'",
    "export { ReduceFileSizeDialog } from '../src/editor/components/ReduceFileSizeDialog'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.reduce-file-size-${process.pid}.ts`, 'reduce-file-size')
await rm(entry, { force: true })

let editor
after(() => editor?.destroy())

test('选中图片源：节点选区/文本选区内的内联图片 dataUrl 收集', () => {
  const dataUrl = 'data:image/png;base64,AAAA'
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [
        {
          type: 'docParagraph',
          content: [
            { type: 'text', text: 'before ' },
            {
              type: 'docInlineImage',
              attrs: { dataUrl, mime: 'image/png', widthPx: 10, heightPx: 10 },
            },
            { type: 'text', text: ' after' },
          ],
        },
      ],
    },
  })
  // locate the image node
  let imagePos = null
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'docInlineImage') imagePos = pos
  })
  assert.notEqual(imagePos, null)
  editor.view.dispatch(
    editor.state.tr.setSelection(renderer.TextSelection.create(editor.state.doc, 1, editor.state.doc.content.size - 1)),
  )
  assert.deepEqual(mod.selectedPictureSources(editor.state), [dataUrl])
  assert.deepEqual([...mod.REDUCE_PPI], [220, 150, 96])
  assert.equal(typeof mod.ReduceFileSizeDialog, 'function')
})

test('减小图片：无图片文档不生成新字节，outcome 记录计数', async () => {
  const bytes = await buildDocx({
    documentXml:
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:body><w:p><w:r><w:t>No pictures</w:t></w:r></w:p></w:body></w:document>',
  })
  const result = await mod.reducePictures(bytes, { ppi: 150, deleteCropped: false })
  assert.equal(result.bytes, null)
  assert.equal(result.outcome.reduced, 0)
  assert.equal(result.outcome.bytesBefore, 0)
  assert.equal(result.outcome.bytesAfter, 0)
})
