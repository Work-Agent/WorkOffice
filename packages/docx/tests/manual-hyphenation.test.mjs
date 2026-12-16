// 手动断字：hyphen 模式加载、候选词与软连字符插入
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()
const renderer = await loadRenderer()
const mh = await bundleEntry('src/editor/manual-hyphenation.ts', 'manual-hyphenation')

let editor
after(() => editor?.destroy())

const make = (text) => {
  editor?.destroy()
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [{ type: 'docParagraph', content: [{ type: 'text', text }] }],
    },
  })
  return editor
}

test('模式加载：en-us 可用，hyph 语言名映射与断点', async () => {
  assert.equal(mh.hyphenationDictFor('en-US'), 'en-us')
  assert.equal(mh.hyphenationDictFor('en-GB'), 'en-gb')
  assert.equal(mh.hyphenationDictFor('de-DE'), 'de')
  assert.equal(mh.hyphenationDictFor('zh-CN'), null)
  assert.equal(await mh.loadHyphenation('en-us'), true)
  const points = mh.breakPoints('en-us', 'hyphenation')
  assert.ok(points.length > 0)
  for (const p of points) {
    assert.ok(p >= 2)
    assert.ok('hyphenation'.length - p >= 3)
  }
})

test('候选词与插入：在断点插入 U+00AD，后续候选跳过已处理词', async () => {
  await mh.loadHyphenation('en-us')
  make('Hyphenation internationalization')
  const all = mh.manualCandidates(editor, 'en-us', true, 1)
  assert.ok(all.length >= 2)
  assert.equal(all[0].text, 'Hyphenation')
  assert.ok(all[0].points.length > 0)
  const point = all[0].points[0]
  assert.equal(mh.insertManualHyphen(editor, all[0].from, point), true)
  const text = editor.state.doc.textContent
  assert.equal(text[point], '\u00ad')
  assert.equal(text.replace('\u00ad', ''), 'Hyphenation internationalization')
  const next = mh.manualCandidates(editor, 'en-us', true, all[0].to + 1)
  assert.equal(next[0].text, 'internationalization')
})
