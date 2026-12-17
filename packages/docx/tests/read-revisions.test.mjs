// docx.read --what revisions：删除侧的 w:delText 也要读得到（以前只认 w:t → 删侧为空）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, bundleEntry } from './editor-harness.mjs'
import { buildDocx } from './fixtures.mjs'

installDom()
const read = await bundleEntry('src/engine/read.ts', 'engine-read')

const DOC_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:del w:id="1" w:author="User" w:date="2026-01-01T00:00:00Z"><w:r><w:delText xml:space="preserve">项目报价为 3280 元。</w:delText></w:r></w:del><w:ins w:id="2" w:author="User" w:date="2026-01-01T00:00:00Z"><w:r><w:t>项目报价为 4150 元。</w:t></w:r></w:ins></w:p>
<w:sectPr/></w:body></w:document>`

test('修订读回：插入与删除两侧都有原文（删除侧读 w:delText）', () => {
  const bytes = new Uint8Array(buildDocx({ documentXml: DOC_XML }))
  const out = read.readMany(bytes, { what: 'revisions' })
  assert.match(out, /修订：插入 1，删除 1/)
  assert.match(out, /\+1 User：项目报价为 4150 元。/)
  assert.match(out, /-1 User：项目报价为 3280 元。/)
})

test('删除侧只含 delText（无 w:t）也读到；插入侧 w:t 照旧', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:del w:id="1" w:author="A"><w:r><w:delText>只有删除</w:delText></w:r></w:del></w:p>
<w:sectPr/></w:body></w:document>`
  const out = read.readMany(new Uint8Array(buildDocx({ documentXml: xml })), { what: 'revisions' })
  assert.match(out, /-1 A：只有删除/)
})

test('没有修订时照旧提示', () => {
  const out = read.readMany(new Uint8Array(buildDocx()), { what: 'revisions' })
  assert.match(out, /文档没有未处理的修订/)
})
