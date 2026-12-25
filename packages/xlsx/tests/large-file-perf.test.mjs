// ─── 大工作簿 gated 性能/正确性测试（默认跳过，XLSX_LARGE_TEST=1 运行）──
//
// 目标：当前交付规模 50 万行 / 87MB 级。校验打开（meta）、首屏窗口读、
// xlsx.read 投影（context/range/find/audit）、无页面 apply 拒绝，并输出
// 耗时与 RSS 便于对比（benchmark-large-xlsx.mjs 是更完整的基准）。

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const enabled = process.env['XLSX_LARGE_TEST'] === '1'
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const engineMod = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const { workstudio } = engineMod
const { generateLargeXlsx } = await import(
  pathToFileURL(join(root, 'scripts/generate-large-xlsx.mjs')).href
)

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-large-perf-'))
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
})

after(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

const page = workstudio.commands['xlsx.page']
const pageCall = (ref, op, input = {}) =>
  page.run({ ref, pageId: 'page-perf', op, input: JSON.stringify(input) }, {})

test(
  '50 万行大工作簿：meta / 首屏 range / 投影 / find / audit 在预算内',
  { skip: !enabled, timeout: 600_000 },
  async () => {
    const rows = Number(process.env['XLSX_LARGE_ROWS'] ?? 500_000)
    const cols = Number(process.env['XLSX_LARGE_COLS'] ?? 4)
    const path = join(tempDir, `perf-${rows}x${cols}.xlsx`)
    const generated = await generateLargeXlsx(path, { rows, cols })
    assert.ok(generated.bytes > 0)
    const ref = pathToFileURL(path).href

    const tMeta = Date.now()
    const meta = await pageCall(ref, 'meta')
    const metaMs = Date.now() - tMeta
    assert.equal(meta.source, 'wasm')
    assert.equal(meta.engine, 'wasm')
    assert.equal(meta.sheets[0].rowCount, rows)
    const sheetId = meta.sheets[0].id

    const tRange = Date.now()
    const range = await pageCall(ref, 'range', {
      sheetId,
      range: { startRow: 0, endRow: 99, startColumn: 0, endColumn: cols - 1 },
    })
    const firstRangeMs = Date.now() - tRange
    assert.ok(range.cells.length > 0)
    assert.equal(range.indexingComplete, true)

    const tScroll = Date.now()
    for (const startRow of [1000, 100_000, 400_000]) {
      const pageRead = await pageCall(ref, 'range', {
        sheetId,
        range: { startRow, endRow: startRow + 30, startColumn: 0, endColumn: cols - 1 },
      })
      assert.ok(Array.isArray(pageRead.cells))
    }
    const scrollMs = Date.now() - tScroll

    const tCtx = Date.now()
    const context = await workstudio.commands['xlsx.read'].run({ ref, what: 'context' }, {})
    const contextMs = Date.now() - tCtx
    assert.match(context.text, new RegExp(`rows=${rows}`))

    const tFind = Date.now()
    const found = await workstudio.commands['xlsx.read'].run(
      { ref, what: 'find', query: `needle-${rows}` },
      {},
    )
    const findMs = Date.now() - tFind
    assert.match(found.text, /hits=1/)
    assert.match(found.text, new RegExp(`S!${'D'}${rows}\\tneedle-${rows}`))

    const tAudit = Date.now()
    const audit = await workstudio.commands['xlsx.read'].run({ ref, what: 'audit' }, {})
    const auditMs = Date.now() - tAudit
    assert.match(audit.text, /parts=6/)

    // 大文件无页面 apply 必须快速拒绝（不能去解析整包）
    const tApply = Date.now()
    await assert.rejects(
      () =>
        workstudio.commands['xlsx.apply'].run(
          { ref, commands: [{ op: 'set_cell', sheet: 'S', address: 'A1', value: 1 }] },
          { fs: { read: async () => new Uint8Array(), write: async () => undefined } },
        ),
      (error) => error.code === 'command.too-large',
    )
    const applyRefuseMs = Date.now() - tApply

    const rssMb = Math.round(process.memoryUsage().rss / 1048576)
    console.log(
      JSON.stringify({
        rows,
        cols,
        cells: rows * cols,
        fileMb: Number((generated.bytes / 1048576).toFixed(1)),
        genMs: generated.ms,
        metaMs,
        firstRangeMs,
        scroll3Ms: scrollMs,
        contextMs,
        findMs,
        auditMs,
        applyRefuseMs,
        rssMb,
      }),
    )

    // 宽松预算：wasm 单线程首次索引按 50 万行/500 万格 ≈ 12s 量级；留足 CI 余量。
    assert.ok(metaMs < 120_000, `meta 过慢：${metaMs}ms`)
    assert.ok(firstRangeMs < 240_000, `首个 range 过慢：${firstRangeMs}ms`)
    assert.ok(findMs < 120_000, `find 过慢：${findMs}ms`)
    assert.ok(applyRefuseMs < 10_000, `apply 拒绝过慢：${applyRefuseMs}ms（不得整包解析）`)
  },
)

if (enabled) {
  test(
    '大工作簿分析链路：schema/profile/aggregate + 缓存命中',
    { timeout: 600_000 },
    async () => {
      const rows = Number(process.env['XLSX_ANALYSIS_LARGE_ROWS'] ?? 100_000)
      const cols = Number(process.env['XLSX_ANALYSIS_LARGE_COLS'] ?? 10)
      const path = join(tempDir, `analysis-${rows}x${cols}.xlsx`)
      const headers = Array.from({ length: cols }, (_, index) => `c${index}`)
      const generated = await generateLargeXlsx(path, { rows, cols, header: headers })
      assert.ok(generated.bytes > 0)
      const ref = pathToFileURL(path).href
      const read = (input) => workstudio.commands['xlsx.read'].run(input, {})
      const overrides = Object.fromEntries(
        headers.map((_, index) => [`c${index}`, { aggregatable: true }]),
      )
      try {
        const tSchema = Date.now()
        const schema = await read({
          ref,
          what: 'schema',
          sheet: 'S',
          spec: { overrides: { columns: overrides } },
        })
        const schemaMs = Date.now() - tSchema
        assert.deepEqual(schema.data.headerRows, [0])
        assert.equal(schema.data.columns.length, cols)

        const tProfile = Date.now()
        const profile = await read({ ref, what: 'profile', sheet: 'S' })
        const profileMs = Date.now() - tProfile
        assert.equal(profile.data.rowCount, rows)
        assert.equal(profile.data.coverage.kind, 'exact')
        assert.equal(profile.data.columns.length, cols)

        const aggregateInput = {
          ref,
          what: 'aggregate',
          sheet: 'S',
          spec: {
            measures: [
              { col: 'c0', agg: 'sum', as: 'sum_c0' },
              { col: '*', agg: 'count', as: 'n' },
            ],
          },
        }
        const tAgg = Date.now()
        const aggregate = await read(aggregateInput)
        const aggregateMs = Date.now() - tAgg
        assert.equal(Number(aggregate.data.rows[0].n), rows)
        let expected = 0
        for (let r = 1; r <= rows; r += 1) expected += (r * 31) % 100000
        assert.equal(Number(aggregate.data.rows[0].sum_c0), expected)

        const tHot = Date.now()
        const hot = await read(aggregateInput)
        const hotMs = Date.now() - tHot
        assert.equal(hot.data.cached, true)
        assert.equal(Number(hot.data.rows[0].sum_c0), expected)
        console.log(
          JSON.stringify({
            analysisRows: rows,
            analysisCols: cols,
            schemaMs,
            profileMs,
            aggregateMs,
            hotMs,
            rssMb: Math.round(process.memoryUsage().rss / 1048576),
          }),
        )
      } finally {
        await engineMod.__xlsxTest?.resetAnalysis?.().catch(() => undefined)
      }
    },
  )
}
