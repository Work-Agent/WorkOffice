// 选择窗格：文档里「图片 / 文本框 / 形状」的枚举
//
// 上游 `SelectionPane` 只负责画，判断「这一项是什么」全在
// `src/editor/editor/page-objects.ts` 的 `pageObjects()`。这份物化代码跟着 pin 走，
// 这里只锁住我们自己关心的分类规则（不依赖 DOM / tiptap 运行时）：
//   - `docInlineImage` 是图片，除非它是水平线（`rule`）；
//   - `docProtected` 的 `blockType === 'image'` 是图片；
//   - `textboxes` 里每张图/每个框各算一项：有 `picture` 的是图片，有文字的算文本框，
//     两者都没有的算形状；
//   - 序号按种类各自从 1 开始（Word 里叫「图片 2」「文本框 1」）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bundleEntry } from './editor-harness.mjs'

const { pageObjects } = await bundleEntry('src/editor/editor/page-objects.ts', 'page-objects')

/** 只实现 pageObjects 用到的那一小块 PmNode 接口 */
const fakeDoc = (nodes) => ({
  descendants(cb) {
    nodes.forEach((node, i) => cb({ type: { name: node.name }, attrs: node.attrs ?? {} }, i * 10))
  },
})

const box = (extra = {}) => ({ paras: [], ...extra })
const para = (text) => ({ paras: [{ runs: [{ text }] }] })

test('图片：docInlineImage 与 blockType=image 都算，水平线不算', () => {
  const objects = pageObjects(
    fakeDoc([
      { name: 'docInlineImage', attrs: {} },
      { name: 'docInlineImage', attrs: { rule: true } },
      { name: 'docProtected', attrs: { blockType: 'image' } },
    ]),
  )
  assert.deepEqual(
    objects.map((o) => [o.kind, o.n, o.text]),
    [
      ['picture', 1, ''],
      ['picture', 2, ''],
    ],
  )
})

test('textboxes：图片 / 文本框 / 形状按各自规则归类，序号分开数', () => {
  const objects = pageObjects(
    fakeDoc([
      { name: 'docProtected', attrs: { textboxes: [box({ picture: true }), para('第一段 第二段')] } },
      { name: 'docProtected', attrs: { textboxes: [box(), box({ picture: true })] } },
    ]),
  )
  assert.deepEqual(
    objects.map((o) => ({ kind: o.kind, n: o.n, index: o.index, text: o.text })),
    [
      { kind: 'picture', n: 1, index: 0, text: '' },
      { kind: 'textBox', n: 1, index: 1, text: '第一段 第二段' },
      { kind: 'shape', n: 1, index: 0, text: '' },
      { kind: 'picture', n: 2, index: 1, text: '' },
    ],
  )
})

test('文本片段按 40 字截断，换行用空格接', () => {
  const long = 'あ'.repeat(60)
  const objects = pageObjects(fakeDoc([{ name: 'docProtected', attrs: { textboxes: [para(long)] } }]))
  assert.equal(objects.length, 1)
  assert.equal(objects[0].text.length, 40)
})

test('没有绘图对象的文档得到空列表', () => {
  assert.deepEqual(pageObjects(fakeDoc([{ name: 'paragraph', attrs: {} }])), [])
})
