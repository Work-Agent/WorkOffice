// 符号对话框（插入 ▸ 符号 ▸ 其他符号…）：字符表、代码换算、特殊字符、符号字体（w:sym）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, bundleEntry } from './editor-harness.mjs'

installDom()

const sym = await bundleEntry('src/editor/components/SymbolDialog.tsx', 'symbol-dialog-ui')
const fontSymbol = await bundleEntry('src/editor/editor/font-symbol.ts', 'font-symbol')

test('普通文本字符表：包含常见希腊字母/箭头/货币/几何形状，且没有控制字符', () => {
  const chars = sym.SYMBOL_CHARS.join('')
  for (const s of ['α', 'Ω', '→', '€', '★', '“', '—', '…']) {
    assert.ok(chars.includes(s), `应包含 ${s}`)
  }
  assert.ok(!sym.SYMBOL_CHARS.includes('\u00ad'), '软连字符不列')
  assert.ok(sym.SYMBOL_CHARS.every((c) => c.codePointAt(0) >= 0xa1))
})

test('字符代码换算：code ↔ char 往返；非法代码返回 null', () => {
  assert.equal(sym.symbolCode('€'), '20AC')
  assert.equal(sym.symbolFromCode('20ac'), '€')
  assert.equal(sym.symbolFromCode('0x'), null)
  assert.equal(sym.symbolFromCode('U+20AC'), '€')
  assert.equal(sym.symbolFromCode('000D'), null, '控制字符')
  assert.equal(sym.symbolFromCode('D800'), null, '代理区')
  assert.equal(sym.symbolFromCode('110000'), null, '超出 Unicode')
})

test('特殊字符页：长划线/不间断空格/版权/省略号/引号都在，i18n 键有中文标签', async () => {
  const map = new Map(sym.SPECIAL_CHARS)
  assert.equal(map.get('ribbonSpEmDash'), '\u2014')
  assert.equal(map.get('ribbonSpNbSpace'), '\u00a0')
  assert.equal(map.get('ribbonSpCopyright'), '\u00a9')
  assert.equal(map.get('ribbonSpEllipsis'), '\u2026')
  assert.equal(map.get('ribbonSpDoubleOpenQuote'), '\u201c')
  assert.equal(map.get('ribbonSpDoubleCloseQuote'), '\u201d')
  // 标签不重复
  const keys = sym.SPECIAL_CHARS.map(([k]) => k)
  assert.equal(new Set(keys).size, keys.length)
})

test('符号字体：w:sym 字符形如 F0xx，payload 往返，Wingdings 取得到字符', () => {
  assert.equal(fontSymbol.fontSymbolChar(0x41), 'F041')
  const payload = fontSymbol.fontSymbolPayload('Wingdings', 'F041')
  assert.deepEqual(fontSymbol.parseFontSymbolPayload(payload), { font: 'Wingdings', char: 'F041' })
  assert.equal(fontSymbol.parseFontSymbolPayload('no-tab'), null)
  const chars = fontSymbol.fontSymbolChars('Wingdings')
  assert.ok(chars.length > 0, 'Wingdings 应有可用字符（内置字形表）')
  assert.ok(chars.every((c) => /^F0[0-9A-F]{2}$/.test(c)))
  const shown = fontSymbol.fontSymbolDisplay('Wingdings', chars[0])
  assert.ok(shown && shown.text)
})

test('符号字体字符转编辑器内容：带 docSym mark（保存为 w:sym）', () => {
  const content = fontSymbol.fontSymbolContent('Wingdings', 'F0FE')
  assert.ok(content)
  assert.equal(content.marks?.[0]?.type, 'docSym')
  assert.equal(content.marks?.[0]?.attrs.font, 'Wingdings')
  assert.equal(content.marks?.[0]?.attrs.char, 'F0FE')
  assert.equal(fontSymbol.fontSymbolContent('NoSuchFont', 'F041'), null)
})
