// 图标库（插入 > 图标）
//
// 图标资源本身是上游的 Fluent 图标集（MIT），这里只锁住我们依赖的那几条约定：
//   - 21 个分类，分类名都进了语言包；库能懒加载出来且数量足够；
//   - 搜索按「每个词都是词首」匹配，且能用本地化的分类名命中；
//   - 生成的 SVG 带 viewBox 与插入尺寸（96px = Word 的一英寸）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bundleEntry } from './editor-harness.mjs'

const {
  ICON_CATEGORIES,
  ICON_CATEGORY_LABEL,
  ICON_INSERT_PX,
  ICON_VIEW_BOX,
  iconSvg,
  loadIconLibrary,
  searchIcons,
} = await bundleEntry('src/editor/icon-library/index.ts', 'icon-library')

const icons = await loadIconLibrary()

test('21 个分类，每个都有语言包键', () => {
  assert.equal(ICON_CATEGORIES.length, 21)
  for (const category of ICON_CATEGORIES) {
    assert.match(ICON_CATEGORY_LABEL[category], /^ribbonIconCat/)
  }
})

test('懒加载出来的库有数百个图标，字段齐全', () => {
  assert.ok(icons.length > 400, `图标数量 ${icons.length}`)
  const first = icons[0]
  assert.ok(first.name && first.category && first.label && first.path)
  assert.ok(ICON_CATEGORIES.includes(first.category))
})

test('搜索：词首匹配、多个词取交集、分类名也参与', () => {
  const people = searchIcons(icons, 'people')
  assert.ok(people.length > 0)
  // 每个词都必须是某个词的开头
  const narrow = searchIcons(icons, 'people add')
  assert.ok(narrow.length <= people.length)
  for (const icon of narrow) {
    const words = `${icon.label} ${icon.name.replace(/_/g, ' ')} ${icon.keywords}`.toLowerCase().split(/[\s-]+/)
    assert.ok(words.some((w) => w.startsWith('people')))
    assert.ok(words.some((w) => w.startsWith('add')))
  }
  assert.equal(searchIcons(icons, '').length, icons.length)
  // 本地化分类名可以命中（"交通" 这类没有空格的写法按子串）
  const byCategory = searchIcons(icons, '交通', { transport: '交通' })
  assert.ok(byCategory.length > 0)
  assert.ok(byCategory.every((icon) => icon.category === 'transport'))
})

test('SVG：黑底矢量、viewBox 与插入尺寸', () => {
  const svg = iconSvg(icons[0])
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
  assert.match(svg, new RegExp(`viewBox="0 0 ${ICON_VIEW_BOX} ${ICON_VIEW_BOX}"`))
  assert.match(svg, new RegExp(`width="${ICON_INSERT_PX}" height="${ICON_INSERT_PX}"`))
  assert.match(svg, /<path d="[^"]+"\/><\/svg>$/)
})
