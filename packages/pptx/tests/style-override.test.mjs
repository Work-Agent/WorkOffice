import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createHarness, loadEngine } from './harness.mjs'

// ─── 纯函数打包 ───────────────────────────────────────────────────────

const sharedDir = fileURLToPath(new URL('../src/shared', import.meta.url))
const [bundle] = (
  await build({
    stdin: {
      contents: [
        "export { resolveStyle, expandDeck } from './design'",
        "export { STYLE_PRESETS, findPreset, DEFAULT_PRESET, presetColors } from './styles'",
        "export { applyOverride, applyStyleLayers, mergeBrandKits, brandOverrideOf } from './style-override'",
        "export { formatProvenanceSummary, withOrigins, emptyProvenance } from './style-provenance'",
        "export { validateStyleSpec, parseStyleSpec } from './style-spec'",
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
  STYLE_PRESETS,
  findPreset,
  DEFAULT_PRESET,
  applyOverride,
  applyStyleLayers,
  mergeBrandKits,
  brandOverrideOf,
  formatProvenanceSummary,
  withOrigins,
  validateStyleSpec,
} = lib

const preset = (id) => {
  const found = findPreset(id)
  assert.ok(found, id)
  return found
}
const clone = (value) => JSON.parse(JSON.stringify(value))
const baseOf = (id) => clone(preset(id))

// ─── Legacy 回归 ──────────────────────────────────────────────────────

test('P2-A Legacy：预设字符串 / colors 覆盖 / Brand Kit / style.md 行为不变且带来源摘要', () => {
  const plain = resolveStyle('consulting-navy', true)
  assert.equal(plain.spec.id, 'consulting-navy')
  assert.deepEqual(plain.validation.errors, [])
  assert.deepEqual(plain.provenance, { base: { kind: 'preset', id: 'consulting-navy' }, preset: 'consulting-navy' })
  assert.ok(plain.notes.includes('风格来源：预设 consulting-navy'))
  assert.ok(plain.notes.some((n) => n.includes('字体解析')))
  assert.ok(!('provenance' in plain.spec))

  const colored = resolveStyle({ preset: 'consulting-navy', colors: { accent: '#0f766e' } }, true)
  assert.equal(colored.spec.palette.accent, '#0F766E')
  assert.equal(colored.spec.id, 'consulting-navy+custom')
  assert.equal(colored.spec.label, '咨询深蓝（自定义色）')
  assert.deepEqual(colored.validation.errors, [])
  assert.deepEqual(colored.provenance.overrides, [
    { layer: 'style_override', paths: ['palette.accent'] },
  ])
  assert.ok(colored.notes.includes('风格来源：预设 consulting-navy ← style_override: palette.accent'))

  const brand = resolveStyle(
    {
      preset: 'minimal-mono',
      brand: { name: 'Acme', colors: { accent: '#E4572E' }, fonts: { title: 'Georgia' } },
    },
    true,
  )
  assert.equal(brand.spec.palette.accent, '#E4572E')
  assert.equal(brand.spec.font.title, 'Georgia')
  assert.equal(brand.provenance.brandKit, 'Acme')
  assert.equal(brand.provenance.overrides.filter((o) => o.layer === 'brand').length, 1)
  assert.deepEqual(
    brand.provenance.overrides[0].paths.sort(),
    ['font.title', 'palette.accent'],
  )
  assert.ok(brand.notes.some((n) => n.includes('品牌 Kit：Acme')))
  assert.equal(brand.fonts.title.status, 'exact')

  const markdown = resolveStyle('设计说明\n强调色 #0F766E', true)
  assert.ok(markdown.markdown?.includes('设计说明'))
  assert.equal(markdown.spec.id, DEFAULT_PRESET)
  assert.equal(markdown.provenance.base.kind, 'preset')
  assert.ok(markdown.notes.some((n) => n.includes('style.md 纯文本')))

  const fromJson = resolveStyle('{"preset":"minimal-mono","colors":{"accent":"#0F766E"}}', true)
  assert.equal(fromJson.markdown, undefined)
  assert.equal(fromJson.spec.palette.accent, '#0F766E')
})

// ─── Merge：对象字段级 + 数组整体替换 ──────────────────────────────────

test('P2-A Merge：对象字段级合并、数组整体替换、不修改 base 对象', () => {
  const base = baseOf('corporate-light')
  const snapshot = clone(base)
  const result = applyOverride(
    base,
    {
      colors: { accent: '#0F766E' },
      font: { title: 'Georgia' },
      scale: { h1: 40 },
      chart: { series: ['#111111', '#222222'] },
    },
    'style_override',
  )
  assert.deepEqual(base, snapshot, 'base 不应被修改')
  assert.equal(result.spec.palette.accent, '#0F766E')
  // 其余颜色槽/字号/圆角/装饰/字体保持
  for (const key of Object.keys(base.palette)) {
    if (key === 'accent') continue
    assert.equal(result.spec.palette[key], base.palette[key], `palette.${key}`)
  }
  assert.equal(result.spec.font.body, base.font.body)
  assert.equal(result.spec.scale.cover, base.scale.cover)
  assert.equal(result.spec.scale.body, base.scale.body)
  assert.equal(result.spec.radius, base.radius)
  assert.equal(result.spec.decor, base.decor)
  assert.deepEqual(result.spec.layouts, base.layouts)
  // 数组整体替换（不与 base 的 5 色合并/拼接）
  assert.deepEqual(result.spec.chart.series, ['#111111', '#222222'])
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.changedPaths, ['palette.accent', 'font.title', 'scale.h1', 'chart.series'])
  assert.equal(result.origins['palette.accent'].layer, 'style_override')
})

test('P2-A Merge：backgrounds 字段级合并（按层叠加，只覆盖提供的角色）', () => {
  const base = baseOf('corporate-light')
  const merged = applyStyleLayers(base, [
    { layer: 'style_template', override: { backgrounds: { cover: '#123456', content: '#F5F5F5' } }, label: 'company-default' },
    { layer: 'style_override', override: { backgrounds: { cover: '#0A0A0A' } } },
  ])
  assert.deepEqual(merged.spec.backgrounds, { cover: '#0A0A0A', content: '#F5F5F5' })
  assert.deepEqual(merged.overrides, [
    { layer: 'style_template', paths: ['backgrounds.cover', 'backgrounds.content'], label: 'company-default' },
    { layer: 'style_override', paths: ['backgrounds.cover'] },
  ])
  assert.equal(merged.origins['backgrounds.cover'].layer, 'style_override')
  assert.equal(merged.origins['backgrounds.content'].layer, 'style_template')
})

// ─── Null 语义 ────────────────────────────────────────────────────────

test('P2-A Null：backgrounds/role/chart 的 null 清空并回落既有 fallback', () => {
  const base = baseOf('corporate-light')
  const baseWithOptional = applyOverride(
    base,
    {
      backgrounds: { cover: '#123456', content: '#F5F5F5' },
      chart: { series: ['#2563EB', '#0F766E'] },
    },
    'style_template',
  ).spec

  // backgrounds.cover: null 只清 cover，content 保留；封面回落 palette.bg
  const clearRole = applyOverride(baseWithOptional, { backgrounds: { cover: null } }, 'style_override')
  assert.deepEqual(clearRole.spec.backgrounds, { content: '#F5F5F5' })
  assert.deepEqual(clearRole.changedPaths, ['backgrounds.cover'])
  const deckRole = expandDeck(
    [
      { layout: 'cover_typography_hero', type: 'cover', title: 'Cover' },
      { layout: 'title_and_bullets', type: 'content', title: 'Content', body: ['a'] },
    ],
    clearRole.spec,
  )
  assert.equal(deckRole.pages[0].background, base.palette.bg)
  assert.equal(deckRole.pages[1].background, '#F5F5F5')

  // backgrounds: null 清空全部显式角色，删除 backgrounds 字段
  const clearAll = applyOverride(baseWithOptional, { backgrounds: null }, 'style_override')
  assert.equal('backgrounds' in clearAll.spec, false)
  assert.deepEqual(clearAll.changedPaths, ['backgrounds'])
  const deckAll = expandDeck(
    [
      { layout: 'cover_typography_hero', type: 'cover', title: 'Cover' },
      { layout: 'title_and_bullets', type: 'content', title: 'Content', body: ['a'] },
    ],
    clearAll.spec,
  )
  assert.equal(deckAll.pages[0].background, base.palette.bg)
  assert.equal(deckAll.pages[1].background, base.palette.bgContent)

  // chart: null 清空显式图表配色 → 图表回到单 accent 回退
  const chartPage = {
    layout: 'chart_with_insight',
    type: 'data',
    title: '成本',
    items: [
      { value: '+31%', title: '燃油' },
      { value: '+18%', title: '人力' },
      { value: '12%', title: '其他' },
    ],
  }
  const withChart = expandDeck([chartPage], baseWithOptional)
  assert.deepEqual(
    withChart.pages[0].elements
      .filter((el) => el.type === 'shape' && ['#2563EB', '#0F766E'].includes(el.fill) && el.y > 200)
      .map((el) => el.fill),
    ['#2563EB', '#0F766E', '#2563EB'],
  )
  const clearChart = applyOverride(baseWithOptional, { chart: null }, 'style_override')
  assert.equal('chart' in clearChart.spec, false)
  assert.deepEqual(clearChart.changedPaths, ['chart'])
  const noChart = expandDeck([chartPage], clearChart.spec)
  const accentBars = noChart.pages[0].elements.filter(
    (el) => el.type === 'shape' && el.fill === base.palette.accent && el.y > 200 && el.h > 8,
  )
  assert.equal(accentBars.length, 3)
})

test('P2-A Null：chart:{series:[]} 是非法输入 error；必填字段 null → override.null-forbidden', () => {
  const base = baseOf('corporate-light')

  const emptySeries = applyOverride(base, { chart: { series: [] } }, 'style_override')
  assert.ok(emptySeries.errors.some((e) => e.path === 'chart.series' && e.message.includes('需要至少 1 个')))
  assert.deepEqual(emptySeries.spec.chart, base.chart, '非法输入不应改动原 chart')

  for (const [override, path] of [
    [{ colors: { ink: null } }, 'colors.ink'],
    [{ font: { title: null } }, 'font.title'],
    [{ scale: { h1: null } }, 'scale.h1'],
    [{ chart: { series: null } }, 'chart.series'],
  ]) {
    const result = applyOverride(base, override, 'style_override')
    const error = result.errors.find((e) => e.path === path)
    assert.ok(error, `${path} 应有 error`)
    assert.match(error.message, /override\.null-forbidden/)
    assert.equal(error.origin.layer, 'style_override')
  }

  // 通过 resolveStyle 走完整校验：null 清空不产生校验错误
  const cleared = resolveStyle({ preset: 'corporate-light', chart: null }, true)
  assert.deepEqual(cleared.validation.errors, [])
  assert.equal('chart' in cleared.spec, false)
  assert.deepEqual(cleared.provenance.overrides, [{ layer: 'style_override', paths: ['chart'] }])

  const forbidden = resolveStyle({ preset: 'corporate-light', colors: { ink: null } }, true)
  assert.ok(forbidden.validation.errors.some((e) => e.path === 'colors.ink' && e.message.includes('override.null-forbidden')))
})

// ─── Priority + Brand Kit 归一化 ───────────────────────────────────────

test('P2-A Priority：preset → style_template → Brand Kit → 显式 Override', () => {
  const base = baseOf('corporate-light')
  const result = applyStyleLayers(base, [
    {
      layer: 'style_template',
      override: { colors: { accent: '#111111' }, font: { title: 'Georgia' } },
      label: 'company-default',
    },
    {
      layer: 'brand',
      override: brandOverrideOf({ name: 'Acme', colors: { accent: '#222222' }, fonts: { body: 'Arial' } }),
      label: 'Acme',
    },
    { layer: 'style_override', override: { colors: { accent: '#333333' } } },
  ])
  assert.equal(result.spec.palette.accent, '#333333', '显式覆盖最高')
  assert.equal(result.spec.font.title, 'Georgia', 'style_template 提供且未被上层修改')
  assert.equal(result.spec.font.body, 'Arial', 'Brand Kit 覆盖 base 字体')
  assert.deepEqual(result.overrides.map((o) => o.layer), ['style_template', 'brand', 'style_override'])
  assert.equal(result.origins['palette.accent'].layer, 'style_override')
  assert.equal(result.origins['font.body'].layer, 'brand')
  assert.equal(result.origins['font.title'].layer, 'style_template')
})

test('P2-A Priority：Brand Kit 归一化只应用一次（顶层 + override.brand 不重复）', () => {
  const kit = mergeBrandKits([
    {
      layer: 'brand',
      brand: { name: 'Top', colors: { accent: '#111111', bg: '#FFFFFF' }, fonts: { title: 'Georgia' } },
    },
    {
      layer: 'style_override',
      brand: { name: 'Nested', colors: { accent: '#222222' }, fonts: { body: 'Arial' } },
    },
  ])
  assert.deepEqual(kit, {
    name: 'Nested',
    colors: { accent: '#222222', bg: '#FFFFFF' },
    fonts: { title: 'Georgia', body: 'Arial' },
  })
  const result = applyStyleLayers(baseOf('corporate-light'), [
    { layer: 'brand', override: brandOverrideOf(kit), label: kit.name },
  ])
  assert.equal(result.overrides.length, 1, 'Brand Kit 只应用一次')
  assert.equal(result.overrides[0].layer, 'brand')
  assert.deepEqual([...result.overrides[0].paths].sort(), ['font.body', 'font.title', 'palette.accent', 'palette.bg'])

  // 公开入口：brand 同时有 colors+fonts 时 provenance.brandKit 只记一次、brand 层只有一条
  const publicResult = resolveStyle(
    {
      preset: 'minimal-mono',
      brand: { name: 'Acme', colors: { accent: '#E4572E' }, fonts: { title: 'Georgia' } },
    },
    true,
  )
  assert.equal(publicResult.provenance.brandKit, 'Acme')
  assert.equal(publicResult.provenance.overrides.filter((o) => o.layer === 'brand').length, 1)
})

// ─── Provenance / Validation / Determinism ─────────────────────────────

test('P2-A Validation：合并后整体校验，错误定位到字段与来源层', () => {
  const overrideError = resolveStyle(
    { preset: 'consulting-navy', colors: { bg: '#888888', ink: '#777777' } },
    true,
  )
  const ink = overrideError.validation.errors.find((e) => e.path === 'palette.ink')
  assert.ok(ink && ink.message.includes('对比度'))
  assert.deepEqual(ink.origin, { path: 'palette.ink', layer: 'style_override' })

  const brandError = resolveStyle(
    { preset: 'minimal-mono', brand: { name: 'Acme', colors: { bg: '#888888', ink: '#777777' } } },
    true,
  )
  const brandInk = brandError.validation.errors.find((e) => e.path === 'palette.ink')
  assert.ok(brandInk && brandInk.message.includes('对比度'))
  assert.equal(brandInk.origin.layer, 'brand')

  const scaleError = resolveStyle({ preset: 'consulting-navy', scale: { h1: 14 } }, true)
  const h1 = scaleError.validation.errors.find((e) => e.path === 'scale.h1')
  assert.ok(h1)
  assert.equal(h1.origin.layer, 'style_override')

  // withOrigins 前缀匹配（chart.series[1] 命中 chart.series）
  const annotated = withOrigins(
    [{ path: 'chart.series[1]', message: '对比度 2.00 < 3' }],
    { 'chart.series': { path: 'chart.series', layer: 'deck_style' } },
  )
  assert.equal(annotated[0].origin.layer, 'deck_style')
})

test('P2-A Provenance：base/overrides/ignored 语义与摘要格式', () => {
  const resolved = resolveStyle(
    {
      preset: 'corporate-light',
      brand: { name: 'Acme', colors: { accent: '#111111' }, fonts: { title: 'Georgia' } },
      colors: { accent: '#222222' },
      boxes: { card: {} },
    },
    true,
  )
  assert.deepEqual(resolved.provenance.base, { kind: 'preset', id: 'corporate-light' })
  assert.equal(resolved.provenance.preset, 'corporate-light')
  assert.equal(resolved.provenance.template, undefined)
  assert.equal(resolved.provenance.brandKit, 'Acme')
  assert.deepEqual(resolved.provenance.overrides, [
    { layer: 'brand', paths: ['palette.accent', 'font.title'], label: 'Acme' },
    { layer: 'style_override', paths: ['palette.accent'] },
  ])
  assert.deepEqual(
    resolved.provenance.ignored.map((i) => `${i.layer}:${i.path}`),
    ['style_override:boxes'],
  )
  const summary = formatProvenanceSummary(resolved.provenance)
  assert.equal(
    summary,
    '风格来源：预设 corporate-light ← brand[Acme]: palette.accent, font.title ← style_override: palette.accent；忽略：boxes(style_override)',
  )
  assert.ok(resolved.notes.includes(summary))
  // provenance 独立于 spec
  assert.ok(!('provenance' in resolved.spec))

  // 未知模板输入缺省/旧数据：空 provenance 不影响其它字段
  assert.equal(formatProvenanceSummary({}), null)
})

test('P2-A Determinism：相同输入得到相同 spec / provenance / validation / notes', () => {
  const input = {
    preset: 'corporate-light',
    brand: { name: 'Acme', colors: { accent: '#111111' } },
    colors: { accent: '#222222', bg: '#FFFFFF' },
    font: { title: 'Georgia' },
    scale: { h1: 38 },
    backgrounds: { cover: '#123456' },
    chart: { series: ['#2563EB', '#0F766E', '#D97706'] },
  }
  const first = resolveStyle(clone(input), true)
  const second = resolveStyle(clone(input), true)
  assert.deepEqual(first.spec, second.spec)
  assert.deepEqual(first.provenance, second.provenance)
  assert.deepEqual(first.validation, second.validation)
  assert.deepEqual(first.notes, second.notes)
  assert.deepEqual(first.fonts, second.fonts)

  // 预设数据不被解析修改
  const presetIds = ['consulting-navy', 'corporate-light', 'academic']
  for (const id of presetIds) {
    const before = clone(preset(id))
    resolveStyle({ preset: id, colors: { accent: '#0F766E' }, chart: { series: ['#111111', '#222222'] } }, true)
    assert.deepEqual(preset(id), before, `${id} 预设对象不应被修改`)
  }

  // 校验错误不含隐藏状态：直接 validate 与 resolve 的 path 一致
  const bad = resolveStyle({ preset: 'consulting-navy', scale: { cover: 200 } }, true)
  const direct = validateStyleSpec(bad.spec)
  assert.ok(direct.errors.some((e) => e.path === 'scale.cover'))
  assert.ok(bad.validation.errors.some((e) => e.path === 'scale.cover'))
})

// ─── 引擎 notes 摘要（create/check） ────────────────────────────────────

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()

test('P2-A engine：create/check notes 输出人类可读来源摘要', async () => {
  const harness = createHarness(contribution, seed)
  const pages = JSON.stringify([{ layout: 'cover_typography_hero', type: 'cover', title: 'Cover' }])
  try {
    const created = await harness.run('create', {
      ref: 'file:///work/p2a-provenance.pptx',
      pages,
      style: JSON.stringify({ preset: 'consulting-navy', colors: { accent: '#0F766E' } }),
    })
    assert.ok(
      created.notes.some((note) => note === '风格来源：预设 consulting-navy ← style_override: palette.accent'),
      created.notes.join('\n'),
    )
    const checked = String(
      await harness.run('check', {
        ref: 'file:///work/p2a-provenance.pptx',
        pages,
        style: JSON.stringify({ preset: 'consulting-navy', colors: { accent: '#0F766E' } }),
      }),
    )
    assert.match(checked, /风格来源：预设 consulting-navy ← style_override: palette\.accent/)
  } finally {
    harness.stop()
  }
})
