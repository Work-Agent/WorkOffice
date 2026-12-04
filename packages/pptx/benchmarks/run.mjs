// 轻量 benchmark：用固定 brief 生成 8 / 12 / 24 页 deck，记录
// create 时间、页数、字节数、check warning、素材 missing。
//
// 不做人工评分，也不替代视觉回归；它只回答“多长度生成是否稳定”。

import { readFile } from 'node:fs/promises'
import { createHarness, loadEngine, slidePathsOf } from '../tests/harness.mjs'

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()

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
  {
    layout: 'hero_big_number',
    type: 'content',
    title: '一个数字',
    items: [{ value: '40%', title: '毛利下滑', note: '2024 vs 2022' }],
    body: ['货量在涨，利润在跌'],
  },
  {
    layout: 'before_after',
    type: 'content',
    title: '流程对比',
    items: [
      { title: '之前', value: '3 天', note: '手工汇总' },
      { title: '之后', value: '4 小时', note: '自动汇总' },
    ],
  },
  {
    layout: 'team_grid',
    type: 'content',
    title: '项目团队',
    items: [
      { title: '张三', note: '产品' },
      { title: '李四', note: '设计' },
      { title: '王五', note: '工程' },
    ],
  },
]

function cover(kind) {
  return kind === 'pitch'
    ? { layout: 'cover_dark_minimal', type: 'cover', title: '把增长重新变成利润', subtitle: '区域经营复盘' }
    : { layout: 'cover_typography_hero', type: 'cover', title: '区域物流复盘', subtitle: '2024 年度经营分析', kicker: 'INTERNAL REVIEW' }
}

function closing(kind) {
  return kind === 'pitch'
    ? { layout: 'closing_cta', type: 'closing', title: '下一步', subtitle: '从两个区域开始试点', items: [{ value: '开始试点' }] }
    : { layout: 'closing_thank_you', type: 'closing', title: '谢谢', subtitle: 'Q&A' }
}

function buildPages(length, kind) {
  const pages = [cover(kind)]
  if (length >= 10) pages.push({ layout: 'agenda', type: 'content', title: '今天讲什么', items: CONTENT.slice(0, 3).map((p, i) => ({ title: p.title, note: `0${i + 1}` })) })
  let section = 0
  let cursor = 0
  while (pages.length < length - 1) {
    if ((pages.length - 1) % 6 === 0 && pages.length > 2) {
      section += 1
      pages.push({
        layout: 'section_divider',
        type: 'cover',
        title: `第 ${section} 部分`,
        subtitle: '现状、证据与下一步',
        items: [{ value: String(section).padStart(2, '0') }],
      })
      continue
    }
    pages.push(CONTENT[cursor % CONTENT.length])
    cursor += 1
  }
  pages.push(closing(kind))
  return pages
}

const CASES = [
  { id: 'pitch-8', length: 8, kind: 'pitch', style: 'bold-red' },
  { id: 'report-12', length: 12, kind: 'report', style: 'consulting-navy' },
  { id: 'training-24', length: 24, kind: 'training', style: 'fresh-teal' },
]

const results = []
for (const item of CASES) {
  const harness = createHarness(contribution, seed)
  const ref = `file:///bench/${item.id}.pptx`
  const pages = buildPages(item.length, item.kind)
  const started = performance.now()
  try {
    const created = await harness.run('create', {
      ref,
      pages: JSON.stringify(pages),
      style: item.style,
      length: String(item.length),
    })
    const createMs = Math.round(performance.now() - started)
    const checkStart = performance.now()
    const checked = await harness.run('check', {
      ref,
      pages: JSON.stringify(pages),
      style: item.style,
      length: String(item.length),
    })
    const checkMs = Math.round(performance.now() - checkStart)
    const assets = await harness.run('assets', {
      ref,
      pages: JSON.stringify(pages),
      style: item.style,
    })
    const bytes = harness.files.get(ref)
    const warnings = String(checked)
      .split('\n')
      .filter((line) => line.includes('warning'))
    results.push({
      id: item.id,
      pages: slidePathsOf(bytes).length,
      bytes: bytes.byteLength,
      createMs,
      checkMs,
      notes: created.notes?.length ?? 0,
      warnings: warnings.length,
      missingAssets: assets.pages.filter((page) => page.missing).length,
      nativeCharts: created.notes?.filter((note) => note.includes('原生图表')).length ?? 0,
      nativeTables: created.notes?.filter((note) => note.includes('原生表格')).length ?? 0,
    })
  } catch (error) {
    results.push({ id: item.id, error: String(error?.message ?? error) })
  } finally {
    harness.stop()
  }
}

console.table(results)
const maxWarnings = Number(process.env.BENCH_MAX_WARNINGS ?? 0)
const failed = results.find((item) => item.error)
const over = results.filter((item) => (item.warnings ?? 0) > maxWarnings)
if (failed) {
  console.error(`benchmark failed: ${failed.error}`)
  process.exit(1)
}
if (over.length > 0) {
  console.error(
    `benchmark warnings ${over.map((item) => `${item.id}=${item.warnings}`).join(', ')} > ${maxWarnings}`,
  )
  process.exit(1)
}
