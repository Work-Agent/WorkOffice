// Zotero 快速引用 / 文库：引文域文本、插入目标、citeFromZotero 与分页/集合树
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()
const renderer = await loadRenderer()
const qc = await bundleEntry('src/editor/zotero/quick-cite.ts', 'zotero-quick-cite')
const ar = await bundleEntry('src/editor/zotero/auto-refresh.ts', 'zotero-auto-refresh')

let editor
afterEach(() => {
  editor?.destroy()
  editor = null
  localStorage.clear()
})

const smith = {
  key: 'ABCD2345',
  libraryId: 18084754,
  itemData: { id: 'http://zotero.org/users/18084754/items/ABCD2345', type: 'article-journal' },
  citation: '<span>(Smith, 2020)</span>',
}
const lee = {
  key: 'WXYZ6789',
  libraryId: 18084754,
  itemData: { id: 'http://zotero.org/users/18084754/items/WXYZ6789', type: 'book' },
  citation: '(Lee &amp; Park, 2021)',
}

function makeEditor(text = 'As shown before.', editable = true) {
  editor = new renderer.Editor({
    element: document.createElement('div'),
    editable,
    extensions: renderer.editorExtensions,
    content: {
      type: 'doc',
      content: [{ type: 'docParagraph', content: [{ type: 'text', text }] }],
    },
  })
  return editor
}

function instructionPayload(instr) {
  const prefix = 'ADDIN ZOTERO_ITEM CSL_CITATION '
  assert.ok(instr.startsWith(prefix))
  return JSON.parse(instr.slice(prefix.length))
}

test('引文文本：样式读取、HTML 转纯文本、簇合并与域指令', () => {
  assert.equal(qc.documentStyleId(''), 'apa')
  assert.equal(
    qc.documentStyleId(
      '<data data-version="3"><style id="http://www.zotero.org/styles/ieee" hasBibliography="1"/></data>',
    ),
    'ieee',
  )
  assert.equal(qc.documentStyleId('<data><style id="file:///custom.csl"/></data>'), 'apa')
  assert.equal(qc.plainCitation('<i>Nature</i> (2020)'), 'Nature (2020)')
  assert.equal(qc.plainCitation('(Lee &amp; Park, 2021)'), '(Lee & Park, 2021)')
  assert.equal(qc.plainCitation('Fran&#xE7;ois'), 'François')
  assert.equal(qc.clusterText(['(Smith, 2020)', '(Lee, 2021)']), '(Smith, 2020; Lee, 2021)')
  assert.equal(qc.clusterText(['[1]', '[1]']), '{Citation}')
  assert.equal(qc.clusterText(['Smith (2020)', '(Lee, 2021)']), 'Smith (2020); (Lee, 2021)')

  const payload = instructionPayload(qc.citationInstruction([smith, lee], '(A; B)', 'abc12345'))
  assert.equal(payload.citationID, 'abc12345')
  assert.equal(payload.properties.plainCitation, '(A; B)')
  assert.equal(payload.schema, qc.CSL_CITATION_SCHEMA)
  assert.deepEqual(payload.citationItems[0].uris, [
    'http://zotero.org/users/18084754/items/ABCD2345',
  ])
  assert.deepEqual(payload.citationItems[1].itemData, lee.itemData)
  assert.equal(qc.zoteroLocalErrorKey('off'), 'zoteroLocalApiOff')
  assert.equal(qc.zoteroLocalErrorKey('unreachable'), 'zoteroConnectionError')
  assert.equal(qc.zoteroLocalErrorKey('bad-response'), 'zoteroOperationError')
})

test('插入引文：生成 ZOTERO_ITEM 域，已有引文中不拆开而是插到其后', () => {
  const ed = makeEditor('See ')
  assert.equal(qc.hasZoteroFields(ed), false)
  ed.commands.setTextSelection(ed.state.doc.content.size - 1)
  assert.equal(qc.insertZoteroCitation(ed, [smith]), true)
  assert.equal(qc.hasZoteroFields(ed), true)
  // 光标放在既有引文中间：新引文插到整段引文之后，不拆开原域
  ed.commands.setTextSelection(1 + 'See (Smi'.length)
  assert.equal(qc.insertZoteroCitation(ed, [lee]), true)
  assert.equal(ed.state.doc.textContent, 'See (Smith, 2020)(Lee & Park, 2021)')
  const fields = []
  ed.state.doc.descendants((node) => {
    const instr = node.marks.find((m) => m.type.name === 'instrField')?.attrs.instr
    if (node.isText && instr) fields.push(`${node.text}|${instructionPayload(instr).citationItems.length}`)
  })
  assert.deepEqual(fields, ['(Smith, 2020)|1', '(Lee & Park, 2021)|1'])
})

test('citeFromZotero：本地 API 失败/不可编辑/脚注样式拒绝；成功插入并刷新', async () => {
  const ed = makeEditor('Before.')
  ed.commands.setTextSelection(ed.state.doc.content.size - 1)
  const base = {
    documentData: '',
    noteFields: false,
    refresh: async () => {},
  }
  const off = await qc.citeFromZotero(ed, ['ABCD2345'], {
    ...base,
    citeData: async () => ({ ok: false, errorCode: 'off', error: 'off' }),
  })
  assert.deepEqual(off, { ok: false, error: 'zoteroLocalApiOff' })

  const locked = makeEditor('Before.', false)
  const rejected = await qc.citeFromZotero(locked, ['ABCD2345'], {
    ...base,
    citeData: async () => ({ ok: true, value: [smith] }),
  })
  assert.deepEqual(rejected, { ok: false, error: 'zoteroCannotInsert' })

  const noteDoc = await qc.citeFromZotero(ed, ['ABCD2345'], {
    ...base,
    documentData: '<pref name="noteType" value="1"/>',
    citeData: async () => ({ ok: true, value: [smith] }),
  })
  assert.deepEqual(noteDoc, { ok: false, error: 'zoteroNoteStyleUnsupported' })

  let refreshed = 0
  let askedStyle = ''
  const ok = await qc.citeFromZotero(ed, ['ABCD2345'], {
    ...base,
    documentData: '<style id="http://www.zotero.org/styles/ieee"/>',
    citeData: async (_keys, style) => {
      askedStyle = style
      return { ok: true, value: [smith] }
    },
    refresh: async () => {
      refreshed += 1
    },
  })
  assert.deepEqual(ok, { ok: true, refreshed: true })
  assert.equal(askedStyle, 'ieee')
  assert.equal(refreshed, 1)
  assert.equal(ed.state.doc.textContent, 'Before.(Smith, 2020)')
})

test('Auto-refresh 存取与条件；文库集合树按父子顺序与缩进深度展开', async () => {
  assert.equal(ar.loadZoteroAutoRefresh(), true)
  ar.saveZoteroAutoRefresh(false)
  assert.equal(ar.loadZoteroAutoRefresh(), false)
  const input = {
    enabled: true,
    zoteroInstalled: true,
    editable: true,
    hasDocumentData: true,
    hasFields: true,
    noteFields: false,
  }
  assert.equal(ar.shouldAutoRefresh(input), true)
  for (const key of ['enabled', 'zoteroInstalled', 'editable', 'hasDocumentData', 'hasFields']) {
    assert.equal(ar.shouldAutoRefresh({ ...input, [key]: false }), false, key)
  }
  assert.equal(ar.shouldAutoRefresh({ ...input, noteFields: true }), false)
  const pane = await bundleEntry('src/editor/components/ZoteroLibraryPane.tsx', 'zotero-pane')
  const tree = pane.collectionTree([
    { key: 'B', name: 'Child', parent: 'A' },
    { key: 'A', name: 'Root', parent: null },
    { key: 'C', name: 'Orphan', parent: 'gone' },
    { key: 'D', name: 'Grandchild', parent: 'B' },
  ])
  assert.deepEqual(
    tree.map((x) => [x.collection.key, x.depth]),
    [
      ['A', 0],
      ['B', 1],
      ['D', 2],
      ['C', 0],
    ],
  )
})


test('ZoteroDocumentController：刷新回传同码/同文不产生编辑或撤销步', async () => {
  // controller 与编辑器必须共用同一份 ProseMirror 实例：放在同一个包里
  const root = fileURLToPath(new URL('..', import.meta.url))
  const entry = join(root, `tests/.zotero-controller-${process.pid}.ts`)
  await writeFile(
    entry,
    [
      "export { editorExtensions } from '../src/editor/editor/extensions'",
      "export { Editor } from '@tiptap/core'",
      "export { insertZoteroCitation } from '../src/editor/zotero/quick-cite'",
      "export { ZoteroDocumentController } from '../src/editor/zotero/controller'",
      '',
    ].join('\n'),
  )
  const mod = await bundleEntry(`tests/.zotero-controller-${process.pid}.ts`, 'zotero-controller')
  await rm(entry, { force: true })
  const ed = new mod.Editor({
    element: document.createElement('div'),
    extensions: mod.editorExtensions,
    content: {
      type: 'doc',
      content: [{ type: 'docParagraph', content: [{ type: 'text', text: 'See ' }] }],
    },
  })
  try {
    ed.commands.setTextSelection(ed.state.doc.content.size - 1)
    assert.equal(mod.insertZoteroCitation(ed, [smith]), true)
    const controller = new mod.ZoteroDocumentController(ed, { get: () => '', set: () => {} })
    const call = (command, args) => controller.handle({ requestId: 't', command, args })
    const [ids, codes] = await call('Document_getFields', [1, 'Field'])
    assert.equal(ids.length, 1)
    assert.ok(codes[0].startsWith('ITEM CSL_CITATION '))
    const opened = ed.state.doc
    let updates = 0
    ed.on('update', () => {
      updates += 1
    })
    await call('Field_setCode', [1, ids[0], codes[0]])
    await call('Field_setText', [1, ids[0], '(Smith, 2020)', false])
    assert.equal(ed.state.doc, opened)
    assert.equal(updates, 0)
    await call('Field_setText', [1, ids[0], '(Smith, 2021)', false])
    assert.equal(ed.state.doc.textContent, 'See (Smith, 2021)')
    assert.equal(updates, 1)
  } finally {
    ed.destroy()
  }
})
