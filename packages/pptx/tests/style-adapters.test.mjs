import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

// ─── 纯函数打包 ───────────────────────────────────────────────────────

const sharedDir = fileURLToPath(new URL('../src/shared', import.meta.url))
const [bundle] = (
  await build({
    stdin: {
      contents: [
        "export { resolveStyle } from './design'",
        "export { classifyStyleInput, isDeckStyleInput, adaptStyleInput, STYLE_INPUT_ADAPTERS } from './style-adapters'",
        "export { applyStyleLayers, brandOverrideOf } from './style-override'",
        "export { STYLE_PRESETS, findPreset, DEFAULT_PRESET } from './styles'",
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
  classifyStyleInput,
  STYLE_INPUT_ADAPTERS,
  isDeckStyleInput,
  adaptStyleInput,
  applyStyleLayers,
  brandOverrideOf,
  findPreset,
  DEFAULT_PRESET,
} = lib

const clone = (value) => JSON.parse(JSON.stringify(value))
const baseOf = (id) => clone(findPreset(id))

// ─── 识别规则（严格，§5.2） ────────────────────────────────────────────

test('P2-B 识别规则：spec / override / legacy / deck-style 互斥判定，不因 colors 误判', () => {
  assert.equal(classifyStyleInput(undefined), 'empty')
  assert.equal(classifyStyleInput(''), 'empty')
  assert.equal(classifyStyleInput('consulting-navy'), 'preset')
  assert.equal(classifyStyleInput('一段 style.md 文本'), 'markdown')
  assert.equal(classifyStyleInput([1, 2]), 'invalid')
  assert.equal(classifyStyleInput('["a"]'), 'invalid')
  assert.equal(classifyStyleInput('{"preset":"minimal-mono"}'), 'override')
  assert.equal(classifyStyleInput('<not json>'), 'markdown')

  // palette / v → 完整 StyleSpec 优先
  assert.equal(classifyStyleInput({ palette: {}, scale: {}, font: {}, radius: 0, decor: 'none', layouts: [] }), 'spec')
  assert.equal(classifyStyleInput({ v: 1, palette: {}, preset: 'minimal-mono' }), 'spec')

  // 含 preset / name → 兼容 override（即使带 DeckStyle 字段也不走 DeckStyle）
  assert.equal(classifyStyleInput({ preset: 'minimal-mono', boxes: { card: {} } }), 'override')
  assert.equal(classifyStyleInput({ name: 'minimal-mono', colors: { accent1: '#FF0000' } }), 'override')

  // 仅 legacy 键（colors.accent/bg/ink、font、scale…）→ override（不是 DeckStyle）
  assert.equal(classifyStyleInput({ colors: { accent: '#0F766E' } }), 'override')
  assert.equal(classifyStyleInput({ colors: { bg: '#FFFFFF', ink: '#111111' }, font: { title: 'Georgia' } }), 'override')
  assert.equal(isDeckStyleInput({ colors: { accent: '#0F766E', bg: '#FFFFFF', muted: '#666666' } }), false)

  // 明确 DeckStyle 专属字段 → deck-style
  for (const input of [
    { boxes: { card: { radius: 8 } } },
    { text: { bodySize: 16 } },
    { language: '干净商务' },
    { fonts: { title: 'Georgia', body: 'Arial' } },
    { fonts: { latin: 'Inter' } },
    { colors: { background: '#FFFFFF' } },
    { colors: { accent1: '#2563EB' } },
    { colors: { accent2: '#FF0000' } },
    { colors: { surface: '#F8FAFC' } },
  ]) {
    assert.equal(classifyStyleInput(input), 'deck-style', JSON.stringify(input))
  }

  // 只有 legacy colors.accent 的对象不会被判成 DeckStyle
  assert.equal(classifyStyleInput({ colors: { accent: '#2563EB' } }), 'override')
  // 只有 colors.text（非 DeckStyle 专属触发键）→ 仍走旧路径（兼容旧行为：未知槽位 warning）
  assert.equal(classifyStyleInput({ colors: { text: '#222222' } }), 'override')
  assert.equal(isDeckStyleInput({ colors: { text: '#222222' } }), false)
})

// ─── DeckStyle 映射（浅底 / 深底 / ignored） ───────────────────────────

test('P2-B DeckStyle 浅底：固定映射、text/muted 按内容背景明暗选槽并记录映射路径', () => {
  const input = {
    colors: {
      background: '#FFFFFF',
      accent1: '#2563EB',
      accent2: '#FF0000',
      text: '#111827',
      muted: '#6B7280',
      surface: '#F8FAFC',
      border: '#DCE3EC',
      ink: '#FFFFFF',
    },
    fonts: { title: 'Georgia', body: 'Arial', latin: 'Inter' },
    backgrounds: { cover: '#0E1A2B' },
    text: { bodySize: 16 },
    boxes: { card: { radius: 8 } },
    language: '干净商务风格',
  }
  const adapted = adaptStyleInput(input)
  assert.equal(adapted.kind, 'deck-style')
  assert.ok(adapted.compatibility.every((line) => typeof line === 'string'))

  const resolved = resolveStyle(input, true)
  assert.deepEqual(resolved.validation.errors, [], JSON.stringify(resolved.validation.errors))
  assert.equal(resolved.spec.palette.bgContent, '#FFFFFF')
  assert.equal(resolved.spec.palette.accent, '#2563EB')
  assert.equal(resolved.spec.palette.ink, '#FFFFFF')
  assert.equal(resolved.spec.palette.inkOnLight, '#111827')
  assert.equal(resolved.spec.palette.mutedOnLight, '#6B7280')
  assert.equal(resolved.spec.palette.card, '#F8FAFC')
  assert.equal(resolved.spec.palette.border, '#DCE3EC')
  assert.equal(resolved.spec.font.title, 'Georgia')
  assert.equal(resolved.spec.font.body, 'Arial')
  assert.equal(resolved.spec.backgrounds.cover, '#0E1A2B')

  // compatibility 摘要（进入 notes）包含映射与 ignored，并记录实际映射路径
  const compatNote = resolved.notes.find((note) => note.startsWith('DeckStyle compatibility:'))
  assert.ok(compatNote, resolved.notes.join('\n'))
  assert.ok(compatNote.includes('colors.background → palette.bgContent'))
  assert.ok(compatNote.includes('colors.accent1 → palette.accent'))
  assert.ok(compatNote.includes('colors.accent2 → ignored (unsupported)'))
  assert.ok(compatNote.includes('colors.text → palette.inkOnLight (content bg #FFFFFF is light)'))
  assert.ok(compatNote.includes('colors.muted → palette.mutedOnLight (content bg #FFFFFF is light)'))
  assert.ok(compatNote.includes('colors.surface → palette.card'))
  assert.ok(compatNote.includes('colors.border → palette.border'))
  assert.ok(compatNote.includes('fonts.title → font.title'))
  assert.ok(compatNote.includes('fonts.latin → ignored (unsupported)'))
  assert.ok(compatNote.includes('backgrounds.cover → backgrounds.cover'))
  assert.ok(compatNote.includes('text.bodySize → ignored (unsupported)'))
  assert.ok(compatNote.includes('boxes.card → ignored (unsupported)'))
  assert.ok(compatNote.includes('language → ignored (unsupported)'))

  // provenance：deck_style 层 + ignored
  assert.deepEqual(resolved.provenance.base, { kind: 'preset', id: DEFAULT_PRESET })
  assert.deepEqual(resolved.provenance.overrides.map((o) => o.layer), ['deck_style'])
  const paths = resolved.provenance.overrides[0].paths
  assert.ok(paths.includes('palette.bgContent'))
  assert.ok(paths.includes('palette.accent'))
  assert.ok(paths.includes('palette.inkOnLight'))
  assert.ok(paths.includes('palette.mutedOnLight'))
  assert.ok(paths.includes('backgrounds.cover'))
  assert.ok(paths.includes('font.title'))
  const ignoredPaths = resolved.provenance.ignored.map((i) => i.path)
  for (const expected of ['colors.accent2', 'fonts.latin', 'text.bodySize', 'boxes.card', 'language']) {
    assert.ok(ignoredPaths.includes(expected), expected)
  }
  assert.ok(resolved.provenance.ignored.every((i) => i.layer === 'deck_style'))
  assert.ok(resolved.notes.some((note) => note.includes('风格来源：预设 consulting-navy ← deck_style:')))
})

test('P2-B DeckStyle 深底：colors.text/muted 走深底槽并同步内容页槽，仍可读可校验', () => {
  const input = {
    colors: {
      background: '#0F172A',
      accent1: '#3B82F6',
      text: '#F8FAFC',
      muted: '#9CA3AF',
      ink: '#E2E8F0',
      surface: '#1E293B',
      border: '#334155',
    },
    boxes: { card: {} },
  }
  const resolved = resolveStyle(input, true)
  assert.deepEqual(resolved.validation.errors, [], JSON.stringify(resolved.validation.errors))
  assert.equal(resolved.spec.palette.bgContent, '#0F172A')
  assert.equal(resolved.spec.palette.accent, '#3B82F6')
  // 深底文字槽 + 内容页实际消费槽同步
  assert.equal(resolved.spec.palette.inkOnLight, '#F8FAFC')
  assert.equal(resolved.spec.palette.muted, '#9CA3AF')
  assert.equal(resolved.spec.palette.mutedOnLight, '#9CA3AF')
  const compatNote = resolved.notes.find((note) => note.startsWith('DeckStyle compatibility:'))
  assert.ok(compatNote.includes('colors.text → palette.ink + palette.inkOnLight (content bg #0F172A is dark)'))
  assert.ok(
    compatNote.includes('colors.muted → palette.muted + palette.mutedOnLight (content bg #0F172A is dark)'),
  )
  const paths = resolved.provenance.overrides[0].paths
  assert.ok(paths.includes('palette.ink'))
  assert.ok(paths.includes('palette.inkOnLight'))
  assert.ok(paths.includes('palette.muted'))
  assert.ok(paths.includes('palette.mutedOnLight'))
})

test('P2-B DeckStyle：非法色值/未知字段 ignored + warning，不静默丢设计信息', () => {
  const resolved = resolveStyle(
    {
      colors: { background: '#FFFFFF', accent1: 'not-a-color', unknownKey: '#123456' },
      boxes: { card: {} },
      text: { bodySize: 16 },
      language: 'x',
      somethingNew: { a: 1 },
    },
    true,
  )
  assert.deepEqual(resolved.validation.errors, [])
  assert.equal(resolved.spec.palette.accent, findPreset(DEFAULT_PRESET).palette.accent)
  const compatNote = resolved.notes.find((note) => note.startsWith('DeckStyle compatibility:'))
  assert.ok(compatNote.includes('colors.accent1 → ignored (invalid color)'))
  assert.ok(compatNote.includes('colors.unknownKey → ignored (unsupported)'))
  assert.ok(compatNote.includes('boxes.card → ignored (unsupported)'))
  assert.ok(compatNote.includes('somethingNew → ignored (unsupported)'))
  const ignored = resolved.provenance.ignored.map((i) => i.path)
  assert.ok(ignored.includes('colors.accent1'))
  assert.ok(ignored.includes('colors.unknownKey'))
  assert.ok(ignored.includes('somethingNew'))
})

test('P2-B Adapter 注册表：统一接口与识别优先级（style-spec → deck-style → style-override → style-md）', () => {
  assert.deepEqual(
    STYLE_INPUT_ADAPTERS.map((adapter) => adapter.name),
    ['style-spec', 'deck-style', 'style-override', 'style-md'],
  )
  const pick = (input) =>
    STYLE_INPUT_ADAPTERS.find((adapter) => adapter.matches(input))?.name

  assert.equal(pick({ palette: {}, v: 1 }), 'style-spec')
  assert.equal(pick({ boxes: { card: {} }, colors: { accent1: '#2563EB' } }), 'deck-style')
  assert.equal(pick({ preset: 'minimal-mono', colors: { accent: '#0F766E' } }), 'style-override')
  assert.equal(pick({ colors: { accent: '#0F766E' } }), 'style-override')
  assert.equal(pick('design notes'), 'style-md')

  // 注册表 adapt 与统一入口输出等价（同一个 adapter 实现）
  const input = { fonts: { title: 'Georgia', body: 'Arial' } }
  const viaRegistry = STYLE_INPUT_ADAPTERS.find((a) => a.matches(input)).adapt(input)
  const viaEntry = adaptStyleInput(input)
  assert.equal(viaRegistry.kind, 'deck-style')
  assert.deepEqual(viaRegistry.override, viaEntry.override)
  assert.deepEqual(viaRegistry.compatibility, viaEntry.compatibility)
})

// ─── 新旧路径兼容性（Legacy 回归 / 并行对照） ──────────────────────────

test('P2-B 兼容：legacy 输入分类与输出与旧路径等价（并行对照）', () => {
  // 1) {preset, colors}：用合并核心直接算参考值，与 resolveStyle 输出对照
  const legacyOverride = {
    preset: 'consulting-navy',
    colors: { accent: '#0F766E', card: '#F1F5F9' },
    font: { title: 'Georgia' },
    scale: { h1: 38 },
    backgrounds: { cover: '#123456' },
    chart: { series: ['#2563EB', '#0F766E'] },
  }
  const adapted = adaptStyleInput(legacyOverride)
  assert.equal(adapted.kind, 'override')
  const reference = applyStyleLayers(baseOf('consulting-navy'), [
    { layer: 'style_override', override: adapted.override },
  ])
  const resolved = resolveStyle(legacyOverride, true)
  assert.equal(resolved.spec.palette.accent, reference.spec.palette.accent)
  assert.equal(resolved.spec.palette.card, reference.spec.palette.card)
  assert.equal(resolved.spec.font.title, reference.spec.font.title)
  assert.equal(resolved.spec.scale.h1, reference.spec.scale.h1)
  assert.deepEqual(resolved.spec.backgrounds, reference.spec.backgrounds)
  assert.deepEqual(resolved.spec.chart, reference.spec.chart)
  assert.equal(resolved.spec.id, 'consulting-navy+custom')
  assert.deepEqual(resolved.validation.errors, [])

  // 2) Brand Kit：参考 = brand 层（单层）
  const brandInput = {
    preset: 'minimal-mono',
    brand: { name: 'Acme', colors: { accent: '#E4572E' }, fonts: { title: 'Georgia' } },
  }
  const brandAdapted = adaptStyleInput(brandInput)
  assert.equal(brandAdapted.kind, 'override')
  const brandRef = applyStyleLayers(baseOf('minimal-mono'), [
    { layer: 'brand', override: brandOverrideOf(brandAdapted.brand), label: 'Acme' },
  ])
  const brandResolved = resolveStyle(brandInput, true)
  assert.equal(brandResolved.spec.palette.accent, brandRef.spec.palette.accent)
  assert.equal(brandResolved.spec.font.title, brandRef.spec.font.title)
  assert.equal(brandResolved.provenance.overrides.length, 1)

  // 3) 完整 StyleSpec：spec 路径行为不变
  const specInput = {
    ...baseOf('academic'),
    source: 'custom',
    id: 'my-academic',
    label: '我的学术',
  }
  const specResolved = resolveStyle(specInput, true)
  assert.equal(specResolved.spec.id, 'my-academic')
  assert.equal(specResolved.provenance.base.kind, 'spec')
  assert.equal(specResolved.preset, null)

  // 4) 字符串：预设 / JSON / style.md 分流不变
  assert.equal(resolveStyle('tech-dark', true).spec.id, 'tech-dark')
  assert.equal(resolveStyle('{"preset":"minimal-mono","colors":{"accent":"#0F766E"}}', true).spec.palette.accent, '#0F766E')
  const md = resolveStyle('说明文本 #0F766E', true)
  assert.ok(md.markdown)
  assert.equal(md.spec.id, DEFAULT_PRESET)
})

test('P2-B 兼容：带 preset 的混合对象不走 DeckStyle（保持旧 warning 行为）', () => {
  const resolved = resolveStyle(
    { preset: 'minimal-mono', colors: { accent1: '#FF0000' }, boxes: { card: {} } },
    true,
  )
  assert.ok(resolved.validation.warnings.some((w) => w.path === 'colors.accent1'))
  assert.ok(resolved.validation.warnings.some((w) => w.path === 'boxes'))
  assert.equal(resolved.spec.palette.accent, '#111111')
  assert.ok(!resolved.notes.some((note) => note.startsWith('DeckStyle compatibility:')))
  assert.ok(!resolved.provenance.overrides)

  // 仅 legacy colors.text → 仍走旧路径（未知槽位 warning），不是 DeckStyle
  const legacyText = resolveStyle({ colors: { text: '#222222' } }, true)
  assert.ok(legacyText.validation.warnings.some((w) => w.path === 'colors.text'))
  assert.ok(!legacyText.notes.some((note) => note.startsWith('DeckStyle compatibility:')))

  // fonts（复数）是 DeckStyle 专属 → 走 DeckStyle 映射
  const fontsOnly = resolveStyle({ fonts: { title: 'Georgia', body: 'Arial' } }, true)
  assert.equal(fontsOnly.spec.font.title, 'Georgia')
  assert.equal(fontsOnly.spec.font.body, 'Arial')
  assert.ok(fontsOnly.notes.some((note) => note.startsWith('DeckStyle compatibility:')))
  assert.deepEqual(fontsOnly.validation.errors, [])
})
