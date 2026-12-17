// 超链接对话框：文档内目标（标题/书签）、标题隐藏书签创建、mailto 与类型判断
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()
const renderer = await loadRenderer()
const entry = join(root, `tests/.link-dialog-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export {",
    "  TOP_ANCHOR, collectLinkTargets, anchorPos, headingAnchorName,",
    "  ensureHeadingAnchor, parseMailto, buildMailto, linkKindOf,",
    "} from '../src/editor/editor/link-targets'",
    "export { fileNameOfUrl } from '../src/editor/components/LinkDialog'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.link-dialog-${process.pid}.ts`, 'link-dialog')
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
          type: 'docHeading',
          attrs: { level: 1, bookmarks: ['IntroBookmark'] },
          content: [{ type: 'text', text: 'Introduction' }],
        },
        { type: 'docParagraph', content: [{ type: 'text', text: 'Body' }] },
        {
          type: 'docHeading',
          attrs: { level: 2 },
          content: [{ type: 'text', text: 'Summary' }],
        },
      ],
    },
  })
  return editor
}

test('链接目标：收集标题与书签，anchorPos 按书签定位', () => {
  make()
  const targets = mod.collectLinkTargets(editor.state.doc)
  assert.equal(targets.headings.length, 2)
  assert.equal(targets.headings[0].text, 'Introduction')
  assert.deepEqual(targets.headings[0].anchors, ['IntroBookmark'])
  assert.equal(targets.headings[1].level, 2)
  assert.equal(targets.bookmarks.length, 1)
  assert.equal(targets.bookmarks[0].name, 'IntroBookmark')
  assert.equal(mod.anchorPos(editor.state.doc, 'IntroBookmark'), targets.headings[0].pos)
  assert.equal(mod.anchorPos(editor.state.doc, 'missing'), null)
  assert.equal(mod.TOP_ANCHOR, '_top')
})

test('标题锚点：生成隐藏书签、复用已有 _Toc/_Ref 与当前锚点、同名标题编号', () => {
  make()
  const targets = mod.collectLinkTargets(editor.state.doc)
  const pos = targets.headings[1].pos
  const tr = editor.state.tr
  const name = mod.ensureHeadingAnchor(tr, pos)
  assert.equal(name, '_Summary')
  assert.equal(tr.doc.nodeAt(pos).attrs.hiddenBookmarks.includes('_Summary'), true)
  // 当前锚点已在标题上时保持不变
  const tr2 = editor.state.tr
  assert.equal(mod.ensureHeadingAnchor(tr2, pos, '_Summary'), '_Summary')
  assert.equal(mod.ensureHeadingAnchor(tr2, pos, 'missing'), '_Summary')
  // 标题文字生成规则：非字母数字转下划线，限长
  const long = 'A very long heading title that exceeds the bookmark limit'
  const taken = new Set(['_a_very_long_heading_title_that_exce'])
  assert.equal(mod.headingAnchorName(long, new Set()), '_A_very_long_heading_title_that_exce')
  assert.ok(mod.headingAnchorName(long, taken).endsWith('_1'))
})

test('邮件链接与类型：parseMailto/buildMailto 往返，linkKindOf 分类，file: 名称', () => {
  assert.deepEqual(mod.parseMailto('mailto:a@b.test?subject=Hello%20World'), {
    address: 'a@b.test',
    subject: 'Hello World',
  })
  assert.equal(
    mod.buildMailto({ address: ' a@b.test ', subject: 'Hello World' }),
    'mailto:a@b.test?subject=Hello%20World',
  )
  assert.equal(mod.buildMailto({ address: '  ', subject: 'x' }), '')
  assert.equal(mod.linkKindOf('#_top'), 'doc')
  assert.equal(mod.linkKindOf('mailto:a@b.test'), 'email')
  assert.equal(mod.linkKindOf('https://example.test'), 'web')
  assert.equal(mod.fileNameOfUrl('file:///tmp/My%20Doc.docx'), 'My Doc.docx')
  assert.equal(mod.fileNameOfUrl('https://example.test/a'), null)
})
