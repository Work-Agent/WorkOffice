// ─── 页面桥：range 的 mode / foreground / preloadPlan 透传 ────────────
//
// 渲染端（vendor univer-sync）会发 `mode:'viewport'|'status'`、`foreground`、
// `preloadPlan`；这些字段在旧实现里被页面桥丢掉。这里用 esbuild 把
// page/channel.ts + page/bridge.ts 打成 ESM，接一个假宿主断言
// `xlsx.page` 的 input 里字段完整保留。

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'
import { build } from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = await mkdtemp(join(tmpdir(), 'xlsx-transport-'))

async function bundle(entry, outfile) {
  await build({
    entryPoints: [join(root, entry)],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'node22',
    outfile,
    logLevel: 'error',
  })
  return import(pathToFileURL(outfile).href)
}

const bridgeFile = join(outDir, 'bridge.mjs')
const channelFile = join(outDir, 'channel.mjs')
const { createBridge } = await bundle('src/page/bridge.ts', bridgeFile)
const { Channel } = await bundle('src/page/channel.ts', channelFile)

after(async () => {
  await rm(outDir, { recursive: true, force: true })
})

function fakeHost() {
  const calls = []
  globalThis.window = {
    workStudio: {
      command: async (_domain, _resource, action, payload = {}) => {
        if (action !== 'page') return { ok: true, data: null }
        calls.push(payload)
        return {
          ok: true,
          data: { cells: [], rows: [], merges: [], hyperlinks: [], indexingComplete: true, metadataReady: true },
        }
      },
      notify() {},
      subscribe: () => Promise.resolve(),
      onUpdate: () => () => {},
    },
  }
  return calls
}

test('bridge.range：mode / foreground / preloadPlan 原样进入 xlsx.page input', async () => {
  const calls = fakeHost()
  const channel = new Channel('file:///w/a.xlsx', 'page-A')
  const bridge = createBridge(channel, { hash: 'h1', supportsEngineRange: true })
  const range = { startRow: 0, endRow: 79, startColumn: 0, endColumn: 15 }

  await bridge.range('sheet-1', range, { mode: 'status', foreground: true, preloadPlan: true })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].op, 'range')
  const input = calls[0].input
  assert.deepEqual(input.range, range)
  assert.equal(input.mode, 'status')
  assert.equal(input.foreground, true)
  assert.equal(input.preloadPlan, true)

  // 不传选项时保持旧载荷形状（不带多余字段）
  await bridge.range('sheet-1', range)
  assert.deepEqual(Object.keys(calls[1].input).sort(), ['range', 'sheetId'])
})
