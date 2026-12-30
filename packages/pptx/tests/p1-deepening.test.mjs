import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createHarness, loadEngine, vendorOps } from './harness.mjs'
import { GOOD_PLAN, GOOD_PAGES } from './fixtures/p0-real-case.mjs'

const sharedDir = fileURLToPath(new URL('../src/shared', import.meta.url))
const [bundle] = (
  await build({
    stdin: {
      contents:
        "export { validateDeckPlan, checkPlanPages } from './deck-plan'\nexport { predictTextFit } from './text-fit'",
      resolveDir: sharedDir,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  })
).outputFiles
const lib = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.text, 'utf8').toString('base64')
)

test('P1-A 文本容量预测：输出预计行数/可容纳行数/超出量与建议，不修改元素', () => {
  const pages = [
    {
      elements: [
        {
          type: 'text',
          x: 0,
          y: 0,
          w: 80,
          h: 90,
          paragraphs: [{ runs: [{ text: '这是一段明显超过小文本框容量的很长文案', sizePt: 24 }] }],
        },
      ],
    },
  ]
  const findings = lib.predictTextFit(pages)
  assert.equal(findings.length, 1)
  assert.equal(findings[0].severity, 'warning')
  assert.ok(findings[0].currentLines > findings[0].capacityLines)
  assert.ok(findings[0].overflowPx > 0)
  assert.ok(findings[0].overflowRatio > 0)
  assert.match(findings[0].suggestion, /缩短|拆分|调整字号|更换/)
  // 输入元素不被改写
  assert.equal(pages[0].elements[0].paragraphs[0].runs[0].text, '这是一段明显超过小文本框容量的很长文案')
  assert.equal(pages[0].elements[0].paragraphs[0].runs[0].sizePt, 24)
})

test('P1-B 章节一致性：section 页标题必须与议程标题一致；chartTitle 不能重复页面标题', () => {
  const mismatch = JSON.parse(JSON.stringify(GOOD_PLAN))
  mismatch.pages.find((p) => p.id === 's01').title = '错误的章节标题'
  const r1 = lib.validateDeckPlan(mismatch)
  assert.ok(
    r1.errors.some(
      (e) => e.message.includes('annual') && e.message.includes('章节页标题与议程标题不一致'),
    ),
    JSON.stringify(r1.errors),
  )

  const dupTitle = JSON.parse(JSON.stringify(GOOD_PLAN))
  const chart = dupTitle.pages.find((p) => p.id === 'c02')
  chart.chartTitle = chart.title
  const r2 = lib.validateDeckPlan(dupTitle)
  assert.ok(
    r2.errors.some((e) => e.path === 'plan.pages[4].chartTitle' && e.message.includes('不能与页面标题重复')),
  )
})

test('P1-B 图表规范 warning：系列/单位口径/时间范围缺失给 warning（不误报完整图表）', () => {
  const plan = JSON.parse(JSON.stringify(GOOD_PLAN))
  const actual = JSON.parse(JSON.stringify(GOOD_PAGES))
  const planChart = plan.pages.find((p) => p.id === 'c02')
  const actualChart = actual.find((p) => p.planPageId === 'c02')
  const base = lib.checkPlanPages(plan, actual)
  assert.deepEqual(base.errors, [])
  assert.equal(base.warnings.filter((w) => w.path === 'pages[4]').length, 0)

  actualChart.title = '成本结构'
  actualChart.kicker = '成本结构变化'
  actualChart.items = [{ title: '', value: 'abc' }]
  actualChart.body = ['只有说明']
  actualChart.footnote = ''
  planChart.title = '成本结构'
  planChart.keyMessage = '成本结构变化'
  planChart.evidence = ['abc']
  planChart.takeaway = '关注成本'
  planChart.brief = '成本结构说明'
  const bad = lib.checkPlanPages(plan, actual)
  const msgs = bad.warnings.filter((w) => w.path === 'pages[4]').map((w) => w.message).join('\n')
  assert.match(msgs, /图表页系列\/类别名称或数值不完整/)
  assert.match(msgs, /图表缺少单位\/数据口径说明/)
  assert.match(msgs, /图表缺少时间范围说明/)
})

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()

test('P1-A/B 集成：check fit 输出容量预测；原生图表默认不重复页面标题，显式 chartTitle 才写内部标题', async () => {
  const harness = createHarness(contribution, seed)
  harness.files.set('file:///fit-check.pptx', seed)
  try {
    const narrowPage = {
      background: '#FFFFFF',
      elements: [
        {
          type: 'text',
          x: 0,
          y: 0,
          w: 80,
          h: 90,
          paragraphs: [{ runs: [{ text: '这是一段明显超过小文本框容量的很长文案', sizePt: 24 }] }],
        },
      ],
    }
    const fitOut = String(
      await harness.run('check', {
        ref: 'file:///fit-check.pptx',
        pages: JSON.stringify([narrowPage]),
        fit: true,
      }),
    )
    assert.match(fitOut, /文本容量预测：1 处预计超出文本框/)
    assert.match(fitOut, /预计 \d+ 行 \/ 可容纳约 \d+ 行，超出约 \d+px/)
    assert.match(fitOut, /建议：/)

    const chartPage = (extra = {}) => ({
      layout: 'chart_with_insight',
      type: 'data',
      title: '成本结构变化',
      nativeChart: true,
      items: [
        { value: '+31%', title: '燃油' },
        { value: '+18%', title: '人力' },
      ],
      body: ['燃油和人力是主要成本来源'],
      ...extra,
    })
    await harness.run('create', {
      ref: 'file:///chart-no-title.pptx',
      pages: JSON.stringify([chartPage()]),
      style: 'corporate-light',
    })
    await harness.run('create', {
      ref: 'file:///chart-with-title.pptx',
      pages: JSON.stringify([chartPage({ chartTitle: '成本项目占比' })]),
      style: 'corporate-light',
    })
    const { unzipSync, strFromU8 } = await import('fflate')
    const chartXml = async (ref) => {
      const files = unzipSync(harness.files.get(ref))
      const name = Object.keys(files).find((f) => /^ppt\/charts\/chart\d+\.xml$/.test(f))
      return name ? strFromU8(files[name]) : ''
    }
    const noTitle = await chartXml('file:///chart-no-title.pptx')
    assert.ok(noTitle.length > 0)
    assert.ok(!noTitle.includes('成本结构变化'), '默认原生图表不应重复页面标题')
    const withTitle = await chartXml('file:///chart-with-title.pptx')
    assert.ok(withTitle.includes('成本项目占比'), '显式 chartTitle 应写入图表内部标题')
    // 页面检查仍通过（nativeChart 页面无标题不报错）
    const checkOut = String(
      await harness.run('check', {
        ref: 'file:///fit-check.pptx',
        pages: JSON.stringify([chartPage()]),
        style: 'corporate-light',
      }),
    )
    assert.match(checkOut, /p0 ok/)
  } finally {
    harness.stop()
  }
})
