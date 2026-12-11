// 本地回退模型（无 wasm 时整份字节 + TS 解析）的装载预算回归。
//
// 现场：年会参加统计人员表.xlsx 只有 30 行 × 11 列，第 28 行三个公式
// （COUNTIF/SUM/SUM）在文件里没有缓存值。页面宿主以前把每张表垫成
// 1000×52 再交给装载预算，52,000 > FORMULA_MODE_MAX_CELLS(50,000)，于是
// 这个小表被判成“大表”进了只读缓存模式，三个合计格永久空白、改数据也不
// 重算。这里把 `sheetLoadStats` 与 `load-budget` 用 esbuild 就地打成 ESM
// 再 import（测试跑在 node --test *.mjs 下，不带 TS 加载器）。

import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

async function loadTsModule(entry) {
  const { build } = await import('esbuild')
  const built = await build({
    entryPoints: [join(root, entry)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
  })
  const code = built.outputFiles?.[0]?.text
  assert.ok(code, `esbuild 没有产出 ${entry}`)
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
}

const { sheetLoadStats } = await loadTsModule('src/shared/sheet-load-stats.ts')
// load-budget.ts 已回落上游（不再 fork）：直接取 vendor 源，免得依赖 build/ 物化树。
const { workbookCellCounts, opensInFormulaMode } = await loadTsModule(
  '../../vendor/genoffice/apps/sheets/src/renderer/load-budget.ts',
)
const { cellStyleFields } = await loadTsModule('src/shared/local-cell-style.ts')

/// 与年会统计表第 28 行同形的最小样本：三个无缓存值的公式 + 纯样式格。
const summarySheet = {
  id: 'sheet-1',
  name: '年会参加统计',
  cells: {
    A1: { value: '2027年年会参加情况统计表' },
    A2: { value: '序号' },
    A28: { value: '合计' },
    E28: { value: null, formula: '=COUNTIF(E3:E27,"参加")' },
    F28: { value: null, formula: '=SUM(F3:F27)' },
    G28: { value: null, formula: '=SUM(G3:G27)' },
  },
  // 有格式、无值的格子：parseWorkbook 只把它们放进 formats。
  formats: {
    A28: { fillColor: '#FCE4D6' },
    B28: { fillColor: '#FCE4D6' },
    C28: { fillColor: '#FCE4D6' },
  },
}

test('本地回退模型：垫底行列不参与装载预算', () => {
  const sheet = sheetLoadStats(summarySheet)

  // 可滚动范围仍是垫底的 1000×52
  assert.equal(sheet.rowCount, 1000)
  assert.equal(sheet.columnCount, 52)
  // 真实内容：28 行 × 7 列、6 个有值格（2 个文本 + 1 个“合计” + 3 个公式）
  assert.equal(sheet.valueRowCount, 28)
  assert.equal(sheet.valueColumnCount, 7)
  assert.equal(sheet.valueCellCount, 6)
  // cells 6 个 ∪ formats-only 2 个（A28 两边都有，只算一次）
  assert.equal(sheet.storedCellCount, 8)

  assert.equal(
    opensInFormulaMode(workbookCellCounts([sheet])),
    true,
    '30×11 的小表必须进公式模式，否则三个合计永远不会被算',
  )
})

test('回归锁：只上报垫底盒子（修复前的行为）会被判成大表', () => {
  const sheet = sheetLoadStats(summarySheet)
  const paddedOnly = { rowCount: sheet.rowCount, columnCount: sheet.columnCount }
  assert.equal(workbookCellCounts([paddedOnly]).storedCells, 52_000)
  assert.equal(opensInFormulaMode(workbookCellCounts([paddedOnly])), false)
})

test('装载预算：真实大表仍留在缓存模式，style-only 也算存储格', () => {
  assert.equal(
    opensInFormulaMode({ gridCells: 72_000, storedCells: 72_000, valueCells: 72_000 }),
    false,
  )
  // 纯样式刷满整页（有格式无值）同样计入 storedCells，不能靠“把值删了”绕过预算
  assert.equal(
    opensInFormulaMode({ gridCells: 10, storedCells: 3_000_000, valueCells: 10 }),
    false,
  )
})

test('本地样式表：对齐/边框/缩进/旋转/删除线不能丢', () => {
  // 现场：周报.xlsx 的 A2 是 vertical="top" + 四边框 + indent=1 的合并单元格。
  // 本地回退以前只映射字体/填充/水平对齐，于是网格里的格子没有 `vt`，
  // Univer 按默认（底端）绘制，边框也消失。
  const fields = cellStyleFields({
    bold: true,
    fontSize: 11,
    fontFamily: 'Calibri',
    align: 'left',
    vertical: 'top',
    wrap: true,
    indent: 1,
    strikethrough: true,
    textRotation: 45,
    borders: {
      top: { style: 'thin', color: '#000000' },
      bottom: { style: 'medium', color: '#FF0000' },
      left: { style: 'thin' },
    },
  })
  assert.equal(fields.verticalAlignment, 'top')
  assert.equal(fields.horizontalAlignment, 'left')
  assert.equal(fields.wrapText, true)
  assert.equal(fields.indent, 1)
  assert.equal(fields.textRotation, 45)
  assert.equal(fields.strikethrough, true)
  assert.deepEqual(fields.borderTop, { style: 'thin', color: '#000000' })
  assert.deepEqual(fields.borderBottom, { style: 'medium', color: '#FF0000' })
  assert.deepEqual(fields.borderLeft, { style: 'thin' })
  assert.equal('borderRight' in fields, false, '没边框的边不能凭空补')
  // 没有 vertical 的样式不能写出 undefined：那会把 compose 的默认值顶掉
  assert.equal('verticalAlignment' in cellStyleFields({ wrap: true }), false)
})
