import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createHarness, loadEngine } from './harness.mjs'

const sharedDir = fileURLToPath(new URL('../src/shared', import.meta.url))
const [bundle] = (
  await build({
    stdin: {
      contents:
        "export { validateDeckPlan, checkPlanPages, formatDeckPlanReport } from './deck-plan'",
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

const AGENDA = [
  { id: 'annual', title: '年度经营成绩', pageBudget: { min: 2, target: 2, max: 3 } },
  { id: 'member', title: '会员增长与价值', pageBudget: { min: 2, target: 2, max: 3 } },
  { id: 'channel', title: '渠道与促销效率', pageBudget: { min: 2, target: 2, max: 3 } },
  { id: 'next', title: '2026 年增长规划', pageBudget: { min: 2, target: 2, max: 3 } },
]

function contentPage(id, agendaId, title, keyMessage, evidence, takeaway) {
  return {
    id,
    title,
    type: 'data',
    pageRole: 'data',
    agendaId,
    layout: 'three_column_cards',
    keyMessage,
    evidence,
    takeaway,
    brief: `${title} 的展开说明`,
    contentDensity: 'medium' || 'low',
  }
}
function sectionPage(id, agendaId, title) {
  return {
    id,
    title,
    type: 'content',
    pageRole: 'section',
    agendaId,
    layout: 'section_divider',
    brief: `${title} 章节说明`,
    contentDensity: 'low',
  }
}
const PLAN = {
  v: 1,
  title: '2025 年度经营复盘',
  goal: '说明全年经营结果并给出 2026 年增长规划',
  coreHook: '守住会员基本盘，提升渠道与促销效率',
  agenda: AGENDA,
  pages: [
    { id: 'p1', title: '封面', type: 'cover', pageRole: 'cover', layout: 'cover_typography_hero', brief: '封面', contentDensity: 'low' },
    ...AGENDA.flatMap((item, index) => {
      const n = index + 1
      return [
        sectionPage(`s${n}`, item.id, item.title),
        contentPage(
          `c${n}`,
          item.id,
          `${item.title}分析`,
          `第 ${n} 部分核心观点`,
          [`第 ${n} 部分证据数据`],
          `第 ${n} 部分结论`,
        ),
      ]
    }),
    { id: 'p10', title: '谢谢', type: 'closing', pageRole: 'closing', layout: 'closing_thank_you', brief: '结尾', contentDensity: 'low' },
  ],
}

function actualPage(planPage) {
  const base = {
    planPageId: planPage.id,
    title: planPage.title,
    type: planPage.type,
    layout: planPage.layout,
    ...(planPage.agendaId ? { agendaId: planPage.agendaId } : {}),
  }
  if (planPage.pageRole === 'content' || planPage.pageRole === 'data') {
    return {
      ...base,
      kicker: planPage.keyMessage,
      items: [
        {
          title: (planPage.evidence ?? [])[0] ?? '',
          note: planPage.takeaway ?? '',
        },
      ],
    }
  }
  if (planPage.pageRole === 'section') return { ...base, subtitle: planPage.brief }
  return base
}
const ACTUAL = PLAN.pages.map(actualPage)

test('P0-B1 DeckPlan：合法两级/四议程规划通过，统计覆盖率 100% / 孤立页 0%', () => {
  const v = lib.validateDeckPlan(PLAN)
  assert.deepEqual(v.errors, [])
  assert.deepEqual(v.warnings, [])
  assert.equal(v.stats.agendaCoverage, 100)
  assert.equal(v.stats.coveredAgendaCount, 4)
  assert.equal(v.stats.isolation, 0)
  assert.equal(v.stats.plannedPages, 10)
})

test('P0-B1 DeckPlan：议程覆盖/章节入口/孤立页/预算/内容完整性/章节顺序规则', () => {
  const clone = () => JSON.parse(JSON.stringify(PLAN))
  // 缺章节入口：去掉 annual 的 section 页，且内容页标题不是议程标题
  const noEntry = clone()
  noEntry.pages = noEntry.pages.filter((p) => p.id !== 's1')
  const r1 = lib.validateDeckPlan(noEntry)
  assert.ok(r1.errors.some((e) => e.path === 'plan.agenda' && e.message.includes('缺少章节入口')))

  // 缺实质页
  const noSub = clone()
  noSub.pages = noSub.pages.filter((p) => p.id !== 'c1')
  assert.ok(lib.validateDeckPlan(noSub).errors.some((e) => e.message.includes('缺少至少一张实质内容页')))

  // 孤立内容页
  const orphan = clone()
  orphan.pages.find((p) => p.id === 'c2').agendaId = undefined
  const rOrphan = lib.validateDeckPlan(orphan)
  assert.ok(rOrphan.errors.some((e) => e.path === 'plan.pages[4].agendaId' && e.message.includes('不能孤立')))

  // 预算：超 max error，低于 target warning，低于 min error
  const budget = clone()
  budget.agenda[0].pageBudget = { min: 3, target: 3, max: 3 }
  const rBudget = lib.validateDeckPlan(budget)
  assert.ok(rBudget.errors.some((e) => e.path.includes('pageBudget') && e.message.includes('少于最少预算')))
  const warnBudget = clone()
  warnBudget.agenda[0].pageBudget = { min: 1, target: 3, max: 4 }
  assert.ok(lib.validateDeckPlan(warnBudget).warnings.some((e) => e.message.includes('未达到目标预算')))
  const overBudget = clone()
  overBudget.agenda[0].pageBudget = { min: 1, target: 1, max: 1 }
  assert.ok(lib.validateDeckPlan(overBudget).errors.some((e) => e.message.includes('超过最多预算')))

  // 内容完整性：keyMessage 只是标题复述 / 缺 evidence / 缺 takeaway
  const incomplete = clone()
  const c1 = incomplete.pages.find((p) => p.id === 'c1')
  c1.keyMessage = c1.title
  delete c1.evidence
  delete c1.takeaway
  const rInc = lib.validateDeckPlan(incomplete)
  const msgs = rInc.errors.map((e) => `${e.path}:${e.message}`).join('\n')
  assert.match(msgs, /keyMessage:核心观点不能只是标题复述/)
  assert.match(msgs, /evidence:实质内容页必填/)
  assert.match(msgs, /takeaway:实质内容页必填/)

  // 章节顺序回跳
  const jump = clone()
  jump.pages = [
    jump.pages[0],
    jump.pages[1], jump.pages[2], // annual
    jump.pages[5], jump.pages[6], // channel (idx2) 先出现
    jump.pages[3], jump.pages[4], // member (idx1) 回跳
    ...jump.pages.slice(7),
  ]
  assert.ok(lib.validateDeckPlan(jump).errors.some((e) => e.message.includes('章节顺序回跳')))
})

test('P0-B2 plan+pages 对账：稳定 planPageId、顺序/标题/layout 一致、内容落实 keyMessage/evidence/takeaway', () => {
  const ok = lib.checkPlanPages(PLAN, ACTUAL)
  assert.deepEqual(ok.errors, [])
  assert.match(lib.formatDeckPlanReport(ok, ACTUAL.length).join('\n'), /DeckPlan 检查通过.*议程覆盖 100%.*孤立页 0%/)

  const missingId = JSON.parse(JSON.stringify(ACTUAL))
  delete missingId[2].planPageId
  assert.ok(lib.checkPlanPages(PLAN, missingId).errors.some((e) => e.message.includes('planPageId')))

  const wrongTitle = JSON.parse(JSON.stringify(ACTUAL))
  wrongTitle[2].title = '各大区营业额分析'
  assert.ok(lib.checkPlanPages(PLAN, wrongTitle).errors.some((e) => e.path === 'pages[2].title'))

  const wrongLayout = JSON.parse(JSON.stringify(ACTUAL))
  wrongLayout[2].layout = 'kpi_cards_row'
  assert.ok(lib.checkPlanPages(PLAN, wrongLayout).errors.some((e) => e.path === 'pages[2].layout'))

  // 只有标题没有 keyMessage/evidence/takeaway → 内容未落实 error
  const thin = JSON.parse(JSON.stringify(ACTUAL))
  thin[2] = { planPageId: 'c1', title: '年度经营成绩分析', type: 'data', layout: 'three_column_cards' }
  const thinResult = lib.checkPlanPages(PLAN, thin)
  assert.ok(
    thinResult.errors.some(
      (e) => e.path === 'pages[2]' && e.message.includes('内容未落实') && e.message.includes('核心观点'),
    ),
    JSON.stringify(thinResult.errors),
  )

  const noTitle = JSON.parse(JSON.stringify(ACTUAL))
  delete noTitle[2].title
  assert.ok(lib.checkPlanPages(PLAN, noTitle).errors.some((e) => e.path === 'pages[2].title'))
  const missingPlan = JSON.parse(JSON.stringify(ACTUAL))
  missingPlan[2].planPageId = 'unknown-page'
  assert.ok(lib.checkPlanPages(PLAN, missingPlan).errors.some((e) => e.message.includes('不存在 page id')))

  const short = JSON.parse(JSON.stringify(ACTUAL)).slice(0, -1)
  assert.ok(lib.checkPlanPages(PLAN, short).errors.some((e) => e.message.includes('实际页数 9 与 DeckPlan 计划页数 10 不一致')))
})

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()

test('P0-B2 check/create 集成：校验 plan、plan+pages 对账，非法拒绝', async () => {
  const harness = createHarness(contribution, seed)
  harness.files.set('file:///plan-check.pptx', seed)
  try {
    const planOnly = String(await harness.run('check', { ref: 'file:///plan-check.pptx', plan: JSON.stringify(PLAN) }))
    assert.match(planOnly, /DeckPlan 检查通过/)
    assert.match(planOnly, /议程覆盖 100%/)
    assert.match(planOnly, /孤立页 0%/)

    const planPages = String(
      await harness.run('check', {
        ref: 'file:///plan-check.pptx',
        plan: JSON.stringify(PLAN),
        pages: JSON.stringify(ACTUAL),
        style: 'corporate-light',
      }),
    )
    assert.match(planPages, /DeckPlan 检查通过/)
    assert.match(planPages, /pages 检查/)

    const planLength = String(
      await harness.run('check', {
        ref: 'file:///plan-check.pptx',
        plan: JSON.stringify(PLAN),
        length: '11',
      }),
    )
    assert.match(planLength, /页数 10 不符合长度契约（目标 11 页/)
    assert.doesNotMatch(planLength, /页数 1 不符合长度契约/)

    const qualityOk = String(
      await harness.run('check', {
        ref: 'file:///plan-check.pptx',
        plan: JSON.stringify(PLAN),
        pages: JSON.stringify(ACTUAL),
        style: 'corporate-light',
        quality: true,
      }),
    )
    assert.match(qualityOk, /整份 PPT 质量门禁：通过/)

    const badQualityPages = JSON.parse(JSON.stringify(ACTUAL))
    badQualityPages[2].title = '各大区营业额分析' // 与计划标题不一致
    const qualityBad = String(
      await harness.run('check', {
        ref: 'file:///plan-check.pptx',
        plan: JSON.stringify(PLAN),
        pages: JSON.stringify(badQualityPages),
        style: 'corporate-light',
        quality: true,
      }),
    )
    assert.match(qualityBad, /整份 PPT 质量门禁：未通过 · 阻断 \d+（DeckPlan 1/)

    const badPlan = JSON.parse(JSON.stringify(PLAN))
    badPlan.pages = badPlan.pages.filter((p) => p.id !== 's2')
    const badOut = String(await harness.run('check', { ref: 'file:///plan-check.pptx', plan: JSON.stringify(badPlan) }))
    assert.match(badOut, /error plan\.agenda: 议程「member」缺少章节入口/)

    await harness.run('create', {
      ref: 'file:///plan-ok.pptx',
      plan: JSON.stringify(PLAN),
      pages: JSON.stringify(ACTUAL),
      style: 'corporate-light',
    })
    assert.ok(harness.files.get('file:///plan-ok.pptx')?.byteLength > 0)

    await assert.rejects(
      harness.run('create', {
        ref: 'file:///plan-bad.pptx',
        plan: JSON.stringify(PLAN),
        pages: JSON.stringify(ACTUAL.slice(0, -1)),
        style: 'corporate-light',
      }),
      /DeckPlan 校验失败.*实际页数 9 与 DeckPlan 计划页数 10 不一致/,
    )
  } finally {
    harness.stop()
  }
})


test('P1-A 内容与版式适配：密度/证据数超容量 error；plan+pages 版式超容量 error 并给丢弃数', () => {
  const lowDensity = JSON.parse(JSON.stringify(PLAN))
  const c1 = lowDensity.pages.find((p) => p.id === 'c1')
  c1.layout = 'quote'
  c1.contentDensity = 'high'
  const r1 = lib.validateDeckPlan(lowDensity)
  assert.ok(
    r1.errors.some(
      (e) => e.path === 'plan.pages[2].layout' && e.message.includes('内容密度 high 与低密度版式「quote」不匹配'),
    ),
    JSON.stringify(r1.errors),
  )

  const tooManyEvidence = JSON.parse(JSON.stringify(PLAN))
  const c1b = tooManyEvidence.pages.find((p) => p.id === 'c1')
  c1b.evidence = ['e1', 'e2', 'e3', 'e4', 'e5']
  assert.ok(
    lib.validateDeckPlan(tooManyEvidence).errors.some(
      (e) => e.path === 'plan.pages[2].evidence' && e.message.includes('证据 5 项超出「three_column_cards」容量上限 4 项'),
    ),
  )

  const pages = JSON.parse(JSON.stringify(ACTUAL))
  const dataPage = pages.find((p) => p.planPageId === 'c1')
  dataPage.items = Array.from({ length: 5 }, (_, i) => ({ title: `第 ${i + 1} 项证据`, note: '说明' }))
  const fit = lib.checkPlanPages(PLAN, pages)
  assert.ok(
    fit.errors.some(
      (e) =>
        e.path === 'pages[2].items' &&
        e.message.includes('容量上限 4 项（当前 5）') &&
        e.message.includes('保留前 4 并丢弃 1'),
    ),
    JSON.stringify(fit.errors),
  )
})
