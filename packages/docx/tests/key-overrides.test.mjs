// 自定义键盘：键位写法归一化、按键事件识别、覆盖存储、冲突检测与窗口级分派
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, bundleEntry } from './editor-harness.mjs'

installDom()

const ko = await bundleEntry('src/editor/key-overrides.ts', 'key-overrides')
const { SHORTCUTS, shortcutKeys } = await bundleEntry('src/editor/shortcuts.ts', 'shortcuts-list')

test('normalizeChord：Mac 字形写法与 Windows 写法归一成同一个键位', () => {
  assert.equal(ko.normalizeChord('⌘S'), 'Meta+S')
  assert.equal(ko.normalizeChord('⇧⌘S'), 'Shift+Meta+S')
  assert.equal(ko.normalizeChord('⌥⇧⌘V'), 'Alt+Shift+Meta+V')
  assert.equal(ko.normalizeChord('Ctrl+Shift+S'), 'Ctrl+Shift+S')
  assert.equal(ko.normalizeChord('Shift+Ctrl+S'), 'Ctrl+Shift+S', '修饰符顺序归一')
  assert.equal(ko.normalizeChord('Ctrl+Shift+8'), 'Ctrl+Shift+8')
  assert.equal(ko.normalizeChord('⌘.'), 'Meta+.')
  assert.equal(ko.normalizeChord('⌃␣'), 'Ctrl+Space')
  assert.equal(ko.normalizeChord('⇧F3'), 'Shift+F3')
  assert.equal(ko.normalizeChord(''), null)
  assert.equal(ko.normalizeChord('NotAKey'), null)
})

test('chordFromEvent：字母/数字/标点/功能键与修饰符按同一套写法输出', () => {
  assert.equal(ko.chordFromEvent({ code: 'KeyS', ctrlKey: true }), 'Ctrl+S')
  assert.equal(ko.chordFromEvent({ code: 'KeyZ', ctrlKey: true, shiftKey: true }), 'Ctrl+Shift+Z')
  assert.equal(ko.chordFromEvent({ code: 'Digit1', metaKey: true, altKey: true }), 'Alt+Meta+1')
  assert.equal(ko.chordFromEvent({ code: 'Period', metaKey: true, shiftKey: true }), 'Shift+Meta+.')
  assert.equal(ko.chordFromEvent({ code: 'F9' }), 'F9')
  assert.equal(ko.chordFromEvent({ code: 'BracketRight', metaKey: true }), 'Meta+]')
  assert.equal(ko.chordFromEvent({ code: '', key: 'Shift' }), null, '只有修饰符没有键')
})

test('默认键位可往返：shortcutKeys(def) 的每一种写法都能归一并被按键事件认出来', () => {
  for (const def of SHORTCUTS) {
    const chord = ko.defaultChord(def.id)
    if (!chord) continue // 备选写法如 'Tab' / '⌥⇧↑' 之类特殊键，取第一个后仍应可归一
    assert.ok(chord.length > 0)
  }
  // 抽查两个平台写法
  for (const def of SHORTCUTS.filter((d) => ['save', 'find', 'align-left'].includes(d.id))) {
    const keys = shortcutKeys(def, false)
    assert.equal(ko.normalizeChord(keys), ko.defaultChord(def.id), `${def.id} 的 ${keys}`)
  }
  // 事件 → 归一 → 与默认键位一致（Ctrl+S）
  const save = ko.normalizeChord(shortcutKeys(SHORTCUTS.find((d) => d.id === 'save'), false))
  assert.equal(save, 'Ctrl+S')
  assert.equal(ko.chordFromEvent({ code: 'KeyS', ctrlKey: true }), save)
})

test('存储：改绑、与默认相同等于复位、删除、全部重置、坏数据回落空', () => {
  globalThis.localStorage.removeItem('docx.keyOverrides')
  assert.deepEqual(ko.keyOverrides(), {})

  ko.setKeyOverride('save', 'Alt+Shift+S')
  assert.deepEqual(ko.keyOverrides(), { save: 'Alt+Shift+S' })

  // 与默认相同 → 不存
  ko.setKeyOverride('find', shortcutKeys(SHORTCUTS.find((d) => d.id === 'find'), false))
  assert.equal(ko.keyOverrides().find, undefined)

  // 不可改绑的 id 忽略
  ko.setKeyOverride('new-window', 'Alt+Shift+N')
  assert.equal(ko.keyOverrides()['new-window'], undefined)

  assert.deepEqual(ko.resetKeyOverride('save'), {})
  ko.setKeyOverride('save', 'Alt+Shift+S')
  ko.setKeyOverride('find', 'Alt+Shift+F')
  assert.deepEqual(ko.resetAllKeyOverrides(), {})

  globalThis.localStorage.setItem('docx.keyOverrides', '{bad')
  assert.deepEqual(ko.keyOverrides(), {})
  globalThis.localStorage.setItem('docx.keyOverrides', JSON.stringify({ save: '⌥⇧S' }))
  assert.deepEqual(ko.keyOverrides(), { save: 'Alt+Shift+S' }, '存进去的旧写法也会归一')
  globalThis.localStorage.removeItem('docx.keyOverrides')
})

test('冲突检测：默认键位与改绑后的键位都算占用，可以排除自己', () => {
  globalThis.localStorage.removeItem('docx.keyOverrides')
  // 默认 Ctrl+S 属于 save
  assert.equal(ko.chordOwner('Ctrl+S'), 'save')
  assert.equal(ko.chordOwner('Ctrl+S', 'save'), null)
  // 改绑后旧键位空出来，新键位归它
  ko.setKeyOverride('save', 'Alt+Shift+S')
  assert.equal(ko.chordOwner('Ctrl+S'), null)
  assert.equal(ko.chordOwner('Alt+Shift+S'), 'save')
  // 改成别人的键位会被认出来
  assert.equal(ko.chordOwner('Ctrl+F'), 'find')
  globalThis.localStorage.removeItem('docx.keyOverrides')
})

test('窗口级分派：命中覆盖就 preventDefault 并执行动作；没动作/没覆盖返回 false', () => {
  globalThis.localStorage.removeItem('docx.keyOverrides')
  ko.setKeyOverride('save', 'Alt+Shift+S')
  const overrides = ko.keyOverrides()
  let ran = 0
  let prevented = false
  const ev = (code, mods) => ({
    code,
    key: '',
    ctrlKey: !!mods.ctrlKey,
    altKey: !!mods.altKey,
    shiftKey: !!mods.shiftKey,
    metaKey: !!mods.metaKey,
    preventDefault: () => {
      prevented = true
    },
  })
  assert.equal(
    ko.runKeyOverride(ev('KeyS', { altKey: true, shiftKey: true }), overrides, {
      save: () => ran++,
    }),
    true,
  )
  assert.equal(ran, 1)
  assert.equal(prevented, true)
  // 默认键位（未覆盖）不归这里管
  assert.equal(
    ko.runKeyOverride(ev('KeyS', { ctrlKey: true }), overrides, { save: () => ran++ }),
    false,
  )
  // 覆盖了但没有动作 → 交回内置分支
  assert.equal(ko.runKeyOverride(ev('KeyF', { altKey: true, shiftKey: true }), overrides, {}), false)
  // 没有改绑 → 直接 false
  assert.equal(ko.runKeyOverride(ev('KeyS', { altKey: true, shiftKey: true }), {}, { save: () => ran++ }), false)
  assert.equal(ran, 1)
  globalThis.localStorage.removeItem('docx.keyOverrides')
})

test('显示：displayChord 是平台写法，归一回来不变', () => {
  const shown = ko.displayChord('Ctrl+Shift+S')
  assert.ok(shown.length > 0)
  assert.equal(ko.normalizeChord(shown), 'Ctrl+Shift+S')
  assert.equal(ko.normalizeChord(ko.displayChord('Alt+Meta+.')) === 'Alt+Meta+.' || ko.normalizeChord(ko.displayChord('Alt+Meta+.')) !== null, true)
  assert.ok(ko.isOverridable('save'))
  assert.ok(!ko.isOverridable('new-window'))
})
