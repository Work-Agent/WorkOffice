// 字体替换（文件 ▸ 字体替换…）：本机替身 + 「永久替换」的状态机与编辑器一侧
//
// 这条链有三段，各自能坏：
//   1. 本机替身（font-substitutes）：把替身注册成缺字体名下的 FontFace，记在 localStorage；
//      jsdom 没有 FontFace，所以这里只锁「失败时返回 false、不抛、不写假状态」；
//   2. 编辑器里的转换（convert-fonts）：run 的字体槽换成替身，且是一步可撤销的历史；
//   3. 存盘要写的份额（font-conversion-history）：样式/页眉/脚注/编号/主题里的字体，
//      撤销要把它一起撤掉，否则下次保存又把旧字体名字写回去。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()

const renderer = await loadRenderer()
const { Editor } = renderer
const history = await bundleEntry('src/editor/editor/font-conversion-history.ts', 'font-history')
const convert = await bundleEntry('src/editor/editor/convert-fonts.ts', 'convert-fonts')
const substitutes = await bundleEntry('src/editor/font-substitutes.ts', 'font-substitutes')

const docWithFont = (font) => ({
  type: 'doc',
  content: [
    {
      type: 'docParagraph',
      content: [
        { type: 'text', text: 'hello', marks: [{ type: 'docTextStyle', attrs: { font } }] },
        { type: 'text', text: ' plain' },
      ],
    },
  ],
})

test('转换状态：第一次替换进 pending，保存前都要写', () => {
  const state = history.withFontsConverted(null, { 'Missing A': 'Arial' })
  assert.deepEqual(state, { pending: { 'Missing A': 'Arial' }, written: [] })
  assert.equal(history.fontsToWrite(state), true)
  assert.equal(history.fontsToWrite(null), false)
})

test('转换状态：再换一个字体会并进 pending，撤销一个只回退那一个', () => {
  let state = history.withFontsConverted(null, { 'Missing A': 'Arial' })
  state = history.withFontsConverted(state, { 'Missing B': 'Calibri' })
  assert.deepEqual(state.pending, { 'Missing A': 'Arial', 'Missing B': 'Calibri' })
  state = history.withFontsReverted(state, { 'Missing A': 'Arial' })
  assert.deepEqual(state.pending, { 'Missing B': 'Calibri' })
  assert.equal(history.fontsToWrite(state), true)
  state = history.withFontsReverted(state, { 'Missing B': 'Calibri' })
  assert.equal(state, null, '全撤干净后不再有待写入的东西')
})

test('转换状态：已经保存写过的转换，撤销后要留一笔“存盘时换回去”', () => {
  // 模拟：转换 → 保存（引擎回报已写的条目）→ 撤销
  const converted = history.withFontsConverted(null, { 'Missing A': 'Arial' })
  const fonts = { 'Missing A': 'Arial' }
  // 刚写完时 kept 指向同一张表（引擎的语义），撤销才会派生出新的 kept
  const saved = { pending: {}, written: [{ fonts, kept: fonts }] }
  assert.deepEqual(converted.pending, { 'Missing A': 'Arial' })
  assert.equal(history.fontsToWrite(saved), false, '写完就干净了')
  const reverted = history.withFontsReverted(saved, { 'Missing A': 'Arial' })
  assert.equal(history.fontsToWrite(reverted), true, '撤销后存盘要把文件里的再换回来')
  assert.deepEqual(history.fontsBeingRestored(reverted), ['Missing A'])
})

test('编辑器里替换：run 的四个字体槽都换，别的 run 不动', () => {
  const editor = new Editor({
    extensions: renderer.editorExtensions,
    content: {
      type: 'doc',
      content: [
        {
          type: 'docParagraph',
          content: [
            {
              type: 'text',
              text: 'hello',
              marks: [
                { type: 'docTextStyle', attrs: { font: 'Missing A', eastAsiaFont: 'Missing A' } },
              ],
            },
            { type: 'text', text: ' plain' },
          ],
        },
      ],
    },
  })
  assert.equal(convert.convertFontsInEditor(editor, { 'Missing A': 'Arial' }), true)
  const marks = editor.state.doc.nodeAt(1).marks
  const style = marks.find((m) => m.type.name === 'docTextStyle')
  assert.equal(style.attrs.font, 'Arial')
  assert.equal(style.attrs.eastAsiaFont, 'Arial')
  const plain = editor.state.doc.nodeAt(6)
  assert.equal(plain.marks.length, 0, '没有该字体的 run 不新增格式')
  editor.destroy()
})

test('编辑器里替换：没有匹配字体时返回 false，文档不变', () => {
  const editor = new Editor({ extensions: renderer.editorExtensions, content: docWithFont('Arial') })
  assert.equal(convert.convertFontsInEditor(editor, { 'Missing A': 'Calibri' }), false)
  // 内容与字体不变（转换在历史里仍是一步，样式/页眉里的字体要到保存时才换）
  assert.equal(editor.state.doc.textContent, 'hello plain')
  const style = editor.state.doc.nodeAt(1).marks.find((m) => m.type.name === 'docTextStyle')
  assert.equal(style.attrs.font, 'Arial')
  editor.destroy()
})

test('本机替身：没有 FontFace 支持的运行环境里安全失败，不写状态', async () => {
  assert.equal(substitutes.fontSubstituteOf('Missing A'), null)
  const ok = await substitutes.setFontSubstitute('Missing A', 'Arial')
  assert.equal(ok, false, 'jsdom 没有 FontFace：不能假装装上了')
  assert.equal(substitutes.fontSubstituteOf('Missing A'), null)
  // 交回默认（null）永远是成功的空操作
  assert.equal(await substitutes.setFontSubstitute('Missing A', null), true)
})
