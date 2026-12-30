import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createHarness, loadEngine, slideXmlOf } from './harness.mjs'
import {
  GOOD_PLAN,
  GOOD_PAGES,
  REQUIRED_POINTS,
  REQUIREMENT_INPUT,
  POINT_MAPPING,
  TITLE_SQUEEZE_PAGE,
  TYPO_RAW_PAGE,
  TYPO_NORMALIZED_PAGE,
  TYPO_GAP_RAW,
  TYPO_GAP_NORMALIZED,
  CARD_INSUFFICIENT_PLAN,
  CARD_INSUFFICIENT_PAGES,
  CHART_DUPLICATE_TITLE_PLAN,
  CHART_DUPLICATE_TITLE_PAGES,
  CHART_TITLE_OK_PAGE,
} from './fixtures/p0-real-case.mjs'

const sharedDir = fileURLToPath(new URL('../src/shared', import.meta.url))
const [bundle] = (
  await build({
    stdin: {
      contents: [
        "export { validateDeckPlan, checkPlanPages } from './deck-plan'",
        "export { typographyPageFindings, normalizeTypography } from './typography'",
        "export { predictTextFit } from './text-fit'",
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

function collectStrings(value, out = []) {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out)
  else if (value && typeof value === 'object')
    for (const item of Object.values(value)) collectStrings(item, out)
  return out
}

test('质量回归基准：脱敏需求输入 → DeckPlan → 四重点章节/内容页完整映射', () => {
  assert.equal(GOOD_PLAN.title, REQUIREMENT_INPUT.title)
  assert.equal(GOOD_PLAN.goal, REQUIREMENT_INPUT.goal)
  assert.equal(GOOD_PLAN.coreHook, REQUIREMENT_INPUT.coreHook)
  assert.deepEqual(REQUIREMENT_INPUT.requiredPoints, REQUIRED_POINTS)
  assert.deepEqual(GOOD_PLAN.agenda.map((a) => a.title), REQUIRED_POINTS)
  assert.equal(GOOD_PLAN.pages.length, REQUIREMENT_INPUT.length)
  assert.equal(GOOD_PAGES.length, REQUIREMENT_INPUT.length)
  assert.deepEqual(POINT_MAPPING.map((m) => m.point), REQUIRED_POINTS)

  const planById = new Map(GOOD_PLAN.pages.map((page) => [page.id, page]))
  const actualByPlanId = new Map(GOOD_PAGES.map((page) => [page.planPageId, page]))
  assert.equal(actualByPlanId.size, GOOD_PLAN.pages.length)
  assert.deepEqual(
    GOOD_PAGES.map((page) => page.planPageId),
    GOOD_PLAN.pages.map((page) => page.id),
  )

  for (const mapping of POINT_MAPPING) {
    assert.equal(mapping.contentPageIds.length, mapping.expectedLayouts.length)
    const agenda = GOOD_PLAN.agenda.find((item) => item.id === mapping.agendaId)
    assert.ok(agenda)
    assert.equal(agenda.title, mapping.point)

    const sectionPlan = planById.get(mapping.sectionPageId)
    assert.ok(sectionPlan, `${mapping.point} 缺章节计划页`)
    assert.equal(sectionPlan.pageRole, 'section')
    assert.equal(sectionPlan.title, mapping.point)
    assert.equal(sectionPlan.agendaId, mapping.agendaId)
    const sectionActual = actualByPlanId.get(mapping.sectionPageId)
    assert.ok(sectionActual, `${mapping.point} 缺章节实际页`)
    assert.equal(sectionActual.title, mapping.point)
    assert.equal(sectionActual.layout, sectionPlan.layout)

    for (const [index, pageId] of mapping.contentPageIds.entries()) {
      const planPage = planById.get(pageId)
      assert.ok(planPage, `${mapping.point} 缺内容计划页 ${pageId}`)
      assert.ok(['content', 'data'].includes(planPage.pageRole))
      assert.equal(planPage.agendaId, mapping.agendaId)
      assert.equal(planPage.layout, mapping.expectedLayouts[index])
      assert.ok(planPage.keyMessage && planPage.evidence?.length && planPage.takeaway)
      const actual = actualByPlanId.get(pageId)
      assert.ok(actual, `${mapping.point} 缺内容实际页 ${pageId}`)
      assert.equal(actual.title, planPage.title)
      assert.equal(actual.layout, planPage.layout)
      assert.equal(actual.agendaId, mapping.agendaId)
      const visible = collectStrings(actual).join('\n')
      assert.ok(visible.includes(planPage.keyMessage), `${pageId} 未落实 keyMessage`)
      for (const evidence of planPage.evidence)
        assert.ok(visible.includes(evidence), `${pageId} 未落实证据「${evidence}」`)
      assert.ok(visible.includes(planPage.takeaway), `${pageId} 未落实 takeaway`)
    }
  }

  const checked = lib.checkPlanPages(GOOD_PLAN, GOOD_PAGES)
  assert.deepEqual(checked.errors, [])
  assert.deepEqual(checked.warnings, [])
  assert.equal(checked.stats.agendaCoverage, 100)
  assert.equal(checked.stats.isolation, 0)
})

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()
const { unzipSync, strFromU8 } = await import('fflate')

test('质量回归基准：标题挤行（孤字）可复现并被容量预测 + audit 阻断/提示', async () => {
  const fit = lib.predictTextFit([TITLE_SQUEEZE_PAGE])
  assert.equal(fit.length, 1)
  assert.equal(fit[0].severity, 'warning')
  assert.ok(fit[0].currentLines > fit[0].capacityLines)
  assert.match(fit[0].suggestion, /缩短|拆分|调整字号|更换/)

  const harness = createHarness(contribution, seed)
  try {
    await harness.run('create', {
      ref: 'file:///title-squeeze.pptx',
      pages: JSON.stringify([TITLE_SQUEEZE_PAGE]),
      style: 'corporate-light',
    })
    const fitOut = String(
      await harness.run('check', {
        ref: 'file:///title-squeeze.pptx',
        pages: JSON.stringify([TITLE_SQUEEZE_PAGE]),
        style: 'corporate-light',
        fit: true,
      }),
    )
    assert.match(fitOut, /文本容量预测：1 处预计超出文本框/)
    const audit = String(
      await harness.run('check', { ref: 'file:///title-squeeze.pptx', audit: true }),
    )
    assert.match(audit, /blocking title_orphan: 标题孤字\/孤立单位/)
  } finally {
    harness.stop()
  }
})

test('质量回归基准：数字粘连样例 check blocking / create 自动规范化', async () => {
  const rawFindings = lib.typographyPageFindings(TYPO_RAW_PAGE)
  assert.ok(rawFindings.some((f) => f.path === 'title' && f.message.includes('2025年度经营 → 2025 年度经营')))
  assert.ok(rawFindings.some((f) => f.path === 'items[0].value' && f.message.includes('550.4万元 → 550.4 万元')))
  assert.ok(rawFindings.some((f) => f.path === 'items[0].note' && f.message.includes('11615人 → 11,615 人')))
  assert.deepEqual(lib.typographyPageFindings(TYPO_NORMALIZED_PAGE), [])

  assert.equal(lib.normalizeTypography(TYPO_GAP_RAW.title), TYPO_GAP_NORMALIZED.title)
  assert.equal(lib.normalizeTypography(TYPO_GAP_RAW.note), TYPO_GAP_NORMALIZED.note)
  assert.equal(lib.normalizeTypography(TYPO_GAP_NORMALIZED.title), TYPO_GAP_NORMALIZED.title)
  assert.equal(lib.normalizeTypography(TYPO_GAP_NORMALIZED.note), TYPO_GAP_NORMALIZED.note)

  const harness = createHarness(contribution, seed)
  harness.files.set('file:///typo-check.pptx', seed)
  try {
    const raw = String(
      await harness.run('check', {
        ref: 'file:///typo-check.pptx',
        pages: JSON.stringify([TYPO_RAW_PAGE]),
        style: 'corporate-light',
      }),
    )
    assert.match(raw, /p0 blocking: title: 文本排版未规范化/)
    assert.match(raw, /p0 blocking: items\[0\]\.value: 文本排版未规范化/)
    await harness.run('create', {
      ref: 'file:///typo-fixed.pptx',
      pages: JSON.stringify([TYPO_RAW_PAGE]),
      style: 'corporate-light',
    })
    const xml = slideXmlOf(harness.files.get('file:///typo-fixed.pptx'), 1)
    assert.match(xml, /2025 年度经营/)
    assert.match(xml, /550\.4 万元/)
    assert.match(xml, /11,615 人/)
  } finally {
    harness.stop()
  }
})

test('质量回归基准：图表标题重复被 DeckPlan/quality 阻断；正确 chartTitle 只写一次', async () => {
  const dupPlan = lib.validateDeckPlan(CHART_DUPLICATE_TITLE_PLAN)
  assert.ok(
    dupPlan.errors.some(
      (e) => e.path.endsWith('.chartTitle') && e.message.includes('不能与页面标题重复'),
    ),
    JSON.stringify(dupPlan.errors),
  )
  const dupPages = lib.checkPlanPages(CHART_DUPLICATE_TITLE_PLAN, CHART_DUPLICATE_TITLE_PAGES)
  assert.ok(
    dupPages.errors.some(
      (e) => e.path.endsWith('.chartTitle') && e.message.includes('不能与页面标题重复'),
    ),
    JSON.stringify(dupPages.errors),
  )

  const harness = createHarness(contribution, seed)
  harness.files.set('file:///chart-title-check.pptx', seed)
  try {
    const quality = String(
      await harness.run('check', {
        ref: 'file:///chart-title-check.pptx',
        plan: JSON.stringify(CHART_DUPLICATE_TITLE_PLAN),
        pages: JSON.stringify(CHART_DUPLICATE_TITLE_PAGES),
        style: 'corporate-light',
        quality: true,
      }),
    )
    assert.match(quality, /整份 PPT 质量门禁：未通过 · 阻断 [1-9]/)
    await assert.rejects(
      harness.run('create', {
        ref: 'file:///chart-title-dup.pptx',
        plan: JSON.stringify(CHART_DUPLICATE_TITLE_PLAN),
        pages: JSON.stringify(CHART_DUPLICATE_TITLE_PAGES),
        style: 'corporate-light',
      }),
    )
    await harness.run('create', {
      ref: 'file:///chart-title-ok.pptx',
      pages: JSON.stringify([CHART_TITLE_OK_PAGE]),
      style: 'corporate-light',
    })
    const files = unzipSync(harness.files.get('file:///chart-title-ok.pptx'))
    const name = Object.keys(files).find((f) => /^ppt\/charts\/chart\d+\.xml$/.test(f))
    const chartXml = strFromU8(files[name])
    assert.ok(chartXml.includes('月度营业额走势'))
    assert.ok(!chartXml.includes(CHART_TITLE_OK_PAGE.title))
  } finally {
    harness.stop()
  }
})

test('质量回归基准：卡片内容不足被 DeckPlan/quality 阻断（不静默通过）', async () => {
  const validation = lib.validateDeckPlan(CARD_INSUFFICIENT_PLAN)
  const messages = validation.errors.map((e) => `${e.path}: ${e.message}`).join('\n')
  assert.match(messages, /plan\.pages\[3\]\.keyMessage/)
  assert.match(messages, /plan\.pages\[3\]\.evidence/)
  assert.match(messages, /plan\.pages\[3\]\.takeaway/)

  const checked = lib.checkPlanPages(CARD_INSUFFICIENT_PLAN, CARD_INSUFFICIENT_PAGES)
  assert.ok(checked.errors.length > 0)
  const harness = createHarness(contribution, seed)
  harness.files.set('file:///card-insufficient-check.pptx', seed)
  try {
    const quality = String(
      await harness.run('check', {
        ref: 'file:///card-insufficient-check.pptx',
        plan: JSON.stringify(CARD_INSUFFICIENT_PLAN),
        pages: JSON.stringify(CARD_INSUFFICIENT_PAGES),
        style: 'corporate-light',
        quality: true,
      }),
    )
    assert.match(quality, /整份 PPT 质量门禁：未通过 · 阻断 [1-9]/)
    await assert.rejects(
      harness.run('create', {
        ref: 'file:///card-insufficient.pptx',
        plan: JSON.stringify(CARD_INSUFFICIENT_PLAN),
        pages: JSON.stringify(CARD_INSUFFICIENT_PAGES),
        style: 'corporate-light',
      }),
    )
  } finally {
    harness.stop()
  }
})
