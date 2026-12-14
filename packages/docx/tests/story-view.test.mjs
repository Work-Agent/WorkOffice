// 写作视图接线（bar 上的 Focus / Leave / 写作字体）：
// 这三个能力全部落在两个纯逻辑模块里，这里锁住它们的行为，
// 免得「按钮接上了但按下没反应」这种回归只能靠手测。
//   - editor/story-view.ts：storyFocusSentence（Focus 只留光标所在的句子）、
//     storyEscLeavesView（Esc 只在没有浮层接管时才离开视图）
//   - story-font.ts：写作字体的清洗与注入规则（视图偏好，不写文档）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, bundleEntry } from './editor-harness.mjs'

installDom()

const { storyFocusSentence, storyEscLeavesView } = await bundleEntry(
  'src/editor/editor/story-view.ts',
  'story-view',
)
const { loadStoryFace, saveStoryFace, sanitizeFaceName, storyFaceRule, STORY_FACE_CHOICES } =
  await bundleEntry('src/editor/story-font.ts', 'story-font')

const TEXT = 'Alpha beta. Gamma delta! Epsilon zeta?'

test('Focus：光标在第二句时只留第二句（含句末空格）', () => {
  const [from, to] = storyFocusSentence(TEXT, 14)
  assert.equal(TEXT.slice(from, to), 'Gamma delta! ')
})

test('Focus：光标在第一句开头时留第一句', () => {
  const [from, to] = storyFocusSentence(TEXT, 0)
  assert.equal(TEXT.slice(from, to), 'Alpha beta. ')
})

test('Focus：光标落在句号后的空隙里时，留刚写完的那句（不是下一句也不是空）', () => {
  const [from, to] = storyFocusSentence(TEXT, 11)
  assert.equal(TEXT.slice(from, to), 'Alpha beta. ')
})

test('Focus：光标在最后一句时留到最后（没有句号也是一句）', () => {
  const [from, to] = storyFocusSentence(TEXT, TEXT.length)
  assert.deepEqual([from, to], [25, TEXT.length])
})

test('Focus：没有终止符的段落整段算一句', () => {
  assert.deepEqual(storyFocusSentence('Just one line', 5), [0, 13])
})

test('Focus：句末引号跟着句子走，不留给下一句', () => {
  const text = 'He said "Stop." Then left.'
  const [from, to] = storyFocusSentence(text, 10)
  assert.equal(text.slice(from, to), 'He said "Stop." ')
})

test('Esc：普通 Escape 离开视图；被浮层用掉/输入法组合中的不算', () => {
  assert.equal(storyEscLeavesView({ key: 'Escape', defaultPrevented: false, isComposing: false }), true)
  assert.equal(storyEscLeavesView({ key: 'Escape', defaultPrevented: false, isComposing: false }, true), false)
  assert.equal(storyEscLeavesView({ key: 'Escape', defaultPrevented: true, isComposing: false }), false)
  assert.equal(storyEscLeavesView({ key: 'Escape', defaultPrevented: false, isComposing: true }), false)
  assert.equal(storyEscLeavesView({ key: 'Enter', defaultPrevented: false, isComposing: false }), false)
})

test('Esc：查找面板里的 Escape 由面板自己关，不离开视图', () => {
  const panel = document.createElement('div')
  panel.className = 'find-panel'
  const input = document.createElement('input')
  panel.append(input)
  document.body.append(panel)
  assert.equal(
    storyEscLeavesView({ key: 'Escape', defaultPrevented: false, isComposing: false, target: input }),
    false,
  )
  panel.remove()
})

test('写作字体：名字里的引号/分号/花括号一律剔掉，空名与超长名不算', () => {
  assert.equal(sanitizeFaceName("  iA Writer Quattro S  "), 'iA Writer Quattro S')
  assert.equal(sanitizeFaceName("'Bad'; font-family:{x}"), 'Bad font-family:x')
  assert.equal(sanitizeFaceName('   '), '')
  assert.equal(sanitizeFaceName('x'.repeat(65)), '')
  assert.equal(sanitizeFaceName('x'.repeat(64)), 'x'.repeat(64))
})

test('写作字体：没选字体时不注入规则；选了就骑在视图字体栈前面', () => {
  assert.equal(storyFaceRule(''), '')
  const rule = storyFaceRule('Iosevka Etoile')
  assert.ok(rule.startsWith(`.view-story{--story-face:'Iosevka Etoile', `), rule)
  assert.ok(rule.endsWith('sans-serif;}'), rule)
})

test('写作字体：内置字体（Monaspace Neon）就是整条默认栈，不重复自己', () => {
  const rule = storyFaceRule('Monaspace Neon')
  assert.ok(rule.startsWith(`.view-story{--story-face:'Monaspace Neon', 'iA Writer Mono S'`), rule)
  assert.equal(rule.match(/Monaspace Neon/g)?.length, 1)
})

test('写作字体：选择存在本地（视图偏好），重新打开还在', () => {
  saveStoryFace('IBM Plex Mono')
  assert.equal(loadStoryFace(), 'IBM Plex Mono')
  saveStoryFace('')
  assert.equal(loadStoryFace(), '')
})

test('写作字体：内置的写作字体在候选列表最前面', () => {
  const bundled = STORY_FACE_CHOICES.filter((choice) => choice.bundled).map((choice) => choice.family)
  assert.deepEqual(bundled, ['Monaspace Neon', 'IBM Plex Mono'])
})
