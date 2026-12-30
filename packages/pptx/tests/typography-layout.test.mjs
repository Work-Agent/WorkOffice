import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createHarness, loadEngine, vendorOps } from './harness.mjs'
import { LAYOUT_SAMPLE_PAGES, COVERAGE_PRESETS } from './fixtures/layout-sample-pages.mjs'
import { STYLE_SAMPLE_PAGES, STYLE_SAMPLE_PRESET_IDS } from './fixtures/style-sample-pages.mjs'

const sharedDir = fileURLToPath(new URL('../src/shared', import.meta.url))
const [bundle] = (
  await build({
    stdin: {
      contents: "export { typographyLayoutFindings, typographySourceFindings } from './typography-layout'",
      resolveDir: sharedDir,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  })
).outputFiles
const { typographyLayoutFindings, typographySourceFindings } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.text, 'utf8').toString('base64')
)

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()
const { openPptx, buildRenderSlide, EMU_PER_PX_96 } = await vendorOps()

async function createAndInspect(pages, style) {
  const harness = createHarness(contribution, seed)
  const ref = 'file:///typo-layout.pptx'
  try {
    await harness.run('create', { ref, pages: JSON.stringify(pages), style })
    const opened = await openPptx(harness.files.get(ref))
    const fitWidthPx = opened.deck.size.cx / EMU_PER_PX_96
    return opened.deck.slides.map((slide, index) =>
      typographyLayoutFindings(
        buildRenderSlide(slide, opened.deck.size, { fitWidthPx, slideNo: index + 1 }),
        (id) => id,
      ),
    )
  } finally {
    harness.stop()
  }
}

test('P0-A2 文本几何：基于实际文字区域的碰撞与标题孤字（容器重叠但文字不重叠不误报）', async () => {
  const separated = [
    {
      elements: [
        {
          type: 'text',
          x: 100,
          y: 100,
          w: 300,
          h: 120,
          valign: 'top',
          paragraphs: [{ runs: [{ text: '上方文字', sizePt: 18, color: '#000000' }] }],
        },
        {
          type: 'text',
          x: 150,
          y: 190,
          w: 300,
          h: 120,
          valign: 'top',
          paragraphs: [{ runs: [{ text: '下方文字', sizePt: 18, color: '#000000' }] }],
        },
      ],
    },
  ]
  const separatedFindings = await createAndInspect(separated, 'corporate-light')
  assert.equal(separatedFindings[0].filter((f) => f.code === 'text_collision').length, 0, '容器相交但实际文字不相交不应误报')

  const collided = [
    {
      elements: [
        {
          type: 'text',
          x: 100,
          y: 100,
          w: 300,
          h: 80,
          valign: 'top',
          paragraphs: [{ runs: [{ text: '重叠文字甲', sizePt: 24, color: '#000000' }] }],
        },
        {
          type: 'text',
          x: 120,
          y: 104,
          w: 300,
          h: 80,
          valign: 'top',
          paragraphs: [{ runs: [{ text: '重叠文字乙', sizePt: 24, color: '#000000' }] }],
        },
      ],
    },
  ]
  const collidedFindings = await createAndInspect(collided, 'corporate-light')
  assert.ok(collidedFindings[0].some((f) => f.code === 'text_collision' && f.level === 'blocking'))

  const orphan = [
    {
      elements: [
        {
          type: 'text',
          x: 100,
          y: 100,
          w: 72,
          h: 240,
          paragraphs: [{ runs: [{ text: '一二三四五六七八九十一', sizePt: 30, color: '#000000' }] }],
        },
      ],
    },
  ]
  const orphanFindings = await createAndInspect(orphan, 'corporate-light')
  assert.ok(orphanFindings[0].some((f) => f.code === 'title_orphan' && f.level === 'blocking'))
})

test('P0-A2 校准：27 版式×3 预设与 10 预设样张的新增几何发现仅命中已登记历史问题', async () => {
  // 既有历史问题已通过独立旧版式修复解决（见 docs/pptx-typography-layout-known-issues.md）；
  // 当前校准基准为空：任何新命中都必须先校准或修复，不得加允许项掩盖。
  const KNOWN = new Set([])
  const observed = new Set()
  for (const preset of COVERAGE_PRESETS) {
    const findings = await createAndInspect(
      LAYOUT_SAMPLE_PAGES.map((s) => s.page),
      preset,
    )
    findings.forEach((slideFindings, index) => {
      const layout = LAYOUT_SAMPLE_PAGES[index].layout
      for (const finding of slideFindings)
        observed.add(`${preset}:${layout}:${finding.code}`)
    })
  }
  for (const preset of STYLE_SAMPLE_PRESET_IDS) {
    const findings = await createAndInspect(STYLE_SAMPLE_PAGES, preset)
    findings.forEach((slideFindings, index) => {
      const layout = STYLE_SAMPLE_PAGES[index].layout
      for (const finding of slideFindings)
        observed.add(`${preset}:${layout}:${finding.code}`)
    })
  }
  for (const key of observed)
    assert.ok(KNOWN.has(key), `出现未登记的文本几何问题：${key}（需校准/登记历史问题或修复）`)
})

test('P0-A2 check({audit}) 输出 blocking 文本几何发现', async () => {
  const harness = createHarness(contribution, seed)
  try {
    // 合成窄框长标题触发孤字（旧版式历史孤字已修复，不再依赖旧版式复现）
    const page = {
      background: '#FFFFFF',
      elements: [
        {
          type: 'text',
          x: 100,
          y: 100,
          w: 72,
          h: 240,
          paragraphs: [{ runs: [{ text: '一二三四五六七八九十一', sizePt: 30, color: '#000000' }] }],
        },
      ],
    }
    await harness.run('create', {
      ref: 'file:///typo-audit.pptx',
      pages: JSON.stringify([page]),
      style: 'corporate-light',
    })
    const audit = String(await harness.run('check', { ref: 'file:///typo-audit.pptx', audit: true }))
    assert.match(audit, /blocking title_orphan: 标题孤字\/孤立单位/)
  } finally {
    harness.stop()
  }
})


test('P0-A2 源文本格式检查：已保存/UI 编辑的未规范文本由 audit 兜底检测', () => {
  const elements = [
    {
      id: 'el_1',
      type: 'text',
      offset: { x: 0, y: 0, cx: 1000000, cy: 500000 },
      text: {
        paragraphs: [{ runs: [{ text: '营收550.4万元' }, { text: '11,615 人' }] }],
      },
    },
    {
      id: 'el_2',
      type: 'text',
      offset: { x: 0, y: 0, cx: 1000000, cy: 500000 },
      text: { paragraphs: [{ runs: [{ text: '第 1 季度' }] }] },
    },
  ]
  const findings = typographySourceFindings(elements, (id) => id)
  assert.equal(findings.length, 1)
  assert.equal(findings[0].code, 'typography_format')
  assert.equal(findings[0].el, 'el_1')
  assert.match(findings[0].message, /营收550\.4万元 → 营收550\.4 万元/)
})
