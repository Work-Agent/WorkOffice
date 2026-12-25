// ─── 多开工作簿：请求必须只落到目标页面（不能改错文件） ────────────────
//
// 现场缺陷：同时打开《一月销售.xlsx》和《二月销售.xlsx》，只对一月发
// set_cell，结果两本都被改了。原因：`xlsx/events` 是插件级共享 resource，
// 宿主把 `request` 事件广播给所有打开的 xlsx 页面；两个页面都去 `pending`
// 取请求、用各自的令牌执行并保存。旧实现里 `pending`/`ack` 只看令牌属于
// 哪个文件，不看请求的目标 pageId，于是二月页面也能领取一月的请求。
//
// 修复：请求带目标 pageId + ref，事件带上它们；页面按 pageId 过滤，引擎
// 的 `pending`/`ack` 只接受目标页面的领取/结算。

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

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-routing-'))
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

async function openPage(name, pageId) {
  const path = join(tempDir, name)
  await copyFile(join(root, 'assets/seed.xlsx'), path)
  const ref = pathToFileURL(path).href
  const call = (op, input = {}, token) =>
    page.run(
      { ref, pageId, ...(token ? { token } : {}), op, input: JSON.stringify(input) },
      noopCtx,
    )
  const meta = await call('meta')
  await call('open')
  const attached = await call('attach', { pageId })
  return { ref, pageId, token: attached.token, call, meta }
}

test('两个工作簿同时打开：非目标页面不能领取/结算请求', async () => {
  events.length = 0
  const pageA = await openPage('a.xlsx', 'page-a')
  const pageB = await openPage('b.xlsx', 'page-b')

  const applying = workstudio.commands['xlsx.apply'].run(
    {
      ref: pageA.ref,
      commands: [{ op: 'set_cell', sheet: 'Sheet1', address: 'A1', value: 42 }],
      structureEpoch: 0,
    },
    noopCtx,
  )

  // 等事件广播（enqueue 在 apply 里异步到达）；同时会有 open-progress 进度事件，
  // 必须按事件名等 request，不能拿 events.length 当作已到达。
  for (
    let attempt = 0;
    attempt < 100 && !events.some((entry) => entry.name === 'request');
    attempt += 1
  )
    await new Promise((resolve) => setTimeout(resolve, 10))
  const event = events.find((entry) => entry.name === 'request')
  assert.ok(event, 'apply 应广播 request 事件')
  assert.equal(event.data.type, 'apply')
  assert.equal(event.data.pageId, 'page-a', '事件必须带目标 pageId')
  assert.equal(event.data.ref, pageA.ref, '事件必须带目标 ref')
  const id = event.data.id
  assert.equal(typeof id, 'string')
  assert.ok(id.length > 0)

  // 二月页面（非目标）：不能领取请求，也不能结算
  await assert.rejects(
    () => pageB.call('pending', { id }, pageB.token),
    (error) => error.code === 'denied',
    '非目标页面不得领取别人的请求',
  )
  await assert.rejects(
    () =>
      pageB.call(
        'ack',
        {
          id,
          ok: true,
          payload: JSON.stringify({
            applied: 1,
            mutated: true,
            receipt: { ref: pageB.ref, hash: 'x', size: 1, at: 1, applied: 1 },
          }),
        },
        pageB.token,
      ),
    (error) => error.code === 'denied',
    '非目标页面不得结算别人的请求',
  )

  // 目标页面（一月）：正常领取并结算
  const request = await pageA.call('pending', { id }, pageA.token)
  assert.equal(request.id, id)
  assert.equal(request.ref, pageA.ref)
  assert.equal(request.pageId, 'page-a')
  assert.equal(request.commands[0].value, 42)
  await pageA.call(
    'ack',
    {
      id,
      ok: true,
      payload: JSON.stringify({
        applied: 1,
        mutated: true,
        receipt: { ref: pageA.ref, hash: 'h', size: 2, at: 1, applied: 1 },
      }),
    },
    pageA.token,
  )
  const result = await applying
  assert.equal(result.applied, 1)
  assert.equal(result.receipt.ref, pageA.ref)
})

test('页面事件过滤：只有 pageId 匹配的页面才处理广播请求', async () => {
  const outfile = join(tempDir, 'page-events.mjs')
  await build({
    entryPoints: [join(root, 'src/shared/page-events.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile,
    logLevel: 'error',
  })
  const { isPageRequestFor } = await import(pathToFileURL(outfile).href)
  const event = { id: 'req-1', type: 'apply', ref: 'file:///a.xlsx', pageId: 'page-a' }
  assert.equal(isPageRequestFor(event, 'page-a'), true)
  assert.equal(isPageRequestFor(event, 'page-b'), false)
  assert.equal(isPageRequestFor({ ...event, pageId: undefined }, 'page-a'), false, '缺 pageId 不处理')
  assert.equal(isPageRequestFor({ ...event, id: '' }, 'page-a'), false, '缺 id 不处理')
  assert.equal(isPageRequestFor(null, 'page-a'), false)
})
