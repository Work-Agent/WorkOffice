// 大小和位置对话框：图片几何 / 形状文本框几何的读取与写回
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()
const renderer = await loadRenderer()

const entry = join(root, `tests/.size-position-entry-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { NodeSelection } from '@tiptap/pm/state'",
    "export { selectedPictureGeometry, applyPictureGeometry } from '../src/editor/editor/picture-props'",
    "export { selectedShapeSize, applyShapeSize, boxWithSize } from '../src/editor/editor/shape-size'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.size-position-entry-${process.pid}.ts`, 'size-position')
await rm(entry, { force: true })
const { NodeSelection, selectedPictureGeometry, applyPictureGeometry, selectedShapeSize, applyShapeSize, boxWithSize } = mod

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

test('图片大小和位置：读宽高/偏移，应用新宽高与偏移', () => {
  make([
    {
      type: 'docParagraph',
      content: [
        {
          type: 'docInlineImage',
          attrs: { dataUrl: 'data:image/png;base64,AA==', widthPx: 200, heightPx: 100 },
        },
      ],
    },
  ])
  editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, 1)))
  const current = selectedPictureGeometry(editor)
  assert.ok(current)
  assert.equal(current.widthPx, 200)
  assert.equal(current.heightPx, 100)
  assert.equal(applyPictureGeometry(editor, { ...current, widthPx: 300, heightPx: 150, offsetPx: { x: 10, y: 20 } }), true)
  let attrs = null
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'docInlineImage') attrs = node.attrs
  })
  assert.equal(attrs.widthPx, 300)
  assert.equal(attrs.heightPx, 150)
  assert.equal(attrs.offsetXEmu, 95250)
  assert.equal(attrs.offsetYEmu, 190500)
})

test('形状/文本框大小：绝对尺寸写回 textboxes 的 width/height/minHeight', () => {
  make([
    {
      type: 'docProtected',
      attrs: {
        docxIndex: null,
        blockType: 'shape',
        textboxes: [{ paras: [], widthPx: 120, heightPx: 60 }],
      },
    },
  ])
  editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, 0)))
  const current = selectedShapeSize(editor)
  assert.ok(current)
  assert.equal(current.w.px, 120)
  assert.equal(current.h.px, 60)
  const section = {
    pageWidth: 11906,
    pageHeight: 16838,
    orientation: 'portrait',
    marginTop: 1440,
    marginRight: 1800,
    marginBottom: 1440,
    marginLeft: 1800,
    pageBorder: false,
  }
  assert.equal(applyShapeSize(editor, { w: { px: 200, rel: null }, h: { px: 100, rel: null } }, section), true)
  const boxes = editor.state.doc.child(0).attrs.textboxes
  assert.equal(boxes[0].widthPx, 200)
  assert.equal(boxes[0].heightPx, 100)
  assert.equal(boxes[0].minHeightPx, 100)
  const resized = boxWithSize(boxes[0], { w: { px: 90, rel: null } })
  assert.equal(resized.widthPx, 90)
  assert.equal(resized.heightPx, 100)
})
