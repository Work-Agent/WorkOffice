// ─── 页面读令牌：以页面回包为准并同步回租约 ───────────────────────────
//
// 现场缺陷：页面上的改动（用户编辑 / 自动保存 / 被拒批次的回滚）推进了页面令牌，
// 但租约只在 agent 写成功后才上报 docRev/structureEpoch；`xlsx.read` 的令牌行
// 又用租约值拼，于是出现「读回 structureEpoch=0，执行校验却认为已是 1」——
// 合法命令被永久判 stale-index，且重读也拿不到正确令牌。
//
// 这里锁住：读回包里的 version / docRev / structureEpoch 必须进 xlsx.read 的
// 令牌行并同步回租约，紧接着带这些令牌的写命令能通过引擎的 baseHash 校验。

import assert from 'node:assert/strict'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'
import { build } from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { workstudio } = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const page = workstudio.commands['xlsx.page']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-tokens-'))
const events = []
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
  events: { emit: (name, data) => events.push({ name, data }) },
})

after(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

const noopCtx = {
  fs: { read: async () => new Uint8Array(), write: async () => undefined },
  changed: () => undefined,
}

async function waitFor(predicate, label) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`等待超时：${label}`)
}

test('读回包里的实时令牌 / hash 会更新租约，后续写命令不被误判 stale', async () => {
  const path = join(tempDir, 'tokens.xlsx')
  await copyFile(join(root, 'assets/seed.xlsx'), path)
  const ref = pathToFileURL(path).href
  const pageId = 'page-tokens'
  const call = (op, input = {}, token) =>
    page.run({ ref, pageId, ...(token ? { token } : {}), op, input: JSON.stringify(input) }, noopCtx)

  await call('meta')
  await call('open')
  const attached = await call('attach', { pageId })
  events.length = 0

  // 模拟页面 live 模型已经推进过：version/docRev/structureEpoch 都比租约新
  const reading = workstudio.commands['xlsx.read'].run({ ref, what: 'context' }, noopCtx)
  const readReq = await waitFor(
    () => events.find((entry) => entry.name === 'request' && entry.data?.type === 'read'),
    'read 请求',
  )
  const readBody = await call('pending', { id: readReq.data.id }, attached.token)
  assert.equal(readBody.type, 'read')
  await call(
    'ack',
    {
      id: readReq.data.id,
      ok: true,
      payload: JSON.stringify({
        data: {
          source: 'page',
          version: 'hash-from-page',
          docRev: 5,
          structureEpoch: 2,
          text: '# live\n- 明细 id=sheet-1 rows=1 columns=1',
        },
      }),
    },
    attached.token,
  )
  const read = await reading
  assert.equal(read.hash, 'hash-from-page', 'xlsx.read 的 hash 应取页面回包')
  assert.match(read.text, /^hash=hash-from-page size=\d+ docRev=5 structureEpoch=2\n/)
  assert.equal(read.data.docRev, 5)
  assert.equal(read.data.structureEpoch, 2)

  // 用读回的令牌 + baseHash 立刻写：引擎的 baseHash 校验应已同步到页面 hash
  events.length = 0
  const applying = workstudio.commands['xlsx.apply'].run(
    {
      ref,
      baseHash: 'hash-from-page',
      docRev: 5,
      structureEpoch: 2,
      commands: [{ op: 'set_cell', sheet: 'Sheet1', address: 'A1', value: 7 }],
    },
    noopCtx,
  )
  const applyReq = await waitFor(
    () => events.find((entry) => entry.name === 'request' && entry.data?.type === 'apply'),
    'apply 请求',
  )
  const request = await call('pending', { id: applyReq.data.id }, attached.token)
  assert.equal(request.docRev, 5)
  assert.equal(request.structureEpoch, 2)
  await call(
    'ack',
    {
      id: applyReq.data.id,
      ok: true,
      payload: JSON.stringify({
        applied: 1,
        mutated: true,
        receipt: { ref, hash: 'hash-2', size: 1, at: 1, applied: 1 },
      }),
    },
    attached.token,
  )
  const applied = await applying
  assert.equal(applied.applied, 1)
  assert.equal(applied.receipt.hash, 'hash-2')
})

test('Channel.report 每次都带上页面实时令牌（dirty 上报 / 心跳不再只报 hash）', async () => {
  const outfile = join(tempDir, 'channel.mjs')
  await build({
    entryPoints: [join(root, 'src/page/channel.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile,
    logLevel: 'error',
  })
  const calls = []
  globalThis.window = {
    __xlsxEditor: { docRev: () => 9, structureEpoch: () => 4 },
    workStudio: {
      command: async (domain, resource, action, payload) => {
        calls.push({ domain, resource, action, payload })
        return payload?.op === 'attach' ? { ok: true, data: { token: 'tok' } } : { ok: true, data: {} }
      },
      notify() {},
    },
  }
  const { Channel } = await import(pathToFileURL(outfile).href)
  const channel = new Channel('file:///tokens.xlsx', 'page-channel')
  await channel.attach()
  await channel.report({ hash: 'h1', dirty: true })
  const report = calls.at(-1).payload.input
  assert.equal(report.token, 'tok')
  assert.equal(report.hash, 'h1')
  assert.equal(report.dirty, true)
  assert.equal(report.docRev, 9, 'report 必须带页面实时 docRev')
  assert.equal(report.structureEpoch, 4, 'report 必须带页面实时 structureEpoch')
  await channel.report({ hash: 'h2', docRev: 11 })
  const explicit = calls.at(-1).payload.input
  assert.equal(explicit.docRev, 11, '显式传入的 docRev 优先')
  assert.equal(explicit.structureEpoch, 4)
  delete globalThis.window
})
