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
    staticFormFills: [{ pageIndex: 0, rect: [0, 0, 10, 10], text: 'x' }],
    formValues: [{ name: 'agree', kind: 'checkbox', checked: true }],
  })
  assert.deepEqual(mapped.unsupported, ['staticFormFills'])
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

test('maps designed form fields and keeps field options', () => {
  const mapped = mapSaveRequest({
    formFields: [
      {
        name: 'personName',
        kind: 'text',
        pageIndex: 0,
        rect: [10, 20, 120, 40],
        required: true,
        maxLen: 20,
        fontSize: 11,
        textAlignment: 'center',
        value: 'Ada',
      },
      {
        name: 'kind',
        kind: 'choice',
        pageIndex: 0,
        rect: [10, 50, 120, 70],
        options: ['A', 'B'],
        value: 'B',
      },
    ],
  })
  assert.deepEqual(mapped.unsupported, [])
  const text = mapped.edits.find((edit) => edit.spec?.name === 'personName')
  assert.equal(text.kind, 'formfield')
  assert.equal(text.spec.fieldType, 'text')
  assert.equal(text.spec.required, true)
  assert.equal(text.spec.maxLength, 20)
  assert.equal(text.spec.align, 'center')
  const choice = mapped.edits.find((edit) => edit.spec?.name === 'kind')
  assert.equal(choice.spec.fieldType, 'dropdown')
  assert.deepEqual(choice.spec.options, ['A', 'B'])
  assert.equal(choice.spec.defaultValue, 'B')
})

test('maps replaceImage (crop / cutout / replace) as a covering image edit', () => {
  const mapped = mapSaveRequest({
    imageEdits: [
      {
        kind: 'replaceImage',
        pageIndex: 0,
        oldRect: [0, 0, 100, 100],
        rect: [10, 10, 90, 90],
        image: 'aGVsbG8=',
      },
    ],
  })
  assert.deepEqual(mapped.unsupported, [])
  assert.equal(mapped.edits.length, 0)
  assert.equal(mapped.imageEdits.length, 1)
  assert.equal(mapped.imageEdits[0].kind, 'replaceImage')
  assert.deepEqual(mapped.imageEdits[0].rect, [10, 10, 90, 90])
})

test('maps date form fields as text instead of refusing the save', () => {
  const mapped = mapSaveRequest({
    formFields: [
      {
        name: 'dueDate',
        kind: 'text',
        pageIndex: 0,
        rect: [10, 20, 120, 40],
        dateFormat: 'yyyy-mm-dd',
      },
    ],
  })
  assert.deepEqual(mapped.unsupported, [])
  const field = mapped.edits.find((edit) => edit.spec?.name === 'dueDate')
  assert.equal(field.kind, 'formfield')
  assert.equal(field.spec.fieldType, 'text')
})

test('maps rotations / deletions / page order / blanks to PageOps', () => {
  const mapped = mapSaveRequest({
    rotations: [{ pageIndex: 1, delta: 90 }],
    deletedPages: [2],
    pageOrder: [0, 1],
    blankPages: [{ pageIndex: 3, width: 300, height: 400 }],
  })
  assert.deepEqual(mapped.unsupported, [])
  assert.deepEqual(mapped.pageOps, [
    { op: 'rotate', pages: [2], degrees: 90 },
    { op: 'delete', pages: [3] },
    { op: 'order', pages: [1, 2] },
    { op: 'insertBlank', at: 4, width: 300, height: 400 },
  ])
})

test('maps attachment add/remove and metadata', () => {
  const mapped = mapSaveRequest({
    attachments: {
      add: [{ name: 'a.txt', bytesBase64: Buffer.from('hi').toString('base64'), description: 'note' }],
      remove: ['old.txt'],
    },
    metadata: { title: 'T', author: 'A', keywords: ['x', 'y'] },
  })
  assert.deepEqual(mapped.unsupported, [])
  assert.equal(mapped.attachments.add[0].name, 'a.txt')
  assert.equal(new TextDecoder().decode(mapped.attachments.add[0].bytes), 'hi')
  assert.deepEqual(mapped.attachments.remove, ['old.txt'])
  assert.deepEqual(mapped.metadata, { title: 'T', author: 'A', keywords: ['x', 'y'] })
})

test('maps text edits / visible inserts / invisible OCR inserts / image inserts', () => {
  const mapped = mapSaveRequest({
    textEdits: [
      {
        pageIndex: 0,
        rect: [10, 10, 100, 30],
        oldText: 'old',
        newText: 'new',
        fontSize: 12,
        newFontSize: 14,
        newColor: [255, 0, 0],
      },
    ],
    textInserts: [
      { pageIndex: 0, origin: [20, 50], text: 'visible', fontSize: 12, color: [0, 0, 0] },
      { pageIndex: 0, origin: [20, 80], text: 'hidden', fontSize: 10, color: [0, 0, 0], invisible: true },
    ],
    imageEdits: [
      { kind: 'insertImage', pageIndex: 0, rect: [10, 100, 60, 150], image: 'AAAA', layer: 'aboveText' },
    ],
  })
  assert.deepEqual(mapped.unsupported, [])
  assert.equal(mapped.textEdits.length, 1)
  assert.equal(mapped.textEdits[0].oldText, 'old')
  assert.equal(mapped.edits.some((edit) => edit.text === 'new'), false)
  assert.equal(mapped.textInserts.length, 2)
  assert.equal(mapped.textInserts[1].invisible, true)
  assert.equal(mapped.imageEdits.length, 1)
  assert.equal(mapped.imageEdits[0].kind, 'insertImage')
  assert.equal(mapped.edits.some((edit) => edit.kind === 'text' || edit.kind === 'image'), false)
})

test('date fields are mapped as plain text instead of rejected', () => {
  const mapped = mapSaveRequest({
    formFields: [
      {
        name: 'due',
        kind: 'text',
        pageIndex: 0,
        rect: [10, 20, 120, 40],
        dateFormat: 'yyyy-mm-dd',
        value: '2026-12-14',
      },
    ],
  })
  assert.deepEqual(mapped.unsupported, [])
  const due = mapped.edits.find((edit) => edit.spec?.name === 'due')
  assert.equal(due.spec.fieldType, 'text')
  assert.equal(due.spec.defaultValue, '2026-12-14')
})
