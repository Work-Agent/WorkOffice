// 脚注/尾注导航：nextNoteRefPos / noteRefPos / noteRefNear
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()
const renderer = await loadRenderer()
const entry = join(root, `tests/.note-nav-${process.pid}.ts`)
await writeFile(
  entry,
  ["export { nextNoteRefPos, noteRefPos, noteRefNear } from '../src/editor/editor/note-nav'", ''].join('\n'),
)
const mod = await bundleEntry(`tests/.note-nav-${process.pid}.ts`, 'note-nav')
await rm(entry, { force: true })

let editor
after(() => editor?.destroy())

const make = () => {
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [
        {
          type: 'docParagraph',
          content: [
            { type: 'text', text: 'alpha' },
            { type: 'docNoteRef', attrs: { kind: 'footnote', id: '1', num: 1 } },
            { type: 'text', text: ' beta ' },
            { type: 'docNoteRef', attrs: { kind: 'endnote', id: '2', num: 1 } },
            { type: 'text', text: ' gamma ' },
            { type: 'docNoteRef', attrs: { kind: 'footnote', id: '3', num: 2 } },
          ],
        },
        { type: 'docParagraph', content: [{ type: 'text', text: 'tail' }] },
      ],
    },
  })
  return editor
}

const notePositions = () => {
  const out = []
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'docNoteRef') out.push({ pos, kind: node.attrs.kind, id: node.attrs.id })
  })
  return out
}

test('nextNoteRefPos：按 kind 找 from 之后的第一个，跳过另一种注', () => {
  make()
  const refs = notePositions()
  assert.equal(refs.length, 3)
  assert.equal(mod.nextNoteRefPos(editor.state.doc, 0, 'footnote'), refs[0].pos)
  assert.equal(mod.nextNoteRefPos(editor.state.doc, refs[0].pos + 1, 'footnote'), refs[2].pos)
  assert.equal(mod.nextNoteRefPos(editor.state.doc, refs[0].pos + 1, 'endnote'), refs[1].pos)
  assert.equal(mod.nextNoteRefPos(editor.state.doc, refs[2].pos + 1, 'footnote'), null)
})

test('noteRefPos / noteRefNear：按 kind+id 定位与光标处/首个取最近引用', () => {
  make()
  const refs = notePositions()
  assert.equal(mod.noteRefPos(editor.state.doc, 'footnote', '3'), refs[2].pos)
  assert.equal(mod.noteRefPos(editor.state.doc, 'endnote', '3'), null)
  assert.deepEqual(mod.noteRefNear(editor.state.doc, refs[1].pos + 1), {
    kind: 'footnote',
    id: '3',
  })
  // 越过最后一条时回到文档第一条
  assert.deepEqual(mod.noteRefNear(editor.state.doc, editor.state.doc.content.size), {
    kind: 'footnote',
    id: '1',
  })
})
