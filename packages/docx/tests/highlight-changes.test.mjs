// 突出显示修订（审阅 ▸ 修订 ▸ 突出显示修订…）：显示模式与打印模式的换算
//
// Word 的 Highlight Changes 对话框只做三件事：跟踪开关、跟踪移动、以及「屏幕上/打印时
// 是否显示标记」。前两项是现成状态，真正要锁的是这两个换算——它们决定勾选框改动后
// 显示模式该落到哪个值（尤其「已经一致时不要动」）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, bundleEntry } from './editor-harness.mjs'

installDom()

const { highlightsOnScreen, displayForHighlight, displayForPrint } = await bundleEntry(
  'src/editor/components/HighlightChangesDialog.tsx',
  'highlight-changes',
)

test('屏幕上能画出标记的两种模式：All Markup / Simple Markup', () => {
  assert.equal(highlightsOnScreen('all'), true)
  assert.equal(highlightsOnScreen('simple'), true)
  assert.equal(highlightsOnScreen('none'), false)
  assert.equal(highlightsOnScreen('original'), false)
})

test('勾上「屏幕上突出显示」从无标记切到全部；已经一致就不动', () => {
  assert.equal(displayForHighlight('none', true), 'all')
  assert.equal(displayForHighlight('original', true), 'all')
  assert.equal(displayForHighlight('all', true), null, '已经是 all：不用切')
  assert.equal(displayForHighlight('simple', true), null, 'simple 也算在屏幕上显示')
})

test('取消勾选时，正在显示标记的两种模式都落到「不显示」', () => {
  assert.equal(displayForHighlight('all', false), 'none')
  assert.equal(displayForHighlight('simple', false), 'none')
  assert.equal(displayForHighlight('none', false), null)
  assert.equal(displayForHighlight('original', false), null)
})

test('打印：没设置过就跟屏幕一致（原样返回）', () => {
  assert.equal(displayForPrint('simple', null), 'simple')
  assert.equal(displayForPrint('none', null), 'none')
})

test('打印：要求打印标记时用 All Markup，只有 All 才印标记', () => {
  assert.equal(displayForPrint('none', true), 'all')
  assert.equal(displayForPrint('simple', true), 'all')
})

test('打印：明确不打印标记时，All 退到无标记，其他模式保持（本来就干净）', () => {
  assert.equal(displayForPrint('all', false), 'none')
  assert.equal(displayForPrint('simple', false), 'simple', 'simple 本来就不印标记，不用改屏幕设置')
  assert.equal(displayForPrint('none', false), 'none')
  assert.equal(displayForPrint('original', false), 'original')
})
