import assert from 'node:assert/strict'
import test from 'node:test'
import {
  REDACT_PATTERNS,
  findRedactions,
  maskText,
  patternById,
} from '../dist/shared/redact-patterns.mjs'

function entry(text, extra = {}) {
  return {
    text,
    lower: text.toLowerCase(),
    items: [
      {
        start: 0,
        end: text.length,
        x: 10,
        y: 100,
        w: 500,
        h: 10,
        ...extra,
      },
    ],
  }
}

test('finds email / mobile / ipv4 with proportional rects', () => {
  const text = 'mail me@example.com or call 13800138000, host 192.168.1.10'
  const matches = findRedactions(entry(text), REDACT_PATTERNS)
  const ids = matches.map((match) => match.pattern)
  assert.ok(ids.includes('email'))
  assert.ok(ids.includes('mobile'))
  assert.ok(ids.includes('ipv4'))
  for (const match of matches) {
    assert.ok(match.rects.length > 0)
    for (const rect of match.rects) {
      assert.ok(rect[0] >= 10 && rect[2] <= 510)
      assert.ok(rect[2] > rect[0])
    }
  }
})

test('finds 18-digit id card and bank card without swallowing neighbours', () => {
  const matches = findRedactions(entry('证件 110101199003071234 卡号 6222021234567890123'), [
    patternById('id-card'),
    patternById('bank-card'),
  ])
  assert.deepEqual(
    matches.map((match) => [match.pattern, match.text]),
    [
      ['id-card', '110101199003071234'],
      ['bank-card', '6222021234567890123'],
    ],
  )
})

test('selected patterns only', () => {
  const matches = findRedactions(entry('a@b.com 13800138000'), [patternById('email')])
  assert.deepEqual(matches.map((match) => match.pattern), ['email'])
})

test('maskText replaces matches with placeholders', () => {
  const masked = maskText('contact a@b.com / 13800138000')
  assert.doesNotMatch(masked, /a@b\.com/)
  assert.doesNotMatch(masked, /13800138000/)
  assert.match(masked, /\*\*\*@\*\*\*/)
})

test('empty / unmatched text yields no matches', () => {
  assert.deepEqual(findRedactions(entry('')), [])
  assert.deepEqual(findRedactions(entry('nothing sensitive here')), [])
})
