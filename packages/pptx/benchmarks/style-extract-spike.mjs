// ─── P2-C0：模板风格提取可行性 Spike ──────────────────────────────────
//
// 目的：在实现 styleFromTemplate 之前，用 3 个代表性模板验证现有读取层
// （openPptx / parseTheme / slide&layout&master 读取）能否可靠拿到关键证据：
//   1. theme 颜色（clrScheme）与 major/minor 字体；
//   2. master / layout / slide 的明确背景（含继承与归属）；
//   3. 普通 shape 的明确 fill（含 stroke / 非 solid 填充的可得性）；
//   4. 文本 run 的明确字体、字号、颜色（含 theme 色引用解析）。
//
// 输出：benchmarks/.render/style-extract/c0-evidence.json（gitignore 产物）
//       + 控制台能力摘要。报告见 docs/pptx-style-p2-c0-report.md。
//
// 用法：node benchmarks/style-extract-spike.mjs

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate'
import { createHarness, loadEngine, vendorOps, applyOnPageBytes } from '../tests/harness.mjs'

const outDir = new URL('./.render/style-extract/', import.meta.url)
await mkdir(outDir, { recursive: true })

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const engine = await loadEngine()
const { openPptx, parseTheme } = await vendorOps()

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

const FIXTURES = [
  {
    id: 'light-corporate',
    label: '浅色商务模板（默认主题 + 显式形状/文本色）',
    style: 'corporate-light',
    pages: [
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
  },
  {
    id: 'dark-brand',
    label: '深色 + 品牌覆盖模板（主题 accent1/字体 与实际形状色不一致）',
    style: 'consulting-navy',
    theme: BRAND_THEME_OP,
    pages: [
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
  },
  {
    id: 'minimal-sparse',
    label: '极简稀疏模板（少形状、少强调色证据，验证 fallback 触发条件）',
    style: 'minimal-mono',
    pages: [
      { layout: 'title_and_bullets', type: 'content', title: '内部评审说明', body: ['范围与边界', '时间安排', '负责人'] },
      { layout: 'title_and_bullets', type: 'content', title: '制度条款', body: ['第一条', '第二条', '第三条'] },
    ],
  },
]

async function buildFixture(fixture) {
  const harness = createHarness(engine, seed)
  const ref = `file:///spike/${fixture.id}.pptx`
  try {
    await harness.run('create', {
      ref,
      pages: JSON.stringify(fixture.pages),
      style: fixture.style,
    })
    let bytes = new Uint8Array(harness.files.get(ref))
    if (fixture.theme) {
      const result = await applyOnPageBytes(bytes, [fixture.theme])
      if (!result.ok) throw new Error(`${fixture.id}: applyTheme 失败 — ${result.error}`)
      bytes = new Uint8Array(result.bytes)
    }
    return bytes
  } finally {
    harness.stop()
  }
}

function normColor(value) {
  if (typeof value !== 'string') return null
  const hex = value.trim().toUpperCase()
  if (/^#[0-9A-F]{6}$/.test(hex)) return { base: hex, alpha: false }
  if (/^#[0-9A-F]{8}$/.test(hex)) return { base: hex.slice(0, 7), alpha: true }
  return null
}

function bump(map, key) {
  map.set(key, (map.get(key) ?? 0) + 1)
}

function sortedEntries(map) {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .map(([key, count]) => ({ key, count }))
}

function bgFromXml(xml) {
  if (!xml) return null
  const block = /<p:bg>[\s\S]*?<\/p:bg>/.exec(xml)?.[0]
  if (!block) return null
  const solid = /<a:srgbClr val="([0-9A-Fa-f]{6})"/.exec(block)
  if (solid) return { kind: 'solid', color: `#${solid[1].toUpperCase()}` }
  if (/<a:gradFill/.test(block)) return { kind: 'gradient', color: null }
  if (/<a:noFill/.test(block)) return { kind: 'none', color: null }
  return { kind: 'other', color: null }
}

async function probe(bytes) {
  const opened = await openPptx(bytes)
  const archive = opened.archive
  const partText = (path) => (path ? archive.readText(path) : undefined)

  // 1) Theme
  const themePath = [...archive.entries.keys()].find((name) => /^ppt\/theme\/theme\d+\.xml$/.test(name))
  const themeXml = themePath ? archive.readText(themePath) : null
  const parsedTheme = themeXml ? parseTheme(themeXml) : null
  const theme = {
    part: themePath ?? null,
    colors: parsedTheme?.colors ?? {},
    majorFont: parsedTheme?.majorFont ?? null,
    minorFont: parsedTheme?.minorFont ?? null,
    majorEaFont: parsedTheme?.majorEaFont ?? null,
    minorEaFont: parsedTheme?.minorEaFont ?? null,
  }

  // 2/3/4) slides
  const observed = {
    fills: new Map(),
    strokes: new Map(),
    textColors: new Map(),
    fonts: new Map(),
    implicitFonts: new Map(),
    sizes: new Map(),
    alphaColors: new Map(),
  }
  const unsupported = { gradientFills: 0, otherFills: 0, charts: 0, tables: 0, pictures: 0 }
  const backgrounds = []
  const slides = []

  for (const [index, slide] of opened.deck.slides.entries()) {
    const slideXml = partText(slide.path)
    const layoutXml = partText(slide.layoutPath)
    const masterXml = partText(slide.masterPath)
    const own = bgFromXml(slideXml)
    const layoutBg = bgFromXml(layoutXml)
    const masterBg = bgFromXml(masterXml)
    const attribution = own ? 'slide' : layoutBg ? 'layout' : masterBg ? 'master' : 'none'
    backgrounds.push({
      slide: index,
      effective: slide.background ?? null,
      bgOwn: slide.bgOwn ?? false,
      attribution,
      own,
      layout: layoutBg,
      master: masterBg,
    })

    let fillCount = 0
    let textRunCount = 0
    for (const element of slide.elements) {
      if (element.type === 'shape') {
        if (element.fill) fillCount += 1
        if (element.fill?.type === 'solid') {
          const c = normColor(element.fill.color)
          if (c) {
            bump(observed.fills, c.base)
            if (c.alpha) bump(observed.alphaColors, `${c.base}#alpha`)
          }
        } else if (element.fill?.type === 'gradient') unsupported.gradientFills += 1
        else if (element.fill && element.fill.type !== 'none') unsupported.otherFills += 1
        if (element.stroke?.fill?.type === 'solid') {
          const c = normColor(element.stroke.fill.color)
          if (c) {
            bump(observed.strokes, c.base)
            if (c.alpha) bump(observed.alphaColors, `${c.base}#alpha`)
          }
        }
      } else if (element.type === 'chart') unsupported.charts += 1
      else if (element.type === 'table') unsupported.tables += 1
      else if (element.type === 'picture') unsupported.pictures += 1

      const paragraphs = element.text?.paragraphs
      if (!Array.isArray(paragraphs)) continue
      for (const paragraph of paragraphs) {
        for (const run of paragraph.runs ?? []) {
          if (!run || typeof run.text !== 'string' || !run.text.trim()) continue
          textRunCount += 1
          const c = normColor(run.color)
          if (c) {
            bump(observed.textColors, c.base)
            if (c.alpha) bump(observed.alphaColors, `${c.base}#alpha`)
          }
          if (typeof run.fontFamily === 'string' && run.fontFamily.trim()) {
            bump(observed.fonts, run.fontFamily.trim())
            if (run.fontImplicit || run.styleSrc?.fontFamily === 'theme minor' || run.styleSrc?.fontFamily === 'theme major')
              bump(observed.implicitFonts, run.fontFamily.trim())
          }
          if (typeof run.fontSize === 'number' && run.fontSize > 0) bump(observed.sizes, String(run.fontSize))
        }
      }
    }
    slides.push({
      index,
      layoutPath: slide.layoutPath ?? null,
      masterPath: slide.masterPath ?? null,
      background: slide.background ?? null,
      bgOwn: slide.bgOwn ?? false,
      backgroundAttribution: attribution,
      elements: slide.elements.length,
      fillElements: fillCount,
      textRuns: textRunCount,
    })
  }

  // theme color refs resolution check：统计 slide xml 里是否仍有 schemeClr（读取层已解析成 hex 时这里只作证据）
  const schemeRefs = opened.deck.slides.reduce((sum, slide) => {
    const xml = partText(slide.path) ?? ''
    return sum + (xml.match(/<a:schemeClr\b/g)?.length ?? 0)
  }, 0)

  return {
    theme,
    slides,
    backgrounds,
    observed: {
      fills: sortedEntries(observed.fills),
      strokes: sortedEntries(observed.strokes),
      textColors: sortedEntries(observed.textColors),
      fonts: sortedEntries(observed.fonts),
      implicitFonts: sortedEntries(observed.implicitFonts),
      sizes: sortedEntries(observed.sizes),
      alphaColors: sortedEntries(observed.alphaColors),
    },
    unsupported,
    schemeRefs,
  }
}


// ─── 额外能力探针（现有读取层能拿到什么，用于冻结第一版支持范围） ────

const bgXmlOf = (color) =>
  `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>`

function editZip(bytes, mutate) {
  const files = unzipSync(bytes)
  mutate(files)
  return zipSync(files)
}

async function probeCapabilities(baseBytes) {
  const capabilities = {}

  // A) 背景继承与归属：slide 显式 / layout 显式 / master 显式
  const stripSlideBg = (xml) => xml.replace(/<p:bg>[\s\S]*?<\/p:bg>/, '')
  const withMasterBg = editZip(baseBytes, (files) => {
    const slidePath = 'ppt/slides/slide1.xml'
    files[slidePath] = strToU8(stripSlideBg(strFromU8(files[slidePath])))
    files['ppt/slideMasters/slideMaster1.xml'] = strToU8(
      strFromU8(files['ppt/slideMasters/slideMaster1.xml']).replace('<p:spTree>', bgXmlOf('111111') + '<p:spTree>'),
    )
  })
  const openedMaster = await openPptx(withMasterBg)
  const sMaster = openedMaster.deck.slides[0]
  capabilities.backgroundInheritance = {
    masterOnly: {
      effective: sMaster.background ?? null,
      attribution: bgFromXml(openedMaster.archive.readText(sMaster.layoutPath ?? ''))
        ? 'layout'
        : bgFromXml(openedMaster.archive.readText(sMaster.masterPath ?? ''))
          ? 'master'
          : 'none',
    },
  }
  const withLayoutBg = editZip(withMasterBg, (files) => {
    files['ppt/slideLayouts/slideLayout1.xml'] = strToU8(
      strFromU8(files['ppt/slideLayouts/slideLayout1.xml']).replace('<p:spTree>', bgXmlOf('222222') + '<p:spTree>'),
    )
  })
  const openedLayout = await openPptx(withLayoutBg)
  const sLayout = openedLayout.deck.slides[0]
  capabilities.backgroundInheritance.layoutOverridesMaster = {
    effective: sLayout.background ?? null,
    attribution: bgFromXml(openedLayout.archive.readText(sLayout.layoutPath ?? '')) ? 'layout' : 'none',
  }

  // B) 主题色引用 + lumMod/lumOff 解析、alpha 保留、渐变填充表示（作用在 slide2 的卡片/描边上）
  let themeRefResolved = null
  let alphaKept = null
  let gradientShape = null
  let probeNote = null
  let resolvedRunColor = null
  try {
    let replacedTheme = false
    let replacedAlpha = false
    let replacedGradient = false
    let replacedRunTheme = false
    const modified = editZip(baseBytes, (files) => {
      let xml = strFromU8(files['ppt/slides/slide2.xml'] ?? files['ppt/slides/slide1.xml'])
      const cardFill = /<a:solidFill><a:srgbClr val="F8FAFC"\/><\/a:solidFill>/
      const strokePattern = /<a:ln\b[^>]*><a:solidFill><a:srgbClr val="([0-9A-F]{6})"\/><\/a:solidFill>/
      if (cardFill.test(xml)) {
        // 主题引用：accent1 + lumMod 60000 / lumOff 40000（应是比 accent1 更浅的颜色）
        xml = xml.replace(
          cardFill,
          '<a:solidFill><a:schemeClr val="accent1"><a:lumMod val="60000"/><a:lumOff val="40000"/></a:schemeClr></a:solidFill>',
        )
        replacedTheme = true
        // 渐变：把另一处卡片填充换成渐变（若还有同色填充）
        if (cardFill.test(xml)) {
          xml = xml.replace(
            cardFill,
            '<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="2563EB"/></a:gs><a:gs pos="100000"><a:srgbClr val="0F766E"/></a:gs></a:gsLst><a:lin ang="0" scaled="1"/></a:gradFill>',
          )
          replacedGradient = true
        }
      }
      // 文本 run 的主题色引用（验证 run 颜色也被解析成最终 hex）
      let replacedRunTheme = false
      const runColorPattern = /(<a:rPr[^>]*>)([\s\S]*?)<a:solidFill><a:srgbClr val="[0-9A-F]{6}"\/><\/a:solidFill>/
      if (runColorPattern.test(xml)) {
        xml = xml.replace(
          runColorPattern,
          '$1$2<a:solidFill><a:schemeClr val="accent1"/></a:solidFill>',
        )
        replacedRunTheme = true
      }
      // alpha：给描边色加 alpha 50000
      if (strokePattern.test(xml)) {
        xml = xml.replace(
          /<a:ln\b([^>]*)><a:solidFill><a:srgbClr val="([0-9A-F]{6})"\/><\/a:solidFill>/,
          '<a:ln$1><a:solidFill><a:srgbClr val="$2"><a:alpha val="50000"/></a:srgbClr></a:solidFill>',
        )
        replacedAlpha = true
      }
      files['ppt/slides/slide2.xml'] = strToU8(xml)
    })
    const opened = await openPptx(modified)
    const slide = opened.deck.slides[1] ?? opened.deck.slides[0]
    const fills = slide.elements.filter((e) => e.type === 'shape' && e.fill).map((e) => e.fill)
    themeRefResolved = fills.find((f) => f.type === 'solid' && f.color && f.color !== '#F8FAFC' && f.color !== '#2563EB') ?? null
    alphaKept =
      slide.elements
        .filter((e) => e.type === 'shape' && e.stroke?.fill)
        .map((e) => e.stroke.fill.color)
        .find((c) => typeof c === 'string' && c.length === 9) ?? null
    gradientShape = slide.elements
      .filter((e) => e.type === 'shape' && e.fill && e.fill.type !== 'solid')
      .map((e) => e.fill)[0] ?? null
    resolvedRunColor =
      slide.elements
        .filter((e) => e.type === 'text')
        .flatMap((e) => e.text?.paragraphs?.flatMap((para) => para.runs ?? []) ?? [])
        .map((run) => run.color)
        .find((c) => typeof c === 'string' && c.toUpperCase() === '#C43E1C') ?? null
    probeNote = {
      replacedTheme,
      replacedAlpha,
      replacedGradient,
      replacedRunTheme,
      resolvedRunColor,
      themeAccent1: evidence['light-corporate']?.theme?.colors?.accent1 ?? null,
      fills: fills.slice(0, 6),
    }
  } catch (error) {
    capabilities.probeError = String(error?.message ?? error)
  }
  capabilities.themeReference = {
    ...(capabilities.themeReference ?? {}),
    resolvedFill: themeRefResolved,
    resolvedRunColor,
  }
  capabilities.alpha = { strokeColor: alphaKept }
  capabilities.gradient = { representation: gradientShape }
  capabilities.probeNote = probeNote
  capabilities.themeReference = {
    ...(capabilities.themeReference ?? {}),
    resolvedFill: themeRefResolved,
    resolvedRunColor,
  }
  capabilities.alpha = { strokeColor: alphaKept }
  capabilities.gradient = { representation: gradientShape }

  return capabilities
}

const evidence = {}
let capabilityEvidence = null
for (const fixture of FIXTURES) {
  const bytes = await buildFixture(fixture)
  evidence[fixture.id] = {
    label: fixture.label,
    bytes: bytes.byteLength,
    ...(await probe(bytes)),
  }
  if (fixture.id === 'light-corporate') capabilityEvidence = await probeCapabilities(bytes)
}

const summary = FIXTURES.map((fixture) => {
  const e = evidence[fixture.id]
  return {
    fixture: fixture.id,
    themeColors: Object.keys(e.theme.colors).length,
    themeFonts: `${e.theme.majorFont ?? '-'} / ${e.theme.minorFont ?? '-'}`,
    slideBackgrounds: e.backgrounds.map((b) => `${b.attribution}:${b.effective?.color ?? 'none'}${b.bgOwn ? '(own)' : ''}`).join(' '),
    fillColors: e.observed.fills.length,
    textColors: e.observed.textColors.length,
    fonts: e.observed.fonts.map((f) => `${f.key}×${f.count}`).join(' '),
    sizes: e.observed.sizes.map((s) => `${s.key}×${s.count}`).join(' '),
    unsupported: e.unsupported,
  }
})

await writeFile(
  new URL('c0-evidence.json', outDir),
  `${JSON.stringify({ capabilities: capabilityEvidence, fixtures: evidence }, null, 2)}\n`,
  'utf8',
)
console.log(JSON.stringify(summary, null, 2))
console.log('capabilities:', JSON.stringify(capabilityEvidence, null, 2))
console.log('C0 evidence → packages/pptx/benchmarks/.render/style-extract/c0-evidence.json')
