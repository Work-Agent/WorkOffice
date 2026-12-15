// 自动更正：自定义替换表（键入时自动替换）与内置符号/引号规则
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()
const renderer = await loadRenderer()
const pref = await bundleEntry('src/editor/autocorrect-pref.ts', 'autocorrect-pref')
const ac = await bundleEntry('src/editor/editor/autocorrect.ts', 'autocorrect')

let editor
after(() => editor?.destroy())

const make = (text) => {
  editor?.destroy()
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: { type: 'doc', content: [{ type: 'docParagraph', content: [{ type: 'text', text }] }] },
  })
  return editor
}

/** 模拟在选区末尾键入一个字符（走 handleTextInput 管线） */
const typeChar = (ch) => {
  const { state, view } = editor
  const pos = state.selection.from
  const handled = view.someProp('handleTextInput', (f) => f(view, pos, pos, ch))
  if (!handled) {
    const tr = state.tr.insertText(ch, pos, pos)
    view.dispatch(tr)
  }
}

test('自定义替换表：新增/覆盖/删除，坏数据回落空', () => {
  globalThis.localStorage.removeItem('docx.autocorrectReplacements')
  assert.deepEqual(pref.customReplacements(), [])
  pref.addCustomReplacement('teh', 'the')
  pref.addCustomReplacement('  teh ', 'THE')
  assert.deepEqual(pref.customReplacements(), [{ from: 'teh', to: 'THE' }])
  pref.addCustomReplacement('', 'x')
  assert.deepEqual(pref.customReplacements(), [{ from: 'teh', to: 'THE' }])
  assert.deepEqual(pref.removeCustomReplacement('teh'), [])
  globalThis.localStorage.setItem('docx.autocorrectReplacements', '[{"from":"a"},1,{"from":"x","to":"y"}]')
  assert.deepEqual(pref.customReplacements(), [{ from: 'x', to: 'y' }])
  globalThis.localStorage.removeItem('docx.autocorrectReplacements')
})

test('customReplacementOf：整词匹配、标点触发、长词优先、CJK 可替换', () => {
  const table = [
    { from: 'teh', to: 'the' },
    { from: 'teh wrold', to: 'the world' },
    { from: '公司名', to: 'WorkStudio' },
  ]
  assert.equal(ac.customReplacementOf('teh', ' ', table)?.to, 'the')
  assert.equal(ac.customReplacementOf('say teh', ',', table)?.to, 'the')
  assert.equal(ac.customReplacementOf('teh wrold', ' ', table)?.to, 'the world')
  assert.equal(ac.customReplacementOf('xteh', ' ', table), null, '整词匹配：前面是字母不算')
  assert.equal(ac.customReplacementOf('teh', 'x', table), null, '非触发字符')
  assert.equal(ac.customReplacementOf('这是公司名', '，', table)?.to, 'WorkStudio')
})

test('键入时替换：输入空格把 teh 换成 the，空格保留', () => {
  globalThis.localStorage.removeItem('docx.autocorrectReplacements')
  pref.addCustomReplacement('teh', 'the')
  make('teh')
  editor.view.dispatch(
    editor.state.tr.setSelection(renderer.TextSelection.create(editor.state.doc, 4)),
  )
  typeChar(' ')
  assert.equal(editor.state.doc.textContent, 'the ')
  globalThis.localStorage.removeItem('docx.autocorrectReplacements')
})

test('键入时替换：关掉「键入时自动替换」总开关（symbols）就不替换', () => {
  globalThis.localStorage.removeItem('docx.autocorrectReplacements')
  pref.addCustomReplacement('teh', 'the')
  pref.setAutocorrectPref('symbols', false)
  make('teh')
  editor.view.dispatch(
    editor.state.tr.setSelection(renderer.TextSelection.create(editor.state.doc, 4)),
  )
  typeChar(' ')
  assert.equal(editor.state.doc.textContent, 'teh ')
  pref.resetAutocorrectPrefs()
  globalThis.localStorage.removeItem('docx.autocorrectReplacements')
})

test('内置规则：直引号变弯引号、(c) 变 ©，都还在', () => {
  pref.resetAutocorrectPrefs()
  make('')
  editor.view.dispatch(
    editor.state.tr.setSelection(renderer.TextSelection.create(editor.state.doc, 1)),
  )
  typeChar('"')
  assert.equal(editor.state.doc.textContent, '\u201c')

  make('(c')
  editor.view.dispatch(
    editor.state.tr.setSelection(renderer.TextSelection.create(editor.state.doc, 3)),
  )
  typeChar(')')
  assert.equal(editor.state.doc.textContent, '\u00a9')
})
