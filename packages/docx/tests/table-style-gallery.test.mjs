// 内置表格样式库（表格设计 ▸ 表格样式画廊）：目录、写回项、卡片预览与保存往返
//
// 引擎 pin 自带 Word 的全部内置表格样式定义（105 个，分普通表格/网格表/列表）；
// 选一个文档里还没定义的内置样式时，先把 w:style 原文写进 styles.xml（StyleUpsert），
// 再套 tblStyleId——否则文件里只有一个悬空的 tblStyleId，Word 打开看不到样式。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unzipSync, strFromU8 } from 'fflate'
import { installDom, bundleEntry } from './editor-harness.mjs'
import { buildDocx } from './fixtures.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()

const entry = join(root, `tests/.table-style-entry-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export * from '../src/editor/table-style-catalog'",
    "export { parseDocx, saveDocx } from '@genoffice/docx-engine'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.table-style-entry-${process.pid}.ts`, 'table-style-catalog')
await rm(entry, { force: true })

const {
  TABLE_STYLE_ENTRIES,
  TABLE_STYLE_GROUPS,
  builtInTableStyleUpsert,
  tableStyleCardPreview,
  loadBuiltInTableStyleInfos,
  parseDocx,
  saveDocx,
} = mod

test('内置目录：105 个样式、id 唯一、三个分组都有货', () => {
  assert.equal(TABLE_STYLE_ENTRIES.length, 105)
  const ids = new Set(TABLE_STYLE_ENTRIES.map((e) => e.styleId))
  assert.equal(ids.size, TABLE_STYLE_ENTRIES.length)
  for (const g of TABLE_STYLE_GROUPS) {
    assert.ok(
      TABLE_STYLE_ENTRIES.some((e) => e.group === g),
      `分组 ${g} 应有条目`,
    )
  }
  assert.ok(ids.has('TableGrid'))
  assert.ok(ids.has('GridTable1Light-Accent1'))
  assert.ok(TABLE_STYLE_ENTRIES.every((e) => e.name.length > 0))
})

test('写回项：sourceXml 是 w:style 原文，未知 id 返回 null', () => {
  const up = builtInTableStyleUpsert('GridTable4-Accent1')
  assert.ok(up)
  assert.equal(up.styleId, 'GridTable4-Accent1')
  assert.equal(up.type, 'table')
  assert.equal(up.builtIn, true)
  assert.match(up.sourceXml, /^<w:style w:type="table" w:styleId="GridTable4-Accent1">/)
  assert.match(up.sourceXml, /<w:tblStylePr w:type="firstRow">/)
  assert.equal(builtInTableStyleUpsert('NoSuchStyle'), null)
})

test('保存：选内置样式 → styleUpserts 把定义写进 styles.xml，重开能读出这条 table 样式', async () => {
  const parsed = await parseDocx(new Uint8Array(buildDocx()))
  const up = builtInTableStyleUpsert('GridTable4-Accent1')
  const bytes = await saveDocx(parsed, [], { styleUpserts: [up] })
  const stylesXml = strFromU8(unzipSync(bytes)['word/styles.xml'])
  assert.match(stylesXml, /w:styleId="GridTable4-Accent1"/)
  // 定义完整（条件格式没丢）
  assert.match(stylesXml, /w:tblStylePr w:type="firstRow"/)
  const reopened = await parseDocx(bytes)
  const info = reopened.styles.get('GridTable4-Accent1')
  assert.ok(info, '重开应能读到新写的内置表格样式')
  assert.equal(info.type, 'table')
  assert.ok(info.tableDisplay, '应有显示信息（底纹/条件格式）')
})

test('画廊预览：隔行底纹 > 整表底纹；首行底纹当顶边、整表边框当边色', () => {
  assert.deepEqual(tableStyleCardPreview(undefined), {})
  const p1 = tableStyleCardPreview({ fill: 'EEEEEE' })
  assert.equal(p1.background, '#EEEEEE')
  const p2 = tableStyleCardPreview({
    band1Fill: 'D9E2F3',
    band2Fill: 'FFFFFF',
    firstRow: { fill: '4472C4' },
    borders: { top: { style: 'single', szEighths: 4, color: '2F5496' } },
  })
  assert.match(p2.background, /repeating-linear-gradient/)
  assert.match(p2.background, /#D9E2F3 0 50%,#FFFFFF 50% 100%/)
  assert.equal(p2.borderTopColor, '#4472C4')
  assert.equal(p2.borderColor, '#2F5496')
})

test('内置显示信息：能按主题读出样式（含 TableGrid 的显示）', async () => {
  const infos = await loadBuiltInTableStyleInfos(null)
  assert.ok(infos instanceof Map)
  assert.ok(infos.size > 50)
  assert.ok(infos.has('TableGrid'))
  assert.equal(infos.has('TableNormal'), false, 'TableNormal 不进画廊')
})
