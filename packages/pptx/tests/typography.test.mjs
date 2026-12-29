import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const sharedDir = fileURLToPath(new URL('../src/shared', import.meta.url))
const [bundle] = (
  await build({
    stdin: {
      contents: [
        "export * from './typography'",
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
const typo = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.text, 'utf8').toString('base64')
)

test('P0-A1 typography：数字+中文单位空格/千分位/年份/序数/区间/负号/百分比/编码', () => {
  const cases = [
    ['550.4万元', '550.4 万元'],
    ['9.2万单', '9.2 万单'],
    ['11615人', '11,615 人'],
    ['8.04元', '8.04 元'],
    ['2025年', '2025 年'],
    ['第1季度', '第 1 季度'],
    ['44.9%', '44.9%'],
    ['10–20人', '10–20 人'],
    ['Q1', 'Q1'],
    ['VIP5', 'VIP5'],
    ['3.5亿元', '3.5 亿元'],
    ['1200万元', '1,200 万元'],
    ['10000人', '10,000 人'],
    ['-550.4万元', '-550.4 万元'],
    ['1200–1500人', '1,200–1,500 人'],
    ['2020–2025年', '2020–2025 年'],
    ['11,615人', '11,615 人'],
    ['550.4万元', '550.4 万元'],
  ]
  for (const [input, expected] of cases) {
    const actual = typo.normalizeTypography(input)
    assert.equal(actual, expected, `${input} → ${actual}`)
    assert.equal(typo.normalizeTypography(actual), actual, `${input} 幂等`)
  }
})

test('P0-A1 typography：语义保护（日期/时间/电话/编号/编码/URL/email/路径/hex/代码）', () => {
  const protectedTexts = [
    '20261229',
    '1234567890',
    'SKU-001',
    'VIP5',
    'Q1',
    '2026Q1',
    '5G',
    '2026-12-29',
    '2026/12/29',
    '12:30:45',
    'https://example.com/a?x=1&y=2',
    'user.name+tag@example.com',
    'C:\\data\\report_2025.pptx',
    '#0F766E',
    '`const total = 11615人;`',
  ]
  for (const text of protectedTexts) {
    assert.equal(typo.normalizeTypography(text), text, text)
  }
  // 中英文明确语言边界加空格
  assert.equal(typo.normalizeTypography('AI技术'), 'AI 技术')
  assert.equal(typo.normalizeTypography('PPT生成'), 'PPT 生成')
  assert.equal(typo.normalizeTypography('Python开发'), 'Python 开发')
  assert.equal(typo.normalizeTypography('GPT模型'), 'GPT 模型')
  assert.equal(typo.normalizeTypography('2025年度AI发展'), '2025 年度 AI 发展')
})

test('P0-A1 typography：元素/页面收集只改 runs[].text，定位原始未规范字段', () => {
  const elements = [
    { type: 'text', x: 0, y: 0, w: 400, h: 40, paragraphs: [{ runs: [{ text: '营收550.4万元', sizePt: 18 }] }] },
  ]
  const result = typo.normalizeElementsTypography(elements)
  assert.equal(result.changes.length, 1)
  assert.equal(result.elements[0].x, 0)
  assert.equal(result.elements[0].paragraphs[0].runs[0].text, '营收550.4 万元')
  assert.equal(result.elements[0].paragraphs[0].runs[0].sizePt, 18)

  const highLevel = {
    layout: 'kpi_cards_row',
    type: 'data',
    title: '2025年度经营',
    items: [{ value: '550.4万元', title: '营收', note: '11615人' }],
  }
  const findings = typo.typographyPageFindings(highLevel)
  const paths = findings.map((f) => f.path)
  assert.ok(paths.includes('title'))
  assert.ok(paths.includes('items[0].value'))
  assert.ok(paths.includes('items[0].note'))
  // 合规文本不产生 finding
  assert.deepEqual(typo.typographyPageFindings({ title: '营收550.4 万元', items: [{ title: '11,615 人' }] }), [])
  // 低层 elements 路径
  const low = typo.typographyPageFindings({ elements })
  assert.equal(low[0].path, 'elements[0].paragraphs[0].runs[0].text')
})

