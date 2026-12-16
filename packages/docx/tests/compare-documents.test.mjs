// 比较/合并文档（CompareDocumentsDialog + runCompare）：对话框选项模型 + 引擎红线段落生成
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unzipSync, strFromU8 } from 'fflate'
import { installDom, bundleEntry } from './editor-harness.mjs'
import { buildDocx, DOCUMENT_XML } from './fixtures.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()

const entry = join(root, `tests/.compare-entry-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export * from '../src/editor/compare-request'",
    "export { runCompare, compareSideTracked } from '../src/editor/review-actions'",
    "export { parseDocx } from '@genoffice/docx-engine'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.compare-entry-${process.pid}.ts`, 'compare-documents')
await rm(entry, { force: true })
const { ALL_COMPARE_SETTINGS, effectiveSettings, settingAvailable, targetAvailable, originalLabelAvailable, runCompare, parseDocx } = mod

test('对话框选项：非新文档目标把跨部件设置关掉，写回目标必须是在此打开的文档', () => {
  const custom = { ...ALL_COMPARE_SETTINGS, comments: false }
  const eff = effectiveSettings(custom, 'original')
  assert.equal(eff.comments, false)
  assert.equal(eff.headersFooters, false)
  assert.equal(eff.notes, false)
  assert.equal(eff.textBoxes, false)
  assert.equal(eff.fields, false)
  assert.equal(eff.moves, true)
  assert.equal(settingAvailable('notes', 'new'), true)
  assert.equal(settingAvailable('notes', 'original'), false)

  const current = { kind: 'current' }
  const file = { kind: 'file', name: 'b.docx' }
  assert.equal(targetAvailable('new', current, file, false), true)
  assert.equal(targetAvailable('original', current, file, true), true)
  assert.equal(targetAvailable('revised', current, file, true), false)
  assert.equal(targetAvailable('original', current, file, false), false)
})

test('合并文档：原文档一侧的未署名修订可以另署名字（仅文件侧、仅 combine）', () => {
  const file = { kind: 'file', name: 'a.docx' }
  const current = { kind: 'current' }
  assert.equal(originalLabelAvailable('combine', file, 'new'), true)
  assert.equal(originalLabelAvailable('combine', current, 'new'), true)
  assert.equal(originalLabelAvailable('combine', current, 'original'), false)
  assert.equal(originalLabelAvailable('compare', file, 'new'), false)
})

test('runCompare：两个文件 → 红线段落交给宿主 openResultTab，摘要写状态', async () => {
  const revisedXml = DOCUMENT_XML.replace('增长 20%', '增长 30%')
  const bytesA = new Uint8Array(buildDocx())
  const bytesB = new Uint8Array(buildDocx({ documentXml: revisedXml }))
  const parsedA = await parseDocx(bytesA)
  const parsedB = await parseDocx(bytesB)

  let delivered = null
  window.desktop = {
    openResultTab: async (data) => {
      delivered = data
    },
  }
  let status = ''
  const ctx = {
    editor: null,
    doc: null,
    dirtyRef: { current: false },
    setStatus: (s) => {
      status = s
    },
    notePrompt: null,
    setNotePrompt: () => undefined,
    footnotes: [],
    endnotes: [],
    setFootnotes: () => undefined,
    setEndnotes: () => undefined,
    setNotesDirty: () => undefined,
    comments: [],
    setComments: () => undefined,
    setCommentsDirty: () => undefined,
    setCommentComposing: () => undefined,
    setShowComments: () => undefined,
    setCommentFocus: () => undefined,
    setInkAnnotations: () => undefined,
    setInksDirty: () => undefined,
    setCompareResult: () => undefined,
    currentDocBytes: async () => null,
  }
  await runCompare(ctx, {
    mode: 'compare',
    original: { kind: 'file', name: 'a.docx', parsed: parsedA, bytes: bytesA, author: '甲' },
    revised: { kind: 'file', name: 'b.docx', parsed: parsedB, bytes: bytesB, author: '乙' },
    author: '评审',
    settings: ALL_COMPARE_SETTINGS,
    granularity: 'word',
    target: 'new',
  })
  assert.ok(delivered instanceof Uint8Array)
  const xml = strFromU8(unzipSync(delivered)['word/document.xml'])
  assert.match(xml, /<w:(ins|del)\b/)
  assert.match(status, /评审/)
  delete window.desktop
})

test('runCompare：内容一致时不交付结果，提示没有差异', async () => {
  const bytesA = new Uint8Array(buildDocx())
  const parsedA = await parseDocx(bytesA)
  const parsedB = await parseDocx(new Uint8Array(buildDocx()))
  let delivered = false
  window.desktop = {
    openResultTab: async () => {
      delivered = true
    },
  }
  let status = ''
  const ctx = {
    editor: null,
    doc: null,
    dirtyRef: { current: false },
    setStatus: (s) => {
      status = s
    },
    notePrompt: null,
    setNotePrompt: () => undefined,
    footnotes: [],
    endnotes: [],
    setFootnotes: () => undefined,
    setEndnotes: () => undefined,
    setNotesDirty: () => undefined,
    comments: [],
    setComments: () => undefined,
    setCommentsDirty: () => undefined,
    setCommentComposing: () => undefined,
    setShowComments: () => undefined,
    setCommentFocus: () => undefined,
    setInkAnnotations: () => undefined,
    setInksDirty: () => undefined,
    setCompareResult: () => undefined,
    currentDocBytes: async () => null,
  }
  await runCompare(ctx, {
    mode: 'compare',
    original: { kind: 'file', name: 'a.docx', parsed: parsedA, bytes: bytesA, author: '甲' },
    revised: { kind: 'file', name: 'b.docx', parsed: parsedB, bytes: new Uint8Array(buildDocx()), author: '乙' },
    author: '评审',
    settings: ALL_COMPARE_SETTINGS,
    granularity: 'word',
    target: 'new',
  })
  assert.equal(delivered, false)
  assert.match(status, /没有差异/)
  delete window.desktop
})
