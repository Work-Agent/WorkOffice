// 命令拆分：xlsx.analyze 承载 schema/profile/aggregate；xlsx.read 保留兼容转发。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const mod = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const { workstudio } = mod
const analyzeCmd = workstudio.commands['xlsx.analyze']
const readCmd = workstudio.commands['xlsx.read']
const createCmd = workstudio.commands['xlsx.create']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-analyze-cmd-'))
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
  events: { emit: () => undefined },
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

test('xlsx.analyze：schema/profile/aggregate 与 xlsx.read 兼容入口一致', async () => {
  const path = join(tempDir, 'split.xlsx')
  const ref = pathToFileURL(path).href
  await createCmd.run(
    {
      ref,
      sheets: [
        {
          name: 'S',
          rows: [
            ['地区', '金额(元)'],
            ['华东', 100],
            ['华北', 200],
            ['华东', 50],
          ],
        },
      ],
    },
    ctxFor(path),
  )
  const schema = await analyzeCmd.run({ ref, what: 'schema', sheet: 'S' }, {})
  assert.deepEqual(schema.data.headerRows, [0])
  assert.deepEqual(
    schema.data.columns.map((column) => column.name),
    ['地区', '金额(元)'],
  )
  const profile = await analyzeCmd.run({ ref, what: 'profile', sheet: 'S' }, {})
  assert.equal(profile.data.rowCount, 3)
  const spec = {
    groupBy: [{ col: 'c0', as: 'region' }],
    measures: [{ col: 'c1', op: 'sum', as: 'total' }],
    orderBy: [{ col: 'total', direction: 'desc' }],
  }
  const aggregate = await analyzeCmd.run({ ref, what: 'aggregate', sheet: 'S', spec }, {})
  assert.deepEqual(
    aggregate.data.rows.map((row) => [row.region, Number(row.total)]),
    [
      ['华北', 200],
      ['华东', 150],
    ],
  )
  // 旧 xlsx.read 分析分支仍兼容
  const legacy = await readCmd.run({ ref, what: 'aggregate', sheet: 'S', spec }, {})
  assert.deepEqual(legacy.data.rows, aggregate.data.rows)

  await assert.rejects(
    () => analyzeCmd.run({ ref, what: 'range', sheet: 'S' }, {}),
    /分析类型非法|command.invalid/,
  )
})
