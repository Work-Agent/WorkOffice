// 可编辑状态通道 + 批注元数据撤销同步
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()
const renderer = await loadRenderer()
const entry = join(root, `tests/.comment-undo-sync-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { setEditorEditable, onEditableChange } from '../src/editor/editor/editable'",
    "export { attachCommentUndoSync, resetCommentUndoStore } from '../src/editor/editor/comment-undo-sync'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.comment-undo-sync-${process.pid}.ts`, 'comment-undo-sync')
await rm(entry, { force: true })

let editor
after(() => editor?.destroy())

test('可编辑状态：只在状态变化时通知，且不产生文档 update', () => {
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: { type: 'doc', content: [{ type: 'docParagraph', content: [{ type: 'text', text: 'x' }] }] },
  })
  let changes = 0
  const off = mod.onEditableChange(editor, () => changes++)
  mod.setEditorEditable(editor, false)
  assert.equal(editor.isEditable, false)
  assert.equal(changes, 1)
  mod.setEditorEditable(editor, false)
  assert.equal(changes, 1)
  mod.setEditorEditable(editor, true)
  assert.equal(changes, 2)
  off()
  mod.setEditorEditable(editor, false)
  assert.equal(changes, 2)
})

test('批注同步：移除 mark 同步停放元数据；重新加回后微任务恢复元数据', async () => {
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [
        {
          type: 'docParagraph',
          content: [
            {
              type: 'text',
              text: 'hello',
              marks: [{ type: 'comment', attrs: { ids: 'c1' } }],
            },
          ],
        },
      ],
    },
  })
  let comments = [{ id: 'c1', author: 'A', text: 'note', date: '2026-01-01' }]
  const detach = mod.attachCommentUndoSync(
    editor,
    () => comments,
    (entries) => {
      comments = entries
    },
  )
  // remove marks by replacing node text without mark
  editor.commands.setContent({
    type: 'doc',
    content: [{ type: 'docParagraph', content: [{ type: 'text', text: 'hello' }] }],
  })
  assert.deepEqual(comments, [])
  // add mark back (undo/redo-like): metadata returns on microtask
  editor.commands.setContent({
    type: 'doc',
    content: [
      {
        type: 'docParagraph',
        content: [
          {
            type: 'text',
            text: 'hello',
            marks: [{ type: 'comment', attrs: { ids: 'c1' } }],
          },
        ],
      },
    ],
  })
  await Promise.resolve()
  assert.equal(comments.length, 1)
  assert.equal(comments[0].id, 'c1')
  detach()
  mod.resetCommentUndoStore()
})
