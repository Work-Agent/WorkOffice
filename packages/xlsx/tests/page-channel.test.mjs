// 页面通道：插件重载（deactivate 清空租约）或租约 TTL 过期后，页面只剩 15s 一次的
// 心跳；心跳必须能自己把租约领回来，否则该工作簿会永久「页面未打开」——
// 读走磁盘看着正常，写却全部被拒，且不会自行恢复。
//
// 页面侧没有构建产物可直接 import，这里用 esbuild 把 src/page/channel.ts 打成临时 ESM。

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'
import { build } from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = await mkdtemp(join(tmpdir(), 'xlsx-channel-'))
const outfile = join(outDir, 'channel.mjs')
await build({
  entryPoints: [join(root, 'src/page/channel.ts')],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'node22',
  outfile,
  logLevel: 'error',
})
const { Channel } = await import(pathToFileURL(outfile).href)

after(async () => {
  await rm(outDir, { recursive: true, force: true })
})

/**
 * 假宿主：`xlsx.page` 一个入口，payload 是 `{ref, pageId, token?, op, input}`。
 * 把 op 序列记下来；`state.lease = ''` 模拟引擎侧租约消失（重载 / TTL 过期）。
 */
function fakeHost() {
  const calls = []
  const state = { lease: '', seq: 0 }
  const command = async (_domain, _resource, action, payload = {}) => {
    if (action !== 'page') return { ok: true, data: null }
    calls.push({ op: payload.op, payload })
    if (payload.op === 'attach') {
      state.seq += 1
      state.lease = `t${state.seq}`
      return { ok: true, data: { token: state.lease } }
    }
    if (payload.op === 'report') {
      if (!state.lease || payload.token !== state.lease)
        return {
          ok: false,
          error: { code: 'lease.missing', message: '页面未登记租约（先 attach），或租约已过期' },
        }
      return { ok: true, data: { ok: true } }
    }
    return { ok: true, data: null }
  }
  globalThis.window = {
    workStudio: {
      command,
      notify() {},
      subscribe: () => Promise.resolve(),
      onUpdate: () => () => {},
    },
  }
  return { calls, state }
}

const ops = (calls) => calls.map((call) => call.op)

test('report：租约丢失时自动 attach(takeover) 重取令牌', async () => {
  const host = fakeHost()
  const channel = new Channel('file:///w/a.xlsx', 'page-A')
  await channel.attach()
  assert.deepEqual(ops(host.calls), ['attach'])

  // 引擎里没有这条租约了：下一次心跳必须自愈，而不是把错误吞掉
  host.state.lease = ''
  await channel.report({ dirty: true, docRev: 3 })

  assert.deepEqual(ops(host.calls), ['attach', 'report', 'attach', 'report'])
  assert.equal(host.calls[2].payload.input.takeover, true)
  assert.equal(host.calls[3].payload.token, host.state.lease)
  assert.equal(host.calls[3].payload.input.dirty, true)
  assert.equal(host.calls[3].payload.input.docRev, 3)
})

test('report：其它错误照旧上抛，不触发接管', async () => {
  const host = fakeHost()
  const channel = new Channel('file:///w/b.xlsx', 'page-B')
  await channel.attach()
  globalThis.window.workStudio.command = async () => ({
    ok: false,
    error: { code: 'denied', message: '页面令牌不匹配：该 op 只接受当前页面调用' },
  })
  await assert.rejects(() => channel.report({}), /页面令牌不匹配/)
  assert.deepEqual(ops(host.calls), ['attach'])
})
