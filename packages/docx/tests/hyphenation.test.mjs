// 断字：settings.xml 四项的读写 + 屏幕 CSS（纯逻辑）
//
// 引擎 pin 没有断字设置的保存面，所以本地改 settings.xml（同 drawing-grid）。
// 这里锁住：默认值、解析（含 w:val="0" 的显式关闭）、写入位置（defaultTabStop 之后、
// showEnvelope 之前）、null 清空，以及 CSS 只在开启时产生。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bundleEntry } from './editor-harness.mjs'

const { parseHyphenation, applyHyphenation, hyphenationCss, hyphenationXml, DEFAULT_HYPHENATION } =
  await bundleEntry('src/editor/hyphenation.ts', 'hyphenation')

const SETTINGS = `<?xml version="1.0" encoding="UTF-8"?>
<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:defaultTabStop w:val="420"/><w:showEnvelope w:val="1"/><w:compat/></w:settings>`

test('默认值：不自动断字、无上限、0.25 英寸断字区、断大写', () => {
  assert.deepEqual(DEFAULT_HYPHENATION, { auto: false, limit: 0, zoneTwips: 360, caps: true })
})

test('解析：没声明任何一项时 undefined；w:val="0" 算关闭', () => {
  assert.equal(parseHyphenation('<w:settings/>'), undefined)
  const parsed = parseHyphenation(
    '<w:settings><w:autoHyphenation/><w:consecutiveHyphenLimit w:val="3"/>' +
      '<w:hyphenationZone w:val="720"/><w:doNotHyphenateCaps/></w:settings>',
  )
  assert.deepEqual(parsed, { auto: true, limit: 3, zoneTwips: 720, caps: false })
  assert.deepEqual(
    parseHyphenation('<w:settings><w:autoHyphenation w:val="0"/></w:settings>'),
    { auto: false, limit: 0, zoneTwips: 360, caps: true },
  )
})

test('写入位置：defaultTabStop 之后、showEnvelope 之前', () => {
  const out = applyHyphenation(SETTINGS, { auto: true, limit: 2, zoneTwips: 360, caps: false })
  const tab = out.indexOf('<w:defaultTabStop')
  const auto = out.indexOf('<w:autoHyphenation')
  const env = out.indexOf('<w:showEnvelope')
  assert.ok(tab >= 0 && auto > tab && env > auto, out)
  assert.match(out, /<w:consecutiveHyphenLimit w:val="2"\/>/)
  assert.match(out, /<w:hyphenationZone w:val="360"\/>/)
  assert.match(out, /<w:doNotHyphenateCaps\/>/)
})

test('再次应用替换旧值，null 清空四项', () => {
  const once = applyHyphenation(SETTINGS, { auto: true, limit: 4, zoneTwips: 480, caps: true })
  const twice = applyHyphenation(once, { auto: false, limit: 0, zoneTwips: 200, caps: true })
  assert.equal((twice.match(/<w:autoHyphenation/g) ?? []).length, 1)
  assert.match(twice, /<w:autoHyphenation w:val="0"\/>/)
  const cleared = applyHyphenation(twice, null)
  assert.doesNotMatch(cleared, /<w:autoHyphenation|<w:consecutiveHyphenLimit|<w:hyphenationZone|<w:doNotHyphenateCaps/)
  assert.match(cleared, /<w:defaultTabStop/)
})

test('xml 片段：关闭时写 val=0，上限 0 不写，caps=true 不写 doNotHyphenateCaps', () => {
  assert.equal(
    hyphenationXml({ auto: false, limit: 0, zoneTwips: 360, caps: true }),
    '<w:autoHyphenation w:val="0"/><w:hyphenationZone w:val="360"/>',
  )
})

test('CSS：只在自动断字开启时产生，断字区换算成百分比', () => {
  assert.equal(hyphenationCss(null), '')
  assert.equal(hyphenationCss({ ...DEFAULT_HYPHENATION, auto: false }), '')
  const css = hyphenationCss({ auto: true, limit: 2, zoneTwips: 720, caps: true })
  assert.match(css, /hyphens:auto/)
  assert.match(css, /hyphenate-limit-zone:50%/)
  assert.match(css, /hyphenate-limit-chars:6 2 3/)
})
