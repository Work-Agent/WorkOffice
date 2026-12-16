// 脚注↔尾注转换（Convert Notes）：转换标记/列表/编号，protected 块里的标记不动
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()
const renderer = await loadRenderer()
const ra = await bundleEntry('src/editor/review-actions.ts', 'review-actions')

let editor
after(() => editor?.destroy())

const noteRef = (kind, id, num = 1) => ({
  type: 'docNoteRef',
  attrs: { kind, id, num },
})

const make = (content) => {
  editor?.destroy()
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: { type: 'doc', content },
  })
  return editor
}

const paragraph = (...inline) => ({
  type: 'docParagraph',
  content: inline.length ? inline : [{ type: 'text', text: '正文' }],
})

/** minimal ReviewContext for review-actions.convertNotes (lists live in the closure) */
const makeCtx = (footnotes, endnotes) => {
  const state = { footnotes, endnotes, dirty: false }
  const ctx = {
    editor,
    doc: null,
    dirtyRef: { current: false },
    setStatus: () => undefined,
    notePrompt: null,
    setNotePrompt: () => undefined,
    get footnotes() {
      return state.footnotes
    },
    get endnotes() {
      return state.endnotes
    },
    setFootnotes: (next) => {
      state.footnotes = typeof next === 'function' ? next(state.footnotes) : next
    },
    setEndnotes: (next) => {
      state.endnotes = typeof next === 'function' ? next(state.endnotes) : next
    },
    setNotesDirty: (dirty) => {
      state.dirty = dirty
    },
  }
  return { ctx, state }
}

const refsOf = (doc) => {
  const out = []
  doc.descendants((node) => {
    if (node.type.name === 'docNoteRef')
      out.push({ kind: node.attrs.kind, id: String(node.attrs.id), num: node.attrs.num })
  })
  return out
}

test('脚注全部转成尾注：标记换 kind，列表带 origin 迁移，编号重排', () => {
  make([paragraph({ type: 'text', text: '甲' }, noteRef('footnote', '1')), paragraph({ type: 'text', text: '乙' }, noteRef('footnote', '2'))])
  const { ctx, state } = makeCtx(
    [
      { id: '1', text: '脚注一' },
      { id: '2', text: '脚注二' },
    ],
    [],
  )
  const n = ra.convertNotes(ctx, 'toEndnotes')
  assert.equal(n, 2)
  assert.equal(state.footnotes.length, 0)
  assert.equal(state.endnotes.length, 2)
  assert.equal(state.endnotes[0].text, '脚注一')
  assert.deepEqual(state.endnotes[0].origin, { kind: 'footnote', id: '1' })
  assert.deepEqual(state.endnotes[1].origin, { kind: 'footnote', id: '2' })
  assert.equal(state.dirty, true)
  const refs = refsOf(editor.state.doc)
  assert.deepEqual(
    refs.map((r) => [r.kind, r.num]),
    [
      ['endnote', 1],
      ['endnote', 2],
    ],
  )
  assert.equal(refs[0].id, state.endnotes[0].id)
})

test('相互转换：两种都换，新建注释（created）不记 origin', () => {
  make([
    paragraph({ type: 'text', text: '甲' }, noteRef('footnote', '1')),
    paragraph({ type: 'text', text: '乙' }, noteRef('endnote', '1')),
    paragraph({ type: 'text', text: '丙' }, noteRef('footnote', '2')),
  ])
  const { ctx, state } = makeCtx(
    [
      { id: '1', text: '脚注一' },
      { id: '2', text: '新脚注', created: true },
    ],
    [{ id: '1', text: '尾注一' }],
  )
  const n = ra.convertNotes(ctx, 'swap')
  assert.equal(n, 3)
  assert.equal(state.footnotes.length, 1)
  assert.equal(state.footnotes[0].text, '尾注一')
  assert.deepEqual(state.footnotes[0].origin, { kind: 'endnote', id: '1' })
  assert.equal(state.endnotes.length, 2)
  const created = state.endnotes.find((e) => e.text === '新脚注')
  assert.ok(created)
  assert.equal(created.origin, undefined)
  const refs = refsOf(editor.state.doc)
  assert.deepEqual(
    refs.map((r) => r.kind),
    ['endnote', 'footnote', 'endnote'],
  )
  assert.deepEqual(
    refs.filter((r) => r.kind === 'endnote').map((r) => r.num),
    [1, 2],
  )
})

test('protected 块里的引用标记不转；只转指定的一条（only）', () => {
  make([
    paragraph({ type: 'text', text: '甲' }, noteRef('footnote', '1')),
    {
      type: 'docProtected',
      attrs: {
        docxIndex: null,
        blockType: 'passthrough',
        genXml: '<w:p><w:r><w:footnoteReference w:id="9"/></w:r></w:p>',
      },
    },
  ])
  const { ctx, state } = makeCtx(
    [
      { id: '1', text: '脚注一' },
      { id: '9', text: '受保护脚注' },
    ],
    [],
  )
  const n = ra.convertNotes(ctx, 'toEndnotes', { kind: 'footnote', id: '1' })
  assert.equal(n, 1)
  assert.equal(state.footnotes.length, 1)
  assert.equal(state.footnotes[0].id, '9')
  const prot = editor.state.doc.child(1)
  assert.match(String(prot.attrs.genXml), /w:footnoteReference w:id="9"/)
  assert.deepEqual(
    refsOf(editor.state.doc).map((r) => r.kind),
    ['endnote'],
  )
})

test('没有可转的注释：返回 0，不改列表也不设 dirty', () => {
  make([paragraph(noteRef('footnote', '1'))])
  const { ctx, state } = makeCtx([{ id: '1', text: '脚注一' }], [])
  assert.equal(ra.convertNotes(ctx, 'toFootnotes'), 0)
  assert.equal(state.footnotes.length, 1)
  assert.equal(state.endnotes.length, 0)
  assert.equal(state.dirty, false)
  assert.equal(refsOf(editor.state.doc)[0].kind, 'footnote')
})
