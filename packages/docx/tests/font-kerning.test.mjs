// 字距（字体面规则）：Word 的字距来源（GPOS / legacy kern / 无）、w14 OpenType 交互、样式/表格/run 级 CSS
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'
import { buildDocx } from './fixtures.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()
const renderer = await loadRenderer()
const entry = join(root, `tests/.font-kerning-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { otfTypographyOn, wordFaceKerning, wordKernsFace } from '../src/editor/text-layout/font-rules'",
    "export { fontKerningCss, wordKerns } from '../src/editor/line-metrics'",
    "export { docStyleCss } from '../src/editor/doc-style-css'",
    "export { runKerns } from '../src/editor/editor/convert'",
    "export { charSpacingAttrs, charSpacingFromAttrs } from '../src/editor/components/FontDialog'",
    "export { parseDocx } from '@genoffice/docx-engine'",
    "export { blocksToPmDoc } from '../src/editor/editor/convert'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.font-kerning-${process.pid}.ts`, 'font-kerning')
await rm(entry, { force: true })

globalThis.CSS ??= { escape: (s) => s }

let editor
after(() => editor?.destroy())

const parsedWith = (docDefaults, styles = []) => {
  const map = new Map()
  for (const [styleId, display] of styles)
    map.set(styleId, { styleId, name: styleId, type: 'paragraph', display })
  return { styles: map, docDefaults, blocks: [] }
}

const DOC_KERN_RULE = '.page-wrap, .doc-page, .pv-page { font-kerning:normal }'

test('wordFaceKerning：GPOS / legacy kern / 无字距字体分类（含粗细斜体差异）', () => {
  assert.equal(mod.wordFaceKerning('Times New Roman'), 'unlisted')
  assert.equal(mod.wordFaceKerning('Calibri'), 'unlisted')
  assert.equal(mod.wordFaceKerning(' GARAMOND '), 'legacy')
  assert.equal(mod.wordFaceKerning('Gill Sans MT'), 'legacy')
  assert.equal(mod.wordFaceKerning('Bookman Old Style'), 'none')
  assert.equal(mod.wordFaceKerning('Verdana'), 'legacy')
  assert.equal(mod.wordFaceKerning('Verdana', true), 'none')
  assert.equal(mod.wordFaceKerning('Verdana', false, true), 'none')
  assert.equal(mod.wordFaceKerning(undefined), 'unlisted')
})

test('otfTypographyOn / wordKernsFace：w14 特性只让 legacy 字体失去字距，GPOS 仍保留', () => {
  const SS5 = { ligatures: 'all', stylisticSets: [5], cntxtAlts: true }
  assert.equal(mod.otfTypographyOn(undefined), false)
  assert.equal(mod.otfTypographyOn({ ligatures: 'none', numForm: 'default', stylisticSets: [] }), false)
  assert.equal(mod.otfTypographyOn({ ligatures: 'standardContextual' }), true)
  assert.equal(mod.otfTypographyOn({ cntxtAlts: true }), true)
  assert.equal(mod.wordKernsFace(20, 22, 'Garamond', SS5), false)
  assert.equal(mod.wordKernsFace(20, 22, 'Garamond', undefined), true)
  assert.equal(mod.wordKernsFace(2, 24, 'Times New Roman', { ligatures: 'standardContextual' }), true)
  assert.equal(mod.wordKernsFace(undefined, 22, 'Garamond', SS5), undefined)
  assert.equal(mod.wordKernsFace(28, 22, 'Garamond', undefined), false)
  assert.equal(mod.wordKernsFace(20, 22, 'Bookman Old Style', undefined), false)
  assert.equal(mod.wordKernsFace(20, 22, 'Gill Sans MT', undefined), true)
  assert.equal(mod.wordKernsFace(20, 22, 'Gill Sans MT', { ligatures: 'standard' }), false)
  assert.equal(mod.wordKernsFace(20, 22, 'Verdana', undefined, true), false)
  assert.equal(mod.wordKernsFace(20, 22, 'Calibri', { ligatures: 'all', cntxtAlts: true }), true)
})

test('docStyleCss：文档/样式/表格的字距规则按字体面判定', () => {
  assert.equal(mod.docStyleCss(parsedWith({ sizeHalfPoints: 22 })).includes('font-kerning'), false)
  assert.equal(
    mod.docStyleCss(parsedWith({ sizeHalfPoints: 22, kernHalfPoints: 2, asciiFont: 'Calibri' })).includes(DOC_KERN_RULE),
    true,
  )
  // Consolas is a face Word has no kerning for: docDefaults w:kern must not kern it
  assert.equal(
    mod.docStyleCss(parsedWith({ sizeHalfPoints: 22, kernHalfPoints: 2, asciiFont: 'Consolas' })).includes(DOC_KERN_RULE),
    false,
  )
  // style-level threshold and face overrides
  const styleCss = mod.docStyleCss(
    parsedWith({ sizeHalfPoints: 22, asciiFont: 'Calibri' }, [
      ['Title', { kernHalfPoints: 28, sizeHalfPoints: 56, fontAscii: 'Arial' }],
      ['NoKernFace', { kernHalfPoints: 2, sizeHalfPoints: 22, fontAscii: 'Bookman Old Style' }],
    ]),
  )
  assert.match(styleCss, /\[data-style="Title"\] \{[^}]*font-kerning:normal/)
  assert.match(styleCss, /\[data-style="NoKernFace"\] \{[^}]*font-kerning:none/)
  // legacy face + w14 typography under compat 15 loses kerning; compat 12 keeps it
  const manuscript = (compatibilityMode) => {
    const styles = new Map([
      [
        'Normal',
        {
          styleId: 'Normal',
          name: 'Normal',
          type: 'paragraph',
          isDefault: true,
          display: {
            fontAscii: 'Garamond',
            kernHalfPoints: 20,
            sizeHalfPoints: 22,
            otf: { ligatures: 'all', stylisticSets: [5], cntxtAlts: true },
          },
        },
      ],
    ])
    return mod.docStyleCss({ styles, docDefaults: {}, compatibilityMode, blocks: [] })
  }
  assert.equal(manuscript(15).includes(DOC_KERN_RULE), false)
  assert.equal(manuscript(12).includes(DOC_KERN_RULE), true)
  // table style whole-cell kerning checks document face
  const tableCss = (asciiFont) => {
    const styles = new Map([
      ['Grid', { styleId: 'Grid', name: 'Grid', type: 'table', tableDisplay: { wholeTable: { kernHalfPoints: 2 } } }],
    ])
    return mod.docStyleCss({ styles, docDefaults: { sizeHalfPoints: 22, asciiFont }, blocks: [] })
  }
  assert.match(tableCss('Calibri'), /table\[data-tbl-style="Grid"\] td, [^{]*th \{[^}]*font-kerning:normal/)
  assert.match(tableCss('Consolas'), /table\[data-tbl-style="Grid"\] td, [^{]*th \{[^}]*font-kerning:none/)
})

test('runKerns：run 自己换到无字距字体时只关闭继承的字距', () => {
  const inherited = (ascii, own = {}) => ({
    text: 'AV',
    ...own,
    effective: { fonts: { ascii }, sizeHalfPoints: 22, kernHalfPoints: 2 },
  })
  assert.equal(mod.runKerns(inherited('Arial', { fontAscii: 'Arial' })), null)
  assert.equal(mod.runKerns(inherited('Times New Roman', { fontAscii: 'Times New Roman' })), null)
  assert.equal(mod.runKerns(inherited('Consolas', { fontAscii: 'Consolas' })), false)
  assert.equal(mod.runKerns(inherited('Century Gothic')), null)
  assert.equal(mod.runKerns({ text: 'AV', fontAscii: 'Arial' }), null)
})

test('FontDialog 写属性时按字体面关闭字距', () => {
  const state = { ...mod.charSpacingFromAttrs({}, 11), kern: true, kernPt: 8 }
  const touched = new Set(['kern'])
  assert.deepEqual(
    pick(mod.charSpacingAttrs(state, touched, {}, 22, { font: 'Arial' })),
    { kernHalfPoints: 16, kern: true },
  )
  assert.deepEqual(
    pick(mod.charSpacingAttrs(state, touched, {}, 22, { font: 'Consolas' })),
    { kernHalfPoints: 16, kern: false },
  )
  assert.deepEqual(
    pick(mod.charSpacingAttrs(state, touched, {}, 22, { font: 'Verdana', bold: true })),
    { kernHalfPoints: 16, kern: false },
  )
  assert.deepEqual(
    pick(mod.charSpacingAttrs(state, touched, {}, 22, { font: 'Garamond', otf: { ligatures: 'all' } })),
    { kernHalfPoints: 16, kern: false },
  )
})
const pick = (attrs) => ({ kernHalfPoints: attrs.kernHalfPoints, kern: attrs.kern })

test('修订拒绝：按记录的字体重算字距（Bookman 保持关闭）', async () => {
  const rejected = async (face) => {
    const bytes = buildDocx({
      documentXml:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        '<w:p><w:r><w:rPr><w:b/>' +
        '<w:rPrChange w:id="9" w:author="Reviewer"><w:rPr>' +
        `<w:rFonts w:ascii="${face}" w:hAnsi="${face}"/><w:kern w:val="2"/><w:sz w:val="22"/>` +
        '</w:rPr></w:rPrChange></w:rPr><w:t>x</w:t></w:r></w:p>' +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440"/></w:sectPr>' +
        '</w:body></w:document>',
    })
    const parsed = await mod.parseDocx(bytes)
    editor = new renderer.Editor({
      extensions: renderer.editorExtensions,
      element: document.createElement('div'),
      content: mod.blocksToPmDoc(parsed.blocks, []),
    })
    const rpr = renderer.collectRevisions(editor.state.doc).find((r) => r.kind === 'rPrChange')
    assert.ok(rpr, '应识别 rPrChange 修订')
    editor.view.dispatch(
      editor.state.tr.setSelection(renderer.TextSelection.create(editor.state.doc, rpr.from + 1)),
    )
    renderer.rejectCurrentRevision(editor)
    let attrs = {}
    editor.state.doc.descendants((node) => {
      const ts = node.marks.find((m) => m.type.name === 'docTextStyle')
      if (node.isText && ts) attrs = ts.attrs
    })
    editor.destroy()
    editor = null
    return attrs
  }
  assert.deepEqual(
    { kernHalfPoints: (await rejected('Arial')).kernHalfPoints, kern: (await rejected('Arial')).kern },
    { kernHalfPoints: 2, kern: true },
  )
  const bookman = await rejected('Bookman Old Style')
  assert.equal(bookman.kernHalfPoints, 2)
  assert.equal(bookman.kern, false)
})
