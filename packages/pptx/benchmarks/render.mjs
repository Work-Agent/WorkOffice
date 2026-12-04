// 无头渲染 smoke：不依赖 WorkStudio 页面/Playwright，直接把 deck 渲染成 PNG。
//
// 用途：给视觉评审提供真实页面；不作为像素 diff 门禁。
// 依赖 @napi-rs/canvas + export-svg（与编辑器共享 RenderSlide）。

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build as esbuild } from 'esbuild'
import { createCanvas, Path2D, Image, loadImage } from '@napi-rs/canvas'
import { createHarness, loadEngine } from '../tests/harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const outDir = new URL('./.render/', import.meta.url)
const buildDir = new URL('./.build/', import.meta.url)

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

await mkdir(outDir, { recursive: true })
await mkdir(buildDir, { recursive: true })
await esbuild({
  absWorkingDir: root,
  entryPoints: [fileURLToPath(new URL('./render-entry.ts', import.meta.url))],
  outfile: fileURLToPath(new URL('./.build/render-entry.mjs', outDir)),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  tsconfig: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
  logLevel: 'silent',
})

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const engine = await loadEngine()
const harness = createHarness(engine, seed)
const ref = 'file:///render/deck.pptx'
const deckPath = fileURLToPath(new URL('./deck.pptx', outDir))
const pages = [
  { layout: 'cover_typography_hero', type: 'cover', title: '渲染 smoke', subtitle: '封面 / 三栏 / 图表 / 表格 / 结尾' },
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
    layout: 'chart_with_insight',
    type: 'data',
    title: '成本结构变化',
    nativeChart: true,
    items: [{ value: '+31%', title: '燃油' }, { value: '+18%', title: '人力' }, { value: '-22%', title: '运价' }],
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
  { layout: 'closing_thank_you', type: 'closing', title: '谢谢', subtitle: 'Q&A' },
]

try {
  await harness.run('create', { ref, pages: JSON.stringify(pages), length: String(pages.length) })
  await writeFile(deckPath, harness.files.get(ref))
} finally {
  harness.stop()
}

const { renderPptx } = await import(new URL('./.build/render-entry.mjs', outDir).href)
const svgs = await renderPptx(deckPath)
const rows = []
for (const [index, svg] of svgs.entries()) {
  try {
    const image = await loadImage(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`)
    const canvas = createCanvas(image.width, image.height)
    const context = canvas.getContext('2d')
    context.drawImage(image, 0, 0)
    const png = canvas.toBuffer('image/png')
    const path = fileURLToPath(new URL(`page-${index + 1}.png`, outDir))
    await writeFile(path, png)
    rows.push({ page: index + 1, width: image.width, height: image.height, bytes: png.byteLength, path })
  } catch (error) {
    rows.push({ page: index + 1, error: String(error?.message ?? error) })
  }
}

console.table(rows)
if (rows.some((row) => row.error) || rows.length !== pages.length) process.exit(1)

const reviewPages = rows.map((row, index) => ({
  page: row.page,
  title: pages[index]?.title ?? '',
  type: pages[index]?.type ?? '',
  layout: pages[index]?.layout ?? '',
  image: `page-${row.page}.png`,
  width: row.width,
  height: row.height,
}))
const rubric = [
  '标题是不是观点，不是主题',
  '一页是不是只有一个结论',
  '文字密度是否过高',
  '是否有明确视觉焦点（图/图表/大数字/色块）',
  '图片/图表是否与结论相关、裁切是否合理',
  '版式是否有节奏，不像连续复制',
]
const review = {
  deck: 'deck.pptx',
  pages: reviewPages,
  rubric,
  outputSchema: {
    page: 'number',
    severity: 'blocking | polish',
    issue: 'string',
    fix: { kind: 'geometry | text | color | structure', op: 'string?' },
  },
  note: '逐页看 PNG，判断哪里不好、该怎么改；不要做像素 diff。',
}
await writeFile(new URL('./review.json', outDir), `${JSON.stringify(review, null, 2)}\n`, 'utf8')
const markdown = [
  '# PPT visual review packet',
  '',
  `Deck: \`deck.pptx\``,
  '',
  ...reviewPages.flatMap((page) => [
    `## Page ${page.page}: ${page.title || '(无标题)'}`,
    '',
    `- type: \`${page.type}\``,
    `- layout: \`${page.layout}\``,
    '',
    `![page ${page.page}](${page.image})`,
    '',
  ]),
  '## Rubric',
  '',
  ...rubric.map((item) => `- ${item}`),
  '',
  '## Output',
  '',
  '按 `review.json` 里的 outputSchema 输出问题清单；只修 blocking 和明确收益的 polish。',
]
await writeFile(new URL('./review.md', outDir), `${markdown.join('\n')}\n`, 'utf8')
console.log(`render ok · ${rows.length} 页 → packages/pptx/benchmarks/.render/`)
console.log('review packet → packages/pptx/benchmarks/.render/review.md')
console.log('review json   → packages/pptx/benchmarks/.render/review.json')
