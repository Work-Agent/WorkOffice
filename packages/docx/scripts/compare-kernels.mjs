#!/usr/bin/env node
// 排版内核新旧并排对比：`line-metrics.ts`（旧，渲染路径上的自研启发式）vs
// `line-metrics-next.ts`（新，上游内核）。
//
//   node packages/docx/scripts/compare-kernels.mjs
//   node packages/docx/scripts/compare-kernels.mjs --strict   # 有差异就非 0 退出
//
// 这是“没有 Word/WPS golden 语料”时能做的替代回归：至少能看出切换内核后
// 哪些段落会变行数 / 变行高，从而把风险面缩到具体用例上。
//
// 注意：表格列宽的旧算法在 `editor/convert.ts` 内部（未导出），这里只比行盒；
// 列宽的新旧对比要等 `convert.ts` 的开关做完。
import { build } from 'esbuild'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rm } from 'node:fs/promises'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const strict = process.argv.includes('--strict')

async function loadKernel(entry, name) {
  const outfile = join(root, `.compare-${name}.mjs`)
  await build({
    entryPoints: [join(root, entry)],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'error',
    tsconfig: join(root, 'tsconfig.json'),
    external: [
      'node:*',
      'stream', 'fs', 'path', 'events', 'util', 'buffer', 'os', 'crypto', 'zlib',
      'assert', 'url', 'http', 'https', 'net', 'tls',
    ],
    loader: {
      '.json': 'json',
      '.css': 'empty',
      '.png': 'dataurl',
      '.svg': 'dataurl',
      '.ttf': 'dataurl',
      '.woff2': 'dataurl',
    },
  })
  const mod = await import(`file://${outfile.replaceAll('\\', '/')}`)
  await rm(outfile, { force: true })
  return mod
}

const oldKernel = await loadKernel('src/editor/line-metrics.ts', 'old')
const newKernel = await loadKernel('src/editor/line-metrics-next.ts', 'next')

/** 用例：覆盖 Latin / CJK / 混排 / 韩文 / 长词 / 行距规则 / docGrid */
const FIXTURES = [
  {
    name: 'Latin 单行',
    input: { runs: [{ text: 'The quick brown fox jumps over the lazy dog' }], availWidthPx: 600 },
  },
  {
    name: 'Latin 折行',
    input: { runs: [{ text: 'The quick brown fox jumps over the lazy dog. '.repeat(4) }], availWidthPx: 400 },
  },
  {
    name: '中文 折行',
    input: { runs: [{ text: '排版内核对比：这一段中文用来检查换行位置与行高。'.repeat(3) }], availWidthPx: 420 },
  },
  {
    name: '中英混排',
    input: {
      runs: [
        { text: 'Word 的中英混排 line box 规则：' },
        { text: '中文字符与 Latin 之间要有 autospace。' },
      ],
      availWidthPx: 380,
    },
  },
  {
    name: '韩文 keep-all',
    input: { runs: [{ text: '한국어 문장은 단어 단위로 줄바꿈됩니다. '.repeat(3) }], availWidthPx: 400 },
  },
  {
    name: '不可断长词',
    input: { runs: [{ text: 'a'.repeat(120) }], availWidthPx: 300 },
  },
  {
    name: '1.5 倍行距',
    input: {
      runs: [{ text: 'Line spacing one and a half over several wrapped lines of text here.'.repeat(2) }],
      availWidthPx: 420,
      lineRule: 'auto',
      lineRawTwips: 360,
    },
  },
  {
    name: '固定行高 18pt',
    input: {
      runs: [{ text: 'Exact line height test across a few wrapped lines of body text.'.repeat(2) }],
      availWidthPx: 420,
      lineRule: 'exact',
      lineRawTwips: 360,
    },
  },
  {
    name: 'docGrid 行网格',
    input: {
      runs: [{ text: '网格对齐检查：这一段用来触发 docGrid 的行距取整。'.repeat(2) }],
      availWidthPx: 420,
      docGrid: { type: 'lines', linePitch: 312 },
    },
  },
  {
    name: '小字号 9pt',
    input: {
      runs: [{ text: 'Smaller body text at nine points across the available measure of the column.' }],
      availWidthPx: 420,
      runs2: undefined,
      defaultFontSizePt: 9,
    },
  },
]

const round = (n) => Math.round(n * 100) / 100
const totalHeight = (r) => (r.lineHeights ?? []).reduce((a, b) => a + b, 0)

let diffs = 0
const rows = []
for (const fixture of FIXTURES) {
  const { runs2, ...input } = fixture.input
  const a = oldKernel.computeLineMetrics({ ...input })
  const b = newKernel.computeLineMetrics({ ...input })
  const sameLines = a.lineCount === b.lineCount
  const sameHeights =
    a.lineHeights.length === b.lineHeights.length &&
    a.lineHeights.every((h, i) => Math.abs(h - b.lineHeights[i]) < 0.5)
  const dh = round(totalHeight(b) - totalHeight(a))
  if (!sameLines || !sameHeights) diffs += 1
  rows.push({
    用例: fixture.name,
    行数: `${a.lineCount} → ${b.lineCount}`,
    总高: `${round(totalHeight(a))} → ${round(totalHeight(b))} (${dh >= 0 ? '+' : ''}${dh}px)`,
    结果: sameLines && sameHeights ? '一致' : '有差异',
  })
}

const width = (s) => [...String(s)].reduce((w, ch) => w + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0)
const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - width(s)))
const widths = [14, 12, 26, 10]
console.log(
  pad('用例', widths[0]) + pad('行数', widths[1]) + pad('总高(px)', widths[2]) + '结果',
)
for (const row of rows) {
  console.log(
    pad(row.用例, widths[0]) + pad(row.行数, widths[1]) + pad(row.总高, widths[2]) + row.结果,
  )
}
console.log(`\n${rows.length} 个用例，${diffs} 个存在差异（阈值 0.5px）`)
if (diffs > 0) {
  console.log('切换内核前请逐条确认这些差异是否符合 Word 的实际排版（需要 golden 截图/PDF）。')
}
// ─── 字体解析：旧 line-metrics vs 新 text-layout/font-rules ─────────────────
//
// 这是批次 4 的第二个接缝候选：doc-style-css / convert 用 cssFontFamily 与
// lineHeightFactor 生成字体链与行高因子。两个实现都在仓库里，先把差异量出来。

const oldFonts = await loadKernel('src/editor/line-metrics.ts', 'old-fonts')
const newFonts = await loadKernel('src/editor/text-layout/font-rules/index.ts', 'new-fonts')

const FONT_NAMES = [
  'Calibri', 'Arial', 'Times New Roman', 'Cambria', 'Courier New', 'Tahoma',
  '宋体', 'ＭＳ ゴシック', '맑은 고딕', 'Yu Mincho', 'Batang', 'SimSun',
  'Helvetica', 'Inter', 'Segoe UI Emoji', 'Liberation Sans', 'Carlito',
  'PT Astra Serif', 'Zebra Not A Font', 'Kozuka Gothic Pro',
]

const fontRows = []
let fontDiffs = 0
for (const name of FONT_NAMES) {
  const factorA = oldFonts.lineHeightFactor(name)
  const factorB = newFonts.lineHeightFactor(name)
  const chainA = oldFonts.cssFontFamily(name)
  const chainB = newFonts.cssFontFamily(name)
  const sameFactor = Math.abs(factorA - factorB) < 0.0005
  const sameChain = chainA === chainB
  if (!sameFactor || !sameChain) fontDiffs += 1
  fontRows.push({
    字体: name,
    行高因子: sameFactor
      ? factorA.toFixed(4) + ' 一致'
      : factorA.toFixed(4) + ' -> ' + factorB.toFixed(4),
    字体链: sameChain ? '一致' : '不同',
  })
}

console.log('\n字体解析（行高因子 / CSS 字体链）')
const fw = [18, 26, 10]
console.log(pad('字体', fw[0]) + pad('行高因子', fw[1]) + '字体链')
for (const row of fontRows) {
  console.log(pad(row.字体, fw[0]) + pad(row.行高因子, fw[1]) + row.字体链)
}
console.log(
  '\n' +
    FONT_NAMES.length +
    ' 个字体：' +
    (FONT_NAMES.length - fontDiffs) +
    ' 个行高因子与字体链都一致，' +
    fontDiffs +
    ' 个有差异',
)
if (fontDiffs > 0) {
  console.log('字体链差异需要逐一确认（通常是新内核多了 stand-in / slot face 的路由）。')
  diffs += fontDiffs
}

// ─── 表格列宽：旧算法在 convert.ts，新算法在 table-layout ──────────────────

const oldTables = await loadKernel('src/editor/editor/convert.ts', 'old-convert')
const newTables = await loadKernel('src/editor/table-layout/index.ts', 'new-table')

const cell = (text) => ({ paras: [text] })
const LETTER = { avail: 12240 - 1440, fit: 9360 }
const uniform = (rows, twips) => ({
  rows: rows.map((r) => r.map(cell)),
  colWidthsTwips: rows[0].map(() => twips),
  colWidthsPct: rows[0].map(() => 100 / rows[0].length),
  autoLayout: true,
  autoFit: 'contents',
})

const TABLE_FIXTURES = [
  {
    name: '等宽占位 6 列',
    model: uniform([['#', 'Tabela', 'QE', 'R1', 'R2', 'R3']], 1504),
    budget: LETTER,
  },
  {
    name: '长 token 撑列',
    model: uniform([['Item', 'Descricao', 'Base', 'qualificada/simples/nenhuma/risco']], 2256),
    budget: { avail: 9024 + 1440, fit: 9024 },
  },
  {
    name: 'pct + contentAutofit',
    model: {
      rows: [[cell('id'), cell('a much longer description of the row')]],
      colWidthsTwips: [2640, 2640],
      colWidthsPct: [50, 50],
      widthPct: 100,
      autoLayout: true,
      contentAutofit: true,
    },
    budget: LETTER,
  },
  {
    name: '多行取最宽词',
    model: {
      rows: [
        [cell('N.'), cell('Descricao'), cell('Data')],
        [cell('1'), cell('intercorrencias/desvios'), cell('2025')],
      ],
      colWidthsTwips: [1800, 1800, 1800],
      colWidthsPct: [33.3, 33.3, 33.4],
      autoLayout: true,
    },
    budget: LETTER,
  },
]

const tableRows = []
for (const fixture of TABLE_FIXTURES) {
  const { model, budget } = fixture
  let a = null
  let b = null
  try {
    a = oldTables.expandAutofitColWidths(model, budget.avail, budget.fit, null)?.colWidthsTwips ?? null
  } catch (error) {
    a = `抛错：${String(error).slice(0, 60)}`
  }
  try {
    b = newTables.expandAutofitColWidths(model, budget.avail, budget.fit, null)?.colWidthsTwips ?? null
  } catch (error) {
    b = `抛错：${String(error).slice(0, 60)}`
  }
  const same = JSON.stringify(a) === JSON.stringify(b)
  if (!same) diffs += 1
  tableRows.push({
    用例: fixture.name,
    旧: Array.isArray(a) ? a.join('/') : String(a),
    新: Array.isArray(b) ? b.join('/') : String(b),
    结果: same ? "一致" : "有差异",
  })
}

console.log('\n表格列宽（expandAutofitColWidths，单位 twips）')
const tw = [16, 30, 30, 10]
console.log(pad('用例', tw[0]) + pad('旧', tw[1]) + pad('新', tw[2]) + '结果')
for (const row of tableRows) {
  console.log(pad(row.用例, tw[0]) + pad(row.旧, tw[1]) + pad(row.新, tw[2]) + row.结果)
}
const lineDiffs = rows.filter((r) => r.结果 !== '一致').length
const tableDiffs = tableRows.filter((r) => r.结果 !== '一致').length
console.log(
  `\n合计：行盒 ${rows.length} 例（${lineDiffs} 差异）· 字体 ${FONT_NAMES.length} 例（${fontDiffs} 差异）· 表格 ${tableRows.length} 例（${tableDiffs} 差异）`,
)
console.log(
  '切默认前逐条确认这些差异：行盒差异 = 分页会变，字体差异 = 行高/字体链会变，表格差异 = 列宽会变。',
)

if (strict && diffs > 0) process.exit(1)
