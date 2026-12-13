// ─── 阶段一表格识别：文本坐标聚类 ───────────────────────────────────
//
// 用文本项的左边界与行基线识别规则网格。两列时还需有参数表的内容证据，
// 避免把齐头排版的两栏正文当成表格。
// 有页面规则（真实表格线）时，用竖线校正列边界：文本层缺字 / 字距变化时
// 单纯按左边界聚类容易把两列并成一列。
// 被表格覆盖的段落块在 buildPageLayout 里丢弃，避免正文重复。

import type { PageEntry } from '../vendor'
import type { PageRule } from '../rule-geom'
import { verticalRuleXs } from '../rule-geom'
import type { Rect } from '../text-types'

export interface DetectedTable {
  bbox: Rect
  text: string
  rows: string[][]
}

type Cell = { text: string; x: number; y: number; w: number; h: number }

const MIN_ROWS = 3
const MIN_ITEMS_PER_ROW = 2
const MIN_COLUMNS = 2
const ROW_TOL = 0.35
const COL_TOL = 0.6
const MIN_ROW_COVERAGE = 0.6

function median(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

function overlap(a: Rect, b: Rect): number {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0])
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1])
  return w > 0 && h > 0 ? w * h : 0
}

export function overlapsTable(rect: Rect, tables: readonly DetectedTable[]): boolean {
  const area = Math.max(1, (rect[2] - rect[0]) * (rect[3] - rect[1]))
  return tables.some((table) => overlap(rect, table.bbox) / area > 0.5)
}

/** 把一页的 indexed items 聚成「行 → 表格候选」 */
export function detectTables(entry: PageEntry, rules?: readonly PageRule[]): DetectedTable[] {
  const cells: Cell[] = []
  for (const item of entry.items) {
    if (item.rot || !(item.w > 0) || !(item.h > 0)) continue
    const text = entry.text.slice(item.start, item.end)
    if (!text.trim()) continue
    cells.push({ text, x: item.x, y: item.y, w: item.w, h: item.h })
  }
  if (cells.length < MIN_ROWS * MIN_ITEMS_PER_ROW) return []

  const rows: Cell[][] = []
  for (const cell of [...cells].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const row = rows[rows.length - 1]
    const anchor = row?.[0]
    if (row && anchor && Math.abs(cell.y - anchor.y) <= Math.max(cell.h, anchor.h) * ROW_TOL) {
      row.push(cell)
    } else {
      rows.push([cell])
    }
  }

  const tables: DetectedTable[] = []
  let run: Cell[][] = []
  const flush = (): void => {
    if (run.length >= MIN_ROWS) {
      const table = tableOfRows(run, rules)
      if (table) tables.push(table)
    }
    run = []
  }
  for (const row of rows) {
    const previous = run.at(-1)?.[0]
    const first = row[0]!
    if (previous && previous.y - first.y > Math.max(previous.h, first.h) * 4) flush()
    if (row.length >= MIN_ITEMS_PER_ROW) run.push(row)
    else flush()
  }
  flush()
  return tables
}

function tableOfRows(rows: Cell[][], rules?: readonly PageRule[]): DetectedTable | null {
  const sizes = rows.flat().map((cell) => cell.h)
  const fs = median(sizes)
  if (!(fs > 0)) return null

  const all = rows.flat()
  const bbox: Rect = [
    Math.min(...all.map((cell) => cell.x)),
    Math.min(...all.map((cell) => cell.y - cell.h * 0.2)),
    Math.max(...all.map((cell) => cell.x + cell.w)),
    Math.max(...all.map((cell) => cell.y + cell.h)),
  ]

  // 有真实表格线时，先按竖线定列；线不够（< 2 列）就回到文本聚类。
  const ruled = rules ? ruledColumns(rows, rules, bbox, fs) : null
  const centers = ruled?.centers ?? clusteredColumns(rows, fs)
  if (centers.length < MIN_COLUMNS) return null

  const grid: string[][] = []
  for (const row of rows) {
    const line = new Array<string>(centers.length).fill('')
    for (const cell of [...row].sort((a, b) => a.x - b.x)) {
      const best = ruled
        ? columnInIntervals(cell.x, ruled.bounds, fs)
        : nearestCenter(cell.x, centers, fs)
      if (best < 0) return null
      line[best] = `${line[best]} ${cell.text}`.trim()
    }
    if (line.filter(Boolean).length / centers.length < MIN_ROW_COVERAGE) return null
    grid.push(line)
  }

  if (centers.length === 2 && !isKeyValueTable(grid)) return null

  return {
    bbox,
    text: grid.map((line) => line.join('\t')).join('\n'),
    rows: grid,
  }
}

/** 列中心：按左边界聚类，容差 0.6 个字高。 */
function clusteredColumns(rows: Cell[][], fs: number): number[] {
  const starts = rows.flat().map((cell) => cell.x).sort((a, b) => a - b)
  const clusters: number[][] = []
  for (const x of starts) {
    const cluster = clusters.at(-1)
    if (cluster && x - cluster[0]! <= fs * COL_TOL) cluster.push(x)
    else clusters.push([x])
  }
  return clusters.filter((cluster) => cluster.length >= 2).map(median)
}

interface RuledColumns {
  /** 每列的中心 x（竖线围成的区间中点） */
  centers: number[]
  /** 区间边界：columns = bounds.length - 1 */
  bounds: number[]
}

/** 用表格竖线定列；线不足两列或区间过窄时返回 null。 */
function ruledColumns(
  rows: Cell[][],
  rules: readonly PageRule[],
  bbox: Rect,
  fs: number,
): RuledColumns | null {
  const xs = verticalRuleXs(rules, bbox)
  if (xs.length < MIN_COLUMNS + 1) return null
  const bounds: number[] = []
  for (const x of xs) {
    if (bounds.length === 0 || x - bounds[bounds.length - 1]! > fs * 0.5) bounds.push(x)
  }
  if (bounds.length < MIN_COLUMNS + 1) return null
  const centers: number[] = []
  for (let i = 0; i < bounds.length - 1; i += 1) {
    centers.push((bounds[i]! + bounds[i + 1]!) / 2)
  }
  // 每个单元格必须落进某个区间（允许半个字高的外扩）
  for (const cell of rows.flat()) {
    if (columnInIntervals(cell.x, bounds, fs) < 0) return null
  }
  return { centers, bounds }
}

function columnInIntervals(x: number, bounds: readonly number[], fs: number): number {
  for (let i = 0; i < bounds.length - 1; i += 1) {
    if (x >= bounds[i]! - fs * 0.5 && x <= bounds[i + 1]! + fs * 0.5) return i
  }
  return -1
}

function nearestCenter(x: number, centers: readonly number[], fs: number): number {
  let best = 0
  let bestDistance = Infinity
  for (let i = 0; i < centers.length; i += 1) {
    const distance = Math.abs(x - centers[i]!)
    if (distance < bestDistance) {
      bestDistance = distance
      best = i
    }
  }
  return bestDistance > fs * COL_TOL ? -1 : best
}

function isKeyValueTable(rows: string[][]): boolean {
  const [label = '', value = ''] = rows[0] ?? []
  if (/^(参数|项目|指标|规格|名称|属性|parameter|item|attribute|property|specification)$/iu.test(label) &&
      /^(值|参数值|内容|要求|说明|规格|value|detail|requirement|specification)$/iu.test(value)) return true

  const pairs = rows.filter(([key = '', entry = '']) =>
    key.length > 0 && key.length <= 18 &&
    !/^[•◦▪▸-]|^\d+[.)、]|[。！？!?；;]/u.test(key) &&
    /\d/u.test(entry) && entry.length <= 26 && !/[。！？!?；;]/u.test(entry),
  ).length
  return pairs >= Math.ceil(rows.length * 0.75)
}
