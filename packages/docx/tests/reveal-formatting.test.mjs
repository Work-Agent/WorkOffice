// 显示格式：光标处格式 → 标签/值对（纯逻辑）
//
// 对话框只读 `RibbonFormatState`；这里锁住：字体样式名、样式名回落链、对齐/缩进/间距
// 的取值，以及「没设置的行不出现」。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bundleEntry } from './editor-harness.mjs'

const { revealedFormatting, revealedStyleName, fontStyleKey } = await bundleEntry(
  'src/editor/components/RevealFormattingDialog.tsx',
  'reveal-formatting',
)

const format = {
  bold: true,
  italic: false,
  underline: true,
  textColor: 'c00000',
  fontFamily: '宋体',
  fontSizePt: 12,
  align: 'center',
  bidi: false,
  indentLeft: 720,
  indentRight: 0,
  spaceBefore: 120,
  spaceAfter: 240,
  lineSpacing: 1.5,
  paraStyleId: 'Normal',
}

test('字体样式名：粗体 / 斜体 / 粗斜 / 常规', () => {
  assert.equal(fontStyleKey({ bold: true, italic: false }), 'appFontBold')
  assert.equal(fontStyleKey({ bold: false, italic: true }), 'appFontItalic')
  assert.equal(fontStyleKey({ bold: true, italic: true }), 'appFontBoldItalic')
  assert.equal(fontStyleKey({ bold: false, italic: false }), 'appFontRegular')
})

test('样式名：文件里的名字优先，其次内置名，最后样式 ID', () => {
  const styles = new Map([['Custom', { name: '我的样式' }]])
  assert.equal(revealedStyleName('Custom', styles), '我的样式')
  assert.equal(revealedStyleName('Heading1', styles), 'heading 1')
  assert.equal(revealedStyleName('Nope', styles), 'Nope')
  assert.equal(revealedStyleName(null, styles), '')
})

test('字体行：字体/字号/样式/下划线/颜色', () => {
  const { font } = revealedFormatting(format, '正文', (twips) => `${twips}tw`)
  assert.deepEqual(font, [
    ['appFontDialogTitle', '宋体'],
    ['appFontSizeLabel', '12 pt'],
    ['appFontStyleLabel', ['appFontBold']],
    ['appUnderline', '✓'],
    ['appFontColor', '#c00000'],
  ])
})

test('段落行：样式/对齐/缩进/间距/行距', () => {
  const { paragraph } = revealedFormatting(format, '正文', (twips) => `${twips}tw`)
  assert.deepEqual(paragraph, [
    ['ribbonPbStyle', '正文'],
    ['appAlignment', ['appAlignCenter']],
    ['appIndentLeft', '720tw'],
    ['appIndentRight', '0tw'],
    ['appSpaceBefore', '6 pt'],
    ['appSpaceAfter', '12 pt'],
    ['appLineSpacingLabel', '1.5'],
  ])
})

test('未设置的行不出现；RTL 段落默认右对齐', () => {
  const { font, paragraph } = revealedFormatting(
    {
      ...format,
      bold: false,
      underline: false,
      textColor: null,
      align: null,
      bidi: true,
      lineSpacing: null,
    },
    '正文',
    (twips) => `${twips}tw`,
  )
  assert.deepEqual(
    font.map(([label]) => label),
    ['appFontDialogTitle', 'appFontSizeLabel', 'appFontStyleLabel'],
  )
  assert.deepEqual(paragraph[1], ['appAlignment', ['appAlignRight']])
  assert.equal(paragraph.some(([label]) => label === 'appLineSpacingLabel'), false)
})
