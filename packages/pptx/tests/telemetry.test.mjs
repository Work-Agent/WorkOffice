import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createHarness, loadEngine } from './harness.mjs'
import { GOOD_PLAN, GOOD_PAGES } from './fixtures/p0-real-case.mjs'

const sharedDir = fileURLToPath(new URL('../src/shared', import.meta.url))
const [bundle] = (
  await build({
    stdin: {
      contents:
        "export { sanitizeTelemetryEvent, normalizeErrorPath, classifyLayoutError, createTelemetryCollector, bucketCount, parentDepthBucket, TELEMETRY_EVENT_FIELDS } from './telemetry'",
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

test('Telemetry v1：事件白名单/禁止字段/路径归一化，user_correction 不进入 v1', () => {
  const raw = {
    preset_id: 'corporate-light',
    layout: 'three_column_cards',
    layout_source: 'explicit',
    page_role: 'content',
    title: '绝密标题',
    keyMessage: '业务结论原文',
    path: 'C:/Users/alice/secret.pptx',
    url: 'https://example.com/x',
    email: 'alice@example.com',
    user_id: 'user-123',
  }
  const event = lib.sanitizeTelemetryEvent('layout_selected', raw, '0.3.18')
  assert.ok(event)
  assert.equal(event.event, 'layout_selected')
  assert.equal(event.schema_version, 1)
  assert.equal(event.plugin_version, '0.3.18')
  assert.deepEqual(
    Object.keys(event).sort(),
    ['event', 'layout', 'layout_source', 'page_role', 'preset_id', 'schema_version', 'plugin_version'].sort(),
  )
  const serialized = JSON.stringify(event)
  for (const forbidden of ['绝密标题', '业务结论原文', 'alice', 'secret.pptx', 'example.com', 'user-123'])
    assert.ok(!serialized.includes(forbidden), forbidden)
  assert.equal(lib.sanitizeTelemetryEvent('user_correction', raw, '0.3.18'), null)
  assert.equal(lib.sanitizeTelemetryEvent('unknown_event', raw, '0.3.18'), null)
})

test('Telemetry v1：错误路径索引归一化 + 错误类型枚举 + 计数桶', () => {
  assert.equal(
    lib.normalizeErrorPath('params.items[0].children[12].name'),
    'params.items[*].children[*].name',
  )
  assert.equal(lib.normalizeErrorPath('C:/Users/alice/title 绝密'), 'unknown')
  assert.equal(lib.classifyLayoutError('需要至少 1 项'), 'missing')
  assert.equal(lib.classifyLayoutError('超过上限 12 项'), 'limit')
  assert.equal(lib.classifyLayoutError('需要字符串'), 'invalid_type')
  assert.equal(lib.classifyLayoutError('节点重名重复'), 'duplicate')
  assert.equal(lib.bucketCount(0), '0')
  assert.equal(lib.bucketCount(3), '2-5')
  assert.equal(lib.bucketCount(25), '21+')
  const failed = lib.sanitizeTelemetryEvent(
    'layout_validation_failed',
    {
      layout: 'org_chart',
      error_type: 'missing',
      error_path_pattern: 'params.items[0].children[1].name',
      error_count_bucket: 2,
      message: '姓名 张三 绝密',
    },
    '0.3.18',
  )
  assert.equal(failed.error_path_pattern, 'params.items[*].children[*].name')
  assert.equal(failed.error_count_bucket, '2-5')
  assert.ok(!JSON.stringify(failed).includes('张三'))
})

test('Telemetry collector：failure-safe，禁用时完全 no-op，emit 异常不上抛', () => {
  let called = 0
  const off = lib.createTelemetryCollector({
    enabled: false,
    pluginVersion: '0.3.18',
    emit: () => {
      called += 1
    },
  })
  off.record('layout_selected', { layout: 'elements', layout_source: 'explicit', page_role: 'content' })
  assert.equal(called, 0)
  const on = lib.createTelemetryCollector({
    enabled: true,
    pluginVersion: '0.3.18',
    emit: () => {
      throw new Error('host sink down')
    },
  })
  assert.doesNotThrow(() =>
    on.record('layout_selected', { layout: 'elements', layout_source: 'explicit', page_role: 'content' }),
  )
  const events = []
  const good = lib.createTelemetryCollector({
    enabled: true,
    pluginVersion: '0.3.18',
    emit: (channel, event) => events.push({ channel, event }),
  })
  good.record('capacity_warning', {
    preset_id: 'corporate-light',
    layout: 'three_column_cards',
    warning_kind: 'capacity',
    capacity: 4,
    input_count_bucket: 7,
    dropped_count_bucket: 3,
    title: '不采集',
  })
  assert.equal(events.length, 1)
  assert.equal(events[0].channel, 'telemetry')
  assert.equal(events[0].event.input_count_bucket, '6-10')
  assert.ok(!JSON.stringify(events[0]).includes('不采集'))
})

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()

test('Telemetry 集成：默认关闭完全 no-op；开启后只发匿名结构事件（无业务文案/路径）', async () => {
  const harness = createHarness(contribution, seed)
  harness.files.set('file:///off-check.pptx', seed)
  harness.files.set('file:///on-check.pptx', seed)
  try {
    // 默认关闭：check(quality) + create 都不应产生 telemetry 事件
    await harness.run('check', {
      ref: 'file:///off-check.pptx',
      plan: JSON.stringify(GOOD_PLAN),
      pages: JSON.stringify(GOOD_PAGES),
      style: 'corporate-light',
      quality: true,
    })
    await harness.run('create', {
      ref: 'file:///off.pptx',
      plan: JSON.stringify(GOOD_PLAN),
      pages: JSON.stringify(GOOD_PAGES),
      style: 'corporate-light',
    })
    assert.equal(harness.events.filter((e) => e.name === 'telemetry').length, 0)

    // 显式 opt-in
    harness.setSettings({ telemetry: { enabled: true } })
    await harness.run('check', {
      ref: 'file:///on-check.pptx',
      plan: JSON.stringify(GOOD_PLAN),
      pages: JSON.stringify(GOOD_PAGES),
      style: 'corporate-light',
      quality: true,
    })
    await harness.run('create', {
      ref: 'file:///on.pptx',
      plan: JSON.stringify(GOOD_PLAN),
      pages: JSON.stringify(GOOD_PAGES),
      style: 'corporate-light',
    })
    const telemetryEvents = harness.events.filter((e) => e.name === 'telemetry').map((e) => e.data)
    const names = telemetryEvents.map((e) => e.event)
    assert.ok(names.includes('quality_gate_result'))
    assert.ok(names.includes('deckplan_created'))
    assert.ok(names.includes('layout_selected'))
    assert.ok(!names.includes('user_correction'))
    for (const event of telemetryEvents) {
      assert.equal(event.schema_version, 1)
      assert.equal(event.plugin_version, '0.3.18')
      const keys = Object.keys(event).sort()
      const allowed = ['event', 'schema_version', 'plugin_version', ...lib.TELEMETRY_EVENT_FIELDS[event.event]].sort()
      assert.deepEqual(keys, allowed)
    }
    const serialized = JSON.stringify(telemetryEvents)
    for (const forbidden of [
      '2025 年度经营复盘',
      '年度经营复盘',
      'file:///',
      'on.pptx',
      'corporate-light-secret',
    ])
      assert.ok(!serialized.includes(forbidden), forbidden)
    // 真实案例标题/正文不应出现
    for (const page of GOOD_PAGES) assert.ok(!serialized.includes(page.title), page.title)
  } finally {
    harness.stop()
  }
})

test('Telemetry 集成：版式参数校验失败记录归一化路径，不含错误文案/标题', async () => {
  const harness = createHarness(contribution, seed)
  harness.setSettings({ telemetry: { enabled: true } })
  try {
    const secretPage = {
      layout: 'org_chart',
      type: 'content',
      title: '绝密组织标题',
      params: { items: [] },
    }
    await assert.rejects(
      harness.run('check', {
        ref: 'file:///bad-layout.pptx',
        pages: JSON.stringify([secretPage]),
        style: 'corporate-light',
      }),
    )
    const events = harness.events.filter((e) => e.name === 'telemetry').map((e) => e.data)
    const failed = events.find((e) => e.event === 'layout_validation_failed')
    assert.ok(failed, JSON.stringify(events))
    assert.equal(failed.layout, 'org_chart')
    assert.equal(failed.error_path_pattern, 'params.items')
    assert.equal(failed.error_count_bucket, '1')
    const serialized = JSON.stringify(events)
    assert.ok(!serialized.includes('绝密组织标题'))
    assert.ok(!serialized.includes('需要至少'))
    assert.ok(!serialized.includes('file:///'))
  } finally {
    harness.stop()
  }
})
