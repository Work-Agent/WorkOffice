// 样式集：自定义样式集存取、样式集预览卡片、主题文件解析工具
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, bundleEntry } from './editor-harness.mjs'
import { buildDocx } from './fixtures.mjs'

installDom()
const root = fileURLToPath(new URL('..', import.meta.url))
const entry = join(root, `tests/.style-sets-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export {",
    "  customStyleSets, saveCustomStyleSet, deleteCustomStyleSet,",
    "} from '../src/editor/custom-style-sets'",
    "export { styleSetPreviews, styleSetLineCss } from '../src/editor/style-set-previews'",
    "export { themePickOf, savedThemesOf } from '../src/editor/saved-themes'",
    "export { parseDocx } from '@genoffice/docx-engine'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.style-sets-${process.pid}.ts`, 'style-sets')
await rm(entry, { force: true })

afterEach(() => localStorage.clear())

test('自定义样式集：保存/同名覆盖/删除', () => {
  assert.deepEqual(mod.customStyleSets(), [])
  assert.equal(mod.saveCustomStyleSet('  ', '<w:style/>'), false)
  assert.equal(mod.saveCustomStyleSet('我的样式集', '<w:styles/>'), true)
  assert.equal(mod.customStyleSets().length, 1)
  assert.equal(mod.customStyleSets()[0].name, '我的样式集')
  assert.equal(mod.saveCustomStyleSet('我的样式集', '<w:styles><w:style/></w:styles>'), true)
  assert.equal(mod.customStyleSets().length, 1)
  assert.ok(mod.customStyleSets()[0].xml.includes('<w:style/>'))
  mod.deleteCustomStyleSet(mod.customStyleSets()[0].id)
  assert.deepEqual(mod.customStyleSets(), [])
})

test('样式集预览：当前文档 + 自定义 + 12 个内置样式集', async () => {
  const bytes = await buildDocx({})
  const parsed = await mod.parseDocx(bytes)
  const previews = await mod.styleSetPreviews({
    parsed,
    pending: [],
    custom: [{ id: 'set1', name: '自定义一', xml: '<w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' }],
  })
  assert.equal(previews.length, 14)
  assert.equal(previews[0].id, null)
  assert.equal(previews[0].custom, undefined)
  assert.equal(previews[1].custom?.name, '自定义一')
  assert.equal(previews.filter((p) => p.id).length, 12)
  // 预览样式样式行可生成
  const css = mod.styleSetLineCss({ display: { font: 'Calibri', sizeHalfPoints: 22, bold: true } })
  assert.equal(css.fontFamily !== undefined, true)
  assert.equal(css.fontSize, '11pt')
})

test('主题文件工具：themePickOf 保留字体/颜色，空列表解析为空', () => {
  const pick = mod.themePickOf({
    fonts: { major: 'A', minor: 'B' },
    colors: { accent1: '112233' },
  })
  assert.equal(pick.fonts.major, 'A')
  assert.equal(pick.colors.accent1, '112233')
  assert.deepEqual(mod.savedThemesOf([]), [])
  assert.deepEqual(mod.savedThemesOf([{ name: 'bad.thmx', xml: '<not-a-theme/>' }]), [])
})
