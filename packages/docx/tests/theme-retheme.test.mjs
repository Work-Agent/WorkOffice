// 主题切换：文本主题色重着色、部件重映射工具、批注重映射
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()
const renderer = await loadRenderer()
const entry = join(root, `tests/.theme-retheme-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { themeRunColor, retintThemeRuns } from '../src/editor/editor/theme-retint'",
    "export { rethemedValue, rethemedNotes } from '../src/editor/editor/theme-retheme-parts'",
    "export { rethemeBody } from '../src/editor/editor/theme-retheme'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.theme-retheme-${process.pid}.ts`, 'theme-retheme')
await rm(entry, { force: true })

let editor
after(() => editor?.destroy())

test('themeRunColor：仅解析带 themeColor 的 w:color 标签', () => {
  const colors = {
    accent1: '336699',
    dk1: '000000',
    lt1: 'FFFFFF',
    dk2: '1F497D',
    lt2: 'EEECE1',
    accent2: '4F81BD',
    accent3: 'C0504D',
    accent4: '9BBB59',
    accent5: '8064A2',
    accent6: '4BACC6',
    hlink: '0000FF',
    folHlink: '800080',
  }
  assert.equal(
    mod.themeRunColor('<w:color w:val="111111" w:themeColor="accent1"/>', colors),
    '336699',
  )
  assert.equal(mod.themeRunColor('<w:color w:val="111111"/>', colors), null)
  assert.equal(mod.themeRunColor('<w:b/>', colors), null)
})

test('retintThemeRuns：仍跟随主题色的 run 重绘，用户自选颜色不动', () => {
  const colors = {
    accent1: '112233',
    dk1: '000000',
    lt1: 'FFFFFF',
    dk2: '1F497D',
    lt2: 'EEECE1',
    accent2: '4F81BD',
    accent3: 'C0504D',
    accent4: '9BBB59',
    accent5: '8064A2',
    accent6: '4BACC6',
    hlink: '0000FF',
    folHlink: '800080',
  }
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [
        {
          type: 'docParagraph',
          content: [
            {
              type: 'text',
              text: 'themed',
              marks: [
                {
                  type: 'docTextStyle',
                  attrs: {
                    color: '4472C4',
                    themeColor: '4472C4',
                    rawRPr: '<w:rPr><w:color w:val="4472C4" w:themeColor="accent1"/></w:rPr>',
                  },
                },
              ],
            },
            {
              type: 'text',
              text: 'fixed',
              marks: [
                {
                  type: 'docTextStyle',
                  attrs: {
                    color: 'FF0000',
                    themeColor: '4472C4',
                    rawRPr: '<w:rPr><w:color w:val="FF0000" w:themeColor="accent1"/></w:rPr>',
                  },
                },
              ],
            },
          ],
        },
      ],
    },
  })
  mod.retintThemeRuns(editor, colors)
  const colorsOf = []
  editor.state.doc.descendants((node) => {
    if (!node.isText) return
    const mark = node.marks.find((m) => m.type.name === 'docTextStyle')
    colorsOf.push([node.text, mark?.attrs.color])
  })
  assert.deepEqual(colorsOf, [
    ['themed', '112233'],
    ['fixed', 'FF0000'],
  ])
})

test('rethemedValue / rethemedNotes：只替换仍等于旧读数的值，批注按 id 配对', () => {
  const from = { header: { text: 'A', color: '111111' }, notes: [{ id: '1', color: '222222' }] }
  const to = { header: { text: 'A', color: '333333' }, notes: [{ id: '1', color: '444444' }] }
  const same = {
    header: { text: 'USER', color: '111111' },
    notes: [{ id: '1', color: '222222' }],
  }
  const next = mod.rethemedValue(same, from, to)
  assert.equal(next.header.text, 'USER')
  assert.equal(next.header.color, '333333')
  assert.equal(next.notes[0].color, '444444')
  assert.equal(mod.rethemedValue(same, same, same), same)
  const liveNotes = [
    { id: '1', color: '222222' },
    { id: 'new', color: '555555', created: true },
  ]
  const moved = mod.rethemedNotes(liveNotes, from.notes, to.notes)
  assert.equal(moved[0].color, '444444')
  assert.equal(moved[1].color, '555555')
  assert.equal(moved[1].created, true)
})
