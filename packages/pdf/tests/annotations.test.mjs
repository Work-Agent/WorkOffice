import assert from 'node:assert/strict'
import test from 'node:test'
import {
  commentEdits,
  defaultEditRect,
  dragEdit,
  editBounds,
  exportComments,
  flattenCommentThreads,
  hitEdit,
  remapEditPages,
  resizeEdit,
  summarizeEdits,
  translateEdit,
} from '../dist/shared/annotations.mjs'
import { DEFAULT_STYLE } from '../dist/shared/annotations.mjs'

function markup(overrides = {}) {
  return {
    id: 'm1',
    kind: 'markup',
    markup: 'highlight',
    page: 1,
    author: 'tester',
    createdAt: 1,
    style: { ...DEFAULT_STYLE },
    rects: [[10, 20, 110, 40]],
    ...overrides,
  }
}

test('rect helpers normalize and hit-test', () => {
  const edit = markup()
  assert.deepEqual(editBounds(edit), [10, 20, 110, 40])
  assert.equal(hitEdit([edit], 1, [50, 30])?.id, 'm1')
  assert.equal(hitEdit([edit], 1, [300, 300]), undefined)
  assert.equal(hitEdit([edit], 2, [50, 30]), undefined)
  // 点在框外 2pt：默认 tolerance=3 内仍命中
  assert.equal(hitEdit([edit], 1, [112, 41])?.id, 'm1')
})

test('ink hit-test uses stroke distance, not just the bbox', () => {
  const ink = {
    id: 'ink',
    kind: 'ink',
    page: 1,
    author: 'tester',
    createdAt: 1,
    style: { ...DEFAULT_STYLE, strokeWidth: 2 },
    strokes: [
      [
        [10, 10],
        [100, 10],
      ],
    ],
  }
  assert.equal(hitEdit([ink], 1, [50, 11])?.id, 'ink')
  // bbox 内但离线条远：不应命中
  assert.equal(hitEdit([ink], 1, [50, 60]), undefined)
})

test('translate/resize keep every representation consistent', () => {
  const markupEdit = translateEdit(
    resizeEdit(markup(), [20, 40, 220, 80]),
    5,
    -5,
  )
  assert.deepEqual(editBounds(markupEdit), [25, 35, 225, 75])

  const ink = {
    id: 'ink',
    kind: 'ink',
    page: 1,
    author: 'tester',
    createdAt: 1,
    style: { ...DEFAULT_STYLE },
    strokes: [
      [
        [0, 0],
        [10, 10],
      ],
    ],
  }
  const scaled = resizeEdit(ink, [0, 0, 100, 100])
  assert.deepEqual(editBounds(scaled), [0, 0, 100, 100])
  const moved = translateEdit(ink, 5, 5)
  assert.deepEqual(editBounds(moved), [5, 5, 15, 15])
})

test('dragEdit builds markup/shape/text/measure and rejects tiny drags', () => {
  const style = { ...DEFAULT_STYLE }
  assert.equal(dragEdit('select', 1, [0, 0, 10, 10], style, { author: 'a' }), null)
  const highlight = dragEdit('highlight', 1, [20, 20, 0, 0], style, { author: 'a', at: 7 })
  assert.equal(highlight.kind, 'markup')
  assert.deepEqual(highlight.rects, [[0, 0, 20, 20]])
  assert.equal(highlight.createdAt, 7)
  const redact = dragEdit('redact', 2, [0, 0, 30, 30], style, { author: 'a' })
  assert.equal(redact.kind, 'shape')
  assert.equal(redact.fill, true)
  const text = dragEdit('text', 1, [0, 0, 80, 20], style, { author: 'a', text: 'hi' })
  assert.equal(text.kind, 'text')
  assert.equal(text.text, 'hi')
  const measure = dragEdit('measure', 1, [0, 0, 30, 40], style, { author: 'a', scale: 2, unit: 'mm' })
  assert.equal(measure.kind, 'measure')
  assert.equal(measure.unit, 'mm')
})

test('defaultEditRect anchors at the click point and stays on-page sized', () => {
  const rect = defaultEditRect('note', [100, 500])
  assert.equal(rect[0], 100)
  assert.equal(rect[2] - rect[0], 150)
  assert.equal(rect[3], 500)
})

test('comments = notes + attached notes, exported as md/txt', () => {
  const note = {
    id: 'n1',
    kind: 'note',
    page: 2,
    author: 'Alice',
    createdAt: Date.UTC(2026, 0, 2, 3, 4),
    style: { ...DEFAULT_STYLE },
    rect: [0, 0, 100, 80],
    text: '第二条',
  }
  const extra = { ...markup({ note: '看这里' }), createdAt: Date.UTC(2026, 0, 1, 1, 1) }
  const comments = commentEdits([note, extra])
  assert.equal(comments.length, 2)
  assert.equal(comments[0].page, 1)
  const md = exportComments([note, extra], 'md', '备注')
  assert.match(md, /# 备注/)
  assert.match(md, /p\.2 · Alice/)
  const txt = exportComments([note, extra], 'txt', '备注')
  assert.match(txt, /\[p\.1\]/)
})

test('comment threads nest replies and keep orphan/cyclic entries', () => {
  const root = { ...markup({ id: 'root', note: 'root' }) }
  const reply = { ...markup({ id: 'reply', note: 'reply', replyTo: 'root' }) }
  const nested = { ...markup({ id: 'nested', note: 'nested', replyTo: 'reply' }) }
  const orphan = { ...markup({ id: 'orphan', note: 'orphan', replyTo: 'missing' }) }
  const flat = flattenCommentThreads([nested, orphan, reply, root])
  const depths = Object.fromEntries(flat.map((entry) => [entry.comment.id, entry.depth]))
  assert.deepEqual(depths, { root: 0, reply: 1, nested: 2, orphan: 0 })
})

test('page remap drops deleted pages and keeps edit identity', () => {
  const edits = [markup({ id: 'a', page: 1 }), markup({ id: 'b', page: 2 }), markup({ id: 'c', page: 3 })]
  const remapped = remapEditPages(edits, { 1: 1, 2: null, 3: 2 })
  assert.deepEqual(remapped.map((edit) => [edit.id, edit.page]), [['a', 1], ['c', 2]])
})

test('summary counts redactions separately', () => {
  const shape = {
    id: 's1',
    kind: 'shape',
    shape: 'redact',
    page: 1,
    author: 'a',
    createdAt: 1,
    style: { ...DEFAULT_STYLE },
    rect: [0, 0, 10, 10],
    fill: true,
  }
  const summary = summarizeEdits([markup(), shape])
  assert.equal(summary.total, 2)
  assert.equal(summary.markup, 1)
  assert.equal(summary.shape, 1)
  assert.equal(summary.redact, 1)
})
