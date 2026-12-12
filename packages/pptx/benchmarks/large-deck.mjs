// 大 deck 基准：200 页的 create / read / check / assets 耗时与体量。
// 只测引擎侧（页面首屏/滚动帧率需要真实应用，见 docs 里的手测项）。

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { applyOnPageBytes, createHarness, loadEngine, slidePathsOf } from '../tests/harness.mjs'

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()

// create 的设计稿路径上限是 60 页（引擎硬限制）；更大的 deck 用已有文件，
// 或用 duplicateSlide 把 60 页扩到目标页数（默认 200）。
const CREATE_LIMIT = 60
const PAGES = Math.max(2, Number(process.env.BENCH_LARGE_PAGES ?? 200))
const FIXTURE = process.env.BENCH_LARGE_FIXTURE ?? ''
const FIXTURE_OUT = process.env.BENCH_LARGE_FIXTURE_OUT ?? ''
const GROW_BATCH = 20
const READ_BUDGET_MS = Number(process.env.BENCH_READ_BUDGET_MS ?? 3_000)

function buildPages(count) {
  const pages = [
    { layout: 'cover_typography_hero', type: 'cover', title: 'Large deck', subtitle: `${count} pages` },
  ]
  for (let index = 1; index < count - 1; index += 1) {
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
  return pages
}

const pages = buildPages(PAGES)
const createPages = buildPages(Math.min(PAGES, CREATE_LIMIT))

const harness = createHarness(contribution, seed)
const ref = 'file:///bench/large-deck.pptx'
const timings = {}

try {
  let created = { notes: [] }
  let bytes
  let source = FIXTURE ? 'fixture' : 'generated'
  if (FIXTURE) {
    bytes = new Uint8Array(await readFile(FIXTURE))
    harness.files.set(ref, bytes)
    timings.createMs = 0
    timings.growMs = 0
  } else {
    let started = performance.now()
    created = await harness.run('create', {
      ref,
      pages: JSON.stringify(createPages),
      style: 'consulting-navy',
    })
    timings.createMs = Math.round(performance.now() - started)

    bytes = harness.files.get(ref)
    const growStarted = performance.now()
    while (slidePathsOf(bytes).length < PAGES) {
      const missing = PAGES - slidePathsOf(bytes).length
      const batch = Array.from({ length: Math.min(GROW_BATCH, missing) }, () => ({
        op: 'duplicateSlide',
        target: { slide: 1 },
      }))
      const grown = await applyOnPageBytes(bytes, batch)
      if (!grown.ok) throw new Error(`grow fixture failed: ${grown.error}`)
      bytes = grown.bytes
    }
    timings.growMs = Math.round(performance.now() - growStarted)
    harness.files.set(ref, bytes)
    if (FIXTURE_OUT) {
      await mkdir(dirname(FIXTURE_OUT), { recursive: true })
      await writeFile(FIXTURE_OUT, bytes)
    }
  }

  let started = performance.now()
  const read = await harness.run('read', { ref, what: 'context' })
  timings.readMs = Math.round(performance.now() - started)

  started = performance.now()
  const checked = await harness.run('check', { ref, pages: JSON.stringify(pages), style: 'consulting-navy' })
  timings.checkMs = Math.round(performance.now() - started)

  started = performance.now()
  const assets = await harness.run('assets', { ref, pages: JSON.stringify(pages), style: 'consulting-navy' })
  timings.assetsMs = Math.round(performance.now() - started)

  const bytesAfter = harness.files.get(ref)
  const pageCount = slidePathsOf(bytesAfter).length
  const warnings = String(checked)
    .split('\n')
    .filter((line) => line.includes('warning:') || line.includes('blocking:')).length

  const summary = {
    generatedAt: new Date().toISOString(),
    source,
    fixture: FIXTURE || null,
    fixtureOut: FIXTURE_OUT || null,
    pages: { requested: PAGES, created: pageCount, createdByEngine: createPages.length },
    bytes: bytesAfter.byteLength,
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
