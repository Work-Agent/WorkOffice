import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

// rubric.ts is pure spec math; bundle it and pin the blocking/advisory split the
// SKILL relies on (only blocking findings may trigger an apply round).
const entry = fileURLToPath(new URL('../src/shared/rubric.ts', import.meta.url))
const [bundle] = (
  await build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, platform: 'neutral' })
).outputFiles
const { rubricFindings, findingSeverity } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.text, 'utf8').toString('base64')
)

const run = (paragraphs, extra = {}) => [
  { type: 'text', x: 0, y: 0, w: 400, h: 100, paragraphs, ...extra },
]

const para = (text, color = '#000000', sizePt = 18) => ({
  runs: [{ text, color, sizePt }],
})

test('low contrast is blocking, dense copy is blocking, extra levels are advisory', () => {
  const contrast = rubricFindings(run([para('看不清的字', '#eeeeee', 12)]), '#ffffff')
  assert.equal(contrast.length, 1)
  assert.match(contrast[0], /对比度不足/)
  assert.equal(findingSeverity(contrast[0]), 'blocking')

  const dense = rubricFindings(run([para('字'.repeat(800))]), '#ffffff')
  assert.ok(dense.some((f) => f.startsWith('本页文字')))
  assert.equal(findingSeverity(dense.find((f) => f.startsWith('本页文字'))), 'blocking')

  assert.equal(findingSeverity('字号层级 7 种，超过建议上限 6（每页最多 3–4 级）'), 'advisory')
  assert.equal(findingSeverity('段落过多（9 段，建议 ≤ 8）'), 'advisory')
})

test('empty text elements are blocking', () => {
  const findings = rubricFindings(run([{ runs: [{ text: '  ', color: '#000000', sizePt: 18 }] }]))
  assert.ok(findings.some((f) => f.includes('空文本元素')))
  assert.equal(findingSeverity(findings.find((f) => f.includes('空文本元素'))), 'blocking')
})

test('font-size levels beyond the cap stay advisory', () => {
  const paragraphs = [12, 14, 16, 18, 20, 24, 28].map((size) => para('样例', '#000000', size))
  const findings = rubricFindings(run(paragraphs), '#ffffff')
  const level = findings.find((f) => f.startsWith('字号层级'))
  assert.ok(level)
  assert.equal(findingSeverity(level), 'advisory')
})
