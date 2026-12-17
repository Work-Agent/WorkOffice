// 粘贴为链接：剪贴板令牌识别、可链接判断、粘贴生成 LINK 域
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()
globalThis.DataTransfer ??= class DataTransfer {
  constructor() { this.data = new Map() }
  setData(type, value) { this.data.set(type, String(value)) }
  getData(type) { return this.data.get(type) ?? '' }
}
globalThis.ClipboardEvent ??= class ClipboardEvent extends Event {
  constructor(type, init = {}) { super(type); this.clipboardData = init.clipboardData ?? null }
}
const renderer = await loadRenderer()
const entry = join(root, `tests/.paste-link-${process.pid}.ts`)
await writeFile(
  entry,
  ["export { linkTokenOf, canPasteLink, pasteLink } from '../src/editor/editor/paste-link'", ''].join('\n'),
)
const mod = await bundleEntry(`tests/.paste-link-${process.pid}.ts`, 'paste-link')
await rm(entry, { force: true })

let editor
afterEach(() => {
  editor?.destroy()
  editor = undefined
  delete window.desktop
})

test('linkTokenOf：只识别 genoffice-link meta 令牌', () => {
  assert.equal(mod.linkTokenOf('<p>x</p><meta name="genoffice-link" content="abc-123">'), 'abc-123')
  assert.equal(mod.linkTokenOf('<p>x</p>'), null)
  assert.equal(mod.linkTokenOf('<meta name="generator" content="Word">'), null)
})

test('canPasteLink：有令牌且源文档仍可认领时为 true', async () => {
  let calls = []
  window.desktop = {
    claimLinkSource: async (token, commit) => {
      calls.push([token, commit])
      return { path: '/tmp/source.docx' }
    },
  }
  assert.equal(
    await mod.canPasteLink({ html: '<meta name="genoffice-link" content="tok">', text: '', image: null }),
    true,
  )
  assert.deepEqual(calls, [['tok', false]])
  assert.equal(await mod.canPasteLink({ html: '<p>no token</p>', text: '', image: null }), false)
})

test('pasteLink：认领书签后把内容作为 LINK 域结果插入', async () => {
  let claims = []
  window.desktop = {
    claimLinkSource: async (token, commit) => {
      claims.push([token, commit])
      return { path: '/tmp/source.docx', bookmark: '_Ref1' }
    },
  }
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: { type: 'doc', content: [{ type: 'docParagraph' }] },
  })
  editor.commands.setTextSelection(1)
  const html = '<meta name="genoffice-link" content="tok"><p>hello</p>'
  const ok = await mod.pasteLink(editor, { html, text: 'hello', image: null }, true)
  assert.equal(ok, true)
  assert.deepEqual(claims, [['tok', true]])
  const json = JSON.stringify(editor.getJSON())
  assert.match(json, /LINK Word\.Document\.12/)
  assert.match(json, /_Ref1/)
  assert.ok(json.includes('/tmp/source.docx'))
})
