import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate'
import { build } from 'esbuild'
import { createHarness, loadEngine, vendorOps, applyOnPageBytes } from './harness.mjs'

// ─── 纯函数打包（resolveStyle 的同步入口行为） ─────────────────────────

const sharedDir = fileURLToPath(new URL('../src/shared', import.meta.url))
const [designBundle] = (
  await build({
    stdin: {
      contents: "export { resolveStyle } from './design'",
      resolveDir: sharedDir,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  })
).outputFiles
const { resolveStyle } = await import(
  'data:text/javascript;base64,' + Buffer.from(designBundle.text, 'utf8').toString('base64')
)

// ─── 读取层 + 提取函数（与引擎同源，通过 harness vendorOps 打包） ───────

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()
const {
  openPptx,
  collectTemplateEvidence,
  extractStyleFromEvidence,
} = await vendorOps()

const BRAND_THEME_OP = {
  op: 'applyTheme',
  name: 'BrandX',
  colors: {
    dk1: '#111827',
    lt1: '#FFFFFF',
    dk2: '#334155',
    lt2: '#F1F5F9',
    accent1: '#C8102E',
    accent2: '#0F766E',
    accent3: '#D97706',
    accent4: '#7C3AED',
    accent5: '#64748B',
    accent6: '#475569',
    hlink: '#2563EB',
    folHlink: '#954F72',
  },
  majorFont: 'Georgia',
  minorFont: 'Arial',
}

const FIXTURE_PAGES = {
  'light-corporate': [
    { layout: 'cover_typography_hero', type: 'cover', title: '2026 年度经营复盘', subtitle: 'FY26 Q3 · 董事会汇报', kicker: 'CONFIDENTIAL' },
    {
      layout: 'three_column_cards',
      type: 'content',
      title: '三个关键变化',
      items: [
        { value: '+31%', title: '燃油成本', note: '2024 vs 2022' },
        { value: '+18%', title: '人力成本', note: '同比上升' },
        { value: '-22%', title: '即期运价', note: '回落明显' },
      ],
    },
    {
      layout: 'chart_with_insight',
      type: 'data',
      title: '成本结构变化',
      items: [
        { value: '+31%', title: '燃油' },
        { value: '+18%', title: '人力' },
        { value: '12%', title: '其他' },
      ],
      body: ['燃油与人力是主要成本来源'],
    },
  ],
  'dark-brand': [
    { layout: 'cover_dark_minimal', type: 'cover', title: '战略复盘', subtitle: 'Brand Template' },
    {
      layout: 'three_column_cards',
      type: 'content',
      title: '三件事',
      items: [
        { value: '+31%', title: '燃油', note: '上升' },
        { value: '+18%', title: '人力', note: '上升' },
        { value: '-22%', title: '运价', note: '回落' },
      ],
    },
  ],
  'minimal-sparse': [
    { layout: 'title_and_bullets', type: 'content', title: '内部评审说明', body: ['范围与边界', '时间安排', '负责人'] },
    { layout: 'title_and_bullets', type: 'content', title: '制度条款', body: ['第一条', '第二条', '第三条'] },
  ],
}

const FIXTURE_STYLE = {
  'light-corporate': 'corporate-light',
  'dark-brand': 'consulting-navy',
  'minimal-sparse': 'minimal-mono',
}

async function buildFixture(id) {
  const harness = createHarness(contribution, seed)
  const ref = `file:///fixtures/${id}.pptx`
  try {
    await harness.run('create', {
      ref,
      pages: JSON.stringify(FIXTURE_PAGES[id]),
      style: FIXTURE_STYLE[id],
    })
    let bytes = new Uint8Array(harness.files.get(ref))
    if (id === 'dark-brand') {
      const themed = await applyOnPageBytes(bytes, [BRAND_THEME_OP])
      assert.equal(themed.ok, true, themed.error)
      bytes = new Uint8Array(themed.bytes)
    }
    return bytes
  } finally {
    harness.stop()
  }
}

async function extractFromBytes(bytes, templateRef = 'file:///work/template.pptx') {
  const opened = await openPptx(bytes)
  const evidence = collectTemplateEvidence(opened)
  const extracted = extractStyleFromEvidence(evidence, { templateRef })
  return { evidence, extracted }
}

let lightBytes
let darkBytes
let sparseBytes

test('P2-C light-corporate：证据 → 角色推断（theme 候选不替代实际用法）', async () => {
  lightBytes = await buildFixture('light-corporate')
  const { evidence, extracted } = await extractFromBytes(lightBytes)

  // 第一阶段证据
  assert.equal(Object.keys(evidence.theme.colors).length, 12)
  assert.equal(evidence.theme.majorFont, 'Calibri Light')
  assert.deepEqual(
    evidence.backgrounds.map((b) => `${b.attribution}:${b.effective}`),
    ['slide:#FFFFFF', 'slide:#FFFFFF', 'slide:#FFFFFF'],
  )
  const fillOf = (color) => evidence.observedColors.find((e) => e.usage === 'fill' && e.color === color)?.count
  assert.equal(fillOf('#2563EB'), 4)
  assert.equal(fillOf('#F8FAFC'), 3)
  assert.equal(evidence.unsupported.gradientFills, 0)

  // 第二阶段推断
  const { spec, record, confidence, validation } = extracted
  assert.deepEqual(validation.errors, [], JSON.stringify(validation.errors))
  assert.equal(spec.source, 'derived')
  assert.equal(spec.confidence, 'medium')
  assert.equal(confidence, 'medium')
  assert.equal(record.fallbackPreset, 'corporate-light')
  assert.equal(record.roles.bgContent.value, '#FFFFFF')
  assert.equal(record.roles.bgContent.source, 'slideBackground')
  assert.equal(record.roles.bgContent.confidence, 'high')
  assert.equal(record.roles.accent.value, '#2563EB')
  assert.equal(record.roles.accent.source, 'repeatedShape')
  assert.equal(record.roles.accent.confidence, 'medium')
  // theme accent1（seed 主题 #C43E1C）不作为最终主色，但记录在证据/说明里
  assert.equal(evidence.theme.colors.accent1, '#C43E1C')
  assert.ok(!record.roles.accent.value.includes('C43E1C'))
  assert.ok(record.inferenceNotes.some((line) => line.includes('palette.accent') && line.includes('#2563EB')))
  assert.ok(record.inferenceNotes.some((line) => line.includes('#C43E1C')))
  assert.equal(record.roles.inkOnLight.value, '#0B1B33')
  assert.equal(record.roles.inkOnLight.source, 'textStyle')
  assert.equal(record.roles.card.value, '#F8FAFC')
  assert.equal(record.roles.border.value, '#DCE3EC')
  assert.equal(record.roles.accentSoft.source, 'derived')
  assert.equal(record.roles.onAccent.value, '#FFFFFF')
  assert.equal(record.roles.mutedOnLight.value, '#475569')
  // 字体：实际 run 频次优先（theme Calibri 未在文本中使用）
  assert.equal(record.fonts.body.value, 'Microsoft YaHei')
  assert.equal(record.fonts.body.confidence, 'high')
  assert.equal(record.fonts.title.value, 'Arial')
  assert.equal(record.fonts.title.confidence, 'medium')
  // 字号：聚类成功（medium）
  assert.equal(record.scale.source, 'observedSizes')
  assert.equal(record.scale.confidence, 'medium')
  assert.ok(spec.scale.cover >= spec.scale.h1 && spec.scale.h1 >= spec.scale.h2)
  assert.ok(spec.scale.h2 >= spec.scale.body && spec.scale.body >= spec.scale.caption)
  assert.ok(spec.chart?.series?.length === 5, 'fallback 预设 chart 通过校验时应带上')

  // 确定性
  const again = await extractFromBytes(lightBytes)
  assert.deepEqual(again.extracted.spec, extracted.spec)
  assert.deepEqual(again.extracted.record, extracted.record)
  assert.deepEqual(again.extracted.inferenceNotes, extracted.inferenceNotes)
})

test('P2-C dark-brand：accent 取实际形状色 #FFB000，而非 theme accent1 #C8102E', async () => {
  darkBytes = await buildFixture('dark-brand')
  const { evidence, extracted } = await extractFromBytes(darkBytes)
  assert.equal(evidence.theme.colors.accent1, '#C8102E')
  assert.equal(evidence.theme.majorFont, 'Georgia')

  const { spec, record, validation } = extracted
  assert.deepEqual(validation.errors, [], JSON.stringify(validation.errors))
  // 封面深背景 + 内容白背景：bgContent 平局取非首页（内容页背景）
  assert.equal(record.roles.bgContent.value, '#FFFFFF')
  assert.equal(record.roles.bgContent.confidence, 'medium')
  assert.equal(record.roles.bg.value, '#0E1A2B')
  assert.equal(record.roles.bg.confidence, 'high')
  // accent = 实际重复形状色，不是 theme accent1
  assert.equal(record.roles.accent.value, '#FFB000')
  assert.equal(record.roles.accent.source, 'repeatedShape')
  assert.equal(record.roles.accent.confidence, 'medium')
  assert.ok(record.roles.accent.note?.includes('#C8102E'))
  assert.equal(spec.palette.accent, '#FFB000')
  assert.equal(record.roles.inkOnLight.value, '#0E1A2B')
  assert.equal(record.roles.ink.value, '#FFFFFF')
  assert.equal(record.roles.card.value, '#F4F6F8')
  assert.equal(record.roles.border.value, '#D8DEE6')
  // theme Georgia 未出现在实际文本中 → 标题用观察到的次高频字体，并在说明里记录
  assert.equal(record.fonts.body.value, 'Microsoft YaHei')
  assert.equal(record.fonts.title.value, 'Arial')
  assert.ok(record.inferenceNotes.some((line) => line.includes('Georgia')))
  // 字号聚类不满足条件 → fallback 预设（内容背景为浅色 → corporate-light）阶梯
  assert.equal(record.scale.source, 'fallback')
  assert.equal(record.scale.fallbackPreset, 'corporate-light')
  assert.equal(record.fallbackPreset, 'corporate-light')
  // 整体 confidence = 关键角色取最低（medium）
  assert.equal(extracted.confidence, 'medium')
})

test('P2-C minimal-sparse：证据不足的角色全部 fallback，不伪装成提取值', async () => {
  sparseBytes = await buildFixture('minimal-sparse')
  const { evidence, extracted } = await extractFromBytes(sparseBytes)
  assert.equal(evidence.observedColors.filter((e) => e.usage === 'fill').length, 0)
  assert.equal(evidence.observedColors.filter((e) => e.usage === 'stroke').length, 0)

  const { spec, record, validation } = extracted
  assert.deepEqual(validation.errors, [], JSON.stringify(validation.errors))
  assert.equal(record.roles.bgContent.value, '#FFFFFF')
  assert.equal(record.roles.bgContent.confidence, 'high')
  assert.equal(record.roles.inkOnLight.value, '#111111')
  assert.equal(record.roles.inkOnLight.confidence, 'high')
  // accent 没有重复使用证据 → fallback 到 corporate-light，不采信默认 theme accent1
  assert.equal(record.roles.accent.source, 'fallback')
  assert.equal(record.roles.accent.confidence, 'low')
  assert.equal(record.roles.accent.fallbackPreset, 'corporate-light')
  assert.equal(record.roles.accent.value, '#2563EB')
  assert.ok(record.roles.accent.note?.includes('C43E1C'))
  assert.equal(record.roles.card.source, 'fallback')
  assert.equal(record.roles.border.source, 'fallback')
  assert.equal(record.roles.accentSoft.source, 'fallback')
  assert.equal(record.scale.source, 'fallback')
  assert.equal(record.fallbackPreset, 'corporate-light')
  // 整体 confidence = acc​ent low → low
  assert.equal(extracted.confidence, 'low')
  assert.equal(spec.confidence, 'low')
  assert.ok(record.inferenceNotes.some((line) => line.includes('palette.accent: fallback to corporate-light')))
})

test('P2-C 低对比模板：提取原值保留并报校验错误（不自动改色、不 fallback 掩盖）', async () => {
  lightBytes ??= await buildFixture('light-corporate')
  // 把 light-corporate 的正文主文字色 #0B1B33 全换成背景色 #FFFFFF（低对比模板）
  const files = unzipSync(lightBytes)
  for (const name of Object.keys(files)) {
    if (!/^ppt\/slides\/slide\d+\.xml$/.test(name)) continue
    const xml = strFromU8(files[name]).replace(/0B1B33/g, 'FFFFFF')
    files[name] = strToU8(xml)
  }
  const lowContrastBytes = zipSync(files)
  const { extracted } = await extractFromBytes(lowContrastBytes)
  const { spec, validation } = extracted
  assert.equal(spec.palette.inkOnLight, '#FFFFFF')
  const error = validation.errors.find((issue) => issue.path === 'palette.inkOnLight')
  assert.ok(error, JSON.stringify(validation.errors))
  assert.match(error.message, /对比度/)
  assert.equal(spec.palette.inkOnLight, '#FFFFFF', '不应自动改色')

  // 引擎端到端：create 应直接拒绝并指出 role
  const harness = createHarness(contribution, seed)
  try {
    harness.files.set('file:///work/low-contrast.pptx', lowContrastBytes)
    await assert.rejects(
      () =>
        harness.run('create', {
          ref: 'file:///work/low-out.pptx',
          pages: JSON.stringify([{ layout: 'cover_typography_hero', type: 'cover', title: 'T' }]),
          style: JSON.stringify({ template: 'file:///work/low-contrast.pptx' }),
        }),
      /风格校验失败.*palette\.inkOnLight/s,
    )
  } finally {
    harness.stop()
  }
})

test('P2-C 引擎端到端：style:{template} 走 check/create，notes 说明来源；copy 模式明确 warning', async () => {
  lightBytes ??= await buildFixture('light-corporate')
  const harness = createHarness(contribution, seed)
  try {
    const templateRef = 'file:///work/brand-template.pptx'
    harness.files.set(templateRef, lightBytes)
    harness.files.set('file:///work/check-base.pptx', seed)
    const pages = JSON.stringify([
      { layout: 'cover_typography_hero', type: 'cover', title: 'Cover 封面' },
      { layout: 'three_column_cards', type: 'content', title: '内容页', items: [{ title: 'A', note: 'a' }, { title: 'B', note: 'b' }, { title: 'C', note: 'c' }] },
    ])

    // check：返回提取说明 + provenance 摘要，校验通过
    const checked = String(
      await harness.run('check', {
        ref: 'file:///work/check-base.pptx',
        pages,
        style: JSON.stringify({ template: templateRef }),
      }),
    )
    assert.match(checked, /模板风格提取：file:\/\/\/work\/brand-template\.pptx（confidence medium；fallback 预设 corporate-light）/)
    assert.match(checked, /模板提取证据：/)
    assert.match(checked, /风格来源：模板 file:\/\/\/work\/brand-template\.pptx（fallback 预设 corporate-light）/)
    assert.match(checked, /字体解析/)
    assert.ok(!/error style:/.test(checked))

    // create：生成的 deck 使用提取出的颜色/字体
    const outRef = 'file:///work/from-template.pptx'
    const created = await harness.run('create', {
      ref: outRef,
      pages,
      style: JSON.stringify({ template: templateRef, boxes: { card: {} } }),
    })
    assert.ok(created.notes.some((note) => note.startsWith('模板风格提取：')))
    assert.ok(created.notes.some((note) => note.includes('风格来源：模板')))
    assert.ok(created.notes.some((note) => note.includes('忽略：boxes(template)')))
    const reopened = await openPptx(harness.files.get(outRef))
    const xml = reopened.archive.readText('ppt/slides/slide2.xml') ?? ''
    assert.match(xml, /2563EB/i, '应写入提取出的 accent #2563EB')

    // templateRef + style.template：允许复制并明确 warning（不静默忽略）
    const copyRef = 'file:///work/copied-template.pptx'
    const copied = await harness.run('create', {
      ref: copyRef,
      templateRef,
      style: JSON.stringify({ template: templateRef }),
    })
    assert.equal(copied.templateRef, templateRef)
    assert.deepEqual(harness.files.get(copyRef), lightBytes, 'copy 模式保持模板原字节')
    assert.ok(
      copied.notes.some(
        (note) => note.includes('视觉风格提取自') && note.includes('文档结构来自') && note.includes('copy 模式不重新应用'),
      ),
    )
  } finally {
    harness.stop()
  }
})

test('P2-C 同步入口：未解析的 style:{template} 给出明确错误（需引擎读取模板）', () => {
  const resolved = resolveStyle({ template: 'file:///work/template.pptx' }, true)
  assert.ok(resolved.validation.errors.some((e) => e.path === 'style' && e.message.includes('style.template 需要')))
})
