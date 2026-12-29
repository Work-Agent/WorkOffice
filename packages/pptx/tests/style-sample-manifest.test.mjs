import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  STYLE_SAMPLE_PAGES,
  STYLE_SAMPLE_PRESET_IDS,
} from './fixtures/style-sample-pages.mjs'
import { ORG_CHART_SAMPLE_PAGE, ROADMAP_SAMPLE_PAGE } from './fixtures/layout-sample-pages.mjs'

const manifest = JSON.parse(
  await readFile(new URL('../benchmarks/style-sample-manifest.json', import.meta.url), 'utf8'),
)

const PARAM_PRESETS = new Set(['corporate-light', 'consulting-navy', 'bold-red'])
const expectedLayoutsFor = (preset) => [
  ...STYLE_SAMPLE_PAGES.map((page) => page.layout),
  ...(PARAM_PRESETS.has(preset) ? [ORG_CHART_SAMPLE_PAGE.layout, ROADMAP_SAMPLE_PAGE.layout] : []),
]

test('L4 样张清单：56 条 = 50 预设样张 + 6 参数化样板，字段/路径/状态完整可追踪', () => {
  assert.equal(manifest.version, 1)
  assert.ok(Array.isArray(manifest.samples))
  const expected = []
  for (const preset of STYLE_SAMPLE_PRESET_IDS) {
    expectedLayoutsFor(preset).forEach((layout, index) => {
      expected.push({
        preset,
        layout,
        page: index + 1,
        render_path: `benchmarks/.render/style/${preset}/page-${index + 1}.png`,
      })
    })
  }
  assert.equal(expected.length, 56)
  assert.equal(manifest.samples.length, expected.length)
  const byKey = new Map()
  for (const sample of manifest.samples) {
    for (const field of [
      'layout',
      'preset',
      'fixture',
      'render_path',
      'review_status',
      'review_notes',
    ])
      assert.ok(
        typeof sample[field] === 'string' && sample[field].trim().length > 0,
        `样张条目缺字段 ${field}: ${JSON.stringify(sample)}`,
      )
    assert.ok(
      manifest.review_status_values.includes(sample.review_status),
      `未知 review_status ${sample.review_status}`,
    )
    const key = `${sample.preset}:${sample.layout}`
    assert.ok(!byKey.has(key), `样张清单重复条目 ${key}`)
    byKey.set(key, sample)
  }
  for (const item of expected) {
    const key = `${item.preset}:${item.layout}`
    const sample = byKey.get(key)
    assert.ok(sample, `样张清单缺少 ${key}`)
    assert.equal(sample.render_path, item.render_path)
    assert.ok(sample.fixture.startsWith('tests/fixtures/'), `${key} fixture 路径异常`)
  }

  // 6 张参数化版式样板已人工查看并记录；既有 50 张 P1 样张明确标为 pending（不伪称已抽检）
  const paramEntries = manifest.samples.filter(
    (sample) => sample.layout === 'org_chart' || sample.layout === 'roadmap',
  )
  assert.equal(paramEntries.length, 6)
  for (const entry of paramEntries) {
    assert.equal(entry.review_status, 'reviewed-pass')
    assert.ok(entry.review_notes.includes('L4 人工查看'))
    assert.ok(entry.fixture.includes('layout-sample-pages.mjs'))
  }
  const baseEntries = manifest.samples.filter(
    (sample) => sample.layout !== 'org_chart' && sample.layout !== 'roadmap',
  )
  assert.equal(baseEntries.length, 50)
  for (const entry of baseEntries) {
    assert.equal(entry.review_status, 'pending')
    assert.ok(entry.review_notes.includes('未重新逐张人工抽检'))
    assert.ok(entry.fixture.includes('style-sample-pages.mjs'))
  }
})
