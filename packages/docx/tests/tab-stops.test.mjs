// 制表位（段落对话框 ▸ 制表位…）：纯逻辑 + 段落属性往返
//
// Word 的 Tabs 对话框改的是段落的 w:tabs：设、改（同位置替换）、删（继承来的要写 clear，
// 否则会从样式里回来），还有一组 w:ptab 相对制表位不该被动到；对话框里还能改文档默认
// 制表位（保存时走引擎 SaveOptions.defaultTabStopTwips）。这里锁住这些约定。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()

const renderer = await loadRenderer()
const { Editor } = renderer
const { parseTabStops, tabStopsAttr, withTabStop } = await bundleEntry(
  'src/editor/components/tab-stops.ts',
  'tab-stops',
)
const { setParaAttrs, activeParaAttrs } = await bundleEntry(
  'src/editor/components/ribbon-tabs.tsx',
  'ribbon-tabs',
)

const stop = (pos, val = 'left', leader = 'none') => ({ pos, val, leader })

test('parseTabStops：普通制表位与 w:ptab 相对制表位分开，坏值当没有', () => {
  const raw = JSON.stringify([stop(720), stop(1440, 'center', 'dot'), { ...stop(2880), rel: true }])
  const parsed = parseTabStops(raw)
  assert.deepEqual(
    parsed.stops.map((s) => s.pos),
    [720, 1440],
  )
  assert.deepEqual(
    parsed.relStops.map((s) => s.pos),
    [2880],
  )
  assert.deepEqual(parseTabStops(null), { stops: [], relStops: [] })
  assert.deepEqual(parseTabStops('not json'), { stops: [], relStops: [] })
  assert.deepEqual(parseTabStops('{"a":1}'), { stops: [], relStops: [] })
})

test('withTabStop：同一位置是替换，不是追加重份，结果按位置排序', () => {
  const set = withTabStop([stop(1440, 'right')], stop(1440, 'center', 'dot'))
  assert.equal(set.length, 1)
  assert.deepEqual(set[0], stop(1440, 'center', 'dot'))
  assert.deepEqual(
    withTabStop([stop(2160)], stop(720)).map((s) => s.pos),
    [720, 2160],
  )
})

test('tabStopsAttr：设置制表位写进属性，全部删掉时交回 null', () => {
  const attr = tabStopsAttr(null, [stop(1440, 'center', 'dot')])
  assert.ok(attr)
  assert.deepEqual(parseTabStops(attr).stops, [stop(1440, 'center', 'dot')])
  assert.equal(tabStopsAttr(null, []), null)
})

test('tabStopsAttr：删掉样式继承来的制表位要写 clear，否则会从样式里回来', () => {
  const attr = tabStopsAttr(JSON.stringify([{ ...stop(720), inherited: true }]), [])
  assert.ok(attr, '删除也要留下 clear')
  const { stops } = parseTabStops(attr)
  assert.equal(stops.length, 1)
  assert.equal(stops[0].pos, 720)
  assert.equal(stops[0].val, 'clear')
})

test('tabStopsAttr：w:ptab 的相对制表位不被对话框动到', () => {
  const raw = JSON.stringify([stop(720), { ...stop(2880), rel: true }])
  const attr = tabStopsAttr(raw, [stop(1080)])
  const parsed = parseTabStops(attr)
  assert.deepEqual(
    parsed.stops.map((s) => s.pos),
    [1080],
  )
  assert.deepEqual(
    parsed.relStops.map((s) => s.pos),
    [2880],
  )
})

test('编辑器：制表位属性写进段落，读回来还是那些制表位', () => {
  const editor = new Editor({
    extensions: renderer.editorExtensions,
    content: {
      type: 'doc',
      content: [{ type: 'docParagraph', content: [{ type: 'text', text: 'tabbed' }] }],
    },
  })
  editor.commands.setTextSelection({ from: 1, to: 2 })
  setParaAttrs(editor, { tabStops: tabStopsAttr(null, [stop(1440, 'right', 'hyphen')]) })
  const { stops } = parseTabStops(activeParaAttrs(editor).tabStops)
  assert.deepEqual(stops, [stop(1440, 'right', 'hyphen')])
  editor.destroy()
})
