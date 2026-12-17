// 编辑权限区域（w:permStart 可编辑区域）：范围判定、事务拦截、新段落继承、高亮装饰
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()
const renderer = await loadRenderer()
const entry = join(root, `tests/.perm-regions-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export {",
    "  openRegionAt, rangeIsOpen, permRegionsAllow, setPermRegionsEnabled, PERM_REGIONS_BYPASS,",
    "} from '../src/editor/editor/perm-regions'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.perm-regions-${process.pid}.ts`, 'perm-regions')
await rm(entry, { force: true })

let editor
after(() => editor?.destroy())

const make = () => {
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [
        { type: 'docParagraph', content: [{ type: 'text', text: 'locked' }] },
        {
          type: 'docParagraph',
          attrs: { permEditable: true },
          content: [{ type: 'text', text: 'open' }],
        },
        { type: 'docParagraph', content: [{ type: 'text', text: 'locked2' }] },
      ],
    },
  })
  return editor
}

const textPos = (needle) => {
  let pos = null
  editor.state.doc.descendants((node, p) => {
    if (pos === null && node.isText && node.text === needle) pos = p
  })
  return pos
}

test('范围判定：开放段落/单元格可编辑，锁定块与跨区域不通过', () => {
  make()
  const locked = textPos('locked')
  const open = textPos('open')
  assert.equal(mod.openRegionAt(editor.state.doc, open + 1)?.depth, 1)
  // openRegionAt 顶层 open 返回范围；这里直接验证 rangeIsOpen
  assert.equal(mod.rangeIsOpen(editor.state.doc, open, open + 4), true)
  assert.equal(mod.rangeIsOpen(editor.state.doc, locked, locked + 6), false)
  assert.equal(mod.rangeIsOpen(editor.state.doc, locked + 2, open + 2), false)
})

test('事务拦截：开放区域可编辑，锁定区域被拒并累计 blocked；新段落继承开放', () => {
  make()
  mod.setPermRegionsEnabled(editor, true)
  const storage = editor.storage.permRegions
  assert.equal(storage.enabled, true)
  const open = textPos('open')
  const locked = textPos('locked')
  // 锁定区域编辑被拦截
  editor.view.dispatch(editor.state.tr.insertText('X', locked + 1))
  assert.equal(editor.state.doc.textBetween(0, editor.state.doc.content.size).includes('lXocked'), false)
  assert.equal(storage.blocked, 1)
  // 开放区域编辑通过
  editor.view.dispatch(editor.state.tr.insertText('!', open + 4))
  assert.ok(editor.state.doc.textBetween(0, editor.state.doc.content.size).includes('open!'))
  // 在开放段落内拆分产生的新顶层段落继承 permEditable
  const afterOpen = editor.state.doc.child(1).nodeSize
  const tr = editor.state.tr.split(open + 2)
  editor.view.dispatch(tr)
  // 新段落（锁定的 locked2 仍在开放区域外）
  assert.equal(editor.state.doc.child(1).attrs.permEditable, true)
  assert.equal(mod.rangeIsOpen(editor.state.doc, 1, afterOpen + 2), false)
  mod.setPermRegionsEnabled(editor, false)
  assert.equal(storage.enabled, false)
})

test('高亮装饰：开放区域渲染高亮与括号', () => {
  make()
  mod.setPermRegionsEnabled(editor, true)
  // 触发装饰刷新
  editor.view.dispatch(editor.state.tr.setMeta('permRegionsRefresh', true))
  const html = editor.view.dom.innerHTML
  assert.match(html, /perm-region/)
  assert.match(html, /perm-region-bracket/)
})
