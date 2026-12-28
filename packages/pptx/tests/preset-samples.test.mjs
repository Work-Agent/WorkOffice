import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createHarness, loadEngine, slideXmlOf, vendorOps } from './harness.mjs'
import {
  STYLE_SAMPLE_PAGES,
  STYLE_SAMPLE_PRESET_IDS,
  OLD_PRESET_IDS,
  NEW_PRESET_IDS,
} from './fixtures/style-sample-pages.mjs'

// ─── 纯函数打包（与页面/引擎同源） ────────────────────────────────────

const sharedDir = fileURLToPath(new URL('../src/shared', import.meta.url))
const [bundle] = (
  await build({
    stdin: {
      contents: [
        "export { expandDeck, resolveStyle } from './design'",
        "export { STYLE_PRESETS, findPreset, presetColors } from './styles'",
        "export { resolveFonts } from './fonts'",
        "export { contrastRatio } from './color'",
        "export { normalizeHex } from './style-spec'",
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
const { expandDeck, STYLE_PRESETS, findPreset, presetColors, resolveFonts, contrastRatio, normalizeHex } = lib

const presetOf = (id) => {
  const preset = findPreset(id)
  assert.ok(preset, `预设不存在：${id}`)
  return preset
}

// 展开后的所有颜色（shape fill/stroke + text run color）
function collectColors(page) {
  const colors = []
  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (!value || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      if ((key === 'fill' || key === 'color') && typeof child === 'string') colors.push(child)
      else if (key === 'stroke' && child && typeof child === 'object' && typeof child.color === 'string')
        colors.push(child.color)
      else visit(child)
    }
  }
  visit(page.elements)
  return colors
}

function collectFonts(page) {
  const fonts = []
  for (const element of page.elements ?? []) {
    if (element.type !== 'text') continue
    for (const paragraph of element.paragraphs ?? [])
      for (const run of paragraph.runs ?? []) if (run.font) fonts.push(run.font)
  }
  return fonts
}

// ─── L1：StyleSpec 展开层 ─────────────────────────────────────────────

test('L1：10 套预设 × 5 类样板页展开合法，颜色与字体全部来自 StyleSpec', () => {
  for (const id of STYLE_SAMPLE_PRESET_IDS) {
    const preset = presetOf(id)
    const deck = expandDeck(STYLE_SAMPLE_PAGES, id)
    assert.deepEqual(deck.validation.errors, [], `${id} validation errors`)
    assert.deepEqual(deck.validation.warnings, [], `${id} validation warnings`)

    // 页面背景角色：cover/closing = bg，其余 = bgContent（P1 预设未定义 backgrounds）
    assert.deepEqual(
      deck.pages.map((page) => normalizeHex(page.background)),
      [preset.palette.bg, preset.palette.bgContent, preset.palette.bgContent, preset.palette.bgContent, preset.palette.bg],
      `${id} 页面背景角色`,
    )

    const palette = new Set(presetColors(preset).map((hex) => normalizeHex(hex)))
    const fonts = resolveFonts(preset)
    const allowedFonts = new Set([
      fonts.title.written,
      fonts.title.writtenCjk,
      fonts.body.written,
      fonts.body.writtenCjk,
    ])

    for (const [index, page] of deck.pages.entries()) {
      const layout = STYLE_SAMPLE_PAGES[index].layout
      for (const color of collectColors(page)) {
        const hex = normalizeHex(color)
        assert.ok(hex && palette.has(hex), `${id} / ${layout}: 颜色 ${color} 不在 StyleSpec 调色板里`)
      }
      for (const font of collectFonts(page))
        assert.ok(allowedFonts.has(font), `${id} / ${layout}: 字体 ${font} 不是 StyleSpec 解析结果`)
      for (const bad of ['Helvetica Neue', 'Inter', 'PingFang SC'])
        assert.ok(!collectFonts(page).includes(bad), `${id} / ${layout}: 不应写出旧名牌 ${bad}`)
    }
  }
})

test('L1：图表配色 — 非原生按系列色循环且标签可读；原生页不画柱（由 Writer 写入）', () => {
  const chartPage = STYLE_SAMPLE_PAGES[2]
  const nonNative = { ...chartPage, nativeChart: false }
  const chartless = { ...chartPage }
  delete chartless.nativeChart

  for (const id of STYLE_SAMPLE_PRESET_IDS) {
    const preset = presetOf(id)
    const series = preset.chart?.series ?? []
    const deck = expandDeck([nonNative], id)
    assert.deepEqual(deck.validation.errors, [])
    const page = deck.pages[0]

    // 柱子：按 chart.series 顺序循环；旧 6 套没有 chart.series → 回落单一 accent
    const expected = chartPage.items.map((_, i) =>
      series.length > 0 ? normalizeHex(series[i % series.length]) : normalizeHex(preset.palette.accent),
    )
    // 柱子位于图表区（y > 200、有一定高度）；页眉装饰线/色块（y 在顶部）不算柱
    const bars = page.elements.filter(
      (el) =>
        el.type === 'shape' &&
        expected.includes(normalizeHex(el.fill)) &&
        el.y > 200 &&
        el.h > 8,
    )
    assert.deepEqual(
      bars.map((el) => normalizeHex(el.fill)),
      expected,
      `${id} 柱状图系列色`,
    )

    // 数据标签：对内容页背景保持可读（≥ 4.5，与 layout readableText 规则一致）
    const labels = page.elements.filter(
      (el) =>
        el.type === 'text' &&
        ['+31%', '+18%', '+12%'].includes(el.paragraphs?.[0]?.runs?.[0]?.text),
    )
    assert.equal(labels.length, 3, `${id} 数据标签数量`)
    for (const label of labels) {
      const color = normalizeHex(label.paragraphs[0].runs[0].color)
      const ratio = contrastRatio(color, preset.palette.bgContent)
      assert.ok(ratio !== null && ratio >= 4.5, `${id} 标签 ${color} 对比度 ${ratio}`)
    }

    // 原生图表页：元素层不画柱（由 addChart 后处理写入），区别于非原生
    const nativeDeck = expandDeck([chartPage], id)
    const nativePage = nativeDeck.pages[0]
    const nativeBars = nativePage.elements.filter(
      (el) => el.type === 'shape' && (series.length === 0 || normalizeHex(el.fill) === normalizeHex(series[0])) && el.h > 40,
    )
    assert.equal(nativeBars.length, 0, `${id} 原生图表页不应有柱形 shape`)
    // 未指定 nativeChart 的普通页面（chartless）与 nativeChart 页一样走元素层回退
    const plainDeck = expandDeck([chartless], id)
    assert.equal(plainDeck.validation.errors.length, 0)
  }
})

// ─── 引擎产物（L1 OOXML + L2/L3 几何审计共用） ────────────────────────

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()
const deckCache = new Map()

async function sampleDeckBytes(id) {
  const cached = deckCache.get(id)
  if (cached) return cached
  const harness = createHarness(contribution, seed)
  const ref = `file:///work/style-sample-${id}.pptx`
  try {
    await harness.run('create', { ref, pages: JSON.stringify(STYLE_SAMPLE_PAGES), style: id })
    const bytes = harness.files.get(ref)
    assert.ok(bytes, `${id} 未产出字节`)
    const copy = new Uint8Array(bytes)
    deckCache.set(id, copy)
    return copy
  } finally {
    harness.stop()
  }
}

async function chartXmlOf(bytes) {
  const { unzipSync, strFromU8 } = await import('fflate')
  const files = unzipSync(bytes)
  const name = Object.keys(files).find((path) => /^ppt\/charts\/chart\d+\.xml$/.test(path))
  return name ? strFromU8(files[name]) : ''
}

test('L1：引擎产物 OOXML — 背景色 / 字体 / 原生图表系列色写入正确', async () => {
  for (const id of STYLE_SAMPLE_PRESET_IDS) {
    const preset = presetOf(id)
    const bytes = await sampleDeckBytes(id)
    const expect = (hex) => new RegExp(hex.replace('#', ''), 'i')

    const coverXml = slideXmlOf(bytes, 1)
    const contentXml = slideXmlOf(bytes, 2)
    const closingXml = slideXmlOf(bytes, 5)
    assert.match(coverXml, expect(preset.palette.bg), `${id} 封面背景`)
    assert.match(contentXml, expect(preset.palette.bgContent), `${id} 内容页背景`)
    assert.match(closingXml, expect(preset.palette.bg), `${id} 结尾背景`)

    const fonts = resolveFonts(preset)
    assert.match(contentXml, new RegExp(fonts.body.writtenCjk.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `${id} 正文字体写入`)
    assert.ok(!/Helvetica Neue|Inter|PingFang SC/.test(coverXml + contentXml), `${id} 不应写出旧名牌`)

    const chartXml = await chartXmlOf(bytes)
    assert.ok(chartXml.length > 0, `${id} 原生图表 XML 缺失`)
    if (preset.chart?.series?.length) {
      const [first, second] = preset.chart.series
      assert.match(chartXml, expect(first), `${id} 原生图表应写系列色 ${first}`)
      // 记录的既有行为：单系列图表只消费 colorScheme[0]，第二色不会出现在当前 chart_with_insight
      assert.ok(!expect(second).test(chartXml), `${id} 单系列原生图表不应出现第二个系列色`)
    } else {
      // 旧 6 套：缺省不写 spPr 颜色（交给 PowerPoint 自动配色），保持历史输出
      assert.ok(!/<c:spPr><a:solidFill>/i.test(chartXml), `${id} 旧预设原生图表应保持默认配色`)
    }
  }
})

// 人工确认过的既有固定版式几何行为（不是因为新增预设临时放宽）：
// - two_column_comparison：大数字盒（value）与说明盒（note）在部分字号组合下轻微相交（overlap / warning），
//   属于 P0 之前既有 layout 几何，记录待 P3 版式打磨；P1 不改版式几何。
const ALLOWED_FINDINGS = [
  { layout: 'two_column_comparison', code: 'overlap', level: 'warning' },
]

function isAllowed(layout, finding) {
  return ALLOWED_FINDINGS.some(
    (item) => item.layout === layout && item.code === finding.code && item.level === finding.level,
  )
}

async function auditSampleDeck(bytes) {
  const { openPptx, buildRenderSlide, EMU_PER_PX_96, auditSlideFindings } = await vendorOps()
  const opened = await openPptx(bytes)
  const fitWidthPx = opened.deck.size.cx / EMU_PER_PX_96
  const perSlide = []
  for (const [index, slide] of opened.deck.slides.entries()) {
    const rendered = buildRenderSlide(slide, opened.deck.size, { fitWidthPx, slideNo: index + 1 })
    perSlide.push(auditSlideFindings(rendered, (id) => id))
  }
  return perSlide
}

test('L2/L3：几何审计只允许显式记录的既有结构；新预设不得引入新发现或文本溢出', async () => {
  const observed = new Map() // presetId -> Set(layout:code:level)
  for (const id of STYLE_SAMPLE_PRESET_IDS) {
    const bytes = await sampleDeckBytes(id)
    const perSlide = await auditSampleDeck(bytes)
    const seen = new Set()
    assert.equal(perSlide.length, STYLE_SAMPLE_PAGES.length, `${id} 页数`)
    for (const [index, findings] of perSlide.entries()) {
      const layout = STYLE_SAMPLE_PAGES[index].layout
      for (const finding of findings) {
        // L3 硬门槛：任何文本溢出都直接失败
        assert.ok(
          !String(finding.code).startsWith('text_overflow'),
          `${id} / ${layout}: 文字溢出 ${finding.code} — ${finding.message}`,
        )
        assert.ok(
          isAllowed(layout, finding),
          `${id} / ${layout}: 未记录的几何发现 ${finding.code}/${finding.level} — ${finding.message}`,
        )
        seen.add(`${layout}:${finding.code}:${finding.level}`)
      }
    }
    observed.set(id, seen)
  }

  // 允许项必须先在旧预设上真实出现过（防止为了让新预设过关而临时加规则）
  const oldObserved = new Set()
  for (const id of OLD_PRESET_IDS) for (const key of observed.get(id)) oldObserved.add(key)
  for (const item of ALLOWED_FINDINGS) {
    assert.ok(
      oldObserved.has(`${item.layout}:${item.code}:${item.level}`),
      `允许项 ${item.layout}:${item.code}:${item.level} 没有在旧预设上观察到，不能作为既有结构`,
    )
  }
  // 新预设的发现集合必须 ⊆ 旧预设已观察集合（几何行为复用现有版式）
  for (const id of NEW_PRESET_IDS) {
    for (const key of observed.get(id))
      assert.ok(oldObserved.has(key), `${id} 出现了旧预设没有的几何发现 ${key}`)
  }
})

test('L3：压力样例（长标题/长正文/长卡片说明）在 10 套预设下都不溢出', async () => {
  const STRESS_PAGES = [
    {
      layout: 'title_and_bullets',
      type: 'content',
      title: '一个比较长的中文标题用来测试标题在版式里是否会发生文字溢出或换行过多的问题',
      body: [
        '第一条比较长的正文说明文字用于压力测试文字是否会溢出文本框边界',
        '第二条正文说明同样偏长用来检查行高与换行结果',
        '第三条要点',
        '第四条要点',
      ],
    },
    {
      layout: 'three_column_cards',
      type: 'content',
      title: '卡片压力测试',
      items: [
        { value: '123,456', title: '较长卡片标题一', note: '这是一段比较长的卡片说明文字用于检查卡片内文字是否溢出' },
        { value: '12%', title: '卡片二', note: '说明文字长度中等用于检查换行' },
        { value: '9.8%', title: '卡片三', note: '简短说明' },
      ],
    },
  ]
  const { openPptx, buildRenderSlide, EMU_PER_PX_96, auditSlideFindings } = await vendorOps()
  for (const id of STYLE_SAMPLE_PRESET_IDS) {
    const harness = createHarness(contribution, seed)
    const ref = `file:///work/style-stress-${id}.pptx`
    try {
      await harness.run('create', { ref, pages: JSON.stringify(STRESS_PAGES), style: id })
      const opened = await openPptx(harness.files.get(ref))
      const fitWidthPx = opened.deck.size.cx / EMU_PER_PX_96
      for (const [index, slide] of opened.deck.slides.entries()) {
        const rendered = buildRenderSlide(slide, opened.deck.size, { fitWidthPx, slideNo: index + 1 })
        const findings = auditSlideFindings(rendered, (x) => x)
        for (const finding of findings) {
          assert.ok(
            !String(finding.code).startsWith('text_overflow'),
            `${id} / ${STRESS_PAGES[index].layout}: 压力样例文字溢出 — ${finding.message}`,
          )
          assert.ok(
            isAllowed(STRESS_PAGES[index].layout, finding),
            `${id} / ${STRESS_PAGES[index].layout}: 压力样例出现未记录发现 ${finding.code} — ${finding.message}`,
          )
        }
      }
    } finally {
      harness.stop()
    }
  }
})

// 供参考：确保 10 套预设的 StyleSpec 数据源与样板预设列表一致
test('L1：样板列表与 STYLE_PRESETS 一致（10 套）', () => {
  assert.deepEqual(
    STYLE_PRESETS.map((p) => p.id),
    STYLE_SAMPLE_PRESET_IDS,
  )
})
