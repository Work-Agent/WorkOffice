// 中文版式 ▸ 排版选项（文档级 settings.xml）：标点压缩 / 严格禁则 / 自定义禁则表
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, bundleEntry } from './editor-harness.mjs'

installDom()

const at = await bundleEntry('src/editor/asian-typography.ts', 'asian-typography')

const SETTINGS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:zoom w:percent="100"/><w:defaultTabStop w:val="420"/><w:compat/></w:settings>`

const VALUE = {
  compressPunctuation: true,
  compressKana: false,
  strictKinsoku: true,
  customKinsoku: true,
  before: '、。」',
  after: '「（',
  lang: 'ja-JP',
}

test('默认值：全部关闭；空设置解析为 undefined，空值不产生元素', () => {
  assert.deepEqual(at.DEFAULT_ASIAN_TYPOGRAPHY, {
    compressPunctuation: false,
    compressKana: false,
    strictKinsoku: false,
    customKinsoku: false,
    before: '',
    after: '',
    lang: 'ja-JP',
  })
  assert.equal(at.parseAsianTypography(SETTINGS), undefined)
  assert.equal(at.isEmptyAsianTypography(null), true)
  assert.equal(at.isEmptyAsianTypography(at.DEFAULT_ASIAN_TYPOGRAPHY), true)
  // 全默认 → apply 不改动 settings（不写任何元素）
  const out = at.applyAsianTypography(SETTINGS, at.DEFAULT_ASIAN_TYPOGRAPHY)
  assert.equal(out, SETTINGS)
})

test('写入：标点压缩 / 严格禁则 / 自定义禁则表按 CT_Settings 顺序写进 settings.xml', () => {
  const out = at.applyAsianTypography(SETTINGS, VALUE)
  assert.match(out, /<w:characterSpacingControl w:val="compressPunctuation"\/>/)
  assert.match(out, /<w:strictFirstAndLastChars\/>/)
  assert.match(out, /<w:noLineBreaksAfter w:lang="ja-JP" w:val="「（"\/>/)
  assert.match(out, /<w:noLineBreaksBefore w:lang="ja-JP" w:val="、。」"\/>/)
  // 顺序：characterSpacingControl < strictFirstAndLastChars < noLineBreaksAfter < noLineBreaksBefore < compat(CT_Settings 后继)
  const idx = (re) => out.search(re)
  assert.ok(idx(/characterSpacingControl/) < idx(/strictFirstAndLastChars/))
  assert.ok(idx(/strictFirstAndLastChars/) < idx(/noLineBreaksAfter/))
  assert.ok(idx(/noLineBreaksAfter/) < idx(/noLineBreaksBefore/))
  assert.ok(idx(/noLineBreaksBefore/) < out.indexOf('</w:settings>'))
})

test('解析往返：写进去的每一项都读得回来', () => {
  const out = at.applyAsianTypography(SETTINGS, VALUE)
  assert.deepEqual(at.parseAsianTypography(out), VALUE)
  // 同时压缩假名 → 用 compressPunctuationAndJapaneseKana
  const kana = at.applyAsianTypography(SETTINGS, {
    ...VALUE,
    compressKana: true,
    strictKinsoku: false,
    customKinsoku: false,
  })
  assert.match(kana, /<w:characterSpacingControl w:val="compressPunctuationAndJapaneseKana"\/>/)
  assert.doesNotMatch(kana, /strictFirstAndLastChars|noLineBreaks/)
  const parsed = at.parseAsianTypography(kana)
  assert.equal(parsed.compressPunctuation, true)
  assert.equal(parsed.compressKana, true)
  assert.equal(parsed.strictKinsoku, false)
  assert.equal(parsed.customKinsoku, false)
})

test('关掉再写：元素被删掉（回到 Word 默认），不留残渣', () => {
  const written = at.applyAsianTypography(SETTINGS, VALUE)
  const cleared = at.applyAsianTypography(written, at.DEFAULT_ASIAN_TYPOGRAPHY)
  assert.doesNotMatch(cleared, /characterSpacingControl|strictFirstAndLastChars|noLineBreaks/)
  assert.equal(at.parseAsianTypography(cleared), undefined)
  // 自定义禁则全是空串也不写元素
  const emptyCustom = at.applyAsianTypography(SETTINGS, {
    ...VALUE,
    customKinsoku: true,
    before: '  ',
    after: '',
    compressPunctuation: false,
    strictKinsoku: false,
  })
  assert.doesNotMatch(emptyCustom, /noLineBreaks/)
})

test('自定义禁则表的语言缺省为 ja-JP；XML 特殊字符往返', () => {
  const out = at.applyAsianTypography(SETTINGS, {
    ...VALUE,
    lang: '',
    before: '&<>"',
  })
  assert.match(out, /w:lang="ja-JP"/)
  const back = at.parseAsianTypography(out)
  assert.equal(back.before, '&<>"')
})

test('isEmptyAsianTypography：只有自定义禁则打开但内容为空时也算空', () => {
  assert.equal(
    at.isEmptyAsianTypography({ ...at.DEFAULT_ASIAN_TYPOGRAPHY, customKinsoku: true }),
    true,
  )
  assert.equal(
    at.isEmptyAsianTypography({ ...at.DEFAULT_ASIAN_TYPOGRAPHY, customKinsoku: true, before: '、' }),
    false,
  )
})
