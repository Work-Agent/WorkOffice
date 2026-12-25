// ─── 打开进度事件 + 大 CSV 排序请求解析 + 进度 UI 接线 ────────────────
//
// 1. 引擎在打开（尤其大 CSV 物化 / wasm open）时通过 `xlsx/events` 的
//    `open-progress` 上报阶段与 fraction；页面启动屏据此画进度条。
// 2. `sortRequestFromSortRangeParams` 把 Univer sort-range 参数（含快捷排序的
//    表头探测）转成 `sortSave` 请求；大 CSV 流式排序拦截后直接另存副本。
// 3. 静态锁住启动进度 UI 与 App 覆盖层的接线，防止回退。

import assert from 'node:assert/strict'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { workstudio } = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const page = workstudio.commands['xlsx.page']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-open-progress-'))
const events = []
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
  events: { emit: (name, data) => events.push({ name, data }) },
})

after(async () => {
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

const call = (ref, op, input = {}) =>
  page.run({ ref, pageId: 'page-progress', op, input: JSON.stringify(input) }, {})

async function loadTsModule(entry) {
  const { build } = await import('esbuild')
  const built = await build({
    entryPoints: [join(root, entry)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
  })
  const code = built.outputFiles?.[0]?.text
  assert.ok(code, `esbuild 没有产出 ${entry}`)
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
}

test('引擎打开事件：CSV 物化两遍（read/write）与 xlsx 引擎 open/ready', async () => {
  const csvPath = join(tempDir, 'orders.csv')
  const lines = ['订单号,客户,金额,备注,渠道,日期']
  for (let index = 0; index < 14_000; index += 1) {
    lines.push(
      `ORD${String(index).padStart(7, '0')},客户${index % 500},${(index * 7919) % 1000003},` +
        `订单明细备注-${index % 97},渠道${index % 5},2026-01-${String((index % 28) + 1).padStart(2, '0')}`,
    )
  }
  await writeFile(csvPath, `${lines.join('\n')}\n`, 'utf8')
  const csvRef = pathToFileURL(csvPath).href
  events.length = 0
  const csvMeta = await call(csvRef, 'meta')
  assert.equal(csvMeta.format, 'csv')
  const progress = events
    .filter((entry) => entry.name === 'open-progress')
    .map((entry) => entry.data)
  assert.ok(progress.length > 0, 'CSV meta 应广播 open-progress')
  assert.ok(progress.every((item) => item.ref === csvRef), '进度事件必须带 ref')
  assert.ok(
    progress.some((item) => item.phase === 'materialize-csv-read'),
    '缺少 CSV 第一遍（量行列）进度',
  )
  const writes = progress.filter((item) => item.phase === 'materialize-csv-write')
  assert.ok(writes.length > 0, '缺少 CSV 第二遍（写 XML/压缩）进度')
  assert.equal(writes.at(-1).fraction, 1, '写阶段最终应报到 1')
  assert.ok(writes.every((item) => item.fraction >= 0 && item.fraction <= 1))
  assert.ok(writes.length < 500, `进度事件应节流（实际 ${writes.length} 条）`)

  // 小 xlsx：走 wasm open → engine-open / engine-ready
  const xlsxPath = join(tempDir, 'book.xlsx')
  await copyFile(join(root, 'assets/seed.xlsx'), xlsxPath)
  const xlsxRef = pathToFileURL(xlsxPath).href
  events.length = 0
  const xlsxMeta = await call(xlsxRef, 'meta')
  assert.equal(xlsxMeta.source, 'wasm')
  const xlsxProgress = events
    .filter((entry) => entry.name === 'open-progress')
    .map((entry) => entry.data)
    .filter((item) => item.ref === xlsxRef)
  assert.ok(xlsxProgress.some((item) => item.phase === 'engine-open'))
  assert.ok(xlsxProgress.some((item) => item.phase === 'engine-ready'))
})

test('sortRequestFromSortRangeParams：多键 / 忽略非法 / 快捷排序表头探测', async () => {
  const { sortRequestFromSortRangeParams, looksLikeCsvHeaderRow } = await loadTsModule(
    'src/shared/csv-sort-request.ts',
  )

  const multi = sortRequestFromSortRangeParams({
    range: { startRow: 0, endRow: 99, startColumn: 0, endColumn: 5 },
    orderRules: [
      { colIndex: 2, type: 'desc' },
      { colIndex: 0, type: 'asc' },
      { colIndex: -1, type: 'asc' },
      { colIndex: 1, type: 'asc' },
      { colIndex: 3, type: 'asc' },
    ],
    hasTitle: true,
  })
  assert.deepEqual(multi, {
    keys: [
      { column: 2, order: 'd' },
      { column: 0, order: 'a' },
      { column: 1, order: 'a' },
    ],
    hasHeader: true,
  })

  assert.equal(sortRequestFromSortRangeParams({ orderRules: [] }), null)
  assert.equal(sortRequestFromSortRangeParams({ orderRules: [{ colIndex: 'x' }] }), null)
  assert.equal(sortRequestFromSortRangeParams(null), null)

  const probe = {
    firstRow: ['订单号', '客户', '金额'],
    secondRow: ['ORD0001', '张三', 128.5],
  }
  assert.equal(looksLikeCsvHeaderRow(probe), true)
  assert.equal(
    looksLikeCsvHeaderRow({ firstRow: [100, 200, 300], secondRow: [1, 2, 3] }),
    false,
  )
  // 整表/整行选区带出右侧空列时，不能把空列算进分母稀释表头比例
  const trailingEmpty = {
    firstRow: ['订单ID', '订单日期', '客户ID', '数量', ...Array(15).fill(undefined)],
    secondRow: ['O0000001', '2025/2/3', 'C00373', 1, ...Array(15).fill(undefined)],
  }
  assert.equal(looksLikeCsvHeaderRow(trailingEmpty), true)
  // 单列选择：表头是文本、第二行是订单编码（纯文本）也要识别为表头
  assert.equal(
    looksLikeCsvHeaderRow({ firstRow: ['订单ID'], secondRow: ['O0000001'] }),
    true,
  )
  // 首行是数据形态（不是表头）时不要误判
  assert.equal(
    looksLikeCsvHeaderRow({ firstRow: ['O0000001'], secondRow: ['O0000002'] }),
    false,
  )

  // 快捷排序（hasTitle=false）选区从第 0 行开始：按表头处理，避免把表头排进数据
  const quick = sortRequestFromSortRangeParams(
    {
      range: { startRow: 0, endRow: 200, startColumn: 0, endColumn: 3 },
      orderRules: [{ colIndex: 2, type: 'asc' }],
      hasTitle: false,
    },
    probe,
  )
  assert.equal(quick.hasHeader, true)
  assert.deepEqual(quick.keys, [{ column: 2, order: 'a' }])

  const quickWide = sortRequestFromSortRangeParams(
    {
      range: { startRow: 0, endRow: 200, startColumn: 0, endColumn: 25 },
      orderRules: [{ colIndex: 0, type: 'asc' }],
      hasTitle: false,
    },
    {
      firstRow: ['订单ID', '数量', ...Array(24).fill(undefined)],
      secondRow: ['O0000001', 1, ...Array(24).fill(undefined)],
    },
  )
  assert.equal(quickWide.hasHeader, true)

  // 只选中数据行（startRow > 0）：即便带动探测数据也不能误判成表头
  const dataOnly = sortRequestFromSortRangeParams(
    {
      range: { startRow: 1, endRow: 200, startColumn: 0, endColumn: 3 },
      orderRules: [{ colIndex: 2, type: 'desc' }],
      hasTitle: false,
    },
    probe,
  )
  assert.equal(dataOnly.hasHeader, false)
})

test('进度 UI 接线：启动屏、页脚桥、App 覆盖层与排序拦截', async () => {
  const html = await readFile(join(root, 'src/page/index.html'), 'utf8')
  assert.match(html, /id="boot-fill"/)
  assert.match(html, /role="progressbar"/)
  assert.match(html, /xlsx-open-shimmer/)

  const pageMain = await readFile(join(root, 'src/page/main.ts'), 'utf8')
  assert.match(pageMain, /open-progress/)
  assert.match(pageMain, /materialize-csv-write/)
  assert.match(pageMain, /engine-open/)
  assert.match(pageMain, /setBootProgress\(/)

  const app = await readFile(join(root, 'src/editor/App.tsx'), 'utf8')
  assert.match(app, /sortRequestFromSortRangeParams/)
  assert.match(app, /appSortCopySave/)
  assert.match(app, /xlsx-open-card/)
  assert.match(app, /xlsx-open-fill/)
  assert.match(app, /appOpeningStageRange/)
  assert.match(app, /appOpeningElapsed/)
  assert.match(app, /reportOpeningProgress/)
  assert.match(app, /sortCsvInPlace/)
  assert.match(app, /appSortInPlaceRunning/)
  assert.match(app, /appSortUnsavedTitle/)
  assert.match(app, /xlsx-open-progress/)
  assert.match(app, /sortCsvUndo/)
  assert.match(app, /xlsx-sort-undo-notice/)
  assert.match(app, /sortDiscardPrompt/)
  assert.match(app, /appSortDiscardAndRun/)
  assert.match(app, /journalSize\(live\.editJournal\)/)

  const host = await readFile(join(root, 'src/editor/workstudio-host.ts'), 'utf8')
  assert.match(host, /sortCsvInPlace/)
  assert.match(host, /sortCsvUndo/)
  assert.match(host, /xlsx-open-progress/)
  const bridge = await readFile(join(root, 'src/page/bridge.ts'), 'utf8')
  assert.match(bridge, /request\.inPlace === true/)

  const editorMain = await readFile(join(root, 'src/editor/main.tsx'), 'utf8')
  assert.match(editorMain, /queuedWorkbookAtBoot=\{true\}/)
})
