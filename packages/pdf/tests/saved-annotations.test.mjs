import assert from 'node:assert/strict'
import test from 'node:test'
import { savedAnnotationLabelKey, savedAnnotationOf } from '../dist/shared/saved-annotations.mjs'

test('maps markup quad points to rects and keeps text/author/date/color', () => {
  const saved = savedAnnotationOf(
    {
      id: '12R',
      annotationType: 9,
      subtype: 'Highlight',
      quadPoints: [10, 20, 110, 20, 10, 40, 110, 40],
      contentsObj: { str: 'note text' },
      titleObj: { str: 'Alice' },
      modificationDate: 'D:20260102103000Z',
      color: [255, 204, 0],
    },
    2,
  )
  assert.equal(saved.id, '12R')
  assert.equal(saved.page, 2)
  assert.equal(saved.kind, 'highlight')
  assert.equal(saved.text, 'note text')
  assert.equal(saved.author, 'Alice')
  assert.deepEqual(saved.rects, [[10, 20, 110, 40]])
  assert.deepEqual(saved.color, [1, 0.8, 0])
  assert.ok(saved.modifiedAt > 0)
})

test('maps note / free text / stamp / ink and falls back to subtype', () => {
  assert.equal(savedAnnotationOf({ annotationType: 1, rect: [0, 0, 20, 20] }, 1).kind, 'note')
  assert.equal(savedAnnotationOf({ subtype: 'FreeText', rect: [0, 0, 20, 20] }, 1).kind, 'text')
  assert.equal(savedAnnotationOf({ annotationType: 13, rect: [0, 0, 20, 20], contents: 'APPROVED' }, 1).kind, 'stamp')
  assert.equal(savedAnnotationOf({ annotationType: 15, rect: [0, 0, 20, 20] }, 1).kind, 'ink')
})

test('link / popup / widget annotations are ignored', () => {
  assert.equal(savedAnnotationOf({ annotationType: 2, rect: [0, 0, 10, 10] }, 1), null)
  assert.equal(savedAnnotationOf({ annotationType: 19, rect: [0, 0, 10, 10] }, 1), null)
  assert.equal(savedAnnotationOf({ annotationType: 20, rect: [0, 0, 10, 10] }, 1), null)
})

test('unknown annotations without text are skipped', () => {
  assert.equal(savedAnnotationOf({ annotationType: 99, rect: [0, 0, 10, 10] }, 1), null)
  const saved = savedAnnotationOf({ annotationType: 99, rect: [0, 0, 10, 10], contents: 'x' }, 1)
  assert.equal(saved.kind, 'unknown')
  assert.equal(saved.text, 'x')
})

test('label keys are stable for the i18n dictionary', () => {
  assert.equal(savedAnnotationLabelKey('highlight'), 'savedAnnotHighlight')
  assert.equal(savedAnnotationLabelKey('unknown'), 'savedAnnotUnknown')
})
