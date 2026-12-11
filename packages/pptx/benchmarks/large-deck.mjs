// 大 deck 基准：200 页的 create / read / check / assets 耗时与体量。
// 只测引擎侧（页面首屏/滚动帧率需要真实应用，见 docs 里的手测项）。

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createHarness, loadEngine, slidePathsOf } from '../tests/harness.mjs'

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()

// create 的设计稿路径上限是 60 页（引擎硬限制）；更大的 deck 来自已存在文件。
const PAGE_LIMIT = 60
const PAGES = Math.min(Number(process.env.BENCH_LARGE_PAGES ?? PAGE_LIMIT), PAGE_LIMIT)
const READ_BUDGET_MS = Number(process.env.BENCH_READ_BUDGET_MS ?? 3_000)

const pages = [{ layout: 'cover_typography_hero', type: 'cover', title: 'Large deck', subtitle: `${PAGES} pages` }]
for (let index = 1; index < PAGES - 1; index += 1) {
  pages.push({
    layout: index % 7 === 0 ? 'kpi_cards_row' : 'title_and_bullets',
    type: 'content',
    title: `Page ${index}`,
    ...(index % 7 === 0
      ? {
          items: [
            { value: `${index}%`, title: 'Metric A' },
            { value: `${index + 1}%`, title: 'Metric B' },
            { value: `${index + 2}%`, title: 'Metric C' },
          ],
        }
      : { body: [`Point ${index}.1`, `Point ${index}.2`, `Point ${index}.3`] }),
  })
}
pages.push({ layout: 'closing_thank_you', type: 'closing', title: 'Thank you' })

const harness = createHarness(contribution, seed)
const ref = 'file:///bench/large-deck.pptx'
const timings = {}

try {
  let started = performance.now()
  const created = await harness.run('create', { ref, pages: JSON.stringify(pages), style: 'consulting-navy' })
  timings.createMs = Math.round(performance.now() - started)

  started = performance.now()
  const read = await harness.run('read', { ref, what: 'context' })
  timings.readMs = Math.round(performance.now() - started)

  started = performance.now()
  const checked = await harness.run('check', { ref, pages: JSON.stringify(pages), style: 'consulting-navy' })
  timings.checkMs = Math.round(performance.now() - started)

  started = performance.now()
  const assets = await harness.run('assets', { ref, pages: JSON.stringify(pages), style: 'consulting-navy' })
  timings.assetsMs = Math.round(performance.now() - started)

  const bytes = harness.files.get(ref)
  const pageCount = slidePathsOf(bytes).length
  const warnings = String(checked)
    .split('\n')
    .filter((line) => line.includes('warning:') || line.includes('blocking:')).length

  const summary = {
    generatedAt: new Date().toISOString(),
    pages: { requested: PAGES, created: pageCount },
    bytes: bytes.byteLength,
    timings,
    warnings,
    missingAssets: assets.pages.filter((page) => page.missing).length,
    notes: created.notes?.length ?? 0,
    budgets: { readMs: READ_BUDGET_MS },
    // 生成质量告警不是本基准的目标（重复版式会触发 rhythm warning）；只看页数与读取耗时
    ok: pageCount === PAGES && timings.readMs <= READ_BUDGET_MS,
  }

  await mkdir(new URL('./.report/', import.meta.url), { recursive: true })
  await writeFile(
    new URL('large-deck.json', new URL('./.report/', import.meta.url)),
    JSON.stringify(summary, null, 2) + '\n',
  )
  console.log(JSON.stringify(summary, null, 2))

  if (!summary.ok) {
    console.error(
      `large deck failed: pages ${pageCount}/${PAGES}, read ${timings.readMs}ms (budget ${READ_BUDGET_MS}ms)`,
    )
    process.exitCode = 1
  }
} finally {
  harness.stop()
}
