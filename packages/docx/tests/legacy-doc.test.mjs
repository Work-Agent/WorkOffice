// 旧版 Word 97-2003 导入：.doc → .docx 副本，读取与保存都落在副本上。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdir, readFile, rm, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildDocx } from './fixtures.mjs'

const { workstudio } = await import('../dist/engine.js')
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = join(root, '.test-legacy')
const fixture = join(root, '../../vendor/genoffice/packages/doc2docx/tests/fixtures/text-basic.doc')
const doc = join(dir, 'sample.doc')
const copy = join(dir, 'sample.docx')
const ref = pathToFileURL(doc).href

const scope = { pluginId: 'docx', events: { emit: () => {} }, log: console }
const ctx = {
  fs: {
    read: async (target) => new Uint8Array(await readFile(fileURLToPath(target))),
    write: async (target, bytes) => {
      await mkdir(dirname(fileURLToPath(target)), { recursive: true })
      await import('node:fs/promises').then((fs) => fs.writeFile(fileURLToPath(target), bytes))
    },
  },
  changed: () => {},
  log: console,
}

test('旧版 .doc：load 转换到 .docx 副本，read 读副本，save 不碰原文件', async () => {
  await mkdir(dir, { recursive: true })
  await copyFile(fixture, doc)
  await rm(copy, { force: true })
  await workstudio.lifecycle.activate(scope)

  // 只读路径不落盘：没有页面时 docx.read 只在内存里转换。
  const readFirst = await workstudio.commands['docx.read'].run({ ref, what: 'context' }, ctx)
  assert.match(readFirst, /Legacy DOC text extraction/)
  assert.equal(await stat(copy).catch(() => null), null, '只读不应写出副本')

  const loaded = await workstudio.commands['docx.load'].run({ ref }, ctx)
  assert.equal(
    loaded.hash,
    readFirst.split('\n')[0].split(' ')[0].slice('hash='.length),
    '内存转换与落盘副本必须同 hash（转换要幂等）',
  )
  assert.equal(loaded.format, 'legacy-doc')
  assert.equal(loaded.sourceName, 'sample.doc')
  assert.equal(loaded.name, 'sample.docx')
  assert.equal(loaded.persisted, true)
  assert.equal(loaded.importRef, pathToFileURL(copy).href)
  assert.deepEqual([...loaded.bytes.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04])
  assert.ok((await stat(copy)).size > 0, '应写出 .docx 副本')

  const original = await readFile(doc)

  await workstudio.commands['docx.attach'].run({ ref, pageId: 'legacy' }, ctx)
  const saved = await workstudio.commands['docx.save'].run(
    { ref, pageId: 'legacy', bytes: loaded.bytes, baseHash: loaded.hash, type: 'page' },
    ctx,
  )
  assert.equal(saved.savedRef, loaded.importRef)
  assert.equal(saved.hash, loaded.hash)
  assert.equal((await readFile(copy)).byteLength, loaded.size)
  assert.deepEqual(await readFile(doc), original, '原始 .doc 必须保持不变')

  await workstudio.lifecycle.deactivate(scope)
  await rm(dir, { recursive: true, force: true })
})

test('扩展名是 .doc 但内容是 DOCX：按原生文档读写', async () => {
  await mkdir(dir, { recursive: true })
  const renamed = join(dir, 'renamed.doc')
  const renamedRef = pathToFileURL(renamed).href
  await import('node:fs/promises').then((fs) => fs.writeFile(renamed, buildDocx()))
  await workstudio.lifecycle.activate(scope)

  const loaded = await workstudio.commands['docx.load'].run({ ref: renamedRef }, ctx)
  assert.equal(loaded.format, 'docx')
  assert.equal(loaded.importRef, undefined)
  await workstudio.commands['docx.attach'].run({ ref: renamedRef, pageId: 'renamed' }, ctx)
  const saved = await workstudio.commands['docx.save'].run(
    { ref: renamedRef, pageId: 'renamed', bytes: loaded.bytes, baseHash: loaded.hash, type: 'page' },
    ctx,
  )
  assert.equal(saved.savedRef, renamedRef)
  assert.equal(saved.hash, loaded.hash)

  await workstudio.lifecycle.deactivate(scope)
  await rm(dir, { recursive: true, force: true })
})

test('create：拒绝新建 .doc / .dot', async () => {
  await workstudio.lifecycle.activate(scope)
  await assert.rejects(
    () =>
      workstudio.commands['docx.create'].run(
        { ref: pathToFileURL(join(dir, 'new.doc')).href },
        ctx,
      ),
    /command\.invalid/,
  )
  await workstudio.lifecycle.deactivate(scope)
})
