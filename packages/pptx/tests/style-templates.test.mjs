import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createHarness, loadEngine, slideXmlOf } from './harness.mjs'

// ─── 纯函数打包 ───────────────────────────────────────────────────────

const sharedDir = fileURLToPath(new URL('../src/shared', import.meta.url))
const [bundle] = (
  await build({
    stdin: {
      contents: [
        "export { parseStyleTemplateStore, findStyleTemplate, upsertStyleTemplate, migrateLegacyStyleTemplate, slugStyleTemplateId, STYLE_TEMPLATE_SETTINGS_KEY, STYLE_TEMPLATE_LIMITS } from './style-templates'",
        "export { resolveStyle } from './design'",
        "export { STYLE_PRESETS, findPreset } from './styles'",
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
  parseStyleTemplateStore,
  findStyleTemplate,
  upsertStyleTemplate,
  migrateLegacyStyleTemplate,
  slugStyleTemplateId,
  STYLE_TEMPLATE_LIMITS,
  resolveStyle,
  findPreset,
} = lib

const clone = (value) => JSON.parse(JSON.stringify(value))
const templateStyle = (preset = 'corporate-light', colors) =>
  resolveStyle({ preset, ...(colors ? { colors } : {}) }, true).spec
const makeTemplate = (id, name, style = templateStyle()) => ({
  id,
  name,
  style,
  version: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
})

// ─── 存储解析 / 校验 ──────────────────────────────────────────────────

test('P2-D 存储解析：array / {templates} / map 形态一致；非法条目带定位错误', () => {
  const t = makeTemplate('company-default', 'Company Default')
  for (const raw of [[t], { templates: [t] }, { 'company-default': t }]) {
    const parsed = parseStyleTemplateStore(raw)
    assert.equal(parsed.entries.length, 1)
    assert.deepEqual(parsed.entries[0].validation.errors, [])
    assert.equal(parsed.entries[0].template.id, 'company-default')
  }
  assert.deepEqual(parseStyleTemplateStore(undefined).entries, [])
  assert.ok(parseStyleTemplateStore('not-a-store').errors.length > 0)

  const badShape = parseStyleTemplateStore([{ id: '', name: '', version: 2, style: 'x' }])
  const errs = badShape.entries[0].validation.errors
  assert.ok(errs.some((e) => e.path === 'id'))
  assert.ok(errs.some((e) => e.path === 'name'))
  assert.ok(errs.some((e) => e.path === 'version'))
  assert.ok(errs.some((e) => e.path === 'style'))

  const lowContrast = templateStyle()
  lowContrast.palette.ink = '#FFFFFF'
  lowContrast.palette.bg = '#FFFFFF'
  const invalid = parseStyleTemplateStore([makeTemplate('bad', 'Bad', lowContrast)])
  assert.ok(invalid.entries[0].error)
  assert.match(invalid.entries[0].error, /style\.palette\.ink/)
  assert.ok(findStyleTemplate(invalid, 'bad').error.message.includes('校验失败'))

  const huge = templateStyle()
  huge.inferenceNotes = ['x'.repeat(40000)]
  const oversized = parseStyleTemplateStore([makeTemplate('huge', 'Huge', huge)])
  assert.match(oversized.entries[0].error, /模板过大/)
})

test('P2-D 旧 styleSkill 只读迁移：StyleSpec / 覆盖 JSON 可迁移；纯文本保留原数据并报错', () => {
  const spec = templateStyle('corporate-light', { accent: '#0F766E' })
  const full = migrateLegacyStyleTemplate({ name: 'old-spec', styleSkill: JSON.stringify(spec), createdAt: '2025-05-01T00:00:00Z' })
  assert.ok(full.template)
  assert.equal(full.template.id, 'old-spec')
  assert.equal(full.template.style.palette.accent, '#0F766E')
  assert.equal(full.template.createdAt, '2025-05-01T00:00:00Z')
  assert.ok(full.warnings.some((w) => w.includes('已迁移')))

  const override = migrateLegacyStyleTemplate({
    name: '旧版覆盖',
    styleSkill: JSON.stringify({ preset: 'minimal-mono', colors: { accent: '#0F766E' } }),
  })
  assert.ok(override.template)
  assert.equal(override.template.style.palette.accent, '#0F766E')
  assert.equal(override.template.style.id, 'minimal-mono+custom')

  const plain = migrateLegacyStyleTemplate({ name: 'plain-md', styleSkill: '# 设计说明\n主色 #0F766E' })
  assert.equal(plain.template, undefined)
  assert.match(plain.error, /纯文本/)
  assert.match(plain.error, /未导入/)

  // 存储里混合旧条目：可迁移的自动转换 + 不可迁移的保留提示
  const rawStore = [
    { name: 'legacy-json', styleSkill: JSON.stringify({ preset: 'minimal-mono', colors: { accent: '#0F766E' } }) },
    { name: 'legacy-text', styleSkill: '一段 style.md 文本' },
    makeTemplate('v1-tpl', 'V1 Tpl'),
  ]
  const snapshot = clone(rawStore)
  const parsed = parseStyleTemplateStore(rawStore)
  assert.deepEqual(rawStore, snapshot, '解析不应修改/删除原数据')
  assert.equal(parsed.entries.length, 3)
  assert.deepEqual(parsed.entries[0].error, undefined)
  assert.equal(parsed.entries[0].template.style.palette.accent, '#0F766E')
  assert.equal(parsed.entries[0].migrated, true)
  assert.ok(parsed.warnings.some((w) => w.path === 'legacy:legacy-json'))
  assert.match(parsed.entries[1].error, /纯文本/)
  assert.ok(findStyleTemplate(parsed, 'legacy-json').template)
  assert.match(findStyleTemplate(parsed, 'legacy-text').error.message, /未导入|纯文本/)
})

// ─── 解析 / 歧义 / 保存 ────────────────────────────────────────────────

test('P2-D findStyleTemplate：id/name 忽略大小写；重名歧义与缺失都报错', () => {
  const a = makeTemplate('company-default', 'Company Default')
  const b = makeTemplate('team-style', 'Team Style')
  const duplicate = makeTemplate('company-copy', 'Company Default')
  const parsed = parseStyleTemplateStore([a, b, duplicate])

  assert.equal(findStyleTemplate(parsed, 'company-default').template.id, 'company-default')
  assert.equal(findStyleTemplate(parsed, 'COMPANY-DEFAULT').template.id, 'company-default')
  assert.equal(findStyleTemplate(parsed, 'team style').template.id, 'team-style')

  const ambiguous = findStyleTemplate(parsed, 'Company Default')
  assert.ok(ambiguous.error)
  assert.match(ambiguous.error.message, /匹配到多个模板/)
  assert.match(ambiguous.error.message, /company-default/)
  assert.match(ambiguous.error.message, /company-copy/)

  const missing = findStyleTemplate(parsed, 'nope')
  assert.match(missing.error.message, /不存在/)
  assert.match(missing.error.message, /company-default/)
  assert.ok(findStyleTemplate(parsed, '  ').error)
})

test('P2-D upsertStyleTemplate：校验、slug、更新时间、限额与大小限制', () => {
  assert.equal(slugStyleTemplateId('Company Default'), 'company-default')
  assert.match(slugStyleTemplateId('企业默认风格'), /^template-[0-9a-f]{8}$/)

  const now1 = '2026-02-01T00:00:00.000Z'
  const now2 = '2026-02-02T00:00:00.000Z'
  const created = upsertStyleTemplate([], {
    name: 'Company Default',
    style: templateStyle(),
    now: now1,
  })
  assert.deepEqual(created.errors, [])
  assert.equal(created.template.id, 'company-default')
  assert.equal(created.template.createdAt, now1)
  assert.equal(created.template.updatedAt, now1)
  assert.equal(created.store.length, 1)

  const updated = upsertStyleTemplate(created.store, {
    id: 'company-default',
    name: 'Company Default',
    style: templateStyle('corporate-light', { accent: '#0F766E' }),
    now: now2,
  })
  assert.deepEqual(updated.errors, [])
  assert.equal(updated.template.createdAt, now1, '更新保留 createdAt')
  assert.equal(updated.template.updatedAt, now2)
  assert.equal(updated.store.length, 1)
  assert.equal(updated.store[0].style.palette.accent, '#0F766E')

  // 自动 id 冲突追加后缀
  const second = upsertStyleTemplate(created.store, { name: 'Company Default', style: templateStyle(), now: now2 })
  assert.equal(second.template.id, 'company-default-2')

  // 非法风格拒绝保存
  const badStyle = templateStyle()
  badStyle.palette.ink = '#FFFFFF'
  badStyle.palette.bg = '#FFFFFF'
  const rejected = upsertStyleTemplate(created.store, { name: 'Bad', style: badStyle, now: now2 })
  assert.ok(rejected.errors.some((e) => e.path === 'style.palette.ink'))
  assert.equal(rejected.template, undefined)
  assert.equal(rejected.store.length, 1)

  // 大小限制
  const huge = templateStyle()
  huge.inferenceNotes = ['x'.repeat(40000)]
  const tooBig = upsertStyleTemplate([], { name: 'Huge', style: huge, now: now1 })
  assert.ok(tooBig.errors.some((e) => e.message.includes('模板过大')))

  // 数量上限
  const full = Array.from({ length: STYLE_TEMPLATE_LIMITS.maxTemplates }, (_, i) =>
    makeTemplate(`t-${i}`, `T ${i}`),
  )
  const overflow = upsertStyleTemplate(full, { name: 'Overflow', style: templateStyle(), now: now1 })
  assert.ok(overflow.errors.some((e) => e.message.includes('上限')))
  // 覆盖已有 id 不受上限限制
  const replaceAtLimit = upsertStyleTemplate(full, {
    id: 't-0',
    name: 'T 0',
    style: templateStyle(),
    now: now2,
  })
  assert.deepEqual(replaceAtLimit.errors, [])
})

// ─── 引擎端到端（宿主设置读写 + create/check） ─────────────────────────

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()
const PAGES = JSON.stringify([
  { layout: 'cover_typography_hero', type: 'cover', title: 'Cover 封面' },
  {
    layout: 'three_column_cards',
    type: 'content',
    title: '内容页',
    items: [
      { title: 'A', note: 'a' },
      { title: 'B', note: 'b' },
      { title: 'C', note: 'c' },
    ],
  },
])

function seedTemplateStore(harness, style, id = 'company-default', name = 'Company Default') {
  const upserted = upsertStyleTemplate([], { name, style, now: '2026-01-01T00:00:00.000Z' })
  assert.deepEqual(upserted.errors, [])
  const template = { ...upserted.template, id }
  harness.setSettings({ styleTemplates: [template] })
  return template
}

test('P2-D create/check 使用 style_template：notes 来源 + 实际写入模板配色', async () => {
  const harness = createHarness(contribution, seed)
  try {
    harness.files.set('file:///work/check-base.pptx', seed)
    seedTemplateStore(harness, templateStyle('corporate-light', { accent: '#0F766E' }))

    const checked = String(
      await harness.run('check', {
        ref: 'file:///work/check-base.pptx',
        pages: PAGES,
        style_template: 'company-default',
      }),
    )
    assert.match(checked, /风格模板：Company Default（company-default）/)
    assert.match(checked, /风格来源：预设 corporate-light\+custom · 风格模板 Company Default（company-default）/)
    assert.ok(!/error style:/.test(checked))

    const outRef = 'file:///work/from-style-template.pptx'
    const created = await harness.run('create', {
      ref: outRef,
      pages: PAGES,
      style_template: 'Company Default',
    })
    assert.ok(created.notes.some((n) => n.includes('风格模板：Company Default（company-default）')))
    assert.ok(created.notes.some((n) => n.includes('风格模板 Company Default（company-default）')))
    const xml = slideXmlOf(harness.files.get(outRef), 1)
    assert.match(xml, /0F766E/i, '应使用模板样式里的 accent #0F766E')
  } finally {
    harness.stop()
  }
})

test('P2-D 优先级：style_template → Brand Kit → 显式 Override（显式最高）', async () => {
  const harness = createHarness(contribution, seed)
  try {
    seedTemplateStore(harness, templateStyle('corporate-light', { accent: '#0F766E' }))

    // 显式颜色覆盖 → 覆盖 style_template
    await harness.run('create', {
      ref: 'file:///work/p-override.pptx',
      pages: PAGES,
      style_template: 'company-default',
      style: JSON.stringify({ colors: { accent: '#222222' } }),
    })
    assert.match(slideXmlOf(harness.files.get('file:///work/p-override.pptx'), 1), /222222/)
    assert.ok(
      (await harness.run('create', {
        ref: 'file:///work/p-override2.pptx',
        pages: PAGES,
        style_template: 'company-default',
        style: JSON.stringify({ colors: { accent: '#222222' } }),
      })).notes.some((n) => n.includes('style_override: palette.accent')),
    )

    // Brand Kit 覆盖 style_template 基础色；显式颜色又覆盖 Brand Kit
    const brandOnly = await harness.run('create', {
      ref: 'file:///work/p-brand.pptx',
      pages: PAGES,
      style_template: 'company-default',
      style: JSON.stringify({ brand: { name: 'Acme', colors: { accent: '#111111' } } }),
    })
    assert.match(slideXmlOf(harness.files.get('file:///work/p-brand.pptx'), 1), /111111/)
    assert.ok(brandOnly.notes.some((n) => n.includes('brand[Acme]')))
    assert.ok(brandOnly.notes.some((n) => n.includes('风格模板 Company Default')))

    const brandAndOverride = await harness.run('create', {
      ref: 'file:///work/p-both.pptx',
      pages: PAGES,
      style_template: 'company-default',
      style: JSON.stringify({
        colors: { accent: '#222222' },
        brand: { name: 'Acme', colors: { accent: '#111111' } },
      }),
    })
    assert.match(slideXmlOf(harness.files.get('file:///work/p-both.pptx'), 1), /222222/, '显式覆盖最高')
    assert.ok(brandAndOverride.notes.some((n) => n.includes('brand[Acme]')))

    // style 传预设字符串：优先级低于 style_template → 忽略并 warning
    const presetIgnored = await harness.run('create', {
      ref: 'file:///work/p-preset.pptx',
      pages: PAGES,
      style_template: 'company-default',
      style: 'minimal-mono',
    })
    assert.match(slideXmlOf(harness.files.get('file:///work/p-preset.pptx'), 1), /0F766E/i)
    assert.ok(presetIgnored.notes.some((n) => n.includes('忽略 style（预设 minimal-mono）')))

    // style.preset 字段在 style_template 下被忽略 + warning
    const presetFieldIgnored = await harness.run('create', {
      ref: 'file:///work/p-preset-field.pptx',
      pages: PAGES,
      style_template: 'company-default',
      style: JSON.stringify({ preset: 'minimal-mono', colors: { card: '#F1F5F9' } }),
    })
    assert.ok(presetFieldIgnored.notes.some((n) => n.includes('忽略 style.preset')))
    assert.match(slideXmlOf(harness.files.get('file:///work/p-preset-field.pptx'), 2), /F1F5F9/i)
  } finally {
    harness.stop()
  }
})

test('P2-D 错误路径：缺失 / 重名歧义 / 非法模板 / 旧纯文本模板 / 与 style.template 冲突', async () => {
  const harness = createHarness(contribution, seed)
  try {
    const fail = async (input, pattern) =>
      assert.rejects(() => harness.run('create', { ref: 'file:///work/err.pptx', pages: PAGES, ...input }), pattern)

    harness.setSettings({ styleTemplates: [] })
    await fail({ style_template: 'nope' }, /style_template「nope」不存在.*尚未保存/s)

    harness.setSettings({
      styleTemplates: [
        makeTemplate('a-default', 'Company Default'),
        makeTemplate('b-default', 'Company Default'),
      ],
    })
    await fail({ style_template: 'Company Default' }, /匹配到多个模板/)

    const invalidStyle = templateStyle()
    invalidStyle.palette.ink = '#FFFFFF'
    invalidStyle.palette.bg = '#FFFFFF'
    harness.setSettings({ styleTemplates: [makeTemplate('bad', 'Bad', invalidStyle)] })
    await fail({ style_template: 'bad' }, /style_template「Bad」校验失败/)

    harness.setSettings({
      styleTemplates: [{ name: 'legacy-text', styleSkill: '一段 style.md 文本' }],
    })
    await fail({ style_template: 'legacy-text' }, /未导入|纯文本/)

    // 旧 styleSkill JSON 可迁移直接使用，并在 notes 说明
    harness.setSettings({
      styleTemplates: [
        {
          name: 'legacy-json',
          styleSkill: JSON.stringify({ preset: 'corporate-light', colors: { accent: '#0F766E' } }),
        },
      ],
    })
    const migrated = await harness.run('create', {
      ref: 'file:///work/legacy-ok.pptx',
      pages: PAGES,
      style_template: 'legacy-json',
    })
    assert.match(slideXmlOf(harness.files.get('file:///work/legacy-ok.pptx'), 1), /0F766E/i)
    assert.ok(migrated.notes.some((n) => n.includes('由旧 IPC styleSkill 只读迁移生成')))
    // 原设置数据保持不被覆盖/删除
    assert.equal(harness.settings.styleTemplates[0].name, 'legacy-json')

    // style_template 与 style:{template} 不能同时使用
    harness.files.set('file:///work/tpl.pptx', seed)
    seedTemplateStore(harness, templateStyle())
    await fail(
      { style_template: 'company-default', style: JSON.stringify({ template: 'file:///work/tpl.pptx' }) },
      /不能同时使用/,
    )

    // copy 模式 + style_template：复制成功并明确 warning
    const copy = await harness.run('create', {
      ref: 'file:///work/copy-tpl.pptx',
      templateRef: 'file:///work/tpl.pptx',
      style_template: 'company-default',
    })
    assert.deepEqual(harness.files.get('file:///work/copy-tpl.pptx'), seed)
    assert.ok(copy.notes.some((n) => n.includes('style_template') && n.includes('copy 模式不重新应用')))
  } finally {
    harness.stop()
  }
})
