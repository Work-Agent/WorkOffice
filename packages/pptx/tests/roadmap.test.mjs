import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createHarness, loadEngine, slideXmlOf, vendorOps } from './harness.mjs'
import { ROADMAP_SAMPLE_PAGE, COVERAGE_PRESETS } from './fixtures/layout-sample-pages.mjs'

// ─── 纯函数打包（与页面/引擎同源） ────────────────────────────────────

const sharedDir = fileURLToPath(new URL('../src/shared', import.meta.url))
const [bundle] = (
  await build({
    stdin: {
      contents: [
        "export { expandDeck } from './design'",
        "export { LAYOUT_NAMES } from './layouts'",
        "export { validateLayoutParams, parameterizedLayoutsGuide, ROADMAP_MIN_PHASES, ROADMAP_MAX_PHASES, ROADMAP_MAX_ITEMS, ROADMAP_MIN_NAME_PT, ROADMAP_MIN_ITEM_PT, ROADMAP_MIN_PERIOD_PT } from './layout-params'",
        "export { parseOutlineCompat } from './outline'",
        "export { stylesBlock } from './style-guide'",
        "export { PRESET_GUIDES } from './preset-guides'",
        "export { findPreset, presetColors } from './styles'",
        "export { resolveFonts } from './fonts'",
        "export { normalizeHex } from './style-spec'",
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
const {
  expandDeck,
  LAYOUT_NAMES,
  validateLayoutParams,
  parameterizedLayoutsGuide,
  ROADMAP_MIN_PHASES,
  ROADMAP_MAX_PHASES,
  ROADMAP_MAX_ITEMS,
  ROADMAP_MIN_NAME_PT,
  ROADMAP_MIN_ITEM_PT,
  ROADMAP_MIN_PERIOD_PT,
  parseOutlineCompat,
  stylesBlock,
  PRESET_GUIDES,
  findPreset,
  presetColors,
  resolveFonts,
  normalizeHex,
} = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.text, 'utf8').toString('base64')
)

const stress5 = {
  layout: 'roadmap',
  type: 'content',
  title: '实施路线图（5 阶段边界 / 长文案）',
  footnote: '来源：项目管理办公室 2026',
  params: {
    phases: [
      {
        name: '启动与调研',
        period: '2026 Q1',
        items: [
          '完成需求调研与干系人访谈 User interviews',
          '梳理现状流程与关键指标体系',
          '确定范围边界与验收标准',
          '组建跨部门项目小组',
        ],
      },
      {
        name: '架构与设计',
        period: '2026 Q2',
        items: [
          '输出目标架构与集成方案',
          '确认数据口径与权限模型',
          '完成交互原型评审 Prototype review',
          '锁定供应商与预算',
        ],
      },
      {
        name: '开发与试点',
        period: '2026 Q3',
        items: [
          '核心功能迭代开发与联调',
          '试点区域上线并收集反馈',
          'A/B 验证与指标复盘',
          '修复问题并更新实施手册',
        ],
      },
      {
        name: '推广与培训',
        period: '2026 Q4',
        items: [
          '全量上线与数据迁移',
          '分层培训体系落地',
          '建立运营支持与答疑机制',
          '推广期周报与风险跟踪',
        ],
      },
      {
        name: '运营与优化',
        period: '2027 Q1',
        items: [
          '指标看板与例行复盘',
          '沉淀最佳实践与模板',
          '评估二期需求与预算',
          '完成项目结项报告',
        ],
      },
    ],
  },
}
const boundary = {
  layout: 'roadmap',
  type: 'content',
  title: '最小路线图',
  params: {
    phases: [
      { name: '启动', items: ['立项'] },
      { name: '上线', items: ['发布'] },
    ],
  },
}
const tooManyPhases = {
  layout: 'roadmap',
  params: {
    phases: Array.from({ length: 6 }, (_, i) => ({
      name: `阶段${i + 1}`,
      items: ['交付物'],
    })),
  },
}
const tooManyItems = {
  layout: 'roadmap',
  params: {
    phases: [
      { name: '阶段一', items: ['A', 'B'] },
      { name: '阶段二', items: ['1', '2', '3', '4', '5'] },
    ],
  },
}

// ─── Schema 校验 ──────────────────────────────────────────────────────

test('P3-C2 schema：正常/边界通过，缺省 period 汇总 notes，2–5 阶段与 1–4 项边界成立', () => {
  const normal = validateLayoutParams({ layout: 'roadmap', params: ROADMAP_SAMPLE_PAGE.params })
  assert.deepEqual(normal.errors, [])
  assert.deepEqual(normal.warnings, [])
  assert.deepEqual(normal.notes, [])

  const deck = expandDeck([ROADMAP_SAMPLE_PAGE], 'corporate-light')
  assert.deepEqual(deck.validation.errors, [])
  assert.deepEqual(deck.validation.warnings, [])
  assert.deepEqual(deck.layoutErrors, [])

  const min = validateLayoutParams({ layout: 'roadmap', params: boundary.params })
  assert.deepEqual(min.errors, [])
  assert.equal(min.notes.length, 1)
  assert.match(min.notes[0], /省略 2 个阶段 period/)

  const minDeck = expandDeck([boundary], 'corporate-light')
  assert.deepEqual(minDeck.layoutErrors, [])
  assert.ok(minDeck.notes.some((note) => note.startsWith('p0: roadmap 省略 2 个阶段 period')))

  // 最大 5 阶段 × 每阶段 4 项合法
  assert.deepEqual(validateLayoutParams({ layout: 'roadmap', params: stress5.params }).errors, [])
  assert.equal(ROADMAP_MIN_PHASES, 2)
  assert.equal(ROADMAP_MAX_PHASES, 5)
  assert.equal(ROADMAP_MAX_ITEMS, 4)
})

test('P3-C2 schema：缺失/数量/空项/类型错误带字段路径，超限不静默截断', () => {
  assert.equal(validateLayoutParams({ layout: 'roadmap' }).errors[0].path, 'params')
  assert.match(validateLayoutParams({ layout: 'roadmap' }).errors[0].message, /需要 params/)
  assert.equal(validateLayoutParams({ layout: 'roadmap', params: null }).errors[0].path, 'params')
  assert.equal(
    validateLayoutParams({ layout: 'roadmap', params: {} }).errors[0].path,
    'params.phases',
  )
  assert.equal(
    validateLayoutParams({ layout: 'roadmap', params: { phases: 'x' } }).errors[0].path,
    'params.phases',
  )

  const tooFew = validateLayoutParams({
    layout: 'roadmap',
    params: { phases: [{ name: '只有一个阶段', items: ['A'] }] },
  })
  assert.ok(
    tooFew.errors.some(
      (issue) => issue.path === 'params.phases' && issue.message.includes('至少需要 2 个阶段'),
    ),
  )

  const tooMany = validateLayoutParams({ layout: 'roadmap', params: tooManyPhases.params })
  assert.ok(
    tooMany.errors.some(
      (issue) =>
        issue.path === 'params.phases' &&
        issue.message.includes(`阶段数 6 超出上限（最多 ${ROADMAP_MAX_PHASES} 个阶段）`) &&
        issue.message.includes('拆页'),
    ),
    JSON.stringify(tooMany.errors),
  )
  // 超限不截断：页面不展开，layoutErrors 交给 create/check 报错
  const tooManyDeck = expandDeck([tooManyPhases], 'corporate-light')
  assert.ok(tooManyDeck.layoutErrors.some((issue) => issue.page === 0 && issue.path === 'params.phases'))
  assert.deepEqual(tooManyDeck.pages[0].elements, [])

  const manyItems = validateLayoutParams({ layout: 'roadmap', params: tooManyItems.params })
  assert.ok(
    manyItems.errors.some(
      (issue) =>
        issue.path === 'params.phases[1].items' &&
        issue.message.includes(`阶段条目数 5 超出上限（每阶段 ≤${ROADMAP_MAX_ITEMS} 项）`) &&
        issue.message.includes('拆页'),
    ),
    JSON.stringify(manyItems.errors),
  )

  const bad = validateLayoutParams({
    layout: 'roadmap',
    params: {
      phases: [
        '不是对象',
        { name: '  ', period: 7, items: [] },
        { name: '阶段三', period: null, items: ['ok', '', 42] },
        { items: 'oops' },
      ],
    },
  })
  const paths = bad.errors.map((issue) => issue.path)
  for (const expected of [
    'params.phases[0]',
    'params.phases[1].name',
    'params.phases[1].period',
    'params.phases[1].items',
    'params.phases[2].period',
    'params.phases[2].items[1]',
    'params.phases[2].items[2]',
    'params.phases[3].name',
    'params.phases[3].items',
  ])
    assert.ok(paths.includes(expected), `缺少错误路径 ${expected}: ${JSON.stringify(bad.errors)}`)
  assert.equal(
    bad.errors.find((issue) => issue.path === 'params.phases[2].items[1]').message,
    '不能为空',
  )
})

test('P3-C2 schema：未知字段 warning 并忽略；固定版式传 params only warning', () => {
  const unknown = validateLayoutParams({
    layout: 'roadmap',
    params: {
      owner: 'PMO',
      phases: [
        { name: '启动', items: ['A'], highlight: true },
        { name: '上线', items: ['B'] },
      ],
    },
  })
  assert.deepEqual(unknown.errors, [])
  assert.deepEqual(
    unknown.warnings.map((issue) => issue.path).sort(),
    ['params.owner', 'params.phases[0].highlight'],
  )

  const validUnknown = validateLayoutParams({
    layout: 'roadmap',
    params: {
      extra: 1,
      phases: [
        { name: '启动', items: ['A'], owner: 'x' },
        { name: '上线', items: ['B'] },
      ],
    },
  })
  assert.deepEqual(validUnknown.errors, [])
  assert.deepEqual(
    validUnknown.warnings.map((issue) => issue.path).sort(),
    ['params.extra', 'params.phases[0].owner'],
  )
  const deck = expandDeck(
    [{ ...ROADMAP_SAMPLE_PAGE, params: { ...ROADMAP_SAMPLE_PAGE.params, extra: true } }],
    'corporate-light',
  )
  assert.deepEqual(deck.layoutErrors, [])
  assert.ok(deck.notes.some((note) => note.includes('warning params.extra')))

  const fixed = {
    layout: 'timeline_horizontal',
    type: 'content',
    title: '固定时间线',
    items: [
      { value: 'Q1', title: 'A', note: 'a' },
      { value: 'Q2', title: 'B', note: 'b' },
      { value: 'Q3', title: 'C', note: 'c' },
    ],
  }
  const plain = expandDeck([fixed], 'corporate-light')
  const withParams = expandDeck(
    [{ ...fixed, params: { phases: [] } }],
    'corporate-light',
  )
  assert.deepEqual(withParams.layoutErrors, [])
  assert.deepEqual(withParams.pages[0].elements, plain.pages[0].elements)
  assert.ok(withParams.notes.some((note) => note.includes('不是参数化版式，params 已忽略')))
})

// ─── Builder：L1 token / 内容完整 / 确定性 ─────────────────────────────

function collectColors(elements) {
  const colors = []
  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (!value || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      if ((key === 'fill' || key === 'color') && typeof child === 'string') colors.push(child)
      else if (key === 'stroke' && child && typeof child === 'object' && typeof child.color === 'string')
        colors.push(child.color)
      else visit(child)
    }
  }
  visit(elements)
  return colors
}

function collectFonts(elements) {
  const fonts = []
  for (const element of elements) {
    if (element.type !== 'text') continue
    for (const paragraph of element.paragraphs ?? [])
      for (const run of paragraph.runs ?? []) if (run.font) fonts.push(run.font)
  }
  return fonts
}

function textOf(elements) {
  return elements
    .filter((element) => element.type === 'text')
    .flatMap((element) =>
      (element.paragraphs ?? []).flatMap((paragraph) =>
        (paragraph.runs ?? []).map((run) => run.text),
      ),
    )
}

test('P3-C2 builder L1：roadmap 在浅/深/强调预设下 token 合规且阶段/条目完整', () => {
  assert.ok(LAYOUT_NAMES.includes('roadmap'))
  for (const presetId of COVERAGE_PRESETS) {
    const preset = findPreset(presetId)
    const palette = new Set(presetColors(preset).map((hex) => normalizeHex(hex)))
    const fonts = resolveFonts(preset)
    const allowedFonts = new Set([
      fonts.title.written,
      fonts.title.writtenCjk,
      fonts.body.written,
      fonts.body.writtenCjk,
    ])
    const deck = expandDeck([ROADMAP_SAMPLE_PAGE], presetId)
    assert.deepEqual(deck.validation.errors, [])
    assert.deepEqual(deck.layoutErrors, [])
    const page = deck.pages[0]
    assert.equal(normalizeHex(page.background), normalizeHex(preset.palette.bgContent))
    for (const color of collectColors(page.elements))
      assert.ok(palette.has(normalizeHex(color)), `${presetId}: 颜色 ${color} 不在调色板`)
    for (const font of collectFonts(page.elements))
      assert.ok(allowedFonts.has(font), `${presetId}: 字体 ${font} 不在解析结果`)
    for (const element of page.elements) {
      assert.ok(['shape', 'text'].includes(element.type))
      assert.ok(element.x >= 0 && element.x + element.w <= 1280)
      assert.ok(element.y >= 0 && element.y + element.h <= 720)
    }
    const texts = textOf(page.elements)
    for (const phase of ROADMAP_SAMPLE_PAGE.params.phases) {
      assert.ok(texts.includes(phase.name), `${presetId}: 缺阶段名 ${phase.name}`)
      assert.ok(texts.includes(phase.period), `${presetId}: 缺 period ${phase.period}`)
      for (const item of phase.items)
        assert.ok(texts.includes(item), `${presetId}: 缺条目 ${item}`)
    }
    const cards = page.elements.filter(
      (element) =>
        element.type === 'shape' &&
        normalizeHex(element.fill) === normalizeHex(preset.palette.card),
    )
    assert.equal(cards.length, ROADMAP_SAMPLE_PAGE.params.phases.length)
    assert.deepEqual(
      expandDeck([ROADMAP_SAMPLE_PAGE], presetId).pages[0].elements,
      page.elements,
    )
  }
})

// ─── 引擎端到端：L2/L3 审计 + create/check/outline ─────────────────────

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()

test('P3-C2 L2/L3：5 阶段×4 项长文案 / 2 阶段最小边界在代表预设下 0 几何发现与溢出', async () => {
  const pages = [stress5, boundary, ROADMAP_SAMPLE_PAGE]
  const { openPptx, buildRenderSlide, EMU_PER_PX_96, auditSlideFindings } = await vendorOps()
  for (const presetId of COVERAGE_PRESETS) {
    const harness = createHarness(contribution, seed)
    const ref = 'file:///roadmap-stress.pptx'
    try {
      await harness.run('create', { ref, pages: JSON.stringify(pages), style: presetId })
      const bytes = harness.files.get(ref)
      const opened = await openPptx(bytes)
      assert.equal(opened.deck.slides.length, pages.length)
      const fitWidthPx = opened.deck.size.cx / EMU_PER_PX_96
      for (const [index, slide] of opened.deck.slides.entries()) {
        const findings = auditSlideFindings(
          buildRenderSlide(slide, opened.deck.size, { fitWidthPx, slideNo: index + 1 }),
          (id) => id,
        )
        assert.deepEqual(
          findings.map((finding) => `${finding.code}/${finding.level}: ${finding.message}`),
          [],
          `${presetId} / ${pages[index].title}`,
        )
      }
      // 5×4 长文案完整落盘，不截断
      const xml = slideXmlOf(bytes, 1)
      for (const phase of stress5.params.phases) {
        assert.ok(xml.includes(phase.name), `${presetId}: 缺阶段 ${phase.name}`)
        assert.ok(xml.includes(phase.period), `${presetId}: 缺 period ${phase.period}`)
        for (const item of phase.items) assert.ok(xml.includes(item), `${presetId}: 缺条目 ${item}`)
      }
    } finally {
      harness.stop()
    }
  }
})

test('P3-C2 create/check/outline：合法通过；超限/空项带路径报错；outline 规划与完整参数同源', async () => {
  const harness = createHarness(contribution, seed)
  try {
    const created = await harness.run('create', {
      ref: 'file:///roadmap.pptx',
      pages: JSON.stringify([boundary]),
      style: 'corporate-light',
    })
    assert.match(String(created.notes?.join('\n') ?? ''), /roadmap 省略 2 个阶段 period/)
    const xml = slideXmlOf(harness.files.get('file:///roadmap.pptx'), 1)
    assert.match(xml, /最小路线图/)
    assert.match(xml, /启动/)
    assert.match(xml, /上线/)
    assert.match(xml, /立项/)
    assert.match(xml, /发布/)

    const okCheck = String(
      await harness.run('check', {
        ref: 'file:///roadmap.pptx',
        pages: JSON.stringify([ROADMAP_SAMPLE_PAGE, boundary]),
        style: 'corporate-light',
      }),
    )
    assert.match(okCheck, /pages 检查/)
    assert.match(okCheck, /p0 ok/)
    assert.match(okCheck, /p1 ok/)
    assert.match(okCheck, /roadmap 省略 2 个阶段 period/)

    const badPhases = String(
      await harness.run('check', {
        ref: 'file:///roadmap.pptx',
        pages: JSON.stringify([tooManyPhases]),
        style: 'corporate-light',
      }),
    )
    assert.match(badPhases, /p0 error: params\.phases: .*阶段数 6 超出上限/)
    assert.ok(!/p0 ok/.test(badPhases))

    const badItems = String(
      await harness.run('check', {
        ref: 'file:///roadmap.pptx',
        pages: JSON.stringify([tooManyItems]),
        style: 'corporate-light',
      }),
    )
    assert.match(
      badItems,
      /p0 error: params\.phases\[1\]\.items: .*阶段条目数 5 超出上限/,
    )
    const emptyItem = {
      layout: 'roadmap',
      params: {
        phases: [
          { name: '启动', items: ['A', '  '] },
          { name: '上线', items: ['B'] },
        ],
      },
    }
    const emptyItemOut = String(
      await harness.run('check', {
        ref: 'file:///roadmap.pptx',
        pages: JSON.stringify([emptyItem]),
        style: 'corporate-light',
      }),
    )
    assert.match(emptyItemOut, /p0 error: params\.phases\[0\]\.items\[1\]: 不能为空/)

    await assert.rejects(
      harness.run('create', {
        ref: 'file:///bad-roadmap.pptx',
        pages: JSON.stringify([tooManyItems]),
        style: 'corporate-light',
      }),
      /版式参数校验失败.*params\.phases\[1\]\.items.*阶段条目数 5 超出上限/,
    )
    await assert.rejects(
      harness.run('create', {
        ref: 'file:///bad-roadmap2.pptx',
        pages: JSON.stringify([emptyItem]),
        style: 'corporate-light',
      }),
      /版式参数校验失败.*params\.phases\[0\]\.items\[1\]: 不能为空/,
    )

    const outlineBase = {
      topic: '实施路线图',
      core_hook: '五个阶段按季度推进，每阶段交付四类可验收成果',
      pages: [
        {
          title: '实施路线图',
          type: 'cover',
          layout: 'cover_typography_hero',
          brief: '封面标题与副标题，说明路线图的年度范围与目标受众。',
          image_queries: [],
        },
        {
          title: '实施路线图',
          type: 'content',
          layout: 'roadmap',
          brief: '按五个季度阶段展示启动、架构、试点、推广、运营各阶段交付物。',
          image_queries: [],
        },
        {
          title: '谢谢',
          type: 'closing',
          layout: 'closing_thank_you',
          brief: '结尾致谢与问答环节提示，保持简洁并留出提问时间。',
          image_queries: [],
        },
      ],
    }
    const outlinePlan = String(
      await harness.run('check', { ref: 'file:///roadmap.pptx', outline: JSON.stringify(outlineBase) }),
    )
    assert.doesNotMatch(outlinePlan, /^error /m)
    assert.match(outlinePlan, /outline 检查/)

    const outlineValid = {
      ...outlineBase,
      pages: outlineBase.pages.map((page, index) =>
        index === 1 ? { ...page, params: ROADMAP_SAMPLE_PAGE.params } : page,
      ),
    }
    const outlineValidOut = String(
      await harness.run('check', {
        ref: 'file:///roadmap.pptx',
        outline: JSON.stringify(outlineValid),
      }),
    )
    assert.doesNotMatch(outlineValidOut, /^error /m)

    const outlineInvalid = {
      ...outlineBase,
      pages: outlineBase.pages.map((page, index) =>
        index === 1 ? { ...page, params: tooManyItems.params } : page,
      ),
    }
    const outlineInvalidOut = String(
      await harness.run('check', {
        ref: 'file:///roadmap.pptx',
        outline: JSON.stringify(outlineInvalid),
      }),
    )
    assert.match(
      outlineInvalidOut,
      /error p1: params\.phases\[1\]\.items: .*阶段条目数 5 超出上限/,
    )
  } finally {
    harness.stop()
  }
})

// ─── Agent 选择机制 ───────────────────────────────────────────────────

test('P3-C2 Agent 选择：stylesBlock / PresetGuide / SKILL 说明 roadmap 与 timeline_horizontal 边界', async () => {
  const guide = parameterizedLayoutsGuide()
  assert.match(guide, /roadmap/)
  assert.match(guide, /params\.phases/)
  assert.match(guide, /2–5/)
  assert.match(guide, /timeline_horizontal/)

  const block = stylesBlock('corporate-light')
  assert.match(block, /roadmap（项目路线图）/)
  for (const id of ['corporate-light', 'consulting-navy', 'tech-dark']) {
    const presetGuide = PRESET_GUIDES.find((item) => item.id === id)
    assert.ok(presetGuide?.layoutPreferences.includes('roadmap'), `${id} 推荐版式缺 roadmap`)
  }

  const skill = await readFile(new URL('../skills/pptx/SKILL.md', import.meta.url), 'utf8')
  assert.match(skill, /roadmap/)
  assert.match(skill, /params\.phases/)
  assert.match(skill, /timeline_horizontal/)
  assert.match(skill, /27 种/)
})


// ─── 评审核查：交付物数量守恒、字号下限/长文案拒绝、outline 非别名语义 ──

function bulletItemTexts(elements) {
  return elements
    .filter((element) => element.type === 'text')
    .flatMap((element) => element.paragraphs ?? [])
    .filter((paragraph) => paragraph.bullet === true)
    .flatMap((paragraph) => (paragraph.runs ?? []).map((run) => run.text))
}

test('P3-C2 评审核查：输入交付物数量 == 输出交付物段落数量（不丢失），空/纯空白统一非法', () => {
  const cases = [stress5, boundary, ROADMAP_SAMPLE_PAGE]
  for (const page of cases) {
    const deck = expandDeck([page], 'corporate-light')
    assert.deepEqual(deck.layoutErrors, [])
    const expected = page.params.phases.flatMap((phase) => phase.items)
    const rendered = bulletItemTexts(deck.pages[0].elements)
    assert.equal(rendered.length, expected.length, `${page.title}: 输入与输出交付物数量不等`)
    for (const item of expected)
      assert.equal(rendered.filter((text) => text === item).length, 1, `交付物未唯一输出：${item}`)
    // 逐段文本元素数 = 输入数量；同时确认每个 item 恰好对应一个输出段落
    for (const phase of page.params.phases) {
      const paragraphs = deck.pages[0].elements
        .filter((element) => element.type === 'text')
        .flatMap((element) => element.paragraphs ?? [])
        .filter((paragraph) => paragraph.bullet === true)
        .map((paragraph) => paragraph.runs?.[0]?.text)
      for (const item of phase.items)
        assert.equal(paragraphs.filter((text) => text === item).length, 1)
    }
  }

  // 空字符串 / 纯空白按非法内容统一处理（name / period / items）
  const blank = validateLayoutParams({
    layout: 'roadmap',
    params: {
      phases: [
        { name: '  ', period: '  ', items: ['  ', 'A'] },
        { name: '上线', items: ['   '] },
      ],
    },
  })
  const blankErrors = blank.errors.map((issue) => `${issue.path}:${issue.message}`)
  assert.ok(blankErrors.includes('params.phases[0].name:不能为空'))
  assert.ok(blankErrors.includes('params.phases[0].period:不能为空（可选字段请直接省略）'))
  assert.ok(blankErrors.includes('params.phases[0].items[0]:不能为空'))
  assert.ok(blankErrors.includes('params.phases[1].items[0]:不能为空'))
})

test('P3-C2 评审核查：字号有明确可读性下限；最小字号仍放不下时报错建议拆页', () => {
  assert.equal(ROADMAP_MIN_ITEM_PT, 12)
  assert.equal(ROADMAP_MIN_NAME_PT, 16)
  assert.equal(ROADMAP_MIN_PERIOD_PT, 12)

  const deck = expandDeck([ROADMAP_SAMPLE_PAGE], 'corporate-light')
  const runs = deck.pages[0].elements
    .filter((element) => element.type === 'text')
    .flatMap((element) => element.paragraphs ?? [])
    .flatMap((paragraph) => paragraph.runs ?? [])
  assert.ok(runs.length > 0)
  for (const run of runs) assert.ok(run.sizePt >= ROADMAP_MIN_ITEM_PT, `字号低于下限：${run.sizePt}`)
  for (const phase of ROADMAP_SAMPLE_PAGE.params.phases) {
    const nameRun = runs.find((run) => run.text === phase.name)
    const periodRun = runs.find((run) => run.text === phase.period)
    assert.ok(nameRun && nameRun.sizePt >= ROADMAP_MIN_NAME_PT)
    assert.ok(periodRun && periodRun.sizePt >= ROADMAP_MIN_PERIOD_PT)
  }

  const extremeItem = {
    layout: 'roadmap',
    params: {
      phases: [
        { name: '启动', items: ['正常条目', '这是一个非常长的交付物说明'.repeat(40)] },
        { name: '上线', items: ['正常条目'] },
      ],
    },
  }
  const itemCheck = validateLayoutParams({ layout: 'roadmap', params: extremeItem.params })
  assert.ok(
    itemCheck.errors.some(
      (issue) =>
        issue.path === 'params.phases[0].items[1]' &&
        issue.message.includes(`最小字号 ${ROADMAP_MIN_ITEM_PT}pt`) &&
        issue.message.includes('拆页'),
    ),
    JSON.stringify(itemCheck.errors),
  )
  const itemDeck = expandDeck([extremeItem], 'corporate-light')
  assert.ok(itemDeck.layoutErrors.some((issue) => issue.path === 'params.phases[0].items[1]'))
  assert.deepEqual(itemDeck.pages[0].elements, [])

  const extremeName = {
    layout: 'roadmap',
    params: {
      phases: [
        { name: '超长阶段名称'.repeat(40), items: ['A'] },
        { name: '上线', items: ['B'] },
      ],
    },
  }
  const nameCheck = validateLayoutParams({ layout: 'roadmap', params: extremeName.params })
  assert.ok(
    nameCheck.errors.some(
      (issue) =>
        issue.path === 'params.phases[0].name' &&
        issue.message.includes('最小字号') &&
        issue.message.includes('拆页'),
    ),
    JSON.stringify(nameCheck.errors),
  )
})

test('P3-C2 评审核查：outline 的 roadmap→timeline_horizontal 仅用于 upstream 校验并还原，不是版式别名', () => {
  const outline = parseOutlineCompat(
    JSON.stringify({
      topic: '路线图',
      core_hook: '五个阶段按季度推进，每阶段交付四类可验收成果',
      pages: [
        {
          title: '路线图',
          type: 'cover',
          layout: 'cover_typography_hero',
          brief: '封面标题与副标题，说明路线图的年度范围与目标受众。',
          image_queries: [],
        },
        {
          title: '实施路线图',
          type: 'content',
          layout: 'roadmap',
          brief: '按多个季度阶段展示启动、架构、试点、推广、运营各阶段交付物。',
          image_queries: [],
          params: ROADMAP_SAMPLE_PAGE.params,
        },
        {
          title: '谢谢',
          type: 'closing',
          layout: 'closing_thank_you',
          brief: '结尾致谢与问答环节提示，保持简洁并留出提问时间。',
          image_queries: [],
        },
      ],
    }),
  )
  assert.equal(outline.ok, true)
  assert.equal(outline.outline.pages[1].layout, 'roadmap')
  assert.ok(!outline.issues.some((issue) => issue.level === 'error'))

  // 页面渲染仍选择 roadmap Builder（3 个 h=460 的阶段卡片），而非 timeline_horizontal
  const page = expandDeck([ROADMAP_SAMPLE_PAGE], 'corporate-light').pages[0]
  const phaseCards = page.elements.filter(
    (element) => element.type === 'shape' && element.h === 460,
  )
  assert.equal(phaseCards.length, ROADMAP_SAMPLE_PAGE.params.phases.length)
})
