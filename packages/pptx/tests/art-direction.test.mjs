import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const sharedDir = fileURLToPath(new URL('../src/shared', import.meta.url))
const [bundle] = (
  await build({
    stdin: {
      contents: [
        "export { artDirections, PARTNERS, SCENE_RECOMMENDATIONS, sceneRecommendation, sceneRecommendations } from './art-direction'",
        "export { STYLE_PRESETS, findPreset, DEFAULT_PRESET } from './styles'",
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
const {
  artDirections,
  PARTNERS,
  SCENE_RECOMMENDATIONS,
  sceneRecommendation,
  sceneRecommendations,
  STYLE_PRESETS,
  findPreset,
  DEFAULT_PRESET,
  STYLE_SCENES,
} = await import('data:text/javascript;base64,' + Buffer.from(bundle.text, 'utf8').toString('base64'))

const PRESET_IDS = STYLE_PRESETS.map((p) => p.id)

test('returns three directions with distinct styles and valid params', () => {
  const directions = artDirections('consulting-navy')
  assert.equal(directions.length, 3)
  assert.deepEqual(directions.map((d) => d.id), ['dir-1', 'dir-2', 'dir-3'])
  assert.equal(new Set(directions.map((d) => d.style)).size, 3)
  for (const direction of directions) {
    assert.ok(['light', 'dark'].includes(direction.tone))
    assert.ok(['airy', 'normal', 'dense'].includes(direction.density))
    assert.ok(['none', 'line', 'block'].includes(direction.decor))
    assert.ok(direction.label && direction.why)
    assert.ok(direction.sample.cover.startsWith('cover_'))
    assert.ok(Array.isArray(direction.differences) && direction.differences.length > 0)
  }
})

test('the requested style leads and the result is deterministic', () => {
  const directions = artDirections('tech-dark')
  assert.equal(directions[0].style, 'tech-dark')
  assert.deepEqual(directions, artDirections('tech-dark'))
  assert.equal(directions[1].tone, 'dark')
  assert.equal(directions[2].density, 'airy')
})

test('unknown or missing style falls back to the default preset', () => {
  const fallback = artDirections(undefined)
  const unknown = artDirections('no-such-style')
  assert.equal(fallback[0].style, 'consulting-navy')
  assert.deepEqual(unknown, fallback)
  assert.equal(artDirections({ preset: 'bold-red' })[0].style, 'bold-red')
})

// ─── P1-S3：10 套覆盖、可区分性、场景推荐 ──────────────────────────────

test('S3：10 套预设都有合法配对（存在、非自己、互异），且方向契约成立', () => {
  assert.deepEqual(Object.keys(PARTNERS).sort(), [...PRESET_IDS].sort())
  for (const id of PRESET_IDS) {
    const pair = PARTNERS[id]
    assert.equal(pair.length, 2, `${id} partners`)
    assert.notEqual(pair[0], pair[1], `${id} partners 必须互异`)
    for (const partner of pair) {
      assert.ok(findPreset(partner), `${id} partner ${partner} 不存在`)
      assert.notEqual(partner, id, `${id} 不能把自己做搭档`)
    }

    const directions = artDirections(id)
    assert.equal(directions.length, 3, `${id} 方向数量`)
    assert.deepEqual(directions.map((d) => d.id), ['dir-1', 'dir-2', 'dir-3'])
    assert.equal(directions[0].style, id, `${id} 基准必须排第一`)
    assert.equal(new Set(directions.map((d) => d.style)).size, 3, `${id} 三个 style 互异`)
    for (const direction of directions) {
      assert.ok(findPreset(direction.style), `${id} 方向引用了不存在的预设 ${direction.style}`)
      assert.deepEqual(direction, artDirections(id)[directions.indexOf(direction)], `${id} 确定性`)
    }
    // 方向说明：dir-2 / dir-3 必须给出实际差异说明
    assert.ok(directions[1].differences.length >= 2, `${id} dir-2 差异说明`)
    assert.ok(directions[2].differences.length >= 2, `${id} dir-3 差异说明`)
  }
})

test('S3：三个方向在可执行视觉属性上确有差异（不只是换个名字）', () => {
  // 视觉签名：tone/density/decor 三个页级参数 + 预设里真正会被版式消费的 token
  const signature = (direction) => {
    const preset = findPreset(direction.style)
    return {
      tone: direction.tone,
      density: direction.density,
      decor: direction.decor,
      accent: preset.palette.accent,
      // tone=dark 会用 darkPreset 翻转 bg/bgContent，这里按生效的底色算
      contentBg: direction.tone === 'dark' ? preset.palette.bg : preset.palette.bgContent,
      radius: preset.radius,
      titleFont: preset.font.title,
      h1: preset.scale.h1,
    }
  }
  const keys = ['tone', 'density', 'decor', 'accent', 'contentBg', 'radius', 'titleFont', 'h1']
  for (const id of PRESET_IDS) {
    const sigs = artDirections(id).map(signature)
    for (let a = 0; a < 3; a += 1) {
      for (let b = a + 1; b < 3; b += 1) {
        const diff = keys.filter((key) => sigs[a][key] !== sigs[b][key])
        assert.ok(
          diff.length >= 2,
          `${id}: dir-${a + 1} 与 dir-${b + 1} 视觉差异不足（只差 ${diff.join(', ') || '无'}）`,
        )
      }
    }
  }
})

test('S3：8 个场景推荐完整，default/alternatives 合法且不是白名单', () => {
  assert.deepEqual(
    Object.keys(SCENE_RECOMMENDATIONS).sort(),
    [...STYLE_SCENES].sort(),
  )
  assert.equal(STYLE_SCENES.length, 8)
  assert.equal(sceneRecommendations().length, 8)
  assert.deepEqual(sceneRecommendations().map((r) => r.scene), [...STYLE_SCENES])

  for (const scene of STYLE_SCENES) {
    const rec = SCENE_RECOMMENDATIONS[scene]
    assert.equal(rec.scene, scene)
    assert.ok(findPreset(rec.default), `${scene} default ${rec.default} 不存在`)
    assert.ok(rec.alternatives.length >= 1, `${scene} 至少 1 个 alternative`)
    assert.ok(!rec.alternatives.includes(rec.default), `${scene} default 不应出现在 alternatives`)
    assert.equal(new Set(rec.alternatives).size, rec.alternatives.length, `${scene} alternatives 重复`)
    for (const alt of rec.alternatives)
      assert.ok(findPreset(alt), `${scene} alternative ${alt} 不存在`)
    assert.ok(typeof rec.why === 'string' && rec.why.length > 0)
    assert.equal(sceneRecommendation(scene), rec)
  }
  assert.equal(sceneRecommendation('research'), null)
  assert.equal(sceneRecommendation(undefined), null)
})

test('S3：旧 6 套配对保持原 CONTRAST_ORDER 行为（不改变历史推荐）', () => {
  assert.deepEqual(artDirections('consulting-navy').map((d) => d.style), [
    'consulting-navy',
    'tech-dark',
    'editorial-warm',
  ])
  assert.equal(DEFAULT_PRESET, 'consulting-navy')
  assert.equal(artDirections(undefined)[0].style, DEFAULT_PRESET)
})
