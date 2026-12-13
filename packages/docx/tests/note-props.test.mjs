// 脚注/尾注选项：settings.xml 的 w:footnotePr / w:endnotePr（纯逻辑）
//
// 引擎 pin 能解析这两项（`NoteProps`），但保存面没有写入口，所以本地按
// `drawing-grid.ts` 的手法直接改 settings.xml。这里锁住：
//   - 默认值（脚注页底 + 阿拉伯数字；尾注文档结尾 + 小写罗马）；
//   - 与默认相同的字段不写（文件保持精简），写出的元素在 CT_Settings 的位置；
//   - 再次应用替换旧的元素、null 删除元素。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bundleEntry } from './editor-harness.mjs'

const {
  defaultNoteProps,
  notePropsValue,
  notePropsOf,
  notePropsXml,
  applyNoteProps,
  notePosOptions,
  noteNumSample,
} = await bundleEntry('src/editor/note-props.ts', 'note-props')

test('默认值：脚注页底/阿拉伯数字，尾注文档结尾/小写罗马', () => {
  assert.deepEqual(defaultNoteProps('footnote'), {
    pos: 'pageBottom',
    numFmt: 'decimal',
    numStart: 1,
    numRestart: 'continuous',
  })
  assert.deepEqual(defaultNoteProps('endnote'), {
    pos: 'docEnd',
    numFmt: 'lowerRoman',
    numStart: 1,
    numRestart: 'continuous',
  })
})

test('缺省填充：文件里没写的字段取默认值', () => {
  assert.deepEqual(notePropsValue('footnote', { numStart: 5 }), {
    pos: 'pageBottom',
    numFmt: 'decimal',
    numStart: 5,
    numRestart: 'continuous',
  })
  assert.deepEqual(notePropsValue('endnote', undefined), defaultNoteProps('endnote'))
})

test('与默认相同的字段不写', () => {
  assert.deepEqual(notePropsOf(defaultNoteProps('footnote'), 'footnote'), {
    pos: 'pageBottom',
  })
  assert.deepEqual(
    notePropsOf(
      { pos: 'beneathText', numFmt: 'lowerLetter', numStart: 3, numRestart: 'eachPage' },
      'footnote',
    ),
    { pos: 'beneathText', numFmt: 'lowerLetter', numStart: 3, numRestart: 'eachPage' },
  )
})

test('元素文本：pos / numFmt / numStart / numRestart，按 schema 顺序', () => {
  assert.equal(
    notePropsXml('footnote', {
      pos: 'beneathText',
      numFmt: 'upperRoman',
      numStart: 2,
      numRestart: 'eachSect',
    }),
    '<w:footnotePr><w:pos w:val="beneathText"/><w:numFmt w:val="upperRoman"/>' +
      '<w:numStart w:val="2"/><w:numRestart w:val="eachSect"/></w:footnotePr>',
  )
  // numStart 1 是默认值，不写；空设置不产生元素
  assert.equal(notePropsXml('endnote', { pos: 'docEnd' }), '<w:endnotePr><w:pos w:val="docEnd"/></w:endnotePr>')
  assert.equal(notePropsXml('endnote', {}), '')
})

const SETTINGS = `<?xml version="1.0" encoding="UTF-8"?>
<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:defaultTabStop w:val="420"/><w:compat><w:compatSetting w:name="x"/></w:compat>
<w:rsids><w:rsidRoot w:val="00A"/></w:rsids></w:settings>`

test('写入位置：插在 compat 之前（CT_Settings 顺序）', () => {
  const out = applyNoteProps(SETTINGS, { pos: 'beneathText' }, null)
  assert.match(
    out,
    /<w:footnotePr><w:pos w:val="beneathText"\/><\/w:footnotePr><w:compat>/,
  )
  assert.doesNotMatch(out, /<w:endnotePr>/)
})

test('再次应用替换旧元素，不重复', () => {
  const once = applyNoteProps(SETTINGS, { pos: 'beneathText', numStart: 4 }, { pos: 'sectEnd' })
  const twice = applyNoteProps(once, { pos: 'pageBottom' }, { pos: 'docEnd', numFmt: 'decimal' })
  assert.equal((twice.match(/<w:footnotePr>/g) ?? []).length, 1)
  assert.equal((twice.match(/<w:endnotePr>/g) ?? []).length, 1)
  assert.match(twice, /<w:footnotePr><w:pos w:val="pageBottom"\/><\/w:footnotePr>/)
  assert.match(twice, /<w:endnotePr><w:pos w:val="docEnd"\/><w:numFmt w:val="decimal"\/><\/w:endnotePr>/)
})

test('null 删除元素（回到 Word 默认）', () => {
  const once = applyNoteProps(SETTINGS, { pos: 'beneathText' }, { pos: 'sectEnd' })
  const cleared = applyNoteProps(once, null, null)
  assert.doesNotMatch(cleared, /<w:footnotePr>|<w:endnotePr>/)
  assert.match(cleared, /<w:compat>/)
})

test('位置选项按种类区分；编号样例可读', () => {
  assert.deepEqual(notePosOptions('footnote'), ['pageBottom', 'beneathText'])
  assert.deepEqual(notePosOptions('endnote'), ['docEnd', 'sectEnd'])
  assert.equal(noteNumSample('decimal', 3), '3')
  assert.equal(noteNumSample('lowerRoman', 4), 'iv')
})
