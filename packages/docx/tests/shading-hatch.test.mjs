// 段落底纹图案：w:shd 阴影线 CSS + 对话框 attrs 往返 + 编辑器渲染
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()
const root = fileURLToPath(new URL('..', import.meta.url))
const renderer = await loadRenderer()
const entry = join(root, `tests/.shading-hatch-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { SHADING_HATCHES, shadingHatchCss } from '../src/editor/editor/shading-hatch'",
    "export { bordersShadingAttrs, bordersShadingFromAttrs } from '../src/editor/borders-shading'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.shading-hatch-${process.pid}.ts`, 'shading-hatch')
await rm(entry, { force: true })

let editor
after(() => editor?.destroy())

test('阴影线：12 种图案、深浅线宽、颜色与未知值', () => {
  assert.equal(mod.SHADING_HATCHES.length, 12)
  const horz = mod.shadingHatchCss('horzStripe', '112233')
  assert.match(horz, /repeating-linear-gradient\(0deg,#112233 0 3px,transparent 3px 6px\)/)
  const thin = mod.shadingHatchCss('thinDiagCross', null)
  assert.equal((thin.match(/repeating-linear-gradient/g) ?? []).length, 2)
  assert.match(thin, /transparent 1px 4px/)
  assert.match(thin, /#000000/)
  assert.equal(mod.shadingHatchCss('pct50', '000000'), null)
})

test('底纹图案 attrs 往返：shadingFill/shadingClear/shadingPattern', () => {
  const attrs = mod.bordersShadingAttrs({
    sides: { t: false, b: false, l: false, r: false },
    color: '000000',
    szPt: 0.5,
    spacePt: 0,
    shading: null,
    pattern: 'horzStripe',
    patternColor: 'C00000',
  })
  assert.equal(attrs.shadingFill, null)
  assert.equal(attrs.shadingClear, false)
  assert.deepEqual(JSON.parse(attrs.shadingPattern), { val: 'horzStripe', color: 'c00000' })
  const back = mod.bordersShadingFromAttrs(attrs)
  assert.equal(back.pattern, 'horzStripe')
  assert.equal(back.patternColor, 'C00000')
  const none = mod.bordersShadingFromAttrs({})
  assert.equal(none.pattern, null)
  assert.equal(none.patternColor, '000000')
})

test('渲染：段落底纹图案输出 background-image 与填充底色', () => {
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [
        {
          type: 'docParagraph',
          attrs: {
            blockId: 'p1',
            shadingFill: 'FFFFFF',
            shadingPattern: JSON.stringify({ val: 'vertStripe', color: '0000FF' }),
          },
          content: [{ type: 'text', text: 'hatched' }],
        },
      ],
    },
  })
  const p = editor.view.dom.querySelector('p')
  assert.ok(p)
  const style = p.getAttribute('style') ?? ''
  assert.match(style, /background-image:\s*repeating-linear-gradient\(90deg/)
  assert.match(style, /background-color:\s*(#FFFFFF|rgb\(255, 255, 255\))/)
})
