// 粘贴为图片：剪贴板 HTML 清洗（保留样式/内联图，丢弃脚本/远程图）+ 可选形式
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, bundleEntry } from './editor-harness.mjs'

installDom()
const root = fileURLToPath(new URL('..', import.meta.url))
const entry = join(root, `tests/.paste-picture-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { pictureContent, PICTURE_MAX_WIDTH_PX } from '../src/editor/editor/paste-picture'",
    "export { availableFlavors } from '../src/editor/components/PasteSpecialDialog'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.paste-picture-${process.pid}.ts`, 'paste-picture')
await rm(entry, { force: true })

test('粘贴为图片：HTML 保留样式与 data 图，移除脚本/远程图片', () => {
  const html =
    '<style>.cell { color: red }</style>' +
    '<table class="cell"><tr><td>1</td></tr></table>' +
    '<script>alert(1)</script><img src="https://remote.test/a.png"><img src="data:image/png;base64,AA==">'
  const frame = mod.pictureContent(html, '')
  assert.ok(frame.querySelector('style'))
  assert.ok(frame.querySelector('table'))
  assert.equal(frame.querySelector('script'), null)
  assert.equal(frame.querySelectorAll('img').length, 1)
  assert.match(frame.querySelector('img').getAttribute('src'), /^data:image\/png/)
  assert.equal(mod.PICTURE_MAX_WIDTH_PX, 624)
  // 纯文本走 pre-wrap 包裹
  const plain = mod.pictureContent('', 'a  b\nc')
  assert.equal(plain.firstElementChild.style.whiteSpace, 'pre-wrap')
  assert.equal(plain.textContent, 'a  b\nc')
})

test('选择性粘贴：文本或 HTML 也提供“图片”形式，空剪贴板没有', () => {
  assert.deepEqual(mod.availableFlavors({ html: '', text: 'hello', image: null }), [
    'text',
    'picture',
  ])
  assert.deepEqual(mod.availableFlavors({ html: '<b>x</b>', text: '', image: null }), [
    'html',
    'text',
    'picture',
  ])
  assert.deepEqual(mod.availableFlavors({ html: '', text: '   ', image: null }), [])
})
