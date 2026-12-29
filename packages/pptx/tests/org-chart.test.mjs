import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createHarness, loadEngine, vendorOps } from './harness.mjs'
import { ORG_CHART_SAMPLE_PAGE, COVERAGE_PRESETS } from './fixtures/layout-sample-pages.mjs'

// ─── 纯函数打包（与页面/引擎同源） ────────────────────────────────────

const sharedDir = fileURLToPath(new URL('../src/shared', import.meta.url))
const [bundle] = (
  await build({
    stdin: {
      contents: [
        "export { expandDeck } from './design'",
        "export { LAYOUT_NAMES } from './layouts'",
        "export { validateLayoutParams, parameterizedLayoutsGuide, ORG_CHART_MAX_NODES, ORG_CHART_MAX_DEPTH } from './layout-params'",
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
  ORG_CHART_MAX_NODES,
  ORG_CHART_MAX_DEPTH,
  stylesBlock,
  PRESET_GUIDES,
  findPreset,
  presetColors,
  resolveFonts,
  normalizeHex,
} = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.text, 'utf8').toString('base64')
)

const node = (name, extra = {}) => ({ name, ...extra })
const leaf = (name, role = '经理') => ({ name, role })
const wide12 = {
  layout: 'org_chart',
  type: 'content',
  title: '组织架构（12 节点边界）',
  params: {
    items: [
      {
        name: '陈静',
        role: '总经理',
        children: Array.from({ length: 11 }, (_, i) => ({
          name: `负责人${i + 1}号`,
          role: `区域经理 ${String.fromCharCode(65 + i)}`,
          note: '负责区域业务',
        })),
      },
    ],
  },
}
const deep12 = {
  layout: 'org_chart',
  type: 'content',
  title: '组织架构（深度 3 / 长文案）',
  footnote: '来源：人力资源部 2026',
  params: {
    items: [
      {
        name: '陈静 Chen Jing',
        role: '区域运营总经理',
        note: '全面负责区域经营与组织建设',
        children: [
          {
            name: '李航 Li Hang',
            role: '销售高级总监',
            note: '负责华东与华南销售',
            children: [
              { name: '王敏 Wang Min', role: '华东区域销售经理', note: '大客户与渠道' },
              { name: '赵磊 Zhao Lei', role: '华南区域销售经理', note: '渠道与生态' },
            ],
          },
          {
            name: '周婷 Zhou Ting',
            role: '运营高级总监',
            note: '负责交付与客户成功',
            children: [
              { name: '孙博 Sun Bo', role: '交付经理', note: '项目实施与验收' },
              { name: '吴倩 Wu Qian', role: '客服经理', note: '客户成功与续约' },
            ],
          },
          {
            name: '顾明 Gu Ming',
            role: '财务总监',
            note: '预算与经营分析',
            children: [
              { name: '林悦 Lin Yue', role: '财务经理', note: '预算与核算' },
              { name: '何强 He Qiang', role: '分析经理', note: '经营分析' },
            ],
          },
          {
            name: '沈静 Shen Jing',
            role: '人力总监',
            note: '组织与人才发展',
            children: [{ name: '唐宁 Tang Ning', role: '招聘经理', note: '招聘与雇主品牌' }],
          },
        ],
      },
    ],
  },
}
const deepOver = {
  layout: 'org_chart',
  params: {
    items: [
      {
        name: 'L1',
        children: [
          {
            name: 'L2',
            children: [{ name: 'L3', children: [{ name: 'L4' }] }],
          },
        ],
      },
    ],
  },
}
const over12 = {
  layout: 'org_chart',
  params: {
    items: [
      {
        name: '根',
        children: Array.from({ length: 12 }, (_, i) => node(`节点${i + 1}`)),
      },
    ],
  },
}

// ─── Schema 校验（正常 / 边界 / 错误路径 / 未知字段 / 非参数化警告） ─────

test('P3-C1 schema：正常组织树通过，缺省可选字段汇总为一条 notes', () => {
  const check = validateLayoutParams({
    layout: 'org_chart',
    params: ORG_CHART_SAMPLE_PAGE.params,
  })
  assert.deepEqual(check.errors, [])
  assert.deepEqual(check.warnings, [])
  assert.equal(check.notes.length, 1)
  assert.match(check.notes[0], /省略 \d+ 个可选字段（role\/note）/)

  const deck = expandDeck([ORG_CHART_SAMPLE_PAGE], 'corporate-light')
  assert.deepEqual(deck.validation.errors, [])
  assert.deepEqual(deck.validation.warnings, [])
  assert.deepEqual(deck.layoutErrors, [])
  assert.ok(deck.notes.some((note) => note.startsWith('p0: org_chart 省略')))

  // 边界：最小 1 个根节点（仅 name）+ 空 children 数组
  const minimal = validateLayoutParams({ layout: 'org_chart', params: { items: [node('独任')] } })
  assert.deepEqual(minimal.errors, [])
  assert.equal(minimal.notes.length, 1)
  assert.match(minimal.notes[0], /省略 2 个可选字段/)
  assert.deepEqual(
    validateLayoutParams({
      layout: 'org_chart',
      params: { items: [{ name: 'A', children: [] }] },
    }).errors,
    [],
  )

  // 边界：总节点 12（1 根 + 11 子）与深度 3 均合法
  assert.deepEqual(validateLayoutParams({ layout: 'org_chart', params: wide12.params }).errors, [])
  assert.deepEqual(validateLayoutParams({ layout: 'org_chart', params: deep12.params }).errors, [])
  assert.deepEqual(validateLayoutParams({ layout: 'org_chart', params: deepOver.params }).errors, [
    {
      path: 'params.items[0].children[0].children[0].children[0]',
      message: `org_chart 层级深度 4 超出上限（≤${ORG_CHART_MAX_DEPTH} 层），建议拆页或改用 three_column_cards`,
    },
  ])
})

test('P3-C1 schema：缺失 / 根数量 / 超限 / 类型错误都带字段路径，不静默截断', () => {
  assert.equal(validateLayoutParams({ layout: 'org_chart' }).errors[0].path, 'params')
  assert.match(validateLayoutParams({ layout: 'org_chart' }).errors[0].message, /需要 params/)
  assert.equal(validateLayoutParams({ layout: 'org_chart', params: null }).errors[0].path, 'params')
  assert.equal(
    validateLayoutParams({ layout: 'org_chart', params: {} }).errors[0].path,
    'params.items',
  )
  assert.equal(
    validateLayoutParams({ layout: 'org_chart', params: { items: [] } }).errors[0].path,
    'params.items',
  )
  assert.match(
    validateLayoutParams({ layout: 'org_chart', params: { items: [] } }).errors[0].message,
    /至少需要 1 个根节点/,
  )

  const twoRoots = validateLayoutParams({
    layout: 'org_chart',
    params: { items: [node('A'), node('B')] },
  })
  assert.ok(
    twoRoots.errors.some(
      (issue) =>
        issue.path === 'params.items' &&
        issue.message.includes('只支持 1 个根节点（当前 2 个）') &&
        issue.message.includes('拆页'),
    ),
  )

  const over = validateLayoutParams({ layout: 'org_chart', params: over12.params })
  assert.ok(
    over.errors.some(
      (issue) =>
        issue.path === 'params.items' &&
        issue.message.includes(`节点总数 13 超出上限（≤${ORG_CHART_MAX_NODES} 节点）`) &&
        issue.message.includes('three_column_cards'),
    ),
    JSON.stringify(over.errors),
  )
  // 超限不会静默截断：page 不展开 elements，layoutErrors 交给 create/check 报错
  const overDeck = expandDeck([over12], 'corporate-light')
  assert.ok(overDeck.layoutErrors.some((issue) => issue.page === 0 && issue.path === 'params.items'))
  assert.deepEqual(overDeck.pages[0].elements, [])

  const badNames = validateLayoutParams({
    layout: 'org_chart',
    params: {
      items: [
        {
          name: '  ',
          role: 42,
          note: null,
          children: [
            { role: '缺名字' },
            { name: 7 },
            { name: '孙', children: 'oops' },
            '不是对象',
          ],
        },
      ],
    },
  })
  const paths = badNames.errors.map((issue) => issue.path)
  for (const expected of [
    'params.items[0].name',
    'params.items[0].role',
    'params.items[0].note',
    'params.items[0].children[0].name',
    'params.items[0].children[1].name',
    'params.items[0].children[2].children',
    'params.items[0].children[3]',
  ])
    assert.ok(paths.includes(expected), `缺少错误路径 ${expected}: ${JSON.stringify(badNames.errors)}`)
  assert.equal(validateLayoutParams({ layout: 'org_chart', params: { items: 'x' } }).errors[0].path, 'params.items')
})

test('P3-C1 schema：未知字段 warning 并忽略；固定版式传 params 只 warning（旧行为不变）', () => {
  const unknown = validateLayoutParams({
    layout: 'org_chart',
    params: {
      extra: true,
      items: [{ name: '陈静', owner: 'x', children: [{ name: '李航', level: 2 }] }],
    },
  })
  assert.deepEqual(unknown.errors, [])
  assert.deepEqual(
    unknown.warnings.map((issue) => issue.path).sort(),
    ['params.extra', 'params.items[0].children[0].level', 'params.items[0].owner'],
  )
  const unknownDeck = expandDeck(
    [{ ...ORG_CHART_SAMPLE_PAGE, params: { ...ORG_CHART_SAMPLE_PAGE.params, extra: true } }],
    'corporate-light',
  )
  assert.deepEqual(unknownDeck.layoutErrors, [])
  assert.ok(unknownDeck.notes.some((note) => note.includes('warning params.extra')))

  // 固定版式：params warning + 忽略，元素与不传 params 完全一致
  const base = {
    layout: 'three_column_cards',
    type: 'content',
    title: '固定版式',
    items: [
      { title: 'A', note: 'a' },
      { title: 'B', note: 'b' },
      { title: 'C', note: 'c' },
    ],
  }
  const plain = expandDeck([base], 'corporate-light')
  const withParams = expandDeck(
    [{ ...base, params: { items: [{ name: 'X' }] } }],
    'corporate-light',
  )
  assert.deepEqual(withParams.layoutErrors, [])
  assert.deepEqual(withParams.pages[0].elements, plain.pages[0].elements)
  assert.ok(withParams.notes.some((note) => note.includes('不是参数化版式，params 已忽略')))
  // 自动版式（未指定 layout）传 params 同样忽略 + warning
  const auto = expandDeck(
    [{ type: 'content', title: '自动版式', body: ['a'], params: { items: [] } }],
    'corporate-light',
  )
  assert.ok(auto.notes.some((note) => note.includes('warning params:') && note.includes('不是参数化版式，params 已忽略')))
})

// ─── Builder：L1 token 合规、层级语义完整、几何确定性 ───────────────────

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

test('P3-C1 builder L1：org_chart 在浅/深/强调预设下 token 合规且内容不丢失', () => {
  assert.ok(LAYOUT_NAMES.includes('org_chart'))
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
    const deck = expandDeck([ORG_CHART_SAMPLE_PAGE], presetId)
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
      assert.ok(element.x >= 0 && element.x + element.w <= 1280, `${presetId}: 越界 ${JSON.stringify(element)}`)
      assert.ok(element.y >= 0 && element.y + element.h <= 720, `${presetId}: 越界 ${JSON.stringify(element)}`)
    }

    const texts = textOf(page.elements)
    const walk = (item) => {
      assert.ok(texts.includes(item.name), `${presetId}: 缺节点名 ${item.name}`)
      if (item.role) assert.ok(texts.includes(item.role), `${presetId}: 缺角色 ${item.role}`)
      if (item.note) assert.ok(texts.includes(item.note), `${presetId}: 缺备注 ${item.note}`)
      for (const child of item.children ?? []) walk(child)
    }
    walk(ORG_CHART_SAMPLE_PAGE.params.items[0])

    // 根节点卡片：accentSoft 底 + accent 描边；连接线：细矩形（border token）
    const rootCard = page.elements.find(
      (element) =>
        element.type === 'shape' &&
        normalizeHex(element.fill) === normalizeHex(preset.palette.accentSoft),
    )
    assert.ok(rootCard, `${presetId}: 缺根节点卡片`)
    assert.equal(normalizeHex(rootCard.stroke?.color), normalizeHex(preset.palette.accent))
    const connectors = page.elements.filter(
      (element) =>
        element.type === 'shape' &&
        normalizeHex(element.fill) === normalizeHex(preset.palette.border) &&
        (element.w <= 2 || element.h <= 2),
    )
    assert.ok(connectors.length >= 8, `${presetId}: 连接线数量不足 ${connectors.length}`)
    // 确定性
    assert.deepEqual(
      expandDeck([ORG_CHART_SAMPLE_PAGE], presetId).pages[0].elements,
      page.elements,
    )
  }
})

// ─── 引擎端到端：L2/L3 审计 + create/check/outline 共用校验 ──────────────

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()

test('P3-C1 L2/L3：12 节点边界 / 深度 3 长文案 / 最小单节点在代表预设下无几何发现与溢出', async () => {
  const pages = [wide12, deep12, ORG_CHART_SAMPLE_PAGE, { layout: 'org_chart', type: 'content', title: '最小', params: { items: [node('独任', { role: '负责人' })] } }]
  const { openPptx, buildRenderSlide, EMU_PER_PX_96, auditSlideFindings } = await vendorOps()
  for (const presetId of COVERAGE_PRESETS) {
    const harness = createHarness(contribution, seed)
    const ref = 'file:///org-stress.pptx'
    try {
      await harness.run('create', { ref, pages: JSON.stringify(pages), style: presetId })
      const opened = await openPptx(harness.files.get(ref))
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
      // 长文案完整落盘，不截断
      const xml = String(
        await harness.run('read', { ref, what: 'slide', slide: 1 }),
      )
      assert.match(xml, /王敏 Wang Min/)
      assert.match(xml, /华南区域销售经理/)
      assert.match(xml, /渠道与生态/)
      assert.ok(!xml.includes('…'))
    } finally {
      harness.stop()
    }
  }
})

test('P3-C1 create/check/outline：合法通过；非法报错带字段路径；固定版式 params warning', async () => {
  const harness = createHarness(contribution, seed)
  try {
    // create 成功：全部节点内容写入；notes 汇总可选字段省略
    const created = await harness.run('create', {
      ref: 'file:///org.pptx',
      pages: JSON.stringify([ORG_CHART_SAMPLE_PAGE]),
      style: 'corporate-light',
    })
    assert.match(String(created.notes?.join('\n') ?? ''), /org_chart 省略/)
    const read = String(
      await harness.run('read', { ref: 'file:///org.pptx', what: 'slide', slide: 0 }),
    )
    for (const text of ['陈静', '李航', '王敏', '赵磊', '顾明', '林悦', '组织架构 Org chart'])
      assert.match(read, new RegExp(text))

    // check pages 合法
    const okCheck = String(
      await harness.run('check', {
        ref: 'file:///org.pptx',
        pages: JSON.stringify([ORG_CHART_SAMPLE_PAGE]),
        style: 'corporate-light',
      }),
    )
    assert.match(okCheck, /pages 检查/)
    assert.match(okCheck, /p0 ok/)
    assert.match(okCheck, /org_chart 省略/)

    // check pages 非法：超限带字段路径，不出现 p0 ok
    const badPages = String(
      await harness.run('check', {
        ref: 'file:///org.pptx',
        pages: JSON.stringify([over12]),
        style: 'corporate-light',
      }),
    )
    assert.match(badPages, /p0 error: params\.items: .*节点总数 13 超出上限/)
    assert.ok(!/p0 ok/.test(badPages))

    // check pages 非法：深度路径
    const depthPages = String(
      await harness.run('check', {
        ref: 'file:///org.pptx',
        pages: JSON.stringify([deepOver]),
        style: 'corporate-light',
      }),
    )
    assert.match(
      depthPages,
      /p0 error: params\.items\[0\]\.children\[0\]\.children\[0\]\.children\[0\]: .*层级深度 4/,
    )

    // check pages 固定版式 params：warning 忽略且页面正常
    const fixedPages = String(
      await harness.run('check', {
        ref: 'file:///org.pptx',
        pages: JSON.stringify([
          {
            layout: 'title_and_bullets',
            type: 'content',
            title: '固定版式',
            body: ['a'],
            params: { items: [] },
          },
        ]),
        style: 'corporate-light',
      }),
    )
    assert.match(fixedPages, /warning params: .*不是参数化版式，params 已忽略/)
    assert.match(fixedPages, /p0 ok/)

    // create 非法：拒绝并带字段路径
    await assert.rejects(
      harness.run('create', {
        ref: 'file:///bad-org.pptx',
        pages: JSON.stringify([
          { layout: 'org_chart', params: { items: [{ name: '' }] } },
        ]),
        style: 'corporate-light',
      }),
      /版式参数校验失败.*params\.items\[0\]\.name/,
    )
    await assert.rejects(
      harness.run('create', {
        ref: 'file:///bad-org2.pptx',
        pages: JSON.stringify([over12]),
        style: 'corporate-light',
      }),
      /版式参数校验失败.*节点总数 13 超出上限/,
    )

    // outline 仅有版式规划（无 params）：只校验版式名，不报缺 params
    const outlineBase = {
      topic: '组织架构',
      core_hook: '三层层级汇报关系需要一张组织架构图而不是拆成卡片',
      pages: [
        {
          title: '组织架构',
          type: 'cover',
          layout: 'cover_typography_hero',
          brief: '封面标题与副标题，说明本次组织架构调整的范围与背景信息。',
          image_queries: [],
        },
        {
          title: '区域运营组织架构',
          type: 'content',
          layout: 'org_chart',
          brief: '展示总经理、三位总监与五个经理的三层层级关系，包含姓名、角色与备注。',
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
      await harness.run('check', { ref: 'file:///org.pptx', outline: JSON.stringify(outlineBase) }),
    )
    assert.doesNotMatch(outlinePlan, /^error /m)
    assert.match(outlinePlan, /outline 检查/)

    // outline 带完整 params：合法通过；非法执行同一 schema 并带路径
    const outlineValid = {
      ...outlineBase,
      pages: outlineBase.pages.map((page, index) =>
        index === 1 ? { ...page, params: ORG_CHART_SAMPLE_PAGE.params } : page,
      ),
    }
    const outlineValidOut = String(
      await harness.run('check', { ref: 'file:///org.pptx', outline: JSON.stringify(outlineValid) }),
    )
    assert.doesNotMatch(outlineValidOut, /^error /m)

    const outlineInvalid = {
      ...outlineBase,
      pages: outlineBase.pages.map((page, index) =>
        index === 1 ? { ...page, params: over12.params } : page,
      ),
    }
    const outlineInvalidOut = String(
      await harness.run('check', {
        ref: 'file:///org.pptx',
        outline: JSON.stringify(outlineInvalid),
      }),
    )
    assert.match(outlineInvalidOut, /error p1: params\.items: .*节点总数 13 超出上限/)

    // outline 版式名不存在：error
    const outlineUnknown = {
      ...outlineBase,
      pages: outlineBase.pages.map((page, index) =>
        index === 1 ? { ...page, layout: 'no_such_layout' } : page,
      ),
    }
    const outlineUnknownOut = String(
      await harness.run('check', {
        ref: 'file:///org.pptx',
        outline: JSON.stringify(outlineUnknown),
      }),
    )
    assert.match(outlineUnknownOut, /error p1: .*未知版式「no_such_layout」/)
  } finally {
    harness.stop()
  }
})

// ─── Agent 选择机制：stylesBlock / PresetGuide / SKILL ─────────────────

test('P3-C1 Agent 选择：stylesBlock 与 PresetGuide 指向 org_chart 及与 team_grid/three_column_cards 的选择边界', async () => {
  const guide = parameterizedLayoutsGuide()
  assert.match(guide, /org_chart/)
  assert.match(guide, /params\.items/)
  assert.match(guide, /≤12/)
  assert.match(guide, /≤3/)
  assert.match(guide, /team_grid/)
  assert.match(guide, /three_column_cards/)

  const block = stylesBlock('corporate-light')
  assert.match(block, /参数化版式/)
  assert.match(block, /org_chart（组织架构）/)
  assert.ok(block.split('\n').length < 160, 'stylesBlock 不应过长')
  for (const id of ['corporate-light', 'consulting-navy', 'government-formal']) {
    const presetGuide = PRESET_GUIDES.find((item) => item.id === id)
    assert.ok(presetGuide?.layoutPreferences.includes('org_chart'), `${id} 推荐版式缺 org_chart`)
  }

  const skill = await readFile(new URL('../skills/pptx/SKILL.md', import.meta.url), 'utf8')
  assert.match(skill, /org_chart/)
  assert.match(skill, /params/)
  assert.match(skill, /team_grid/)
  assert.match(skill, /three_column_cards/)
})

// ─── 评审核查：树结构完整性（循环/重复引用）与连接线几何回归 ───────────

test('P3-C1 评审核查：内部对象循环引用/重复引用被拒绝；schema 无 ID 字段（id 仅未知 warning）', () => {
  const cyclic = { name: '循环根', role: 'CEO' }
  cyclic.children = [cyclic]
  const cycle = validateLayoutParams({ layout: 'org_chart', params: { items: [cyclic] } })
  assert.ok(
    cycle.errors.some(
      (issue) =>
        issue.path === 'params.items[0].children[0]' && issue.message.includes('循环引用'),
    ),
    JSON.stringify(cycle.errors),
  )
  const cycleDeck = expandDeck([{ layout: 'org_chart', params: { items: [cyclic] } }], 'corporate-light')
  assert.ok(cycleDeck.layoutErrors.some((issue) => issue.message.includes('循环引用')))
  assert.deepEqual(cycleDeck.pages[0].elements, [])

  const shared = { name: '共享节点' }
  const duplicate = validateLayoutParams({
    layout: 'org_chart',
    params: { items: [{ name: '唯一根', children: [shared, shared] }] },
  })
  assert.ok(
    duplicate.errors.some(
      (issue) =>
        issue.path === 'params.items[0].children[1]' && issue.message.includes('重复引用'),
    ),
    JSON.stringify(duplicate.errors),
  )

  // schema 不定义节点 ID：id 属于未知字段，只 warning 并忽略（不存在 ID 冲突语义）
  const withId = validateLayoutParams({
    layout: 'org_chart',
    params: { items: [{ name: 'A', id: 'node-1' }] },
  })
  assert.deepEqual(withId.errors, [])
  assert.ok(
    withId.warnings.some(
      (issue) => issue.path === 'params.items[0].id' && issue.message.includes('未知字段'),
    ),
  )
})

function cardAndTextOf(elements, name) {
  const textIndex = elements.findIndex(
    (element) =>
      element.type === 'text' &&
      (element.paragraphs ?? []).some((paragraph) =>
        (paragraph.runs ?? []).some((run) => run.text === name),
      ),
  )
  assert.ok(textIndex > 0, `未找到节点文字 ${name}`)
  const text = elements[textIndex]
  const card = elements[textIndex - 1]
  assert.equal(card.type, 'shape', `${name} 的卡片应在文字前一个元素`)
  return { card, text }
}

function assertOrgGeometry(page, rootNode, presetId, options = {}) {
  const preset = findPreset(presetId)
  const border = normalizeHex(preset.palette.border)
  const elements = page.elements
  const nodes = new Map()
  const walk = (node) => {
    const pair = cardAndTextOf(elements, node.name)
    nodes.set(node, pair)
    for (const child of node.children ?? []) walk(child)
  }
  walk(rootNode)

  const connectors = elements.filter(
    (element) =>
      element.type === 'shape' &&
      normalizeHex(element.fill) === border &&
      (element.w <= 2 || element.h <= 2),
  )
  assert.ok(connectors.length > 0, '缺少连接线')
  const overlaps = (a, b) =>
    a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y

  // 1) 同层节点不互相遮挡、同层同高、按 x 排序后无交叠
  const levels = new Map()
  for (const { card } of nodes.values()) {
    const list = levels.get(card.y) ?? []
    list.push(card)
    levels.set(card.y, list)
  }
  assert.equal(levels.size, 3, '三层树应有 3 个 y 层')
  for (const cards of levels.values()) {
    const sorted = [...cards].sort((a, b) => a.x - b.x)
    for (let i = 1; i < sorted.length; i += 1) {
      assert.ok(
        sorted[i - 1].x + sorted[i - 1].w <= sorted[i].x,
        `同层节点重叠：${JSON.stringify(sorted[i - 1])} vs ${JSON.stringify(sorted[i])}`,
      )
      assert.equal(sorted[i - 1].h, sorted[i].h)
      assert.equal(sorted[i - 1].y, sorted[i].y)
    }
  }

  // 2) 连接线不穿过任何节点卡片/节点文字区域
  for (const connector of connectors) {
    for (const { card, text } of nodes.values()) {
      assert.ok(
        !overlaps(connector, card),
        `连接线穿过节点卡片：${JSON.stringify(connector)} vs ${JSON.stringify(card)}`,
      )
      assert.ok(
        !overlaps(connector, text),
        `连接线穿过节点文字：${JSON.stringify(connector)} vs ${JSON.stringify(text)}`,
      )
    }
  }

  // 3) 父子连接关系准确：父底部 stem → 层间总线 → 每个子节点 drop
  const hasRect = (x, y, w, h) =>
    connectors.some(
      (shape) => shape.x === x && shape.y === y && shape.w === w && shape.h === h,
    )
  for (const [parentNode, parentPair] of nodes) {
    const children = parentNode.children ?? []
    if (children.length === 0) continue
    const p = parentPair.card
    const parentCx = Math.round(p.x + p.w / 2)
    const parentBottom = p.y + p.h
    const childCards = children.map((child) => nodes.get(child).card)
    const childTop = childCards[0].y
    const busY = Math.round((parentBottom + childTop) / 2)
    assert.ok(hasRect(parentCx - 1, parentBottom, 2, busY - parentBottom), `${parentNode.name} 缺父 stem`)
    const centers = childCards.map((card) => Math.round(card.x + card.w / 2))
    for (const center of centers)
      assert.ok(hasRect(center - 1, busY, 2, childTop - busY), `${parentNode.name} 缺子 drop`)
    const minCx = Math.min(parentCx, ...centers)
    const maxCx = Math.max(parentCx, ...centers)
    if (maxCx > minCx)
      assert.ok(hasRect(minCx, busY - 1, maxCx - minCx + 2, 2), `${parentNode.name} 缺层间总线`)
  }

  // 4) 最深层节点与页面底部/脚注之间保留空间，且所有元素在画布内
  const maxBottom = Math.max(...[...nodes.values()].map(({ card }) => card.y + card.h))
  assert.ok(maxBottom <= 640, `最深层卡片底部过大：${maxBottom}`)
  assert.ok(720 - maxBottom >= 80, `底部留白不足：${720 - maxBottom}`)
  if (options.footnote) {
    const foot = elements.find(
      (element) =>
        element.type === 'text' &&
        (element.paragraphs ?? []).some((paragraph) =>
          (paragraph.runs ?? []).some((run) => run.text === options.footnote),
        ),
    )
    assert.ok(foot, '缺少 footnote 元素')
    assert.ok(foot.y - maxBottom >= 20, `脚注与节点间距不足：${foot.y - maxBottom}`)
  }
  for (const element of elements) {
    assert.ok(element.x >= 0 && element.x + element.w <= 1280)
    assert.ok(element.y >= 0 && element.y + element.h <= 720)
  }
}

test('P3-C1 评审核查：org_chart 父子连接准确、同层不遮挡、连接线不穿节点、底部留白充足', () => {
  for (const presetId of COVERAGE_PRESETS) {
    const sample = expandDeck([ORG_CHART_SAMPLE_PAGE], presetId).pages[0]
    assertOrgGeometry(sample, ORG_CHART_SAMPLE_PAGE.params.items[0], presetId)

    const withFootnote = {
      ...ORG_CHART_SAMPLE_PAGE,
      footnote: '来源：组织架构图 2026',
    }
    const footPage = expandDeck([withFootnote], presetId).pages[0]
    assertOrgGeometry(footPage, ORG_CHART_SAMPLE_PAGE.params.items[0], presetId, {
      footnote: withFootnote.footnote,
    })
  }

  // 最多 12 节点（1 根 + 11 子）+ 最长文本：所有节点文字都完整输出（无丢失）
  const page = expandDeck([wide12], 'corporate-light').pages[0]
  const texts = textOf(page.elements)
  for (let i = 1; i <= 11; i += 1) {
    assert.ok(texts.includes(`负责人${i} 号`), `缺少第 ${i} 个子节点`)
    assert.ok(texts.includes(`区域经理 ${String.fromCharCode(64 + i)}`), `缺第 ${i} 个子节点角色`)
  }
})
