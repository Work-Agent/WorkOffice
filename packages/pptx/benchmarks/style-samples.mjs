// ─── P1 预设样板渲染（L4 人工/Agent 视觉抽检用） ───────────────────────
//
// 把 10 套预设 × 5 类样板页渲染成 PNG（workspace 内 benchmarks/.render/style/），
// 生成 review.md / review.json 供逐页看。
//
// 用法：
//   node benchmarks/style-samples.mjs            # 全部 10 套
//   node benchmarks/style-samples.mjs --only corporate-light,finance-clean
//
// 注意：这只是 L4 人工抽检的素材，不是像素 diff 门禁；
// L1–L3 自动化断言在 tests/preset-samples.test.mjs。

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build as esbuild } from 'esbuild'
import { createCanvas, Path2D, Image, loadImage } from '@napi-rs/canvas'
import { createHarness, loadEngine } from '../tests/harness.mjs'
import {
  STYLE_SAMPLE_PAGES,
  STYLE_SAMPLE_PRESET_IDS,
} from '../tests/fixtures/style-sample-pages.mjs'
import {
  ORG_CHART_SAMPLE_PAGE,
  ROADMAP_SAMPLE_PAGE,
} from '../tests/fixtures/layout-sample-pages.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const outRoot = new URL('./.render/style/', import.meta.url)
const buildDir = new URL('./.build/', import.meta.url)
const manifest = JSON.parse(
  await readFile(new URL('./style-sample-manifest.json', import.meta.url), 'utf8'),
)
const manifestByKey = new Map(
  manifest.samples.map((entry) => [`${entry.preset}:${entry.layout}`, entry]),
)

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

await mkdir(outRoot, { recursive: true })
await mkdir(buildDir, { recursive: true })
await esbuild({
  absWorkingDir: root,
  entryPoints: [fileURLToPath(new URL('./render-entry.ts', import.meta.url))],
  outfile: fileURLToPath(new URL('./.build/render-entry.mjs', buildDir)),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  tsconfig: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
  logLevel: 'silent',
})

const onlyArg = process.argv.indexOf('--only')
const only =
  onlyArg >= 0
    ? new Set(String(process.argv[onlyArg + 1] ?? '').split(',').map((s) => s.trim()).filter(Boolean))
    : null
const presets = STYLE_SAMPLE_PRESET_IDS.filter((id) => !only || only.has(id))
if (presets.length === 0) {
  console.error('没有匹配的预设 id')
  process.exit(1)
}
// P3：参数化版式样板（org_chart / roadmap）在浅/深/强调 3 个代表预设下渲染 L4；
// 其余预设仍只渲染 5 类基础样板。
const PARAM_SAMPLE_PRESETS = new Set(['corporate-light', 'consulting-navy', 'bold-red'])
const pagesFor = (presetId) => [
  ...STYLE_SAMPLE_PAGES,
  ...(PARAM_SAMPLE_PRESETS.has(presetId)
    ? [ORG_CHART_SAMPLE_PAGE, ROADMAP_SAMPLE_PAGE]
    : []),
]

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const engine = await loadEngine()
const { renderPptx } = await import(new URL('./.build/render-entry.mjs', buildDir).href)

const rows = []
for (const presetId of presets) {
  const dir = new URL(`${presetId}/`, outRoot)
  await mkdir(dir, { recursive: true })
  const deckPath = fileURLToPath(new URL('deck.pptx', dir))
  const pages = pagesFor(presetId)
  const harness = createHarness(engine, seed)
  const ref = `file:///style-samples/${presetId}.pptx`
  try {
    await harness.run('create', {
      ref,
      pages: JSON.stringify(pages),
      style: presetId,
    })
    await writeFile(deckPath, harness.files.get(ref))
  } finally {
    harness.stop()
  }
  const svgs = await renderPptx(deckPath)
  for (const [index, svg] of svgs.entries()) {
    const page = pages[index]
    const pngName = `page-${index + 1}.png`
    const manifestEntry = manifestByKey.get(`${presetId}:${page.layout}`)
    if (!manifestEntry) {
      console.error(`样张清单缺少条目：${presetId}:${page.layout}（请更新 benchmarks/style-sample-manifest.json）`)
      process.exit(1)
    }
    try {
      const image = await loadImage(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`)
      const canvas = createCanvas(image.width, image.height)
      const context = canvas.getContext('2d')
      context.drawImage(image, 0, 0)
      const png = canvas.toBuffer('image/png')
      await writeFile(fileURLToPath(new URL(pngName, dir)), png)
      rows.push({
        preset: presetId,
        page: index + 1,
        layout: page.layout,
        title: page.title ?? '',
        fixture: manifestEntry.fixture,
        render_path: manifestEntry.render_path,
        review_status: manifestEntry.review_status,
        review_notes: manifestEntry.review_notes,
        width: image.width,
        height: image.height,
        bytes: png.byteLength,
        image: `${presetId}/${pngName}`,
      })
    } catch (error) {
      rows.push({ preset: presetId, page: index + 1, layout: page.layout, error: String(error?.message ?? error) })
    }
  }
}

console.table(rows.map((row) => ({ preset: row.preset, page: row.page, layout: row.layout, review: row.review_status, bytes: row.bytes, error: row.error })))
if (rows.some((row) => row.error)) process.exit(1)

const expected = presets.reduce((sum, id) => sum + pagesFor(id).length, 0)
if (rows.length !== expected) {
  console.error(`样板页数量不对：期望 ${expected}，实际 ${rows.length}`)
  process.exit(1)
}

const review = {
  generatedBy: 'benchmarks/style-samples.mjs',
  presets,
  manifest: 'benchmarks/style-sample-manifest.json',
  pages: rows.map((row) => ({
    preset: row.preset,
    page: row.page,
    layout: row.layout,
    title: row.title,
    fixture: row.fixture,
    render_path: row.render_path,
    review_status: row.review_status,
    review_notes: row.review_notes,
    image: row.image,
    width: row.width,
    height: row.height,
  })),
  rubric: [
    '封面/内容/数据/双栏/结尾 五类页在同一预设下视觉是否一致',
    '标题与正文层级是否清晰，颜色对比是否舒服（不是只有对比度达标）',
    '数据页：柱子颜色区分度、标签可读性、原生图表是否协调',
    '卡片/线/块装饰是否克制，不抢内容',
    '是否有明显 AI 模板感 / 像换个颜色的同一套模板（尤其 corporate-light vs finance-clean）',
    'org_chart（p6）：三层层级/父子连接线是否清晰、节点文字是否可读、根节点强调是否克制',
    'roadmap（p7）：阶段列宽/列头（阶段名 + period）/交付物条目是否对齐易读，长条目是否换行不溢出',
  ],
  note: '逐页看 PNG；只记录 blocking 与明确收益的 polish，不做像素 diff。',
}
await writeFile(new URL('review.json', outRoot), `${JSON.stringify(review, null, 2)}\n`, 'utf8')
const markdown = [
  '# PPTX P1/P3 预设与参数化版式样板视觉评审包',
  '',
  `预设：${presets.join(' / ')}`,
  '',
  ...rows.flatMap((row) => [
    `## ${row.preset} · p${row.page} (${row.layout}) — ${row.title}`,
    '',
    `![${row.preset} page ${row.page}](${row.image})`,
    '',
    `fixture: \`${row.fixture}\` · render_path: \`${row.render_path}\` · review_status: **${row.review_status}**`,
    '',
    `review_notes: ${row.review_notes}`,
    '',
  ]),
  '## Rubric',
  '',
  ...review.rubric.map((item) => `- ${item}`),
  '',
]
await writeFile(new URL('review.md', outRoot), `${markdown.join('\n')}\n`, 'utf8')
console.log(`style samples ok · ${rows.length} 张 → packages/pptx/benchmarks/.render/style/`)
console.log('review packet → packages/pptx/benchmarks/.render/style/review.md')
