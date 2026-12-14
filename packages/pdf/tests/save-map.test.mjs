import assert from 'node:assert/strict'
import test from 'node:test'

const { mapSaveRequest } = await import('../dist/shared/save-map.mjs')

test('maps markups and drawing notes to page-1-based PdfEdits', () => {
  const mapped = mapSaveRequest({
    annotationAuthor: 'Ada',
    markups: [
      {
        pageIndex: 0,
        type: 'highlight',
        color: [1, 0.9, 0.2],
        quads: [[10, 20, 30, 20, 30, 40, 10, 40]],
      },
    ],
    drawings: [
      {
        kind: 'note',
        pageIndex: 0,
        color: [1, 0.78, 0.13],
        at: [100, 200],
        contents: 'root',
        localId: 'root',
        createdMs: 1,
      },
      {
        kind: 'note',
        pageIndex: 0,
        color: [1, 0.78, 0.13],
        at: [100, 200],
        contents: 'reply',
        localId: 'reply',
        createdMs: 2,
        replyToLocalId: 'root',
      },
    ],
  })
  assert.deepEqual(mapped.unsupported, [])
  assert.equal(mapped.edits.length, 3)
  const markup = mapped.edits.find((edit) => edit.kind === 'markup')
  assert.equal(markup.kind, 'markup')
  assert.equal(markup.page, 1)
  assert.deepEqual(markup.rects, [[10, 20, 30, 40]])
  const root = mapped.edits.find((edit) => edit.id === 'root')
  assert.equal(root.kind, 'note')
  assert.equal(root.annotation, true)
  assert.equal(root.text, 'root')
  const reply = mapped.edits.find((edit) => edit.id === 'reply')
  assert.equal(reply.replyTo, 'root')
})

test('rejects unsupported save stages instead of silently dropping them', () => {
  const mapped = mapSaveRequest({
    textEdits: [{ pageIndex: 0, oldText: 'a', newText: 'b' }],
    formValues: [{ name: 'agree', kind: 'checkbox', checked: true }],
  })
  assert.deepEqual(mapped.unsupported, ['textEdits'])
  assert.equal(mapped.form.agree.value, true)
  assert.equal(mapped.form.agree.type, 'checkbox')
})

test('maps saved-note reply identity', () => {
  const mapped = mapSaveRequest({
    drawings: [
      {
        kind: 'note',
        pageIndex: 2,
        color: [1, 1, 0],
        at: [50, 80],
        contents: 'reply to saved',
        localId: 'r',
        replyToSaved: {
          objNum: 42,
          subtype: 'note',
          rect: [50, 62, 68, 80],
          contents: 'old root',
        },
      },
    ],
  })
  const note = mapped.edits[0]
  assert.equal(note.kind, 'note')
  assert.deepEqual(note.replyToSaved, {
    objNum: 42,
    rect: [50, 62, 68, 80],
    contents: 'old root',
    subtype: 'note',
  })
})
