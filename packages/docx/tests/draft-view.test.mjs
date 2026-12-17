// 草稿视图（分页规则）+ 样式区（宽度存储/拖拽/标签）
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, bundleEntry } from './editor-harness.mjs'

installDom()
const root = fileURLToPath(new URL('..', import.meta.url))
const entry = join(root, `tests/.draft-view-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { draftAutoBreaks, syncDraftBreaks } from '../src/editor/editor/draft-view'",
    "export { styleAreaTwips, setStyleAreaTwips, subscribeStyleArea, STYLE_AREA_MAX_TWIPS } from '../src/editor/style-area'",
    "export { draggedStyleAreaPx } from '../src/editor/components/StyleArea'",
    "export { paragraphStyleLabel } from '../src/editor/style-gallery'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.draft-view-${process.pid}.ts`, 'draft-view')
await rm(entry, { force: true })

afterEach(() => localStorage.clear())

const cut = (page, start, lead) => ({ page, start, lead })

test('草稿分页规则：首分页/尾部/重复位置跳过，已带标记的段落起始跳过', () => {
  const cuts = [
    cut(0, 0, { kind: 'block', block: 0 }),
    cut(1, 100, { kind: 'block', block: 2 }),
    cut(2, 100, { kind: 'block', block: 2 }),
    cut(3, 200, { kind: 'tail' }),
    cut(4, 300, { kind: 'block', block: 4 }),
  ]
  const blocks = [{ section: 0 }, { section: 0 }, { section: 0 }, { section: 0 }, { section: 0 }]
  const breaks = mod.draftAutoBreaks(cuts, blocks, {
    endsInPageBreak: () => false,
    startsWithMark: (block) => block === 2,
  })
  // 页 1 的 block 2 有显式分页标记 → 不出规则；页 4 的 block 4 无标记 → 出规则
  assert.deepEqual(
    breaks.map((b) => ({ page: b.page, block: b.block, y: b.y })),
    [{ page: 4, block: 4, y: 300 }],
  )
  // 页 1 无标记时出规则
  const plain = mod.draftAutoBreaks(cuts, blocks, {
    endsInPageBreak: () => false,
    startsWithMark: () => false,
  })
  assert.deepEqual(
    plain.map((b) => b.page),
    [1, 4],
  )
  // 分节开始的段落也不需要显式规则（规则画在节内即可）
  const sections = blocks.map((_, i) => ({ section: i === 2 ? 1 : 0 }))
  const sec = mod.draftAutoBreaks(cuts, sections, {
    endsInPageBreak: () => false,
    startsWithMark: () => false,
  })
  assert.deepEqual(sec.map((b) => b.page), [4])
})

test('syncDraftBreaks：增减规则元素并定位', () => {
  const layer = document.createElement('div')
  mod.syncDraftBreaks(layer, [10, 25.5])
  assert.equal(layer.children.length, 2)
  assert.equal(layer.children[0].className, 'draft-break')
  assert.equal(layer.children[1].style.top, '25.5px')
  mod.syncDraftBreaks(layer, [40])
  assert.equal(layer.children.length, 1)
  assert.equal(layer.children[0].style.top, '40px')
  mod.syncDraftBreaks(layer, [])
  assert.equal(layer.children.length, 0)
})

test('样式区：宽度持久化/夹取/订阅，拖拽关闭阈值与上限', () => {
  let notified = 0
  const stop = mod.subscribeStyleArea(() => notified++)
  assert.equal(mod.styleAreaTwips(), 0)
  mod.setStyleAreaTwips(1000)
  assert.equal(mod.styleAreaTwips(), 1000)
  assert.equal(localStorage.getItem('aidocs.styleAreaWidth'), '1000')
  assert.equal(notified, 1)
  mod.setStyleAreaTwips(99999)
  assert.equal(mod.styleAreaTwips(), mod.STYLE_AREA_MAX_TWIPS)
  mod.setStyleAreaTwips(0)
  assert.equal(localStorage.getItem('aidocs.styleAreaWidth'), null)
  stop()
  // 拖拽：小于 12px 关闭；超过上限夹取
  assert.equal(mod.draggedStyleAreaPx(100, -95), 0)
  assert.equal(mod.draggedStyleAreaPx(100, -20), 80)
  assert.equal(
    mod.draggedStyleAreaPx(100, 10000),
    Math.round(mod.STYLE_AREA_MAX_TWIPS / 15),
  )
})

test('样式区标签：已知样式名走 styleLabel，未知 id 拆分驼峰', () => {
  const styles = new Map([
    ['Normal', { styleId: 'Normal', name: 'Normal', type: 'paragraph', isDefault: true }],
  ])
  const t = (k) => String(k)
  assert.equal(mod.paragraphStyleLabel('Normal', styles, t), 'ribbonStyleNormal')
  assert.equal(mod.paragraphStyleLabel(null, styles, t), 'ribbonStyleNormal')
  assert.equal(mod.paragraphStyleLabel('CustomThing', new Map(), t), 'Custom Thing')
})
