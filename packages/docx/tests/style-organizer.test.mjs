// 样式管理器（样式窗格 › 样式管理器）
//
// 管理器本身只做接线，真正干活的是引擎 pin 里的 style-organizer：
//   - listStylesXml(xml)          → 本文件的样式（custom / default / basedOn / 类型）
//   - styleCopyUpserts(src, id, tgt) → 把别的文件里的一条样式变成可写入本文档的 upsert
//                                       （重名时改名、basedOn 指向新名字）
//   - upsertStyleXml(xml, {remove:true}) → 从 styles.xml 摘掉定义
// 这里锁住我们依赖的这几条语义。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()

const entry = join(root, `tests/.org-entry-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { listStylesXml, styleCopyUpserts, upsertStyleXml } from '@genoffice/docx-engine'",
    '',
  ].join('\n'),
)
const { listStylesXml, styleCopyUpserts, upsertStyleXml } = await bundleEntry(
  `tests/.org-entry-${process.pid}.ts`,
  'org',
)
await rm(entry, { force: true })

const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const doc = (body) => `<w:styles ${NS}>${body}</w:styles>`

const SOURCE = doc(`
<w:style w:type="paragraph" w:customStyle="1" w:styleId="Foo"><w:name w:val="Foo"/><w:basedOn w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Normal" w:default="1"><w:name w:val="Normal"/></w:style>
<w:style w:type="character" w:customStyle="1" w:styleId="Bar"><w:name w:val="Bar"/><w:basedOn w:val="Foo"/></w:style>`)

test('列出样式：custom / default / 类型 / basedOn 都读得出来', () => {
  const styles = listStylesXml(SOURCE)
  assert.deepEqual(
    styles.map((s) => [s.styleId, s.type, s.custom, s.isDefault, s.basedOn]),
    [
      ['Foo', 'paragraph', true, false, 'Normal'],
      ['Normal', 'paragraph', false, true, undefined],
      ['Bar', 'character', true, false, 'Foo'],
    ],
  )
})

test('导入：源文件里没有重名时，按原 id 导入，父样式一起带过来', () => {
  const target = doc(`<w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/></w:style>`)
  const upserts = styleCopyUpserts(SOURCE, 'Bar', target)
  // Bar 依赖 Foo，Foo 又依赖 Normal（目标已有 Normal，不再重复带）
  assert.deepEqual(
    upserts.map((u) => u.styleId),
    ['Foo', 'Bar'],
    '父样式在前，依赖它的样式在后',
  )
  assert.match(upserts[1].sourceXml, /w:styleId="Bar"/)
  assert.match(upserts[1].sourceXml, /<w:basedOn w:val="Foo"\/>/)
})

test('导入：目标里已有同名样式时就地覆盖，并补上它缺的父样式', () => {
  const target = doc(
    `<w:style w:type="character" w:customStyle="1" w:styleId="Bar"><w:name w:val="Bar"/></w:style>`,
  )
  const upserts = styleCopyUpserts(SOURCE, 'Bar', target)
  // Word 的语义是覆盖：同一条 Bar 原地替换，另外把它缺的 Normal/Foo 带过来
  assert.deepEqual(
    upserts.map((u) => u.styleId),
    ['Normal', 'Foo', 'Bar'],
  )
  assert.match(upserts[2].sourceXml, /w:styleId="Bar"/)
})

test('删除：remove 会把定义从 styles.xml 摘掉，其它样式不动', () => {
  const after = upsertStyleXml(SOURCE, { styleId: 'Foo', remove: true })
  assert.doesNotMatch(after, /w:styleId="Foo"/)
  assert.match(after, /w:styleId="Normal"/)
  assert.match(after, /w:styleId="Bar"/)
})

test('改名：只写 w:name，样式 id 与其它定义保持原样', () => {
  const after = upsertStyleXml(SOURCE, { styleId: 'Foo', name: '新名字' })
  assert.match(after, /w:styleId="Foo"/)
  assert.match(after, /<w:name w:val="新名字"\/>/)
  assert.match(after, /<w:basedOn w:val="Normal"\/>/, '改名不该丢掉 basedOn')
})
