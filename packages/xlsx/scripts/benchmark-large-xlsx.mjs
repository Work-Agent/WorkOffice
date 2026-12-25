#!/usr/bin/env node
// ─── 大工作簿基准（打开 / 首屏 / 滚动 / 查找 / 诊断 / 可选保存）─────────
//
// 用法：
//   node scripts/benchmark-large-xlsx.mjs --file big.xlsx
//   node scripts/benchmark-large-xlsx.mjs --rows 500000 --cols 10   # 临时生成
//   node scripts/benchmark-large-xlsx.mjs --file big.xlsx --with-save
//
// 输出一行 JSON（便于对比/入库）与可读摘要。测试环境没有 CI 门禁时可手动跑。

import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const value = (name, fallback) => {
    const at = argv.indexOf(name)
    return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback
  }
  return {
    file: value('--file', ''),
    rows: Number(value('--rows', '500000')),
    cols: Number(value('--cols', '10')),
    withSave: argv.includes('--with-save'),
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-bench-'))
  let filePath = args.file ? resolve(args.file) : ''
  let generated = null
  const cleanup = async () => {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
  try {
    if (!filePath) {
      const { generateLargeXlsx } = await import(
        pathToFileURL(join(root, 'scripts/generate-large-xlsx.mjs')).href
      )
      filePath = join(tempDir, `bench-${args.rows}x${args.cols}.xlsx`)
      generated = await generateLargeXlsx(filePath, { rows: args.rows, cols: args.cols })
    }
    const info = await stat(filePath)
    const ref = pathToFileURL(filePath).href
    const { workstudio } = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
    workstudio.lifecycle.activate({
      pluginId: 'xlsx',
      tempDir,
      dataDir: tempDir,
      files: { resolveSave: () => join(tempDir, 'out.xlsx') },
    })
    const page = workstudio.commands['xlsx.page']
    const pageCall = (op, input = {}) =>
      page.run({ ref, pageId: 'bench', op, input: JSON.stringify(input) }, {})
    const read = (what, extra = {}) =>
      workstudio.commands['xlsx.read'].run({ ref, what, ...extra }, {})

    const metrics = { file: filePath, fileBytes: info.size }
    if (generated) metrics.generateMs = generated.ms

    let t = Date.now()
    const status = await pageCall('status')
    metrics.statusMs = Date.now() - t

    t = Date.now()
    const meta = await pageCall('meta')
    metrics.metaMs = Date.now() - t
    metrics.engine = meta.engine ?? status.engine ?? 'unknown'
    metrics.degraded = meta.degraded ?? status.degraded ?? []
    metrics.sheets = (meta.sheets ?? []).length
    metrics.rows = meta.sheets?.[0]?.rowCount ?? null
    metrics.columns = meta.sheets?.[0]?.columnCount ?? null
    const sheetId = meta.sheets?.[0]?.id

    t = Date.now()
    const range = await pageCall('range', {
      sheetId,
      range: { startRow: 0, endRow: 99, startColumn: 0, endColumn: Math.max(0, (metrics.columns ?? 10) - 1) },
    })
    metrics.firstRangeMs = Date.now() - t
    metrics.firstRangeCells = (range.cells ?? []).length

    if (metrics.rows) {
      t = Date.now()
      for (const startRow of [1000, 100_000, 400_000]) {
        if (startRow >= metrics.rows) continue
        await pageCall('range', {
          sheetId,
          range: {
            startRow,
            endRow: Math.min(metrics.rows - 1, startRow + 30),
            startColumn: 0,
            endColumn: Math.max(0, (metrics.columns ?? 10) - 1),
          },
        })
      }
      metrics.scrollMs = Date.now() - t
    }

    t = Date.now()
    await read('context')
    metrics.contextMs = Date.now() - t

    t = Date.now()
    await read('range', { sheet: meta.sheets?.[0]?.name, range: 'A1:D100' })
    metrics.readRangeMs = Date.now() - t

    t = Date.now()
    await read('find', { query: metrics.rows ? `needle-${metrics.rows}` : 'needle' })
    metrics.findMs = Date.now() - t

    t = Date.now()
    await read('audit')
    metrics.auditMs = Date.now() - t

    if (args.withSave) {
      // 只测保存请求路径（编辑 1 格）。大文件会跳过重算（保留缓存值）。
      const opened = await pageCall('open')
      const attached = await pageCall('attach', { pageId: 'bench' })
      t = Date.now()
      try {
        const receipt = await page.run(
          {
            ref,
            pageId: 'bench',
            op: 'save',
            token: attached.token,
            input: JSON.stringify({
              baseHash: opened.hash,
              request: { edits: [], structuralOps: [] },
            }),
          },
          { fs: { read: async () => new Uint8Array(), write: async () => undefined }, changed: () => undefined },
        )
        metrics.saveMs = Date.now() - t
        metrics.saveSize = receipt?.size ?? null
      } catch (error) {
        metrics.saveMs = Date.now() - t
        metrics.saveError = error instanceof Error ? error.message : String(error)
      }
    }

    metrics.rssMb = Math.round(process.memoryUsage().rss / 1048576)
    if (generated) {
      try {
        const m = await import('node:fs/promises')
        metrics.generatedBytes = (await m.stat(filePath)).size
      } catch {
        /* ignore */
      }
    }
    console.log(JSON.stringify(metrics, null, 2))
    const summary = [
      `engine=${metrics.engine} file=${(metrics.fileBytes / 1048576).toFixed(1)}MB`,
      `meta=${metrics.metaMs}ms firstRange=${metrics.firstRangeMs}ms`,
      `context=${metrics.contextMs}ms readRange=${metrics.readRangeMs}ms find=${metrics.findMs}ms audit=${metrics.auditMs}ms`,
      `rss=${metrics.rssMb}MB`,
    ].join(' | ')
    console.log(summary)
    try {
      workstudio.lifecycle.deactivate()
    } catch {
      /* ignore */
    }
  } finally {
    await cleanup()
  }
}

await main()
