// WorkStudio SDK 引擎契约：guide / read / load / 无页面拒绝 / 页面队列 / save。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildDocx } from './fixtures.mjs'

const { workstudio } = await import('../dist/engine.js')
const file = new URL('../.test-sdk.docx', import.meta.url)
const ref = pathToFileURL(fileURLToPath(file)).href
await writeFile(file, buildDocx())

let emit = () => {}
const scope = { pluginId: 'docx', events: { emit: (name, data) => emit(name, data) }, log: console }
await workstudio.lifecycle.activate(scope)
const ctx = {
  fs: {
    read: async (target) => new Uint8Array(await readFile(fileURLToPath(target))),
    write: async (target, bytes) => writeFile(fileURLToPath(target), bytes),
  },
  changed: () => {},
  log: console,
}

test('guide / read / load', async () => {
  const guide = await workstudio.commands['docx.guide'].run({ ref }, ctx)
  assert.match(guide, /blocks/)
  const read = await workstudio.commands['docx.read'].run({ ref, what: 'context' }, ctx)
  assert.match(read, /blocks=/)
  const loaded = await workstudio.commands['docx.load'].run({ ref }, ctx)
  assert.ok(loaded.bytes instanceof Uint8Array)
  assert.equal(typeof loaded.hash, 'string')
})

test('guide：审阅 / 页面设置类动作已接线', async () => {
  const guide = await workstudio.commands['docx.guide'].run({ group: 'actions' }, ctx)
  for (const name of [
    'add_comment',
    'reply_comment',
    'resolve_comment',
    'delete_comment',
    'insert_footnote',
    'insert_endnote',
    'delete_note',
    'edit_note',
    'set_header_footer',
    'set_page_setup',
    'insert_section_break',
    'define_style',
    'set_watermark',
  ]) {
    assert.match(guide, new RegExp(`^- ${name}\\b`, 'm'), `${name} 应出现在 actions 目录`)
  }
  const all = await workstudio.commands['docx.guide'].run({}, ctx)
  assert.match(all, /actions=23/)
  assert.match(all, /未接线（不进目录）：write_document, generate_mindmap/)
})

test('create：只创建空白 seed，目标存在拒绝', async () => {
  const target = new URL('../.test-created.docx', import.meta.url)
  const targetRef = pathToFileURL(fileURLToPath(target)).href
  const created = await workstudio.commands['docx.create'].run({ ref: targetRef }, ctx)
  assert.equal(created.created, true)
  const loaded = await workstudio.commands['docx.load'].run({ ref: targetRef }, ctx)
  assert.ok(loaded.bytes instanceof Uint8Array)
  await assert.rejects(
    () => workstudio.commands['docx.create'].run({ ref: targetRef }, ctx),
    /resource\.exists/,
  )
  await unlink(target).catch(() => {})
})

test('无页面 apply 直接拒绝', async () => {
  await assert.rejects(
    () => workstudio.commands['docx.apply'].run({ ref, commands: '[]' }, ctx),
    /command\.page-unavailable/,
  )
})

test('页面队列：apply → pending → ack', async () => {
  await workstudio.commands['docx.attach'].run({ ref, pageId: 'p1' }, ctx)
  const eventP = new Promise((resolve) => {
    emit = (name, data) => name === 'request' && resolve(data)
  })
  const pending = workstudio.commands['docx.apply'].run(
    { ref, commands: '[{"op":"setText","index":1,"text":"新"}]' },
    ctx,
  )
  const event = await eventP
  assert.equal(event.type, 'apply')
  const request = await workstudio.commands['docx.pending'].run({ id: event.id }, ctx)
  assert.equal(request.type, 'apply')
  assert.equal(request.commands.length, 1)
  const receipt = { ref, hash: 'h', size: 1, at: 1, applied: 1 }
  await workstudio.commands['docx.ack'].run(
    { id: event.id, ok: true, payload: JSON.stringify({ receipt }) },
    ctx,
  )
  assert.equal((await pending).hash, 'h')
})

test('页面未接单时读取最近保存的文件并标明来源', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let id
  emit = (name, data) => { if (name === 'request') id = data.id }
  const read = workstudio.commands['docx.read']
  const queued = read.run({ ref, what: 'find', query: '营收' }, ctx)
  t.mock.timers.tick(3_000)
  const result = await queued
  assert.equal(result.source, 'disk')
  assert.equal(result.docRev, undefined)
  assert.match(result.warning, /最近保存.*未保存/)
  assert.equal(result.hits.length, 1)
  assert.equal(await workstudio.commands['docx.pending'].run({ id }, ctx), null)
  const context = read.run({ ref, what: 'context' }, ctx)
  t.mock.timers.tick(3_000)
  assert.match(await context, /^source=disk warning=.*未保存/)
})

test('已接单的页面读取可以超过接单时限，仍返回当前版本', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let id
  emit = (name, data) => { if (name === 'request') id = data.id }
  const queued = workstudio.commands['docx.read'].run({ ref, what: 'find', query: '营收' }, ctx)
  assert.equal((await workstudio.commands['docx.pending'].run({ id }, ctx)).type, 'read')
  t.mock.timers.tick(3_001)
  const data = { source: 'page', docRev: 7, hits: [{ text: '含未保存的营收修改' }] }
  const ack = await workstudio.commands['docx.ack'].run({
    id, ok: true, payload: JSON.stringify({ data }),
  }, ctx)
  assert.equal(ack.ok, true)
  assert.deepEqual(await queued, data)
})

test('save：typed array 往返 + hash CAS', async () => {
  const loaded = await workstudio.commands['docx.load'].run({ ref }, ctx)
  const saved = await workstudio.commands['docx.save'].run(
    { ref, pageId: 'p1', bytes: loaded.bytes, baseHash: loaded.hash, type: 'page' },
    ctx,
  )
  assert.equal(saved.hash, loaded.hash)
  await assert.rejects(
    () =>
      workstudio.commands['docx.save'].run(
        { ref, pageId: 'p1', bytes: loaded.bytes, baseHash: 'stale', type: 'page' },
        ctx,
      ),
    /command\.stale/,
  )
})

test('cleanup', async () => {
  await workstudio.lifecycle.deactivate(scope)
  await unlink(file).catch(() => {})
})
