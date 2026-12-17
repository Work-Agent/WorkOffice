// 文本框文字方向：方向目录、选中文本框读写 vert、渲染类名
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()
const renderer = await loadRenderer()
const entry = join(root, `tests/.textbox-direction-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export {",
    "  TEXTBOX_DIRECTIONS, HORIZONTAL, textboxDirectionOf,",
    "  selectedBoxDirection, setSelectedBoxDirection,",
    "} from '../src/editor/editor/textbox-direction'",
    "export { renderTextboxSpec } from '../src/editor/editor/protected-render'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.textbox-direction-${process.pid}.ts`, 'textbox-direction')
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
        {
          type: 'docProtected',
          attrs: {
            blockType: 'shape',
            textboxes: [
              {
                widthPx: 160,
                heightPx: 60,
                paras: [{ runs: [{ text: 'Text' }] }],
              },
            ],
          },
        },
      ],
    },
  })
  editor.commands.setNodeSelection(0)
  return editor
}

test('方向目录与 payload 解析', () => {
  assert.deepEqual(mod.TEXTBOX_DIRECTIONS, [null, 'eaVert', 'vert', 'vert270', 'wordArtVert'])
  assert.equal(mod.HORIZONTAL, 'horz')
  assert.equal(mod.textboxDirectionOf('horz'), null)
  assert.equal(mod.textboxDirectionOf('vert270'), 'vert270')
  assert.equal(mod.textboxDirectionOf('bogus'), undefined)
  assert.equal(mod.textboxDirectionOf(undefined), undefined)
})

test('选中文本框：读取/设置/清除文字方向', () => {
  make()
  assert.equal(mod.selectedBoxDirection(editor), null)
  assert.equal(mod.setSelectedBoxDirection(editor, 'vert'), true)
  assert.equal(mod.selectedBoxDirection(editor), 'vert')
  const boxes = editor.getAttributes('docProtected').textboxes
  assert.equal(boxes[0].vert, 'vert')
  assert.equal(mod.setSelectedBoxDirection(editor, null), true)
  assert.equal(mod.selectedBoxDirection(editor), null)
  assert.equal('vert' in editor.getAttributes('docProtected').textboxes[0], false)
})

test('渲染：文本框带 doc-textbox-vert 与方向类名', () => {
  const spec = mod.renderTextboxSpec({
    widthPx: 160,
    heightPx: 60,
    vert: 'eaVert',
    paras: [{ runs: [{ text: 'Text' }] }],
  })
  const attrs = spec[1]
  assert.match(attrs.class, /doc-textbox-vert/)
  assert.match(attrs.class, /doc-textbox-eavert/)
  const horz = mod.renderTextboxSpec({
    widthPx: 160,
    heightPx: 60,
    paras: [{ runs: [{ text: 'Text' }] }],
  })
  assert.doesNotMatch(horz[1].class, /doc-textbox-vert/)
})
