// 页面懒加载/流式模型：未加载范围、整表分析与不完整 find 必须回退磁盘，
// 不能把预览窗口里的空单元格 / 0 命中当成完整结果。
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'
import { build } from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = await mkdtemp(join(tmpdir(), 'xlsx-lazy-page-'))
const outfile = join(outDir, 'agent.mjs')
await build({
  entryPoints: [join(root, 'src/page/agent.ts')],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'node22',
  outfile,
  logLevel: 'error',
})
const { installAgent } = await import(pathToFileURL(outfile).href)

after(async () => {
  await rm(outDir, { recursive: true, force: true })
})

const LARGE_CTX = {
  mode: 'lazy',
  streaming: true,
  sheetId: 'sheet-1',
  sheetName: 'Orders',
  loadedRange: 'A1:K160',
  sheets: [{ id: 'sheet-1', name: 'Orders', rows: 500001, columns: 11 }],
}

function setup(ctx, overrides = {}) {
  let updateListener = null
  const acks = []
  let pendingRequest = null
  let nextAckResolve = null
  const editor = {
    hasWorkbook: () => true,
    context: () => ctx,
    readCells: (addresses) => {
      const cells = {}
      for (const address of addresses) {
        if (/^A[1-9]\d*$|^[A-K](?:[1-9]|[1-9]\d|1[0-5]\d)$/.test(address)) {
          cells[address] = { value: address.startsWith('A') ? address : 'x' }
        }
      }
      return cells
    },
    sheets: () => [{ id: 'sheet-1', name: 'Orders' }],
    findCells: async () =>
      overrides.findResult ?? {
        matches: [],
        truncated: false,
        incompleteSheets: [],
      },
    selectRange: async () => ({ ok: true }),
    applyOps: async () => ({ ok: true }),
    save: async () => ({ ok: true }),
    docRev: () => 0,
    structureEpoch: () => 0,
    undo: () => false,
    undoDepth: () => 0,
  }
  globalThis.window = {
    __xlsxEditor: editor,
    workStudio: {
      onUpdate: (callback) => {
        updateListener = callback
        return () => {}
      },
      subscribe: async () => undefined,
    },
  }
  const channel = {
    pageId: 'page-lazy',
    async call(op, input) {
      if (op === 'pending') return pendingRequest
      if (op === 'ack') {
        acks.push(input)
        nextAckResolve?.(input)
        nextAckResolve = null
      }
      return null
    },
  }
  const bridge = { ref: 'file:///w/orders.csv', hash: () => 'h1' }
  installAgent(channel, bridge)
  return {
    acks,
    async read(request) {
      pendingRequest = { type: 'read', ...request }
      const done = new Promise((resolve) => {
        nextAckResolve = resolve
      })
      updateListener({
        domain: 'xlsx',
        resource: 'events',
        type: 'event',
        event: 'request',
        data: { id: 'req-1', type: 'read', pageId: 'page-lazy' },
      })
      return done
    },
  }
}

test('页面懒加载：越界 range / 不完整 find / 整表 schema 都返回 command.unsupported', async () => {
  const harness = setup(LARGE_CTX)
  const range = await harness.read({
    what: 'range',
    params: { sheet: 'Orders', range: 'A100002:K100201' },
  })
  assert.equal(range.ok, false)
  assert.equal(range.payload.error.code, 'command.unsupported')

  const findHarness = setup(LARGE_CTX, {
    findResult: { matches: [], truncated: true, incompleteSheets: [] },
  })
  const find = await findHarness.read({
    what: 'find',
    params: { sheet: 'Orders', query: 'O000100001' },
  })
  assert.equal(find.ok, false)
  assert.equal(find.payload.error.code, 'command.unsupported')

  const schema = await harness.read({
    what: 'schema',
    params: { sheet: 'Orders' },
  })
  assert.equal(schema.ok, false)
  assert.equal(schema.payload.error.code, 'command.unsupported')
})

test('页面懒加载：显式范围落在 loadedRange 内仍可走 live 快照', async () => {
  const harness = setup(LARGE_CTX)
  const schema = await harness.read({
    what: 'schema',
    params: { sheet: 'Orders', spec: { range: 'A1:K20' } },
  })
  assert.equal(schema.ok, true)
  const snapshot = schema.payload.data.liveSnapshot
  assert.equal(snapshot.range.endRow, 19)
  assert.equal(snapshot.range.endColumn, 10)
})
