import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createHarness, loadEngine, slideXmlOf } from './harness.mjs'

// 纯函数（schema / 展开 / 字体）一次打包，和页面/引擎同源。
const sharedDir = fileURLToPath(new URL('../src/shared', import.meta.url))
const [bundle] = (
  await build({
    stdin: {
      contents: [
        "export { resolveStyle, expandDeck, paletteOf } from './design'",
        "export { validateStyleSpec, parseStyleSpec, chartSeriesColors, colorDistance, normalizeHex, STYLE_SPEC_VERSION, STYLE_SCENES } from './style-spec'",
        "export { STYLE_PRESETS, findPreset, DEFAULT_PRESET, presetColors, presetsGuide } from './styles'",
        "export { PRESET_GUIDES, guideOf } from './preset-guides'",
        "export { LAYOUT_NAMES } from './layouts'",
        "export { resolveFonts, resolveFontEntry, resolveFont, describeFonts, isSafeFont } from './fonts'",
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
const {
  resolveStyle,
  expandDeck,
  validateStyleSpec,
  parseStyleSpec,
  chartSeriesColors,
  STYLE_SCENES,
  STYLE_PRESETS,
  PRESET_GUIDES,
  LAYOUT_NAMES,
  DEFAULT_PRESET,
  resolveFonts,
  resolveFontEntry,
  resolveFont,
  describeFonts,
  isSafeFont,
  presetsGuide,
} = lib

// P0 冻结的旧 6 套（基线哈希只覆盖它们；视觉字段不可动）
const PRESET_IDS = [
  'consulting-navy',
  'tech-dark',
  'editorial-warm',
  'minimal-mono',
  'fresh-teal',
  'bold-red',
]
// P1 新增 4 套
const NEW_PRESET_IDS = ['corporate-light', 'finance-clean', 'academic', 'government-formal']
const ALL_PRESET_IDS = [...PRESET_IDS, ...NEW_PRESET_IDS]

// 与生成 tests/fixtures/preset-baseline.json 时的页面列表保持一致（顺序、内容都不能改）。
const BASELINE_PAGES = [
  { layout: 'cover_typography_hero', type: 'cover', title: 'Quarterly Review 季度复盘', subtitle: 'FY25 Q3', kicker: '2026 · Board' },
  { layout: 'title_and_bullets', type: 'content', title: 'Where the margin went', body: ['fuel cost', 'labor 成本', 'other'] },
  { layout: 'kpi_cards_row', type: 'data', title: '核心指标', items: [{ value: '31%', title: '燃油', note: '同比' }, { value: '18%', title: '人力' }, { value: '12%', title: 'Other' }] },
  { layout: 'three_column_cards', type: 'content', title: 'Three moves', items: [{ title: 'A', note: 'alpha' }, { title: 'B', note: 'beta' }, { title: 'C', note: 'gamma' }] },
  { layout: 'chart_with_insight', type: 'data', title: '成本结构', items: [{ value: '+31%', title: '燃油' }, { value: '+18%', title: '人力' }, { value: '12%', title: 'Other' }], body: ['insight line 洞察'] },
  { layout: 'section_divider', type: 'section', title: '第二部分 Part Two', subtitle: '细节细节', kicker: 'section 02', items: [{ value: '02', title: 'x' }] },
  { layout: 'closing_thank_you', type: 'closing', title: '谢谢 Thank you', subtitle: 'questions' },
  { layout: 'two_column_comparison', type: 'content', title: 'Before / After', items: [{ title: 'Before', note: 'old way' }, { title: 'After', note: 'new way' }] },
]

const hashPage = (page) =>
  createHash('sha256')
    .update(JSON.stringify({ background: page.background, elements: page.elements }))
    .digest('hex')

// ─── Schema / 预设 ───────────────────────────────────────────────────

test('StyleSpec：10 套预设全部通过校验（0 error / 0 warning）', () => {
  assert.equal(STYLE_PRESETS.length, 10)
  assert.deepEqual(STYLE_PRESETS.map((p) => p.id), ALL_PRESET_IDS)
  const ids = new Set()
  for (const preset of STYLE_PRESETS) {
    assert.equal(preset.v, 1)
    assert.equal(preset.source, 'builtin')
    const { errors, warnings } = validateStyleSpec(preset)
    assert.deepEqual(errors, [], `${preset.id} errors`)
    assert.deepEqual(warnings, [], `${preset.id} warnings`)
    assert.ok(!ids.has(preset.id), `duplicate id ${preset.id}`)
    ids.add(preset.id)
  }
})

test('StyleSpec：预设字体都是安全名，resolveFonts 全部 exact', () => {
  for (const preset of STYLE_PRESETS) {
    assert.ok(isSafeFont(preset.font.title), `${preset.id} title ${preset.font.title}`)
    assert.ok(isSafeFont(preset.font.body), `${preset.id} body ${preset.font.body}`)
    const fonts = resolveFonts(preset)
    assert.equal(fonts.title.status, 'exact', preset.id)
    assert.equal(fonts.body.status, 'exact', preset.id)
    assert.equal(fonts.title.available, 'unknown')
  }
})

test('StyleSpec：非法输入报错可定位（对比度 / 字号 / 版式 / hex）', () => {
  const base = STYLE_PRESETS[0]
  const clone = () => JSON.parse(JSON.stringify(base))

  const badContrast = clone()
  badContrast.palette.ink = '#0F1A2B'
  badContrast.palette.bg = '#0E1A2B'
  const contrast = validateStyleSpec(badContrast)
  assert.ok(contrast.errors.some((e) => e.path === 'palette.ink' && e.message.includes('对比度')))

  const badScale = clone()
  badScale.scale.cover = 200
  const range = validateStyleSpec(badScale)
  assert.ok(range.errors.some((e) => e.path === 'scale.cover' && e.message.includes('超出范围')))

  const badOrdering = clone()
  badOrdering.scale.h1 = 14
  badOrdering.scale.h2 = 20
  const ordering = validateStyleSpec(badOrdering)
  assert.ok(ordering.errors.some((e) => e.path === 'scale.h1'))

  const badLayout = clone()
  badLayout.layouts = ['cover_typography_hero', 'no_such_layout']
  const layouts = validateStyleSpec(badLayout)
  assert.ok(layouts.errors.some((e) => e.path === 'layouts[1]' && e.message.includes('no_such_layout')))

  const badHex = clone()
  badHex.palette.accent = 'blue'
  const hex = validateStyleSpec(badHex)
  assert.ok(hex.errors.some((e) => e.path === 'palette.accent'))

  const badRadius = clone()
  badRadius.radius = -4
  assert.ok(validateStyleSpec(badRadius).errors.some((e) => e.path === 'radius'))
})

test('StyleSpec：数值校验不静默 clamp（超范围原样保留并报错）', () => {
  const resolved = resolveStyle({ preset: 'minimal-mono', scale: { cover: 200 } }, true)
  assert.equal(resolved.spec.scale.cover, 200)
  assert.ok(resolved.validation.errors.some((e) => e.path === 'scale.cover'))
  const parsed = parseStyleSpec({ ...STYLE_PRESETS[3], scale: { ...STYLE_PRESETS[3].scale, body: 4 } })
  assert.equal(parsed.spec.scale.body, 4)
  assert.ok(parsed.validation.errors.some((e) => e.path === 'scale.body'))
})

test('StyleSpec：未知字段给 warning，不影响已识别字段', () => {
  const spec = { ...JSON.parse(JSON.stringify(STYLE_PRESETS[0])), boxes: { card: { radius: 4 } } }
  const { errors, warnings } = validateStyleSpec(spec)
  assert.deepEqual(errors, [])
  assert.ok(warnings.some((w) => w.path === 'boxes' && w.message.includes('未知字段')))
})

test('StyleSpec：内置预设行为回归（8 个代表版式输出哈希与迁移前一致）', async () => {
  const baseline = JSON.parse(
    await readFile(new URL('./fixtures/preset-baseline.json', import.meta.url), 'utf8'),
  )
  for (const id of PRESET_IDS) {
    const deck = expandDeck(BASELINE_PAGES, id)
    assert.equal(deck.validation.errors.length, 0, `${id} validation`)
    for (const [index, page] of deck.pages.entries()) {
      const layout = BASELINE_PAGES[index].layout
      assert.equal(hashPage(page), baseline[id][layout], `${id} / ${layout} 视觉输出改变了`)
    }
  }
})

// ─── 兼容适配 / override ─────────────────────────────────────────────

test('style 对象覆盖：颜色 / 字体 / 前后背景 / 图表色合并进 StyleSpec', () => {
  const resolved = resolveStyle(
    {
      preset: 'consulting-navy',
      colors: { accent: '#0f766e' },
      font: { title: 'Georgia' },
      backgrounds: { cover: '#123456', content: '#f5f5f5' },
      chart: { series: ['#2563EB', '#0F766E'] },
    },
    true,
  )
  assert.deepEqual(resolved.validation.errors, [])
  assert.equal(resolved.spec.palette.accent, '#0F766E')
  assert.equal(resolved.spec.font.title, 'Georgia')
  assert.equal(resolved.spec.font.body, 'Microsoft YaHei')
  assert.equal(resolved.spec.backgrounds.cover, '#123456')
  assert.equal(resolved.spec.backgrounds.content, '#F5F5F5')
  assert.deepEqual(resolved.spec.chart.series, ['#2563EB', '#0F766E'])
  assert.equal(resolved.spec.id, 'consulting-navy+custom')
})

test('兼容适配：旧输入里不可用颜色 / 未知键给 warning 并忽略，不让调用直接失败', () => {
  const resolved = resolveStyle(
    {
      preset: 'minimal-mono',
      colors: { accent: 'teal', accent1: '#FF0000' },
      boxes: { card: { radius: 4 } },
    },
    true,
  )
  assert.deepEqual(resolved.validation.errors, [])
  const paths = resolved.validation.warnings.map((w) => w.path)
  assert.ok(paths.includes('colors.accent'))
  assert.ok(paths.includes('colors.accent1'))
  assert.ok(paths.includes('boxes'))
  assert.equal(resolved.spec.palette.accent, '#111111')
  assert.ok(resolved.notes.some((note) => note.includes('colors.accent1')))
})

test('兼容适配：对比度不达标的覆盖报 error 并指到槽位', () => {
  const resolved = resolveStyle(
    { preset: 'consulting-navy', colors: { bg: '#888888', ink: '#777777' } },
    true,
  )
  assert.ok(
    resolved.validation.errors.some((e) => e.path === 'palette.ink' && e.message.includes('对比度')),
  )
})

test('Brand Kit：品牌字体走 unknown 通道（按原名写入并报告风险）', () => {
  const resolved = resolveStyle(
    { preset: 'minimal-mono', brand: { name: 'Acme', colors: { accent: '#E4572E' }, fonts: { title: 'Acme Sans' } } },
    true,
  )
  assert.equal(resolved.spec.font.title, 'Acme Sans')
  assert.equal(resolved.spec.palette.accent, '#E4572E')
  assert.equal(resolved.fonts.title.status, 'unknown')
  assert.equal(resolved.fonts.title.written, 'Acme Sans')
  assert.equal(resolved.fonts.title.available, 'unknown')
  assert.ok(resolved.notes.some((note) => note.includes('品牌 Kit')))
})

test('style.md 兼容语义：纯文本只做调色板检查，JSON 字符串按对象解析', () => {
  const markdown = resolveStyle('设计说明\n强调色 #0F766E', true)
  assert.ok(markdown.markdown?.includes('设计说明'))
  assert.equal(markdown.spec.id, DEFAULT_PRESET)
  assert.ok(markdown.notes.some((note) => note.includes('style.md 纯文本') && note.includes('不参与')))

  const fromJson = resolveStyle('{"preset":"minimal-mono","colors":{"accent":"#0F766E"}}', true)
  assert.equal(fromJson.markdown, undefined)
  assert.equal(fromJson.spec.palette.accent, '#0F766E')

  // 解析失败时仍按纯文本处理（style.md 正文里可能贴了 JSON 片段）
  const broken = resolveStyle('{ 不是合法 JSON 的说明', true)
  assert.ok(broken.markdown)
})

// ─── 字体 ────────────────────────────────────────────────────────────

test('字体解析：唯一入口区分 exact / fallback / unknown 与脚本字体', () => {
  const inter = resolveFontEntry('Inter')
  assert.equal(inter.status, 'fallback')
  assert.equal(inter.written, 'Arial')
  assert.equal(inter.writtenCjk, 'Microsoft YaHei')
  assert.equal(inter.available, 'unknown')

  const georgia = resolveFontEntry('Georgia')
  assert.equal(georgia.status, 'exact')
  assert.equal(georgia.written, 'Georgia')

  const brand = resolveFontEntry('Acme Sans')
  assert.equal(brand.status, 'unknown')
  assert.equal(brand.written, 'Acme Sans')
  assert.equal(brand.available, 'unknown')

  assert.equal(resolveFont('你好', 'Georgia'), 'Microsoft YaHei')
  assert.equal(resolveFont('hello', 'Georgia'), 'Georgia')
  assert.equal(resolveFont('hello', undefined), 'Arial')

  const report = describeFonts(resolveFonts({ font: { title: 'Inter', body: 'Georgia' } }))
  assert.match(report, /Inter → /)
  assert.match(report, /fallback/)
  assert.match(report, /实际可用性 unknown/)
})

test('字体解析：预设解析结果与写入名一致（check/create 同源）', () => {
  const resolved = resolveStyle('consulting-navy', true)
  assert.equal(resolved.fonts.title.requested, 'Arial')
  assert.equal(resolved.fonts.title.written, 'Arial')
  assert.equal(resolved.fonts.body.requested, 'Microsoft YaHei')
  assert.equal(resolved.fonts.body.writtenCjk, 'Microsoft YaHei')
  assert.ok(resolved.notes.some((note) => note.includes('字体解析')))
})

// ─── backgrounds ─────────────────────────────────────────────────────

test('backgrounds：四个背景角色分别作用到对应版式，缺省回落旧行为', () => {
  const pages = [
    { layout: 'cover_typography_hero', type: 'cover', title: 'Cover' },
    { layout: 'title_and_bullets', type: 'content', title: 'Content', body: ['a'] },
    { layout: 'section_divider', type: 'section', title: 'Section' },
    { layout: 'closing_thank_you', type: 'closing', title: 'Closing' },
  ]
  const deck = expandDeck(pages, {
    preset: 'consulting-navy',
    backgrounds: { cover: '#123456', content: '#F5F5F5', section: '#0A0A0A', closing: '#222222' },
  })
  assert.deepEqual(deck.validation.errors, [])
  assert.deepEqual(
    deck.pages.map((page) => page.background),
    ['#123456', '#F5F5F5', '#0A0A0A', '#222222'],
  )

  const partial = expandDeck(pages, { preset: 'consulting-navy', backgrounds: { content: '#F5F5F5' } })
  // consulting-navy: bg #0E1A2B / bgContent #FFFFFF
  assert.equal(partial.pages[0].background, '#0E1A2B')
  assert.equal(partial.pages[1].background, '#F5F5F5')
  assert.equal(partial.pages[2].background, '#0E1A2B')

  const bad = resolveStyle({ preset: 'consulting-navy', backgrounds: { cover: '#FFFFFF' } }, true)
  assert.ok(bad.validation.errors.some((e) => e.path === 'backgrounds.cover'))
})

test('backgrounds：没有 backgrounds 时维持旧的 bg / bgContent 分配', () => {
  const deck = expandDeck(
    [
      { layout: 'cover_typography_hero', type: 'cover', title: 'Cover' },
      { layout: 'title_and_bullets', type: 'content', title: 'Content', body: ['a'] },
    ],
    'consulting-navy',
  )
  assert.equal(deck.pages[0].background, '#0E1A2B')
  assert.equal(deck.pages[1].background, '#FFFFFF')
})

// ─── chart.series ────────────────────────────────────────────────────

const CHART_PAGE = {
  layout: 'chart_with_insight',
  type: 'data',
  title: '成本结构',
  items: [
    { value: '+31%', title: '燃油' },
    { value: '+18%', title: '人力' },
    { value: '12%', title: 'Other' },
  ],
  body: ['insight'],
}

test('chart.series：非原生柱状图按系列色确定性循环；缺省仍是 accent', () => {
  const colors = ['#2563EB', '#0F766E', '#D97706']
  const deck = expandDeck([CHART_PAGE], { preset: 'consulting-navy', chart: { series: colors } })
  assert.deepEqual(deck.validation.errors, [])
  const fills = deck.pages[0].elements
    .filter((element) => element.type === 'shape' && colors.includes(element.fill))
    .map((element) => element.fill)
  assert.deepEqual(fills, colors)

  const plain = expandDeck([CHART_PAGE], 'consulting-navy')
  // 3 根柱（页眉装饰线 h=3 也是 accent，排除掉）
  const accentBars = plain.pages[0].elements.filter(
    (element) => element.type === 'shape' && element.fill === '#FFB000' && element.h > 3,
  )
  assert.equal(accentBars.length, 3)
})

test('chart.series：循环补齐规则确定（不随机取色），可选性校验报错', () => {
  assert.deepEqual(chartSeriesColors({ chart: { series: ['#111111', '#222222'] } }, 5), [
    '#111111',
    '#222222',
    '#111111',
    '#222222',
    '#111111',
  ])
  assert.deepEqual(chartSeriesColors(null, 3), [])

  const same = resolveStyle(
    { preset: 'consulting-navy', chart: { series: ['#2563EB', '#2563EB'] } },
    true,
  )
  assert.ok(same.validation.errors.some((e) => e.path === 'chart.series[0]' && e.message.includes('太接近')))

  const lowContrast = resolveStyle({ preset: 'minimal-mono', chart: { series: ['#FEFEFE'] } }, true)
  assert.ok(
    lowContrast.validation.errors.some((e) => e.path === 'chart.series[0]' && e.message.includes('对比度')),
  )
})

// ─── 指南 ────────────────────────────────────────────────────────────

test('presetsGuide：不再推荐 style.md 作为设计源，并列出全部 10 套', () => {
  const guide = presetsGuide()
  assert.match(guide, /style\.md 纯文本只按取色做调色板检查/)
  for (const id of ALL_PRESET_IDS) assert.ok(guide.includes(id), id)
})

// ─── P1：预设扩展与 PresetGuide ───────────────────────────────────────

test('P1：旧 6 套只补 scenes 元数据，不加 chart.series（不改变历史输出）', () => {
  const expectedScenes = {
    'consulting-navy': ['business', 'finance'],
    'tech-dark': ['tech', 'business'],
    'editorial-warm': ['creative'],
    'minimal-mono': ['education', 'print', 'business'],
    'fresh-teal': ['education', 'health'],
    'bold-red': ['creative', 'business'],
  }
  for (const id of PRESET_IDS) {
    const preset = STYLE_PRESETS.find((p) => p.id === id)
    assert.ok(preset, id)
    assert.deepEqual(preset.scenes, expectedScenes[id], `${id} scenes`)
    assert.equal(preset.chart, undefined, `${id} 不应有 chart.series`)
    assert.equal('when' in preset, false, `${id} 不应再有 when`)
  }
})

test('P1：新增 4 套预设合法、有 scenes 和 5 个 chart.series 颜色', () => {
  for (const id of NEW_PRESET_IDS) {
    const preset = STYLE_PRESETS.find((p) => p.id === id)
    assert.ok(preset, id)
    assert.ok(Array.isArray(preset.scenes) && preset.scenes.length > 0, `${id} scenes`)
    for (const scene of preset.scenes) assert.ok(STYLE_SCENES.includes(scene), `${id} scene ${scene}`)
    assert.ok(Array.isArray(preset.chart?.series), `${id} chart.series`)
    assert.equal(preset.chart.series.length, 5, `${id} chart.series 长度`)
    const { errors, warnings } = validateStyleSpec(preset)
    assert.deepEqual(errors, [], `${id} errors`)
    assert.deepEqual(warnings, [], `${id} warnings`)
    assert.equal('when' in preset, false, `${id} 不应有 when`)
  }
})

test('P1：PresetGuide 与 10 套预设一一对应，字段合法且同源', () => {
  assert.equal(PRESET_GUIDES.length, STYLE_PRESETS.length)
  const ids = new Set(STYLE_PRESETS.map((p) => p.id))
  const guideIds = new Set()
  const families = new Set([
    'corporate',
    'tech',
    'editorial',
    'minimal',
    'creative',
    'academic',
    'finance',
    'government',
    'health',
    'fresh',
  ])
  for (const guide of PRESET_GUIDES) {
    assert.ok(ids.has(guide.id), `guide ${guide.id} 没有对应预设`)
    assert.ok(!guideIds.has(guide.id), `guide ${guide.id} 重复`)
    guideIds.add(guide.id)
    assert.ok(guide.description.trim().length > 0, `${guide.id} description`)
    assert.ok(families.has(guide.visualFamily), `${guide.id} visualFamily`)
    // scenes 只有固定的 8 个任务场景标签；visualFamily 独立校验（上面 families 集合）
    assert.deepEqual([...STYLE_SCENES], ['business', 'gov', 'finance', 'tech', 'education', 'creative', 'health', 'print'])
    assert.ok(guide.visualTraits.length > 0 && guide.suitableFor.length > 0 && guide.avoidFor.length > 0)
    for (const layout of guide.layoutPreferences)
      assert.ok(LAYOUT_NAMES.includes(layout), `${guide.id} layoutPreferences ${layout}`)
    assert.ok(guide.alternatives.length > 0)
    for (const alt of guide.alternatives) {
      assert.ok(ids.has(alt), `${guide.id} alternative ${alt} 不存在`)
      assert.notEqual(alt, guide.id, `${guide.id} alternative 不能是自己`)
    }
  }
  for (const id of ids) assert.ok(guideIds.has(id), `预设 ${id} 缺少 guide`)
})

// ─── 引擎端到端（create / check） ─────────────────────────────────────

const engineSeed = new Uint8Array(
  await readFile(new URL('../dist/seed.pptx', import.meta.url)),
)
const contribution = await loadEngine()
const REF = 'file:///work/style-test.pptx'

function harnessWithSeed() {
  const harness = createHarness(contribution, engineSeed)
  harness.files.set(REF, engineSeed)
  return harness
}

test('create：chart.series 写入原生图表 XML；缺省时不改变旧配色', async () => {
  const harness = harnessWithSeed()
  try {
    const page = { ...CHART_PAGE, nativeChart: true }
    await harness.run('create', {
      ref: 'file:///work/chart-colors.pptx',
      pages: JSON.stringify([page]),
      style: JSON.stringify({ preset: 'consulting-navy', chart: { series: ['#2563EB', '#0F766E'] } }),
    })
    const bytes = harness.files.get('file:///work/chart-colors.pptx')
    const chartXml = await chartXmlOf(bytes)
    assert.match(chartXml, /2563EB/i)

    const plainRef = 'file:///work/chart-plain.pptx'
    await harness.run('create', {
      ref: plainRef,
      pages: JSON.stringify([page]),
      style: 'consulting-navy',
    })
    const plainChart = await chartXmlOf(harness.files.get(plainRef))
    assert.ok(!/2563EB/i.test(plainChart))
    // 缺省不写 spPr 颜色（交给 PowerPoint 自动配色），与改造前一致
    assert.ok(!/<c:spPr><a:solidFill>/i.test(plainChart))
  } finally {
    harness.stop()
  }
})

test('create：backgrounds 端到端写入页面背景；校验错误会拒绝创建', async () => {
  const harness = harnessWithSeed()
  try {
    const ref = 'file:///work/backgrounds.pptx'
    await harness.run('create', {
      ref,
      pages: JSON.stringify([
        { layout: 'cover_typography_hero', type: 'cover', title: 'Cover' },
        { layout: 'title_and_bullets', type: 'content', title: 'Content', body: ['a'] },
      ]),
      style: JSON.stringify({
        preset: 'consulting-navy',
        backgrounds: { cover: '#123456', content: '#F5F5F5' },
      }),
    })
    const bytes = harness.files.get(ref)
    assert.match(slideXmlOf(bytes, 1), /123456/i)
    assert.match(slideXmlOf(bytes, 2), /F5F5F5/i)

    await assert.rejects(
      () =>
        harness.run('create', {
          ref: 'file:///work/bad-style.pptx',
          pages: JSON.stringify([{ layout: 'cover_typography_hero', type: 'cover', title: 'X' }]),
          style: JSON.stringify({ preset: 'consulting-navy', colors: { bg: '#888888', ink: '#777777' } }),
        }),
      /风格校验失败/,
    )
  } finally {
    harness.stop()
  }
})

test('check + create：字体解析与风格 warning 同源输出', async () => {
  const harness = harnessWithSeed()
  try {
    const pages = JSON.stringify([{ layout: 'cover_typography_hero', type: 'cover', title: 'Cover' }])
    const checked = await harness.run('check', {
      ref: REF,
      pages,
      style: JSON.stringify({ preset: 'consulting-navy', chart: { series: ['#2563EB'] }, boxes: {} }),
    })
    assert.match(String(checked), /字体解析/)
    assert.match(String(checked), /实际可用性 unknown/)
    assert.match(String(checked), /风格提示 boxes/)

    const created = await harness.run('create', {
      ref: 'file:///work/font-notes.pptx',
      pages,
      style: 'consulting-navy',
    })
    assert.ok(Array.isArray(created.notes))
    assert.ok(created.notes.some((note) => note.includes('字体解析')))

    const bad = await harness.run('check', {
      ref: REF,
      pages,
      style: JSON.stringify({ preset: 'consulting-navy', colors: { bg: '#888888', ink: '#777777' } }),
    })
    assert.match(String(bad), /error style: palette\.ink/)
  } finally {
    harness.stop()
  }
})

test('check：style.md 纯文本明确标注不参与设计', async () => {
  const harness = harnessWithSeed()
  try {
    const out = await harness.run('check', {
      ref: REF,
      pages: JSON.stringify([{ layout: 'cover_typography_hero', type: 'cover', title: 'Cover' }]),
      style: '设计说明文本\n强调色 #0F766E',
    })
    assert.match(String(out), /style\.md 纯文本/)
    assert.match(String(out), /不参与/)
  } finally {
    harness.stop()
  }
})

async function chartXmlOf(bytes) {
  const { unzipSync, strFromU8 } = await import('fflate')
  const files = unzipSync(bytes)
  const name = Object.keys(files).find((path) => /^ppt\/charts\/chart\d+\.xml$/.test(path))
  return name ? strFromU8(files[name]) : ''
}
