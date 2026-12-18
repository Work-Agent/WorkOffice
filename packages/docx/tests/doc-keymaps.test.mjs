// 文档级键位（Customizations 部件）：读取/写入 KCM、文档键位覆盖本机、分配/移除文档键位
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, bundleEntry } from './editor-harness.mjs'
import { buildDocx } from './fixtures.mjs'

installDom()
const root = fileURLToPath(new URL('..', import.meta.url))
const entry = join(root, `tests/.doc-keymaps-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export {",
    "  DOCUMENT_BINDINGS, fciNameOf, chordToKcm, kcmToChord, docKeysFromXml, docKeysXml,",
    "  isLiveDocKey, layerDocKeys, assignDocKey, removeDocKey, resetDocKeys,",
    "  documentKeyEditable, documentKeysEditable,",
    "} from '../src/editor/doc-keymaps'",
    "export { setDocumentKeyLayer, effectiveKeyOverrides } from '../src/editor/key-overrides'",
    "export { parseDocx, saveDocx } from '@genoffice/docx-engine'",
    "export { ShortcutsDialog } from '../src/editor/components/ShortcutsDialog'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.doc-keymaps-${process.pid}.ts`, 'doc-keymaps')
await rm(entry, { force: true })

afterEach(() => {
  mod.setDocumentKeyLayer(null)
  localStorage.clear()
})

const XML =
  '<wne:tcg xmlns:wne="http://schemas.microsoft.com/office/word/2006/wordml"><wne:keymaps>' +
  '<wne:keymap wne:kcmPrimary="0253"><wne:fci wne:fciName="FileSave" wne:swArg="0000"/></wne:keymap>' +
  '<wne:keymap wne:kcmPrimary="0242"><wne:fci wne:fciName="Bold" wne:swArg="0000"/></wne:keymap>' +
  '</wne:keymaps></wne:tcg>'

test('KCM 与键位互转：Ctrl+S/Ctrl+B 往返', () => {
  assert.equal(mod.chordToKcm('Ctrl+S'), 0x0253)
  assert.equal(mod.kcmToChord(0x0253, false), 'Ctrl+S')
  assert.equal(mod.kcmToChord(0x0242, false), 'Ctrl+B')
  assert.equal(mod.fciNameOf('save'), 'FileSave')
  assert.equal(mod.fciNameOf('save-as'), 'FileSaveAs')
  assert.ok(mod.DOCUMENT_BINDINGS.includes('bold'))
})

test('docKeysFromXml / docKeysXml：解析文档键位并写回 Customizations', () => {
  const keys = mod.docKeysFromXml(XML, false)
  assert.equal(keys.length, 2)
  assert.deepEqual(keys.map((k) => [k.id, k.chord]), [
    ['save', 'Ctrl+S'],
    ['bold', 'Ctrl+B'],
  ])
  assert.equal(mod.isLiveDocKey(keys[0]), true)
  const xml = mod.docKeysXml(XML, keys)
  assert.match(xml, /wne:kcmPrimary="0253"/)
  assert.match(xml, /fciName="Bold"/)
})

test('layerDocKeys / assignDocKey / removeDocKey：文档键位覆盖本机并生成 mask', () => {
  const keys = mod.docKeysFromXml(XML, false)
  const layered = mod.layerDocKeys({ save: 'Ctrl+Shift+S' }, keys, false)
  assert.equal(layered.save, 'Ctrl+S')
  assert.equal(layered.bold, 'Ctrl+B')

  const assigned = mod.assignDocKey({}, [], 'italic', 'Ctrl+I', false)
  assert.ok(Array.isArray(assigned))
  assert.equal(assigned[0].id, 'italic')
  assert.equal(assigned[0].chord, 'Ctrl+I')
  assert.equal(mod.assignDocKey({}, [], 'bold', 'bogus', false), null)

  const removed = mod.removeDocKey({}, keys, 'bold', 'Ctrl+B', false)
  assert.ok(Array.isArray(removed))
  assert.equal(removed.some((k) => k.chord === 'Ctrl+B' && k.id === null), true)
})

test('setDocumentKeyLayer：文档键位叠加到生效按键映射', () => {
  mod.setDocumentKeyLayer({ save: 'Ctrl+Alt+S' })
  assert.equal(mod.effectiveKeyOverrides().save, 'Ctrl+Alt+S')
  mod.setDocumentKeyLayer(null)
  assert.notEqual(mod.effectiveKeyOverrides().save, 'Ctrl+Alt+S')
})

test('文档键位编辑：可分配命令限制与 Customizations 保存往返', async () => {
  assert.equal(mod.documentKeyEditable('bold'), true)
  assert.equal(mod.documentKeyEditable('save'), true)
  assert.equal(mod.documentKeyEditable('layout-kernel'), false)
  assert.equal(mod.documentKeysEditable(undefined), true)
  assert.equal(mod.documentKeysEditable('<wne:tcg xmlns:wne="http://schemas.microsoft.com/office/word/2006/wordml"/>'), true)
  assert.equal(mod.documentKeysEditable('<root/>'), false)

  const parsed = await mod.parseDocx(new Uint8Array(buildDocx()))
  assert.equal(parsed.keyCustomizations, undefined)
  const assigned = mod.assignDocKey({}, [], 'save', 'Ctrl+Shift+S', false)
  assert.ok(assigned)
  const xml = mod.docKeysXml(parsed.keyCustomizations, assigned)
  assert.ok(xml)
  const saved = await mod.saveDocx(parsed, [], { keyCustomizations: xml })
  const reopened = await mod.parseDocx(saved)
  assert.match(reopened.keyCustomizations ?? '', /wne:keymaps/)
  const back = mod.docKeysFromXml(reopened.keyCustomizations, false)
  assert.deepEqual(back.map((k) => [k.id, k.chord]), [['save', 'Ctrl+Shift+S']])

  // 清除文档改绑后写回 mask/空表；resetDocKeys 只留本应用不认识的条目
  const cleared = mod.resetDocKeys(back)
  assert.deepEqual(cleared, [])
  const clearedXml = mod.docKeysXml(reopened.keyCustomizations, cleared)
  assert.ok(clearedXml)
  assert.doesNotMatch(clearedXml, /keymap\b/)
})
