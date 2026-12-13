// 域标记节点（docXeMark）与引文开关
//
// 这个节点同时承载四种不可见域：XE（索引项）、TA（引文目录）、TC（目录项）、
// LINK 类的成对标记。以前本地 schema 只有 `term`，带开关的 XE、TA/TC 标记与
// 链接域在**保存时会被丢掉**；这里锁住现在这套属性集，防止再退回去。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()

const entry = join(root, `tests/.xe-entry-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { editorExtensions } from '../src/editor/editor/extensions'",
    "export { getSchema } from '@tiptap/core'",
    "export { citationOf, citationRuns, citationSwitches, shortCitationSwitches } from '../src/editor/editor/citations'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.xe-entry-${process.pid}.ts`, 'xe')
await rm(entry, { force: true })

const { editorExtensions, getSchema, citationOf, citationSwitches, shortCitationSwitches } = mod

test('docXeMark 带上游那套属性（XE 开关 / TA / TC / 链接标记）', () => {
  const schema = getSchema(editorExtensions)
  const attrs = schema.nodes.docXeMark.spec.attrs ?? {}
  for (const key of ['term', 'switches', 'ta', 'taRuns', 'tc', 'linkBegin', 'linkEnd', 'locked']) {
    assert.ok(key in attrs, `docXeMark 缺少属性 ${key}`)
  }
  assert.equal(attrs.term.default, '')
  assert.equal(attrs.switches.default, null)
  assert.equal(attrs.locked.default, false)
})

test('引文开关：长/短引文与类别写进 TA 的 switches', () => {
  const citation = { long: 'Smith v Jones, 123 F.3d 45', short: 'Smith', category: 3 }
  const long = citationSwitches(citation)
  assert.match(long, /\\l "Smith v Jones, 123 F\.3d 45"/)
  assert.match(long, /\\s "Smith"/)
  assert.match(long, /\\c "?3"?/)
  const short = shortCitationSwitches('Smith')
  assert.match(short, /\\s "Smith"/)
  assert.doesNotMatch(short, /\\l /)
})

test('citationOf 从 switches 解析回长/短引文与类别（默认类别 1）', () => {
  const parsed = citationOf('\\l "Long name" \\s "Short"')
  assert.equal(parsed.long, 'Long name')
  assert.equal(parsed.short, 'Short')
  assert.equal(parsed.category, 1)
  assert.equal(citationOf('\\s "Only short"').category, 1)
})
