// WorkStudio SDK 引擎契约：guide / read / load / 无页面拒绝 / 页面队列 / save。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomBytes } from 'node:crypto'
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
  const request = await workstudio.commands['docx.pending'].run({ id: event.id, pageId: 'p1' }, ctx)
  assert.equal(request.type, 'apply')
  assert.equal(request.commands.length, 1)
  const receipt = { ref, hash: 'h', size: 1, at: 1, applied: 1 }
  await workstudio.commands['docx.ack'].run(
    { id: event.id, pageId: 'p1', ok: true, payload: JSON.stringify({ receipt }) },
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
  assert.equal(await workstudio.commands['docx.pending'].run({ id, pageId: 'p1' }, ctx), null)
  const context = read.run({ ref, what: 'context' }, ctx)
  t.mock.timers.tick(3_000)
  assert.match(await context, /^source=disk warning=.*未保存/)
  assert.match(await context, /doc=\.test-sdk\.docx/, '读回执要带文档名，同内容的两份文档才能自检')
})

test('已接单的页面读取可以超过接单时限，仍返回当前版本', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let id
  emit = (name, data) => { if (name === 'request') id = data.id }
  const queued = workstudio.commands['docx.read'].run({ ref, what: 'find', query: '营收' }, ctx)
  assert.equal((await workstudio.commands['docx.pending'].run({ id, pageId: 'p1' }, ctx)).type, 'read')
  t.mock.timers.tick(3_001)
  const data = { source: 'page', docRev: 7, hits: [{ text: '含未保存的营收修改' }] }
  const ack = await workstudio.commands['docx.ack'].run({
    id, pageId: 'p1', ok: true, payload: JSON.stringify({ data }),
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

test('接管后：旧页面领不到单、也不能替新页面回执（多标签同 ref 不会双写）', async () => {
  // cleanup 测试删了夹具文件：这里重新写一份（attach 会读磁盘）
  await writeFile(file, buildDocx())
  await workstudio.commands['docx.attach'].run({ ref, pageId: 'old' }, ctx)
  // 新页面接管同一 ref：旧页面还活着、ref 一样、也会收到同一个 request 事件
  await workstudio.commands['docx.attach'].run({ ref, pageId: 'new' }, ctx)
  const eventP = new Promise((resolve) => { emit = (name, data) => name === 'request' && resolve(data) })
  const pending = workstudio.commands['docx.apply'].run(
    { ref, commands: '[{"op":"setText","index":1,"text":"新"}]' },
    ctx,
  )
  const event = await eventP
  // 旧页面：不是租约持有者，领不到
  assert.equal(
    await workstudio.commands['docx.pending'].run({ id: event.id, pageId: 'old', ref }, ctx),
    null,
  )
  // 新页面：能领，且只能领一次（事件敲门 + attach 返回的 pending 可能各送一次）
  const request = await workstudio.commands['docx.pending'].run({ id: event.id, pageId: 'new', ref }, ctx)
  assert.equal(request.type, 'apply')
  assert.equal(
    await workstudio.commands['docx.pending'].run({ id: event.id, pageId: 'new', ref }, ctx),
    null,
  )
  // 旧页面的回执不算数
  const receipt = { ref, hash: 'h2', size: 1, at: 1, applied: 1 }
  assert.deepEqual(
    await workstudio.commands['docx.ack'].run(
      { id: event.id, pageId: 'old', ok: true, payload: JSON.stringify({ receipt }) },
      ctx,
    ),
    { ok: false },
  )
  const done = await workstudio.commands['docx.ack'].run(
    { id: event.id, pageId: 'new', ok: true, payload: JSON.stringify({ receipt }) },
    ctx,
  )
  assert.equal(done.ok, true)
  assert.equal((await pending).hash, 'h2')
})

test('大文档：超过 16 MB 也能保存（页面保存上限与 load/read 对齐 64 MB）', async () => {
  // 回归：带一个不可压缩附件的 17 MB 文档以前「能打开、存不回去」——
  // docx.save 的 MAX_PAGE_BYTES 只有 16 MB，而 docx.load 允许 64 MB。
  const bigFile = new URL('../.test-big.docx', import.meta.url)
  const bigRef = pathToFileURL(fileURLToPath(bigFile)).href
  const bigBytes = buildDocx({
    extra: { 'word/media/big.bin': new Uint8Array(randomBytes(17 * 1024 * 1024)) },
    level: 0,
  })
  assert.ok(bigBytes.byteLength > 16 * 1024 * 1024, '夹具必须真的超过 16 MB')
  await writeFile(bigFile, bigBytes)
  try {
    await workstudio.commands['docx.attach'].run({ ref: bigRef, pageId: 'p-big' }, ctx)
    const loaded = await workstudio.commands['docx.load'].run({ ref: bigRef }, ctx)
    assert.equal(loaded.size, bigBytes.byteLength)
    const saved = await workstudio.commands['docx.save'].run(
      { ref: bigRef, pageId: 'p-big', bytes: loaded.bytes, baseHash: loaded.hash, type: 'page' },
      ctx,
    )
    assert.equal(saved.size, bigBytes.byteLength)
    assert.equal(saved.hash, loaded.hash)
  } finally {
    await unlink(bigFile).catch(() => {})
  }
})

test('cleanup', async () => {
  await workstudio.lifecycle.deactivate(scope)
  await unlink(file).catch(() => {})
})
