import assert from 'node:assert/strict'
import test from 'node:test'
import {
  UNREAD_CHAR,
  countUnread,
  hasUnread,
  repairUnread,
} from '../dist/shared/unread-chars.mjs'

test('UNREAD_CHAR matches null bytes and replacement chars, not whitespace', () => {
  assert.ok(UNREAD_CHAR.test('\u0000'))
  assert.ok(UNREAD_CHAR.test('\ufffd'))
  assert.ok(!UNREAD_CHAR.test('\n'))
  assert.ok(!UNREAD_CHAR.test('\t'))
  assert.ok(!UNREAD_CHAR.test('文'))
})

test('countUnread counts unreadable glyphs only', () => {
  assert.equal(countUnread('abc'), 0)
  assert.equal(countUnread('a\u0000b\ufffdc'), 2)
  assert.equal(countUnread('a\tb\nc'), 0)
  assert.equal(hasUnread('a\ufffd'), true)
})

test('repairUnread fills unread glyphs from the engine reading', () => {
  assert.equal(repairUnread('a\u0000c', 'abc'), 'abc')
  assert.equal(repairUnread('a c', 'a b c'), 'a bc')
})

test('repairUnread puts back glyphs the view dropped', () => {
  assert.equal(repairUnread('ac', 'abc'), 'abc')
  assert.equal(repairUnread('a  c', 'ab  c'), 'a  bc')
})

test('repairUnread refuses readings that do not line up', () => {
  assert.equal(repairUnread('abc', 'abcdef'), null)
  assert.equal(repairUnread('abc', 'abd'), null)
  assert.equal(repairUnread('', 'abc'), null)
})

test('repairUnread keeps the view text when nothing was dropped', () => {
  assert.equal(repairUnread('abc', 'abc'), 'abc')
})
