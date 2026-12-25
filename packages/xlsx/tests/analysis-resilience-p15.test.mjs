// P1-5：分析服务 DuckDB 崩溃自动重建、连续超时恢复、错误不残留坏状态
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const mod = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const { workstudio } = mod
const readCmd = workstudio.commands['xlsx.read']
const createCmd = workstudio.commands['xlsx.create']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-p15-'))
let limitsOverride = {}
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
  events: { emit: () => undefined },
  settings: {
    get: (key, fallback) => (key === 'xlsx.limits' ? limitsOverride : fallback),
  },
})
after(async () => {
  await mod.__xlsxTest?.resetAnalysis?.().catch(() => undefined)
  workstudio.lifecycle.deactivate?.()
  await new Promise((resolve) => setTimeout(resolve, 20))
  await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const ctxFor = (path) => ({
  fs: {
    read: async () => new Uint8Array(await readFile(path)),
    write: async (target, bytes) => writeFile(new URL(target), bytes),
  },
  changed: () => undefined,
})

const path = join(tempDir, 'resilience.xlsx')
const ref = pathToFileURL(path).href
await createCmd.run(
  {
    ref,
    sheets: [
      {
        name: 'S',
        rows: [
          ['地区', '金额(元)'],
          ['A', 10],
          ['B', 20],
          ['A', 30],
        ],
      },
    ],
  },
  ctxFor(path),
)

const read = (input) => readCmd.run(input, {})
const spec = {
  groupBy: [{ col: 'c0', as: 'region' }],
  measures: [{ col: 'c1', agg: 'sum', as: 'total' }],
  orderBy: [{ col: 'region', dir: 'asc' }],
}
const totalOf = (result) =>
  Object.fromEntries(result.data.rows.map((row) => [row.region, Number(row.total)]))

test('DuckDB worker 被杀后，下一次分析自动重建并返回正确结果', async () => {
  const first = await read({ ref, what: 'aggregate', sheet: 'S', spec, cache: false })
  assert.deepEqual(totalOf(first), { A: 40, B: 20 })

  const killed = await mod.__xlsxTest.killAnalysisDuckDb()
  assert.equal(killed, true)
  const second = await read({ ref, what: 'aggregate', sheet: 'S', spec, cache: false })
  assert.deepEqual(totalOf(second), { A: 40, B: 20 })
  assert.ok(!second.data.warnings.some((warning) => warning.includes('worker-crashed')))
})

test('分析查询超时终止后，下一次分析自动重建并恢复', async () => {
  assert.equal(await mod.__xlsxTest.timeoutAnalysisDuckDb(), true)
  limitsOverride = {}
  const recovered = await read({ ref, what: 'aggregate', sheet: 'S', spec, cache: false })
  assert.deepEqual(totalOf(recovered), { A: 40, B: 20 })
  // 连续第二次超时同样可恢复
  assert.equal(await mod.__xlsxTest.timeoutAnalysisDuckDb(), true)
  const recoveredAgain = await read({ ref, what: 'aggregate', sheet: 'S', spec, cache: false })
  assert.deepEqual(totalOf(recoveredAgain), { A: 40, B: 20 })
})

test('非法查询/未知列错误清晰且不破坏后续分析', async () => {
  await assert.rejects(
    () =>
      read({
        ref,
        what: 'aggregate',
        sheet: 'S',
        spec: { measures: [{ col: 'missing', agg: 'sum', as: 'x' }] },
        cache: false,
      }),
    /找不到列|unknown-column/,
  )
  await assert.rejects(
    () =>
      read({
        ref,
        what: 'aggregate',
        sheet: 'S',
        spec: { measures: [{ col: 'c0', agg: 'sum', as: 'x' }] },
        cache: false,
      }),
    /not-numeric|数值类型/,
  )
  const okay = await read({ ref, what: 'aggregate', sheet: 'S', spec, cache: false })
  assert.deepEqual(totalOf(okay), { A: 40, B: 20 })
})
