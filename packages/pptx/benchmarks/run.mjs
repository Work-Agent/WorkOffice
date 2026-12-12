// 轻量 benchmark：多长度 × 中英文 × 有/无素材的 deck 生成稳定性。
// 记录 create/check 时间、页数契约、字节数、check warning、素材 missing，
// 并写 benchmarks/.report/summary.json 供版本间对比。
//
// 不做人工评分，也不替代视觉回归；它只回答“多长度生成是否稳定”。

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createHarness, loadEngine, slidePathsOf, slideXmlOf } from '../tests/harness.mjs'

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()

/** 8×6（4:3）纯色 PNG：素材维度只需要图片位已填、比例不触发裁切告警 */
const ASSET_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAFoAAABGCAIAAADD3hS1AAAAeUlEQVR4nO3QMQ0AIADAMMShCI0I40MC42gyAUvHXFu3kR98FQ4cOHDgwIEDBw4cfThw4MCBAwcOHDhw9OHAgQMHDhw4cODA0YcDBw4cOHDgwIEDRx8OHDhw4MCBAwcOHH04cODAgQMHDhw4cPThwIEDBw4cOHC86gD9TVh12Gr+EgAAAABJRU5ErkJggg=='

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

const CONTENT_EN = [
  {
    layout: 'three_column_cards',
    type: 'content',
    title: 'Three key shifts',
    items: [
      { value: '+31%', title: 'Fuel', note: '2024 vs 2022' },
      { value: '+18%', title: 'Labor', note: '2024 vs 2022' },
      { value: '-22%', title: 'Spot rate', note: '2024 vs 2022' },
    ],
  },
  {
    layout: 'two_column_comparison',
    type: 'content',
    title: 'Before and after',
    items: [
      { title: 'Before', value: '3 days', note: 'Manual roll-up' },
      { title: 'After', value: '4 hours', note: 'Automated, traceable' },
    ],
  },
  {
    layout: 'timeline_horizontal',
    type: 'content',
    title: 'Rollout cadence',
    items: [
      { value: '01', title: 'Kickoff', note: 'Scope and goals' },
      { value: '02', title: 'Pilot', note: 'One region first' },
      { value: '03', title: 'Scale', note: 'Copy to all regions' },
    ],
  },
  {
    layout: 'quote',
    type: 'content',
    title: 'The real cost is not on the invoice; it is in the window you miss.',
    subtitle: 'Regional lead, 2024',
  },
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
    layout: 'chart_with_insight',
    type: 'data',
    title: 'Cost mix shift',
    nativeChart: true,
    items: [
      { value: '+31%', title: 'Fuel' },
      { value: '+18%', title: 'Labor' },
      { value: '-22%', title: 'Spot rate' },
    ],
    body: ['Fuel and labor drive the cost base'],
  },
  {
    layout: 'data_table',
    type: 'data',
    title: 'Regions',
    nativeTable: true,
    body: ['Region', 'Volume', 'Margin'],
    items: [
      { title: 'East', value: '+12%', note: 'Volume growth' },
      { title: 'South', value: '-8%', note: 'Margin pressure' },
      { title: 'North', value: '+3%', note: 'Flat' },
    ],
  },
  {
    layout: 'hero_big_number',
    type: 'content',
    title: 'One number',
    items: [{ value: '40%', title: 'Margin decline', note: '2024 vs 2022' }],
    body: ['Volume up, profit down'],
  },
  {
    layout: 'before_after',
    type: 'content',
    title: 'Process comparison',
    items: [
      { title: 'Before', value: '3 days', note: 'Manual roll-up' },
      { title: 'After', value: '4 hours', note: 'Automated' },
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

const COPY = {
  zh: {
    coverTitle: '把增长重新变成利润',
    coverSubtitle: '区域经营复盘',
    kicker: 'INTERNAL REVIEW',
    reportTitle: '区域物流复盘',
    reportSubtitle: '2024 年度经营分析',
    agenda: '今天讲什么',
    section: (n) => `第 ${n} 部分`,
    sectionSubtitle: '现状、证据与下一步',
    closingCta: '下一步',
    closingCtaSubtitle: '从两个区域开始试点',
    closingStart: '开始试点',
    closingThanks: '谢谢',
    closingQa: 'Q&A',
    imageTitle: '现场与网络',
    imageBody: '仓网与干线的覆盖决定时效上限；先补齐两个枢纽节点。',
    imageCaption: '图：区域仓网示意（benchmark 占位）',
  },
  en: {
    coverTitle: 'Turning growth back into profit',
    coverSubtitle: 'Regional business review',
    kicker: 'INTERNAL REVIEW',
    reportTitle: 'Regional logistics review',
    reportSubtitle: 'FY2024 operating analysis',
    agenda: 'Agenda',
    section: (n) => `Part ${n}`,
    sectionSubtitle: 'Status, evidence, next steps',
    closingCta: 'Next steps',
    closingCtaSubtitle: 'Start with two pilot regions',
    closingStart: 'Start pilot',
    closingThanks: 'Thank you',
    closingQa: 'Q&A',
    imageTitle: 'Sites and network',
    imageBody: 'Hub and lane coverage caps the service level; start with two nodes.',
    imageCaption: 'Figure: regional network layout (benchmark placeholder)',
  },
}

function cover(kind, copy) {
  return kind === 'pitch'
    ? { layout: 'cover_dark_minimal', type: 'cover', title: copy.coverTitle, subtitle: copy.coverSubtitle }
    : {
        layout: 'cover_typography_hero',
        type: 'cover',
        title: copy.reportTitle,
        subtitle: copy.reportSubtitle,
        kicker: copy.kicker,
      }
}

function closing(kind, copy) {
  return kind === 'pitch'
    ? {
        layout: 'closing_cta',
        type: 'closing',
        title: copy.closingCta,
        subtitle: copy.closingCtaSubtitle,
        items: [{ value: copy.closingStart }],
      }
    : { layout: 'closing_thank_you', type: 'closing', title: copy.closingThanks, subtitle: copy.closingQa }
}

function buildPages(length, kind, lang, withAssets, density) {
  const copy = COPY[lang]
  const content = lang === 'en' ? CONTENT_EN : CONTENT_ZH
  // 素材页占一页：内容页少生成一页，总页数仍等于契约长度
  const target = withAssets ? length - 1 : length
  const pages = [cover(kind, copy)]
  if (target >= 10)
    pages.push({
      layout: 'agenda',
      type: 'content',
      title: copy.agenda,
      items: content.slice(0, 3).map((page, index) => ({ title: page.title, note: `0${index + 1}` })),
    })
  let section = 0
  let cursor = 0
  while (pages.length < target - 1) {
    if ((pages.length - 1) % 6 === 0 && pages.length > 2) {
      section += 1
      pages.push({
        layout: 'section_divider',
        type: 'cover',
        title: copy.section(section),
        subtitle: copy.sectionSubtitle,
        items: [{ value: String(section).padStart(2, '0') }],
      })
      continue
    }
    pages.push(content[cursor % content.length])
    cursor += 1
  }
  if (withAssets && target >= 6 && pages.length > 3) {
    pages.splice(Math.floor(pages.length / 2), 0, {
      layout: 'left_text_right_image',
      type: 'content',
      title: copy.imageTitle,
      body: [copy.imageBody],
      image: ASSET_PNG,
      imageCaption: copy.imageCaption,
    })
  }
  pages.push(closing(kind, copy))
  return density ? pages.map((page) => ({ ...page, density })) : pages
}

const CASES = [
  { id: 'pitch-5-zh', length: 5, kind: 'pitch', style: 'bold-red', lang: 'zh' },
  { id: 'pitch-8-zh', length: 8, kind: 'pitch', style: 'bold-red', lang: 'zh' },
  { id: 'pitch-8-en', length: 8, kind: 'pitch', style: 'bold-red', lang: 'en' },
  { id: 'report-12-zh', length: 12, kind: 'report', style: 'consulting-navy', lang: 'zh' },
  { id: 'report-12-zh-airy', length: 12, kind: 'report', style: 'consulting-navy', lang: 'zh', density: 'airy' },
  { id: 'report-12-zh-dense', length: 12, kind: 'report', style: 'consulting-navy', lang: 'zh', density: 'dense' },
  { id: 'report-12-en', length: 12, kind: 'report', style: 'consulting-navy', lang: 'en' },
  { id: 'report-12-zh-assets', length: 12, kind: 'report', style: 'consulting-navy', lang: 'zh', withAssets: true },
  { id: 'training-24-zh', length: 24, kind: 'training', style: 'fresh-teal', lang: 'zh' },
  { id: 'training-24-en', length: 24, kind: 'training', style: 'fresh-teal', lang: 'en' },
  { id: 'deck-36-zh', length: 36, kind: 'report', style: 'consulting-navy', lang: 'zh' },
  { id: 'deck-36-en-assets', length: 36, kind: 'report', style: 'consulting-navy', lang: 'en', withAssets: true },
]

const results = []
/** 取正文页元素宽度之和：density 对比用，不是质量分。 */
function contentWidthOf(bytes, index = 2) {
  if (slidePathsOf(bytes).length < index) return null
  const widths = [...slideXmlOf(bytes, index).matchAll(/<a:ext cx="(\d+)"/g)].map((match) =>
    Number(match[1]),
  )
  return widths.length > 0 ? widths.reduce((sum, width) => sum + width, 0) : null
}

for (const item of CASES) {
  const harness = createHarness(contribution, seed)
  const ref = `file:///bench/${item.id}.pptx`
  const pages = buildPages(item.length, item.kind, item.lang, Boolean(item.withAssets), item.density)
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
    const pageCount = slidePathsOf(bytes).length
    const issueLines = String(checked)
      .split('\n')
      .filter((line) => line.includes('warning:') || line.includes('blocking:'))
    const blocking = issueLines.filter((line) => line.includes('blocking:')).length
    const fontFallbacks = issueLines.filter((line) => line.includes('字体不在安全清单')).length
    const rhythmFindings = issueLines.filter((line) =>
      /版式 .* 连续出现|纯项目符号页|信息密度偏高|没有视觉焦点/.test(line),
    ).length
    results.push({
      id: item.id,
      lang: item.lang,
      assets: Boolean(item.withAssets),
      density: item.density ?? 'normal',
      length: item.length,
      pages: pageCount,
      contractOk: pageCount === item.length,
      bytes: bytes.byteLength,
      contentWidth: contentWidthOf(bytes),
      createMs,
      checkMs,
      notes: created.notes?.length ?? 0,
      warnings: issueLines.length,
      blocking,
      fontFallbacks,
      rhythmFindings,
      warningLines: issueLines.slice(0, 4),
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

console.table(results.map(({ warningLines, ...rest }) => rest))

const reportDir = new URL('./.report/', import.meta.url)
await mkdir(reportDir, { recursive: true })
const summary = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  cases: results,
  densityComparison: ['airy', 'dense'].map((density) => {
    const base = results.find((item) => item.id === 'report-12-zh')
    const row = results.find((item) => item.id === `report-12-zh-${density}`)
    return {
      density,
      baseBytes: base?.bytes ?? null,
      bytes: row?.bytes ?? null,
      deltaBytes: row?.bytes != null && base?.bytes != null ? row.bytes - base.bytes : null,
      baseContentWidth: base?.contentWidth ?? null,
      contentWidth: row?.contentWidth ?? null,
      warnings: row?.warnings ?? null,
    }
  }),
  totals: {
    decks: results.length,
    failed: results.filter((item) => item.error).length,
    contractBreaches: results.filter((item) => item.contractOk === false).length,
    warnings: results.reduce((n, item) => n + (item.warnings ?? 0), 0),
    blocking: results.reduce((n, item) => n + (item.blocking ?? 0), 0),
    fontFallbacks: results.reduce((n, item) => n + (item.fontFallbacks ?? 0), 0),
    rhythmFindings: results.reduce((n, item) => n + (item.rhythmFindings ?? 0), 0),
    createMs: results.reduce((n, item) => n + (item.createMs ?? 0), 0),
    checkMs: results.reduce((n, item) => n + (item.checkMs ?? 0), 0),
  },
}
await writeFile(new URL('summary.json', reportDir), JSON.stringify(summary, null, 2) + '\n')
console.log(`report: ${new URL('summary.json', reportDir).pathname}`)

const maxWarnings = Number(process.env.BENCH_MAX_WARNINGS ?? 0)
const failed = results.find((item) => item.error)
const breach = results.find((item) => item.contractOk === false)
// 素材用例带一张合成图：图注对比度/非调色板色是 fixture 自带的 2 条告警
const budgetOf = (item) => (item.assets ? 2 : maxWarnings)
const over = results.filter((item) => (item.warnings ?? 0) > budgetOf(item))
if (failed) {
  console.error(`benchmark failed: ${failed.id}: ${failed.error}`)
  process.exit(1)
}
if (breach) {
  console.error(`page contract breached: ${breach.id} produced ${breach.pages} of ${breach.length}`)
  process.exit(1)
}
if (over.length > 0) {
  console.error(
    `benchmark warnings ${over.map((item) => `${item.id}=${item.warnings}/${budgetOf(item)}`).join(', ')} over budget`,
  )
  process.exit(1)
}
