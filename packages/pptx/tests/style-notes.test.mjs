import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createHarness, loadEngine } from './harness.mjs'

// ─── 纯函数打包（生成 StyleTemplate 用的合法 StyleSpec） ────────────────

const sharedDir = fileURLToPath(new URL('../src/shared', import.meta.url))
const [bundle] = (
  await build({
    stdin: {
      contents: [
        "export { resolveStyle } from './design'",
        "export { upsertStyleTemplate } from './style-templates'",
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
const { resolveStyle, upsertStyleTemplate } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.text, 'utf8').toString('base64')
)

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()

const PAGES = JSON.stringify([
  { layout: 'cover_typography_hero', type: 'cover', title: 'Cover 封面' },
  {
    layout: 'three_column_cards',
    type: 'content',
    title: '内容页',
    items: [
      { value: '+31%', title: 'A', note: 'a' },
      { title: 'B', note: 'b' },
      { title: 'C', note: 'c' },
    ],
  },
])

const assertCoreNotes = (notes, label) => {
  assert.ok(notes.some((n) => n.startsWith('字体解析')), `${label}: 缺字体解析 note`)
  assert.ok(notes.some((n) => n.startsWith('风格来源：')), `${label}: 缺风格来源摘要`)
}

test('P2-E notes 摘要：预设 / 覆盖 / Brand Kit / DeckStyle 路径都带字体解析 + 风格来源', async () => {
  const harness = createHarness(contribution, seed)
  try {
    const create = async (ref, style) => {
      const result = await harness.run('create', { ref, pages: PAGES, ...(style ? { style } : {}) })
      return result.notes
    }

    const presetNotes = await create('file:///work/n1.pptx', 'corporate-light')
    assertCoreNotes(presetNotes, 'preset')
    assert.ok(presetNotes.includes('风格来源：预设 corporate-light'))

    const overrideNotes = await create(
      'file:///work/n2.pptx',
      JSON.stringify({ preset: 'corporate-light', colors: { accent: '#0F766E' } }),
    )
    assertCoreNotes(overrideNotes, 'override')
    assert.ok(overrideNotes.some((n) => n.includes('← style_override: palette.accent')))

    const brandNotes = await create(
      'file:///work/n3.pptx',
      JSON.stringify({
        preset: 'corporate-light',
        brand: { name: 'Acme', colors: { accent: '#111111' } },
        colors: { accent: '#222222' },
      }),
    )
    assertCoreNotes(brandNotes, 'brand')
    assert.ok(brandNotes.some((n) => n.includes('brand[Acme]')))
    assert.ok(brandNotes.some((n) => n.includes('style_override: palette.accent')))

    const deckStyleNotes = await create(
      'file:///work/n4.pptx',
      JSON.stringify({
        colors: { background: '#FFFFFF', accent1: '#2563EB', accent2: '#FF0000' },
        boxes: { card: { radius: 8 } },
      }),
    )
    assertCoreNotes(deckStyleNotes, 'deck-style')
    assert.ok(deckStyleNotes.some((n) => n.startsWith('DeckStyle compatibility:')))
    assert.ok(deckStyleNotes.some((n) => n.includes('deck_style:')))
    assert.ok(deckStyleNotes.some((n) => n.includes('忽略：') && n.includes('boxes.card(deck_style)')))
  } finally {
    harness.stop()
  }
})

test('P2-E notes 摘要：模板提取与 style_template 路径都带来源/证据/字体解析', async () => {
  const harness = createHarness(contribution, seed)
  try {
    // 先造一个模板文件（corporate-light 3 页）
    const templateRef = 'file:///work/notes-template.pptx'
    await harness.run('create', {
      ref: templateRef,
      pages: PAGES,
      style: JSON.stringify({ preset: 'corporate-light', colors: { accent: '#0F766E' } }),
    })

    const extracted = await harness.run('create', {
      ref: 'file:///work/n5.pptx',
      pages: PAGES,
      style: JSON.stringify({ template: templateRef }),
    })
    assertCoreNotes(extracted.notes, 'template-extraction')
    assert.ok(extracted.notes.some((n) => n.startsWith('模板风格提取：file:///work/notes-template.pptx')))
    assert.ok(extracted.notes.some((n) => n.startsWith('模板提取证据：')))
    assert.ok(extracted.notes.some((n) => n.startsWith('风格来源：模板 file:///work/notes-template.pptx')))

    // 保存一个 StyleTemplate 到宿主设置
    const style = resolveStyle({ preset: 'corporate-light', colors: { accent: '#0F766E' } }, true).spec
    const upserted = upsertStyleTemplate([], { name: 'Notes Default', style, now: '2026-01-01T00:00:00.000Z' })
    harness.setSettings({ styleTemplates: [upserted.template] })

    const fromTemplate = await harness.run('create', {
      ref: 'file:///work/n6.pptx',
      pages: PAGES,
      style_template: 'Notes Default',
      style: JSON.stringify({ colors: { accent: '#222222' } }),
    })
    assertCoreNotes(fromTemplate.notes, 'style-template')
    assert.ok(fromTemplate.notes.some((n) => n.startsWith('风格模板：Notes Default（notes-default）')))
    assert.ok(
      fromTemplate.notes.some(
        (n) => n.includes('风格模板 Notes Default（notes-default）') && n.includes('style_override: palette.accent'),
      ),
    )
  } finally {
    harness.stop()
  }
})

test('P2-E notes 压缩：核心行优先保留、被截断 warning 有明确提示、结果确定', async () => {
  const harness = createHarness(contribution, seed)
  try {
    const style = { preset: 'corporate-light' }
    for (let i = 0; i < 26; i += 1) style[`extraField${i}`] = { any: i }
    const run = (ref) =>
      harness.run('create', {
        ref,
        pages: PAGES,
        style: JSON.stringify(style),
      })
    const first = await run('file:///work/n7.pptx')
    const second = await run('file:///work/n7b.pptx')
    assert.equal(first.notes.length, 20)
    assert.deepEqual(first.notes, second.notes, '压缩结果必须确定性')
    assertCoreNotes(first.notes, 'many-warnings')
    assert.ok(first.notes.some((n) => n.includes('风格来源：预设 corporate-light')))
    // 截断提示：明确还有多少条未展示（26 未知字段 + 字体解析 + 风格来源 + 主视觉提示 = 29 条，保留 19 行 + 1 行提示）
    const hint = first.notes.at(-1)
    assert.match(hint, /^… 还有 \d+ 条提示未展示/)
    assert.match(hint, /还有 10 条提示未展示/)
    // 保留的 warning 仍按原始顺序（确定性，不依赖偶然遍历）
    const keptWarnings = first.notes.filter((n) => n.startsWith('风格提示 extraField'))
    assert.ok(keptWarnings.length > 0)
    assert.deepEqual(
      keptWarnings,
      keptWarnings.slice().sort((a, b) => {
        const na = Number(/extraField(\d+)/.exec(a)[1])
        const nb = Number(/extraField(\d+)/.exec(b)[1])
        return na - nb
      }),
    )
  } finally {
    harness.stop()
  }
})


test('P2-E 一致性：style_template 下 style.preset / 预设字符串在 check 与 create 中一致忽略并 warning', async () => {
  const harness = createHarness(contribution, seed)
  try {
    const style = resolveStyle({ preset: 'corporate-light', colors: { accent: '#0F766E' } }, true).spec
    const upserted = upsertStyleTemplate([], { name: 'Consistency', style, now: '2026-01-01T00:00:00.000Z' })
    harness.setSettings({ styleTemplates: [upserted.template] })
    harness.files.set('file:///work/check-base.pptx', seed)

    const checkPresetField = String(
      await harness.run('check', {
        ref: 'file:///work/check-base.pptx',
        pages: PAGES,
        style_template: 'Consistency',
        style: JSON.stringify({ preset: 'minimal-mono', colors: { accent: '#222222' } }),
      }),
    )
    assert.match(checkPresetField, /风格提示 preset：已指定 style_template（优先级更高），忽略 style\.preset/)

    const createPresetField = await harness.run('create', {
      ref: 'file:///work/consistency-a.pptx',
      pages: PAGES,
      style_template: 'Consistency',
      style: JSON.stringify({ preset: 'minimal-mono', colors: { accent: '#222222' } }),
    })
    assert.ok(createPresetField.notes.some((n) => n.includes('忽略 style.preset')))
    assert.ok(createPresetField.notes.some((n) => n.includes('style_override: palette.accent')))

    const checkPresetString = String(
      await harness.run('check', {
        ref: 'file:///work/check-base.pptx',
        pages: PAGES,
        style_template: 'Consistency',
        style: 'minimal-mono',
      }),
    )
    assert.match(checkPresetString, /风格提示 style：已指定 style_template（优先级更高），忽略 style（预设 minimal-mono）/)

    const createPresetString = await harness.run('create', {
      ref: 'file:///work/consistency-b.pptx',
      pages: PAGES,
      style_template: 'Consistency',
      style: 'minimal-mono',
    })
    assert.ok(createPresetString.notes.some((n) => n.includes('忽略 style（预设 minimal-mono）')))
  } finally {
    harness.stop()
  }
})
