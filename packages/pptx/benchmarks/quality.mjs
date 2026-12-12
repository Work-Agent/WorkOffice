// 生成质量指标：把「渲染成功率 / 字体回退 / 版式重复度」接进 benchmark。
//
// 与 run.mjs 的分工：
//   - run.mjs 测创建稳定性（页数契约 / 告警 / 耗时）；
//   - quality.mjs 真的把 deck 渲染成 PNG，统计每页是否渲染成功，
//     并从 check 输出里拆出字体回退与 rhythm 告警。
//
// 用法：
//   node benchmarks/quality.mjs
//   BENCH_MAX_FONT_FALLBACK=0 BENCH_MAX_RHYTHM=0 node benchmarks/quality.mjs
//
// 依赖 @napi-rs/canvas + esbuild（与 render.mjs 相同）；报告写 .report/quality.json。

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build as esbuild } from 'esbuild'
import { createCanvas, Path2D, Image, loadImage } from '@napi-rs/canvas'
import { createHarness, loadEngine, slidePathsOf } from '../tests/harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const outDir = new URL('./.report/', import.meta.url)
const buildDir = new URL('./.build/', import.meta.url)
const entryUrl = new URL('./quality-entry.mjs', buildDir)

globalThis.Path2D = Path2D
globalThis.Image = Image
globalThis.window = { devicePixelRatio: 1 }
globalThis.document = {
  createElement(tag) {
    if (tag === 'canvas') return createCanvas(1, 1)
    throw new Error(`unsupported canvas host element: ${tag}`)
  },
  fonts: { addEventListener() {}, removeEventListener() {} },
}

const CONTENT_ZH = [
  {
    layout: 'three_column_cards',
    type: 'content',
    title: '三个关键变化',
    items: [
      { value: '+31%', title: '燃油', note: '2024 vs 2022' },
      { value: '+18%', title: '人力', note: '2024 vs 2022' },
      { value: '-22%', title: '即期运价', note: '2024 vs 2022' },
    ],
  },
  {
    layout: 'two_column_comparison',
    type: 'content',
    title: '改造前后',
    items: [
      { title: '之前', value: '3 天', note: '手工汇总，重复劳动' },
      { title: '之后', value: '4 小时', note: '自动汇总，异常可追' },
    ],
  },
  {
    layout: 'timeline_horizontal',
    type: 'content',
    title: '推进节奏',
    items: [
      { value: '01', title: '立项', note: '明确目标与范围' },
      { value: '02', title: '试点', note: '一个区域先跑' },
      { value: '03', title: '推广', note: '复制到全部区域' },
    ],
  },
  {
    layout: 'quote',
    type: 'content',
    title: '真正的成本不在账单上，而在错过的窗口里。',
    subtitle: '区域负责人，2024',
  },
  {
    layout: 'chart_with_insight',
    type: 'data',
    title: '成本结构变化',
    nativeChart: true,
    items: [
      { value: '+31%', title: '燃油' },
      { value: '+18%', title: '人力' },
      { value: '-22%', title: '运价' },
    ],
    body: ['燃油和人力是主要成本来源'],
  },
  {
    layout: 'data_table',
    type: 'data',
    title: '区域对比',
    nativeTable: true,
    body: ['区域', '货量', '毛利'],
    items: [
      { title: '华东', value: '+12%', note: '增长' },
      { title: '华南', value: '-8%', note: '承压' },
    ],
  },
]

const CONTENT_EN = [
  {
    layout: 'kpi_cards_row',
    type: 'data',
    title: 'Key metrics',
    items: [
      { value: '12%', title: 'Volume growth' },
      { value: '-40%', title: 'Margin change' },
      { value: '4h', title: 'Roll-up time' },
    ],
  },
  {
    layout: 'before_after',
    type: 'content',
    title: 'Before and after',
    items: [
      { title: 'Before', value: '3 days', note: 'Manual roll-up' },
      { title: 'After', value: '4 hours', note: 'Automated, traceable' },
    ],
  },
  {
    layout: 'team_grid',
    type: 'content',
    title: 'The team',
    items: [
      { title: 'Alex', note: 'Product' },
      { title: 'Sam', note: 'Design' },
      { title: 'Jordan', note: 'Engineering' },
    ],
  },
]

function buildPages(length, lang, density) {
  const content = lang === 'en' ? CONTENT_EN : CONTENT_ZH
  const pages = [
    {
      layout: 'cover_typography_hero',
      type: 'cover',
      title: lang === 'en' ? 'Turning growth back into profit' : '把增长重新变成利润',
      subtitle: lang === 'en' ? 'Regional business review' : '区域经营复盘',
      kicker: 'INTERNAL REVIEW',
    },
  ]
  for (let index = 0; index < length - 2; index += 1) {
    pages.push({ ...content[index % content.length] })
  }
  pages.push({
    layout: 'closing_thank_you',
    type: 'closing',
    title: lang === 'en' ? 'Thank you' : '谢谢',
    subtitle: 'Q&A',
  })
  return density && density !== 'normal'
    ? pages.map((page) => ({ ...page, density }))
    : pages
}

const CASES = [
  { id: 'report-12-zh', length: 12, lang: 'zh', density: 'normal' },
  { id: 'report-12-zh-airy', length: 12, lang: 'zh', density: 'airy' },
  { id: 'report-12-zh-dense', length: 12, lang: 'zh', density: 'dense' },
  { id: 'training-24-en', length: 24, lang: 'en', density: 'normal' },
]

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()

await mkdir(outDir, { recursive: true })
await mkdir(buildDir, { recursive: true })
await esbuild({
  absWorkingDir: root,
  entryPoints: [fileURLToPath(new URL('./render-entry.ts', import.meta.url))],
  outfile: fileURLToPath(entryUrl),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  tsconfig: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
  logLevel: 'silent',
})

const { renderPptx } = await import(entryUrl.href)
const workDir = await mkdtemp(join(tmpdir(), 'pptx-quality-'))

function pageOf(line) {
  const match = /^p(\d+)\b/.exec(line)
  return match ? Number(match[1]) : null
}

try {
  const results = []
  for (const item of CASES) {
    const harness = createHarness(contribution, seed)
    const ref = `file:///quality/${item.id}.pptx`
    const pages = buildPages(item.length, item.lang, item.density)
    const record = {
      id: item.id,
      density: item.density,
      pages: 0,
      rendered: 0,
      renderFailed: 0,
      renderSuccessRate: 0,
      fontFallbackPages: 0,
      rhythmFindings: 0,
      warnings: 0,
      blocking: 0,
      errors: [],
    }
    try {
      const created = await harness.run('create', {
        ref,
        pages: JSON.stringify(pages),
        style: 'consulting-navy',
        length: String(item.length),
      })
      const bytes = harness.files.get(ref)
      record.pages = slidePathsOf(bytes).length
      record.createdPages = created.pages?.length ?? pages.length

      const checked = String(
        await harness.run('check', {
          ref,
          pages: JSON.stringify(pages),
          style: 'consulting-navy',
          length: String(item.length),
        }),
      )
      const lines = checked.split('\n')
      const issueLines = lines.filter(
        (line) => line.includes('warning:') || line.includes('blocking:'),
      )
      record.warnings = issueLines.length
      record.blocking = issueLines.filter((line) => line.includes('blocking:')).length
      record.fontFallbackPages = new Set(
        issueLines
          .filter((line) => line.includes('字体不在安全清单'))
          .map(pageOf)
          .filter((page) => page !== null),
      ).size
      record.rhythmFindings = issueLines.filter((line) =>
        /版式 .* 连续出现|纯项目符号页|信息密度偏高|没有视觉焦点/.test(line),
      ).length

      const file = join(workDir, `${item.id}.pptx`)
      await writeFile(file, bytes)
      const svgs = await renderPptx(file)
      for (const [index, svg] of svgs.entries()) {
        try {
          const image = await loadImage(
            `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`,
          )
          const canvas = createCanvas(image.width, image.height)
          canvas.getContext('2d').drawImage(image, 0, 0)
          record.rendered += 1
        } catch (error) {
          record.renderFailed += 1
          if (record.errors.length < 3)
            record.errors.push(`p${index + 1}: ${String(error?.message ?? error)}`)
        }
      }
      record.renderSuccessRate =
        record.pages > 0 ? Math.round((record.rendered / record.pages) * 1000) / 1000 : 0
    } catch (error) {
      record.errors.push(String(error?.message ?? error))
      record.renderFailed = Math.max(record.renderFailed, 1)
    } finally {
      harness.stop()
    }
    results.push(record)
  }

  const totals = {
    decks: results.length,
    pages: results.reduce((n, item) => n + item.pages, 0),
    rendered: results.reduce((n, item) => n + item.rendered, 0),
    renderFailed: results.reduce((n, item) => n + item.renderFailed, 0),
    fontFallbackPages: results.reduce((n, item) => n + item.fontFallbackPages, 0),
    rhythmFindings: results.reduce((n, item) => n + item.rhythmFindings, 0),
    warnings: results.reduce((n, item) => n + item.warnings, 0),
    blocking: results.reduce((n, item) => n + item.blocking, 0),
  }
  totals.renderSuccessRate =
    totals.pages > 0 ? Math.round((totals.rendered / totals.pages) * 1000) / 1000 : 0

  const maxFontFallback = Number(process.env.BENCH_MAX_FONT_FALLBACK ?? Number.POSITIVE_INFINITY)
  const maxRhythm = Number(process.env.BENCH_MAX_RHYTHM ?? Number.POSITIVE_INFINITY)
  const summary = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    cases: results,
    totals,
    budgets: { maxFontFallback, maxRhythm },
    ok:
      totals.renderFailed === 0 &&
      totals.rendered === totals.pages &&
      totals.fontFallbackPages <= maxFontFallback &&
      totals.rhythmFindings <= maxRhythm,
  }

  await writeFile(new URL('quality.json', outDir), `${JSON.stringify(summary, null, 2)}\n`)
  console.table(results.map(({ errors, ...rest }) => rest))
  console.log(`report: ${fileURLToPath(new URL('quality.json', outDir))}`)

  if (!summary.ok) {
    if (totals.rendered !== totals.pages)
      console.error(
        `render failed: ${totals.rendered}/${totals.pages} pages (${totals.renderFailed} errors)`,
      )
    if (totals.fontFallbackPages > maxFontFallback)
      console.error(
        `font fallbacks ${totals.fontFallbackPages} over budget ${maxFontFallback}`,
      )
    if (totals.rhythmFindings > maxRhythm)
      console.error(`rhythm findings ${totals.rhythmFindings} over budget ${maxRhythm}`)
    process.exitCode = 1
  }
} finally {
  await rm(workDir, { recursive: true, force: true })
}
