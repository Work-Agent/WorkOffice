// 脚注/尾注选项「应用于：本节」：只写变了的字段到节自己的 sectPr
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const entry = join(root, `tests/.note-section-entry-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export * from '../src/editor/note-props'",
    "export { applySectionSettings } from '@genoffice/docx-engine'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.note-section-entry-${process.pid}.ts`, 'note-section')
await rm(entry, { force: true })
const {
  defaultNoteProps,
  notePropsDelta,
  mergeSectionNoteProps,
  sectionNotePropsOf,
  applySectionSettings,
} = mod

const base = {
  footnote: { ...defaultNoteProps('footnote'), numFmt: 'decimal', numStart: 1 },
  endnote: { ...defaultNoteProps('endnote'), numFmt: 'lowerRoman', numStart: 1 },
}

test('delta：只收变了的编号字段，位置是文档级的不写入节', () => {
  const next = {
    footnote: { ...base.footnote, pos: 'beneathText', numFmt: 'lowerLetter', numStart: 3 },
    endnote: { ...base.endnote },
  }
  const delta = notePropsDelta(base, next)
  assert.deepEqual(delta.footnote, { numFmt: 'lowerLetter', numStart: 3 })
  assert.deepEqual(delta.endnote, {})
  const props = sectionNotePropsOf(delta.footnote)
  assert.deepEqual(props, { numFmt: 'lowerLetter', numStart: 3 })
  assert.equal('pos' in props, false)
})

test('merge：文档级基准 + 节 delta → 该节的值；空 delta 保持基准', () => {
  const next = {
    footnote: { ...base.footnote, numRestart: 'eachPage' },
    endnote: { ...base.endnote },
  }
  const delta = notePropsDelta(base, next)
  const merged = mergeSectionNoteProps(base, delta)
  assert.equal(merged.footnote.numRestart, 'eachPage')
  assert.equal(merged.footnote.numFmt, 'decimal')
  assert.equal(merged.endnote.numFmt, 'lowerRoman')
  const same = mergeSectionNoteProps(base, {})
  assert.deepEqual(same, base)
})

test('applySectionSettings：节自己的 footnotePr 写进 sectPr，保留既有元素', () => {
  const sectPr =
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1800" w:bottom="1440" w:left="1800"/><w:footnotePr><w:numFmt w:val="decimal"/></w:footnotePr></w:sectPr>'
  const settings = {
    pageWidth: 11906,
    pageHeight: 16838,
    orientation: 'portrait',
    marginTop: 1440,
    marginRight: 1800,
    marginBottom: 1440,
    marginLeft: 1800,
    pageBorder: false,
    footnotePr: { numFmt: 'lowerLetter', numStart: 3 },
  }
  const xml = applySectionSettings(sectPr, settings)
  assert.match(xml, /<w:footnotePr>.*w:numFmt w:val="lowerLetter".*w:numStart w:val="3".*<\/w:footnotePr>/)
  assert.match(xml, /<w:pgSz/)
  assert.match(xml, /<w:pgMar/)
})
