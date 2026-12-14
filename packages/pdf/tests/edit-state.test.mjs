import assert from 'node:assert/strict'
import test from 'node:test'
import {
  canRedo,
  canUndo,
  createEditState,
  editReducer,
  initialFormState,
  isDirty,
} from '../dist/shared/edit-state.mjs'
import { DEFAULT_STYLE } from '../dist/shared/annotations.mjs'

function edit(id, page = 1) {
  return {
    id,
    kind: 'markup',
    markup: 'highlight',
    page,
    author: 'a',
    createdAt: 1,
    style: { ...DEFAULT_STYLE },
    rects: [[0, 0, 10, 10]],
  }
}

test('add / update / remove with undo and redo', () => {
  let state = createEditState('Alice')
  assert.equal(state.author, 'Alice')
  assert.equal(isDirty(state), false)

  state = editReducer(state, { type: 'add', edit: edit('a') })
  state = editReducer(state, { type: 'add', edit: edit('b') })
  assert.equal(state.edits.length, 2)
  assert.equal(canUndo(state), true)

  state = editReducer(state, { type: 'update', id: 'a', patch: { style: { opacity: 0.3 } } })
  assert.equal(state.edits[0].style.opacity, 0.3)

  state = editReducer(state, { type: 'undo' })
  assert.equal(state.edits[0].style.opacity, DEFAULT_STYLE.opacity)
  assert.equal(canRedo(state), true)

  state = editReducer(state, { type: 'redo' })
  assert.equal(state.edits[0].style.opacity, 0.3)

  state = editReducer(state, { type: 'remove', id: 'b' })
  assert.deepEqual(state.edits.map((item) => item.id), ['a'])
  state = editReducer(state, { type: 'undo' })
  assert.equal(state.edits.length, 2)
})

test('clear by page and full reset', () => {
  let state = createEditState()
  state = editReducer(state, { type: 'add', edit: edit('a', 1) })
  state = editReducer(state, { type: 'add', edit: edit('b', 2) })
  assert.equal(editReducer(state, { type: 'clear', page: 1 }).edits.length, 1)
  assert.equal(editReducer(state, { type: 'clear' }).edits.length, 0)
  assert.equal(isDirty(editReducer(state, { type: 'reset' })), false)
})

test('unknown update id is a no-op', () => {
  let state = createEditState()
  state = editReducer(state, { type: 'add', edit: edit('a') })
  const same = editReducer(state, { type: 'update', id: 'nope', patch: { text: 'x' } })
  assert.equal(same, state)
  assert.equal(editReducer(state, { type: 'remove', id: 'nope' }), state)
})

test('form values are keyed by field and survive unrelated edits', () => {
  let state = createEditState()
  state = editReducer(state, { type: 'form', value: { field: 'name', type: 'text', value: 'Ada' } })
  state = editReducer(state, { type: 'form', value: { field: 'agree', type: 'checkbox', value: true } })
  assert.equal(state.form.name.value, 'Ada')
  assert.equal(isDirty(state), true)
  assert.equal(editReducer(state, { type: 'clearForm' }).form.name, undefined)
})

test('initialFormState covers text / checkbox / radio / choice', () => {
  const form = initialFormState([
    { name: 'name', type: 'text', value: 'old', widgets: [] },
    { name: 'agree', type: 'checkbox', value: true, widgets: [] },
    { name: 'pick', type: 'radio', value: 'A', options: ['A', 'B'], widgets: [] },
    { name: 'list', type: 'dropdown', value: ['x'], options: ['x', 'y'], widgets: [] },
  ])
  assert.deepEqual(form.name, { field: 'name', type: 'text', value: 'old' })
  assert.deepEqual(form.agree, { field: 'agree', type: 'checkbox', value: true })
  assert.deepEqual(form.pick, { field: 'pick', type: 'radio', value: 'A' })
  assert.deepEqual(form.list, { field: 'list', type: 'choice', value: 'x' })
})

test('remap rewrites page numbers and invalidates undo history', () => {
  let state = createEditState()
  state = editReducer(state, { type: 'add', edit: edit('a', 1) })
  state = editReducer(state, { type: 'add', edit: edit('b', 2) })
  state = editReducer(state, { type: 'remap', mapping: { 1: null, 2: 1 } })
  assert.deepEqual(state.edits.map((item) => [item.id, item.page]), [['b', 1]])
  assert.equal(canUndo(state), false)
})

test('formPrune drops values whose fields no longer exist', () => {
  let state = createEditState()
  state = editReducer(state, { type: 'form', value: { field: 'a', type: 'text', value: 'x' } })
  state = editReducer(state, { type: 'form', value: { field: 'b', type: 'text', value: 'y' } })
  const pruned = editReducer(state, { type: 'formPrune', fields: ['b'] })
  assert.deepEqual(Object.keys(pruned.form), ['b'])
  assert.equal(editReducer(state, { type: 'formPrune', fields: ['a', 'b'] }), state)
})
