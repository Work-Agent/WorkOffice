// ─── 页面宿主适配层：透传 / 崩溃通知 / 恢复 / 不永久降级 ─────────────
//
// 用 esbuild 把 `src/editor/workstudio-host.ts` 按 vite 同一套解析规则打成 ESM，
// 在假 window（__xlsxPlus 页面桥 + workStudio 宿主桥）上装宿主，锁住：
//   1. readWorkbookRange 把 mode / foreground / preloadPlan 透传给 bridge.range；
//   2. onSidecarCrashed 注册的回调会被 `xlsx/events` 的 engine-crashed 触发；
//   3. 可恢复错误（engine.timeout / engine.crashed）不把 rangeSource 永久降级；
//   4. reopenWorkbook 重新 meta 重建 file，file.path = ref（渲染层恢复判据）。

import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { after, before, test } from 'node:test'
import { build } from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { esbuildGenoffice } = await import(
  pathToFileURL(join(root, 'scripts/genoffice-resolve.mjs')).href
)

const outDir = await mkdtemp(join(tmpdir(), 'xlsx-host-'))
const outfile = join(outDir, 'workstudio-host.mjs')
await build({
  entryPoints: [join(root, 'src/editor/workstudio-host.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile,
  external: ['node:*'],
  plugins: [esbuildGenoffice()],
  logLevel: 'error',
})
const { installWorkStudioHost } = await import(pathToFileURL(outfile).href)

after(async () => {
  await rm(outDir, { recursive: true, force: true })
})

const REF = 'file:///w/a.xlsx'

function makeBridge() {
  const state = { rangeCalls: [], metaCalls: 0, failRange: null }
  const bridge = {
    supportsEngineRange: true,
    hash: () => 'h1',
    meta: async () => {
      state.metaCalls += 1
      return {
        name: 'a.xlsx',
        activeTab: 0,
        sheets: [{ id: 'sheet-1', name: 'Sheet1', rowCount: 5, columnCount: 3, progressive: false }],
        styles: [],
      }
    },
    range: async (sheetId, range, options) => {
      state.rangeCalls.push({ sheetId, range, options })
      if (state.failRange) {
        const error = new Error(state.failRange.message)
        error.code = state.failRange.code
        throw error
      }
      return {
        cells: [],
        rows: [],
        merges: [],
        hyperlinks: [],
        indexingComplete: true,
        metadataReady: true,
      }
    },
    findCells: async (request) => {
      state.findCalls = state.findCalls ?? []
      state.findCalls.push(request)
      return {
        matches: [
          { sheetId: request.sheetId ?? 'sheet-1', row: 1, column: 0, value: 62, valueText: '62' },
        ],
        complete: true,
        indexingComplete: true,
      }
    },
    rowOutline: async (request) => {
      state.outlineCalls = state.outlineCalls ?? []
      state.outlineCalls.push(request)
      return { rows: [{ row: 2, level: 1, collapsed: true }], indexingComplete: true }
    },
  }
  return { bridge, state }
}

let updateListener = null
let bridgeState = null
let bridge = null

before(async () => {
  const made = makeBridge()
  bridge = made.bridge
  bridgeState = made.state
  globalThis.window = {
    __xlsxPlus: bridge,
    workStudio: {
      onUpdate: (callback) => {
        updateListener = callback
        return () => {}
      },
      subscribe: async () => undefined,
      command: async () => ({ ok: true, data: null }),
      notify() {},
    },
    matchMedia: () => ({ matches: false }),
  }
  globalThis.localStorage = {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  }
  await installWorkStudioHost({
    sessionId: 's1',
    data: { name: 'a.xlsx', ref: REF, version: 'h1', sheets: [] },
    bytes: new Uint8Array([1, 2, 3]),
    epoch: 0,
    onDirty: () => undefined,
    onToast: () => undefined,
  })
})

test('启动即用 meta 重建 file，并带 path=ref（渲染层恢复判据）', () => {
  const file = window.__xlsxHost.getFile()
  assert.equal(file.path, REF)
  assert.equal(bridgeState.metaCalls, 1)
})

test('readWorkbookRange：mode / foreground / preloadPlan 透传到页面桥', async () => {
  bridgeState.rangeCalls.length = 0
  const range = { startRow: 0, endRow: 4, startColumn: 0, endColumn: 2 }

  const status = await window.desktopApi.readWorkbookRange({
    sessionId: 's1',
    sheetId: 'sheet-1',
    range,
    mode: 'status',
    foreground: true,
  })
  assert.equal(status.indexingComplete, true)
  assert.equal(bridgeState.rangeCalls.length, 1)
  assert.deepEqual(bridgeState.rangeCalls[0], {
    sheetId: 'sheet-1',
    range,
    options: { mode: 'status', foreground: true },
  })

  bridgeState.rangeCalls.length = 0
  await window.desktopApi.readWorkbookRange({
    sessionId: 's1',
    sheetId: 'sheet-1',
    range,
    mode: 'status',
    preloadPlan: true,
  })
  assert.deepEqual(bridgeState.rangeCalls[0].options, { mode: 'status', preloadPlan: true })
})

test('可恢复错误不永久降级：engine.timeout 后同一 range 仍走引擎', async () => {
  const range = { startRow: 0, endRow: 2, startColumn: 0, endColumn: 2 }
  bridgeState.rangeCalls.length = 0
  bridgeState.failRange = { code: 'engine.timeout', message: 'engine.timeout: 引擎请求超时' }
  await assert.rejects(
    () => window.desktopApi.readWorkbookRange({ sessionId: 's1', sheetId: 'sheet-1', range }),
    /engine\.timeout|超时/,
  )
  bridgeState.failRange = null
  const result = await window.desktopApi.readWorkbookRange({
    sessionId: 's1',
    sheetId: 'sheet-1',
    range,
  })
  assert.equal(result.sessionId, 's1')
  assert.equal(bridgeState.rangeCalls.length, 2, '错误后必须仍走引擎（不能永久降级本地）')
})

test('onSidecarCrashed：engine-crashed 事件触发渲染层回调；reopenWorkbook 重建 file', async () => {
  let crashes = 0
  const off = window.desktopApi.onSidecarCrashed(() => {
    crashes += 1
  })
  assert.equal(typeof updateListener, 'function')
  updateListener({
    type: 'event',
    domain: 'xlsx',
    resource: 'events',
    event: 'engine-crashed',
    data: { reason: 'crash' },
  })
  assert.equal(crashes, 1)
  // 其它事件不触发
  updateListener({
    type: 'event',
    domain: 'xlsx',
    resource: 'events',
    event: 'request',
    data: { id: 'x', type: 'read', pageId: 'page-A' },
  })
  assert.equal(crashes, 1)
  off()

  const before = bridgeState.metaCalls
  const file = await window.desktopApi.reopenWorkbook(REF)
  assert.equal(bridgeState.metaCalls, before + 1)
  assert.equal(file.sessionId, 's1')
  assert.equal(file.path, REF)
})

test('findWorkbookCells / readWorkbookRowOutline：接到引擎 page op', async () => {
  bridgeState.findCalls = []
  bridgeState.outlineCalls = []
  const found = await window.desktopApi.findWorkbookCells({
    sessionId: 's1',
    sheetId: 'sheet-1',
    query: '62',
    matchCase: true,
    matchEntireCell: true,
    lookIn: 'values',
    wildcards: false,
    limit: 500,
  })
  assert.equal(found.matches.length, 1)
  assert.equal(found.complete, true)
  assert.equal(bridgeState.findCalls.length, 1)
  assert.equal(bridgeState.findCalls[0].query, '62')
  assert.equal(bridgeState.findCalls[0].lookIn, 'values')
  assert.equal(bridgeState.findCalls[0].limit, 500)
  assert.equal(bridgeState.findCalls[0].sheetId, 'sheet-1')

  const outline = await window.desktopApi.readWorkbookRowOutline({
    sessionId: 's1',
    sheetId: 'sheet-1',
  })
  assert.deepEqual(outline, { rows: [{ row: 2, level: 1, collapsed: true }], indexingComplete: true })
  assert.deepEqual(bridgeState.outlineCalls[0], { sheetId: 'sheet-1' })
})
