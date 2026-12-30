import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createHarness, loadEngine, slideXmlOf, vendorOps } from './harness.mjs'
import {
  GOOD_PLAN,
  GOOD_PAGES,
  MISSING_CHAPTER_PLAN,
  MISSING_CHAPTER_PAGES,
  OVER_BUDGET_PLAN,
  REQUIRED_POINTS,
  TYPO_RAW_PAGE,
  TYPO_NORMALIZED_PAGE,
} from './fixtures/p0-real-case.mjs'

const sharedDir = fileURLToPath(new URL('../src/shared', import.meta.url))
const [bundle] = (
  await build({
    stdin: {
      contents: [
        "export { validateDeckPlan, checkPlanPages, formatDeckPlanReport } from './deck-plan'",
        "export { typographyPageFindings, normalizeTypography } from './typography'",
        "export { typographySourceFindings, typographyLayoutFindings } from './typography-layout'",
      ].join('\n'),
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

test('P0 真实案例：四用户重点 → 议程 → 章节入口/实质内容页追踪关系（P0-B 第三组验收）', () => {
  assert.deepEqual(GOOD_PLAN.agenda.map((a) => a.title), REQUIRED_POINTS)
  const v = lib.validateDeckPlan(GOOD_PLAN)
  assert.deepEqual(v.errors, [])
  assert.deepEqual(v.warnings, [])
  assert.equal(v.stats.agendaCoverage, 100)
  assert.equal(v.stats.isolation, 0)
  for (const point of REQUIRED_POINTS) {
    const agenda = GOOD_PLAN.agenda.find((a) => a.title === point)
    assert.ok(agenda, `缺少重点 ${point}`)
    const pages = GOOD_PLAN.pages.filter((p) => p.agendaId === agenda.id)
    assert.ok(pages.some((p) => p.pageRole === 'section'), `${point} 缺章节入口`)
    assert.ok(pages.some((p) => p.pageRole === 'content' || p.pageRole === 'data'), `${point} 缺实质内容页`)
    // 实际 pages 同样能追踪到该重点
    for (const planPage of pages) {
      const actual = GOOD_PAGES.find((p) => p.planPageId === planPage.id)
      assert.ok(actual, `${point} 页面 ${planPage.id} 未落地`)
      assert.equal(actual.planPageId, planPage.id)
    }
  }
  const checked = lib.checkPlanPages(GOOD_PLAN, GOOD_PAGES)
  assert.deepEqual(checked.errors, [])
})

test('P0 真实案例：预期失败样例必须被拦截（缺章节/超预算/数字单位粘连）', () => {
  const missing = lib.validateDeckPlan(MISSING_CHAPTER_PLAN)
  assert.ok(
    missing.errors.some(
      (e) => e.message.includes('member') && e.message.includes('缺少章节入口'),
    ),
    JSON.stringify(missing.errors),
  )
  assert.ok(lib.checkPlanPages(MISSING_CHAPTER_PLAN, MISSING_CHAPTER_PAGES).errors.length > 0)

  const over = lib.validateDeckPlan(OVER_BUDGET_PLAN)
  assert.ok(over.errors.some((e) => e.path.includes('pageBudget') && e.message.includes('超过最多预算')))

  const typo = lib.typographyPageFindings(TYPO_RAW_PAGE)
  assert.ok(typo.some((f) => f.path === 'title' && f.message.includes('2025年度经营 → 2025 年度经营')))
  assert.ok(typo.some((f) => f.path === 'items[0].value' && f.message.includes('550.4万元 → 550.4 万元')))
  assert.deepEqual(lib.typographyPageFindings(TYPO_NORMALIZED_PAGE), [])
})

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()

test('P0 真实案例：DeckPlan → pages → quality → create → render/audit 全链路 14 页通过', async () => {
  const harness = createHarness(contribution, seed)
  harness.files.set('file:///realcase-check.pptx', seed)
  try {
    const planCheck = String(
      await harness.run('check', { ref: 'file:///realcase-check.pptx', plan: JSON.stringify(GOOD_PLAN) }),
    )
    assert.match(planCheck, /DeckPlan 检查通过.*议程覆盖 100%/)
    const planPagesCheck = String(
      await harness.run('check', {
        ref: 'file:///realcase-check.pptx',
        plan: JSON.stringify(GOOD_PLAN),
        pages: JSON.stringify(GOOD_PAGES),
        style: 'corporate-light',
        length: '14',
        quality: true,
      }),
    )
    assert.match(planPagesCheck, /DeckPlan 检查通过/)
    assert.match(planPagesCheck, /pages 检查：14 页/)
    assert.match(planPagesCheck, /整份 PPT 质量门禁：通过/)

    await harness.run('create', {
      ref: 'file:///realcase.pptx',
      plan: JSON.stringify(GOOD_PLAN),
      pages: JSON.stringify(GOOD_PAGES),
      style: 'corporate-light',
      length: '14',
    })
    const bytes = harness.files.get('file:///realcase.pptx')
    const { openPptx, buildRenderSlide, EMU_PER_PX_96 } = await vendorOps()
    const opened = await openPptx(bytes)
    assert.equal(opened.deck.slides.length, 14)
    const fitWidthPx = opened.deck.size.cx / EMU_PER_PX_96
    for (const [index, slide] of opened.deck.slides.entries()) {
      const rendered = buildRenderSlide(slide, opened.deck.size, { fitWidthPx, slideNo: index + 1 })
      assert.deepEqual(
        lib.typographyLayoutFindings(rendered, (id) => id).map((f) => `${f.code}: ${f.message}`),
        [],
        `slide ${index + 1} 文本几何`,
      )
      assert.deepEqual(
        lib.typographySourceFindings(slide.elements, (id) => id).map((f) => `${f.code}: ${f.message}`),
        [],
        `slide ${index + 1} 源文本格式`,
      )
    }
    const audit = String(await harness.run('check', { ref: 'file:///realcase.pptx', audit: true }))
    assert.match(audit, /几何审计：14\/14 页/)
    // 原有 agenda 版式的既有 overlap warning（已在 P3-B 覆盖矩阵显式登记）；不得出现 blocking/溢出/新碰撞
    assert.doesNotMatch(audit, /blocking|error|text_overflow|text_collision|title_orphan/)
    assert.equal((audit.match(/warning overlap/g) ?? []).length, 4)
    // 关键页数字单位已规范落盘
    const xml4 = slideXmlOf(bytes, 4)
    assert.match(xml4, /550\.4 万元/)
    assert.match(xml4, /9\.2 万单/)
    assert.match(xml4, /11,615 人/)
  } finally {
    harness.stop()
  }
})

test('P0 真实案例：数字单位粘连原始输入 check blocking，create 自动规范化', async () => {
  const harness = createHarness(contribution, seed)
  harness.files.set('file:///realcase-typo-check.pptx', seed)
  try {
    const raw = String(
      await harness.run('check', {
        ref: 'file:///realcase-typo-check.pptx',
        pages: JSON.stringify([TYPO_RAW_PAGE]),
        style: 'corporate-light',
      }),
    )
    assert.match(raw, /p0 blocking: title: 文本排版未规范化/)
    assert.match(raw, /p0 blocking: items\[0\]\.value: 文本排版未规范化/)
    await harness.run('create', {
      ref: 'file:///realcase-typo.pptx',
      pages: JSON.stringify([TYPO_RAW_PAGE]),
      style: 'corporate-light',
    })
    const xml = slideXmlOf(harness.files.get('file:///realcase-typo.pptx'), 1)
    assert.match(xml, /2025 年度经营/)
    assert.match(xml, /550\.4 万元/)
    assert.match(xml, /11,615 人/)
  } finally {
    harness.stop()
  }
})
