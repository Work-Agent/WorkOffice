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
        "export { stylesBlock, sceneGuide, artDirectionsGuide } from './style-guide'",
        "export { artDirections, SCENE_RECOMMENDATIONS, sceneRecommendations } from './art-direction'",
        "export { PRESET_GUIDES, guideOf } from './preset-guides'",
        "export { STYLE_PRESETS, DEFAULT_PRESET } from './styles'",
        "export { STYLE_SCENES } from './style-spec'",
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
  stylesBlock,
  sceneGuide,
  artDirectionsGuide,
  artDirections,
  sceneRecommendations,
  PRESET_GUIDES,
  STYLE_PRESETS,
  DEFAULT_PRESET,
  STYLE_SCENES,
} = lib

// ─── 输出内容（S4） ───────────────────────────────────────────────────

test('S4：stylesBlock 三块齐全且自包含（场景推荐 / 预设说明 / 当前方向）', () => {
  const out = stylesBlock('corporate-light')
  assert.match(out, /场景推荐/)
  assert.match(out, /当前风格的 art directions/)

  // 1) 8 个场景：default + alternatives 全部来自 sceneRecommendations()
  assert.equal(sceneRecommendations().length, STYLE_SCENES.length)
  for (const rec of sceneRecommendations()) {
    assert.ok(
      out.includes(`- ${rec.scene}（`) &&
        out.includes(`→ 默认 ${rec.default} ｜ 备选 ${rec.alternatives.join(' / ')}`),
      `${rec.scene} 推荐缺失`,
    )
  }

  // 2) 10 套预设的 PresetGuide 摘要（与 PRESET_GUIDES 同源）
  for (const preset of STYLE_PRESETS) {
    assert.ok(out.includes(`${preset.id}（${preset.label}）`), `${preset.id} 缺失`)
  }
  for (const guide of PRESET_GUIDES) {
    assert.ok(out.includes(guide.description), `${guide.id} description 缺失`)
    assert.ok(out.includes(guide.suitableFor.join(' / ')), `${guide.id} suitableFor 缺失`)
    assert.ok(out.includes(guide.avoidFor.join(' / ')), `${guide.id} avoidFor 缺失`)
    assert.ok(out.includes(guide.visualTraits.join(' · ')), `${guide.id} visualTraits 缺失`)
    assert.ok(out.includes(guide.layoutPreferences.join(' ')), `${guide.id} layoutPreferences 缺失`)
    assert.ok(out.includes(guide.alternatives.join(' / ')), `${guide.id} alternatives 缺失`)
  }
  assert.match(out, /推荐版式（advisory，不是限制）/)

  // 3) 当前风格的 3 个方向：逐项与 artDirections('corporate-light') 实际结果一致
  const directions = artDirections('corporate-light')
  assert.match(out, /基准风格 corporate-light（清爽商务）/)
  for (const direction of directions) {
    assert.ok(
      out.includes(
        `- ${direction.id} ${direction.label} ｜ style ${direction.style} ｜ tone ${direction.tone} ｜ ` +
          `density ${direction.density} ｜ decor ${direction.decor}`,
      ),
      `${direction.id} 与 artDirections() 不一致`,
    )
    assert.ok(out.includes(direction.differences.join('；')), `${direction.id} 差异说明缺失`)
  }
})

test('S4：只输出当前基准风格的 3 个方向（不展开 10 套）', () => {
  const out = stylesBlock('corporate-light')
  assert.equal((out.match(/- dir-1 /g) ?? []).length, 1)
  assert.equal((out.match(/- dir-2 /g) ?? []).length, 1)
  assert.equal((out.match(/- dir-3 /g) ?? []).length, 1)
  assert.equal((out.match(/当前风格的 art directions/g) ?? []).length, 1)
  // corporate-light 的方向是 corporate-light / consulting-navy / academic；不应出现别的基准的方向
  for (const other of ['bold-red', 'tech-dark', 'government-formal', 'finance-clean']) {
    assert.ok(!out.includes(`｜ style ${other} ｜`), `不应出现其他方向 ${other}`)
  }
  const defaultOut = stylesBlock(undefined)
  assert.match(defaultOut, new RegExp(`基准风格 ${DEFAULT_PRESET}`))
  assert.ok(defaultOut.includes('｜ style tech-dark ｜'))
  assert.ok(defaultOut.includes('｜ style editorial-warm ｜'))
})

test('S4：未知风格按默认处理并显式说明；输出长度可控、不被截断', () => {
  const unknown = stylesBlock('no-such-style')
  assert.match(unknown, /基准风格 consulting-navy/)
  assert.match(unknown, /未识别的风格输入/)
  const out = stylesBlock('corporate-light')
  const lines = out.split('\n')
  assert.ok(lines.length < 150, `stylesBlock 行数过多：${lines.length}`)
  assert.ok(!out.includes('…（还有'), 'stylesBlock 不应被 clip 截断')
  assert.ok(sceneGuide().startsWith('场景推荐'))
  assert.ok(artDirectionsGuide('finance-clean').includes('基准风格 finance-clean（数据克制）'))
})

// ─── 引擎端到端：check({styles:true}) ─────────────────────────────────

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()
const REF = 'file:///work/style-guide.pptx'

test('S4：check({styles:true}) 输出场景推荐 + guide + 当前三方向，不改变 check 其他行为', async () => {
  const harness = createHarness(contribution, seed)
  harness.files.set(REF, seed)
  try {
    const out = await harness.run('check', {
      ref: REF,
      styles: true,
      style: JSON.stringify({ preset: 'finance-clean', colors: { accent: '#0F766E' } }),
    })
    const text = String(out)
    assert.match(text, /场景推荐/)
    assert.match(text, /finance-clean（数据克制）/)
    assert.match(text, /当前风格的 art directions：基准风格 finance-clean（数据克制）/)
    assert.match(text, /- dir-2 高对比 ｜ style consulting-navy ｜ tone dark/)
    assert.match(text, /推荐版式（advisory，不是限制）/)

    // 不传 style 时用默认预设方向
    const defaultOut = String(await harness.run('check', { ref: REF, styles: true }))
    assert.match(defaultOut, /基准风格 consulting-navy/)

    // 没有 styles 标志时输出不含风格指南（不改变其他 check 行为）
    const plain = String(
      await harness.run('check', {
        ref: REF,
        pages: JSON.stringify([{ layout: 'cover_typography_hero', type: 'cover', title: 'Cover' }]),
      }),
    )
    assert.ok(!plain.includes('当前风格的 art directions'))
    assert.ok(!plain.includes('场景推荐'))
    assert.match(plain, /pages 检查/)
  } finally {
    harness.stop()
  }
})
