// ─── 多窗口：请求必须只落到目标页面（不能改错演示文稿） ──────────────
//
// 与 xlsx 现场缺陷同源的防护：`pptx/events` 是插件级共享 resource，宿主把
// `request` 事件广播给所有打开的页面。修复前事件只有 {id,ref,type}，页面只
// 按 ref 过滤，`pptx.pending`/`pptx.ack` 也没有目标 pageId 校验：同一份演示
// 文稿开两个窗口（pptx 明确支持同 ref 多窗口共享会话）时，旧窗口也能领取
// 并执行发给新租约窗口的请求。
//
// 修复：请求记录目标 pageId（入队时的租约持有者），事件带上它；页面按
// pageId 过滤；`pending`/`ack` 强制校验 pageId，且请求只能被领取一次。

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { createHarness, loadEngine } from './harness.mjs'

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()
const REF = 'file:///work/routing.pptx'

function harnessWithSeed() {
  const harness = createHarness(contribution, seed)
  harness.files.set(REF, seed)
  return harness
}

test('广播请求只允许目标页面领取和结算', async () => {
  const harness = harnessWithSeed()
  try {
    await harness.run('attach', { ref: REF, pageId: 'p1' })
    const { id, promise } = await harness.startApply({
      ref: REF,
      commands: [{ op: 'setHidden', target: { slide: 0 }, hidden: true }],
    })
    const event = harness.events.filter((entry) => entry.name === 'request').at(-1)
    assert.equal(event.data.pageId, 'p1', '事件必须带目标 pageId')
    assert.equal(event.data.ref, REF)

    // 非目标页面不能领取，也不能替目标页面结算
    await assert.rejects(
      () => harness.run('pending', { id, pageId: 'p2' }),
      /command\.denied/,
      '非目标页面不得领取请求',
    )
    await assert.rejects(
      () => harness.run('ack', { id, pageId: 'p2', ok: true, payload: JSON.stringify({ receipt: { ref: REF } }) }),
      /command\.denied/,
      '非目标页面不得结算请求',
    )

    // 目标页面正常领取（只能领一次）并结算
    const request = await harness.pending(id, 'p1')
    assert.equal(request.type, 'apply')
    await assert.rejects(
      () => harness.pending(id, 'p1'),
      /command\.not-found/,
      '同一请求不能被重复领取',
    )
    await harness.ack(id, true, { receipt: { ref: REF, hash: 'h', size: 1, at: 1, applied: 1 } }, 'p1')
    const receipt = await promise
    assert.equal(receipt.ref, REF)
  } finally {
    harness.stop()
  }
})

test('同 ref 接管：旧页面领不到新租约窗口的请求', async () => {
  const harness = harnessWithSeed()
  try {
    await harness.run('attach', { ref: REF, pageId: 'old' })
    const first = await harness.startApply({
      ref: REF,
      commands: [{ op: 'setHidden', target: { slide: 0 }, hidden: true }],
    })
    // 新窗口接管同一个 ref：旧 pending 必须作废
    await harness.run('attach', { ref: REF, pageId: 'new' })
    await assert.rejects(first.promise, /页面已重新打开/)

    const second = await harness.startApply({
      ref: REF,
      commands: [{ op: 'setHidden', target: { slide: 0 }, hidden: false }],
    })
    const event = harness.events.filter((entry) => entry.name === 'request').at(-1)
    assert.equal(event.data.pageId, 'new')
    await assert.rejects(() => harness.run('pending', { id: second.id, pageId: 'old' }), /command\.denied/)
    const request = await harness.pending(second.id, 'new')
    assert.equal(request.type, 'apply')
    await harness.ack(second.id, true, { receipt: { ref: REF, hash: 'h2', size: 1, at: 1, applied: 1 } }, 'new')
    const receipt = await second.promise
    assert.equal(receipt.hash, 'h2')
  } finally {
    harness.stop()
  }
})
