// 视觉结构回归：不比较像素，比较引擎抽出的版面骨架（背景、标题盒、
// 品牌图槽、装饰形状）。它比 read slide 更接近“看起来是否变了”，
// 又不依赖浏览器/Playwright。
//
// 用法：
//   node benchmarks/visual.mjs                 # 对比 golden
//   UPDATE_GOLDEN=1 node benchmarks/visual.mjs # 重写 golden

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createHarness, loadEngine } from '../tests/harness.mjs'
import {
  ORG_CHART_SAMPLE_PAGE,
  ROADMAP_SAMPLE_PAGE,
} from '../tests/fixtures/layout-sample-pages.mjs'

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()
const goldenDir = new URL('./golden/', import.meta.url)
const actualDir = new URL('./.actual/', import.meta.url)
const update = process.env.UPDATE_GOLDEN === '1'

const CASES = [
  { id: 'pitch-8', length: 8 },
  { id: 'report-12', length: 12 },
  { id: 'training-24', length: 24 },
  // P3-C1：参数化版式 org_chart 独立 golden（前三个 case 保持不变，证明旧版式输出未变）
  {
    id: 'org-chart',
    pages: [
      { layout: 'cover_typography_hero', type: 'cover', title: '组织架构', subtitle: 'FY26 区域运营', kicker: 'ORG DESIGN' },
      ORG_CHART_SAMPLE_PAGE,
      { layout: 'closing_thank_you', type: 'closing', title: '谢谢', subtitle: 'Q&A' },
    ],
  },
  // P3-C2：参数化版式 roadmap 独立 golden（旧 case 与 org-chart 保持不变）
  {
    id: 'roadmap',
    pages: [
      { layout: 'cover_typography_hero', type: 'cover', title: '实施路线图', subtitle: 'FY26 交付计划', kicker: 'ROADMAP' },
      ROADMAP_SAMPLE_PAGE,
      { layout: 'closing_thank_you', type: 'closing', title: '谢谢', subtitle: 'Q&A' },
    ],
  },
]

const CONTENT = [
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
    layout: 'kpi_cards_row',
    type: 'data',
    title: '关键指标',
    items: [
      { value: '12%', title: '货量增长' },
      { value: '-40%', title: '毛利变化' },
      { value: '4h', title: '汇总耗时' },
    ],
  },
  {
    layout: 'chart_with_insight',
    type: 'data',
    title: '成本结构变化',
    nativeChart: true,
    items: [
      { value: '+31%', title: '燃油' },
      { value: '+18%', title: '人力' },
      { value: '-22%', title: '即期运价' },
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
      { title: '华东', value: '+12%', note: '货量增长' },
      { title: '华南', value: '-8%', note: '毛利承压' },
      { title: '华北', value: '+3%', note: '基本持平' },
    ],
  },
]

function buildPages(length) {
  const pages = [
    { layout: 'cover_typography_hero', type: 'cover', title: '区域物流复盘', subtitle: '2024 年度经营分析', kicker: 'INTERNAL REVIEW' },
  ]
  if (length >= 10)
    pages.push({
      layout: 'agenda',
      type: 'content',
      title: '今天讲什么',
      items: CONTENT.slice(0, 3).map((p, i) => ({ title: p.title, note: `0${i + 1}` })),
    })
  let cursor = 0
  while (pages.length < length - 1) {
    pages.push(CONTENT[cursor % CONTENT.length])
    cursor += 1
  }
  pages.push({ layout: 'closing_thank_you', type: 'closing', title: '谢谢', subtitle: 'Q&A' })
  return pages
}

async function skeletonOf(pages) {
  const harness = createHarness(contribution, seed)
  const ref = 'file:///visual/deck.pptx'
  try {
    await harness.run('create', { ref, pages: JSON.stringify(pages), length: String(pages.length) })
    return await harness.run('check', { ref, skeleton: true })
  } finally {
    harness.stop()
  }
}

const failures = []
await mkdir(goldenDir, { recursive: true })
for (const item of CASES) {
  const pages = item.pages ?? buildPages(item.length)
  const actual = String(await skeletonOf(pages)).replace(/\r\n/g, '\n').trimEnd()
  const file = new URL(`${item.id}.txt`, goldenDir)
  if (update) {
    await writeFile(file, `${actual}\n`, 'utf8')
    console.log(`updated ${item.id}`)
    continue
  }
  let expected = ''
  try {
    expected = (await readFile(file, 'utf8')).replace(/\r\n/g, '\n').trimEnd()
  } catch {
    failures.push(`${item.id}: golden 不存在（先运行 UPDATE_GOLDEN=1 node benchmarks/visual.mjs）`)
    continue
  }
  if (actual !== expected) {
    await mkdir(actualDir, { recursive: true })
    await writeFile(new URL(`${item.id}.txt`, actualDir), `${actual}\n`, 'utf8')
    const actualLines = actual.split('\n')
    const expectedLines = expected.split('\n')
    let line = 0
    while (line < Math.max(actualLines.length, expectedLines.length)) {
      if (actualLines[line] !== expectedLines[line]) break
      line += 1
    }
    failures.push(
      `${item.id}: 版面骨架与 golden 不一致（首个差异在第 ${line + 1} 行；actual: benchmarks/.actual/${item.id}.txt）`,
    )
  }
}

if (failures.length > 0) {
  for (const message of failures) console.error(message)
  process.exit(1)
}
if (!update) console.log('visual ok · layout skeleton matches golden')
