// ─── engine.build：设计稿路径（页面 spec → pptx 字节） ────────────────
//
// 与 create.ts 的文字稿路径并列：
//   - 文字稿：`slides` / `content` → seed.pptx + addElement（标题 + 正文两段）
//   - 设计稿：`pages`（1280×720 px 的元素数组）→ buildDeckPptx（形状/文本/图片）
//
// 设计稿路径复用 vendor 的 pipelines：解析、校验、构建、文本按真实字体度量
// 长高、图片居中裁剪、背景提升，全部在那边实现；这里只负责把宿主的能力
// （图片下载、字体度量、错误翻译）接上。

import {
  buildDeckPptx,
  parseDeckSpec,
  MAX_DECK_PAGES,
  type DeckPageIssue,
  type DeckSpec,
} from '@genoffice/pipelines/slides/deck-spec'
import type { BuildPageDeps } from '@genoffice/pipelines/slides/page-spec'
import { HeuristicMetrics, imageSizeFromBytes } from '@genoffice/pptx-render'
import { openPptx, savePptx } from '@genoffice/pptx-engine'
import { runTxn } from '@genoffice/pptx-ops'
import { coded, messageOf } from './abi'
import { fetchSpecImage, type FetchedImage } from './images'
import { asPagesInput } from '../shared/check'
import { assetPlanOf, type AssetPlanPage } from '../shared/asset-plan'
import { expandDeck } from '../shared/design'
import { chartSeriesColors, type StyleSpec } from '../shared/style-spec'
import { findPreset } from '../shared/styles'
import { applyImageStyles } from './image-effects'
import { normalizeImageStyle, type ImageStyleSpec } from '../shared/image-effects'
import type { DeckTelemetry } from '../shared/telemetry'

/** 字体度量：CLI 侧同样用启发式；真实字体索引只有页面宿主有。 */
const METRICS = new HeuristicMetrics()

export interface NativeChartSpec {
  page: number
  title?: string
  categories: string[]
  values: number[]
  /** 来自 StyleSpec.chart.series（按系列数确定性循环）；缺失时保持旧的默认主题色 */
  colorScheme?: string[]
}

export interface NativeTableSpec {
  page: number
  headers: [string, string, string]
  rows: Array<[string, string, string]>
}

export interface DesignDeck {
  spec: DeckSpec
  issues: DeckPageIssue[]
  /** 展开时的提示（未知版式 / 需要图但没给图 / 自定义 style.md 不影响配色） */
  notes: string[]
  nativeCharts: NativeChartSpec[]
  nativeTables: NativeTableSpec[]
  imageStyles: ImageStyleSpec[]
  assetPlan: AssetPlanPage[]
  /** 只读结构遥测旁路（版式选择/容量/回退/参数校验错误） */
  telemetry: DeckTelemetry
}

export interface BuiltDesignDeck {
  bytes: Uint8Array
  pages: number
  issues: DeckPageIssue[]
  imageFailures: Array<{ page: number; url: string }>
  imageWarnings: Array<{ page: number; message: string }>
  nativeCharts: NativeChartSpec[]
  nativeTables: NativeTableSpec[]
  imageStyles: ImageStyleSpec[]
}

function numericValue(value: unknown): number | null {
  const n = Number(String(value ?? '').replace(/[,，%+\s]/g, ''))
  return Number.isFinite(n) ? n : null
}

/** 从展开后的高层页面提取 native chart 数据；只认 chart_with_insight + nativeChart。 */
/** page.imageStyle → 引擎可执行的图片效果（逐页、整页所有非 ink 图片）。 */
function imageStylesOf(pages: Array<Record<string, unknown>>): ImageStyleSpec[] {
  const specs: ImageStyleSpec[] = []
  pages.forEach((page, index) => {
    const style = normalizeImageStyle((page as Record<string, unknown>)['imageStyle'])
    if (style) specs.push({ page: index, style })
  })
  return specs
}

function nativeChartsOf(
  pages: Array<Record<string, unknown>>,
  deckStyle: StyleSpec | null,
): NativeChartSpec[] {
  const out: NativeChartSpec[] = []
  pages.forEach((page, index) => {
    if (page['nativeChart'] !== true || page['layout'] !== 'chart_with_insight') return
    const items = Array.isArray(page['items']) ? page['items'] : []
    const values = items.map((item) =>
      numericValue((item as Record<string, unknown>)['value'] ?? (item as Record<string, unknown>)['title']),
    )
    if (items.length < 2 || values.some((value) => value === null)) return
    // 页级 style 可覆盖整份风格；tone 只翻转明暗，不影响图表系列色。
    const pageStyle = typeof page['style'] === 'string' ? findPreset(page['style']) : null
    const colors = chartSeriesColors(pageStyle ?? deckStyle, 1)
    out.push({
      page: index,
      // 图表内部标题只在显式提供 page.chartTitle 时写入；不再机械重复页面标题
      ...(typeof page['chartTitle'] === 'string' && page['chartTitle'].trim()
        ? { title: page['chartTitle'].trim() }
        : {}),
      categories: items.map((item, i) => {
        const title = (item as Record<string, unknown>)['title']
        return typeof title === 'string' && title.trim() ? title : `${i + 1}`
      }),
      values: values as number[],
      ...(colors.length > 0 ? { colorScheme: colors } : {}),
    })
  })
  return out
}

/** 从展开后的页面提取 native table 数据；只认 data_table + nativeTable。 */
function nativeTablesOf(pages: Array<Record<string, unknown>>): NativeTableSpec[] {
  const out: NativeTableSpec[] = []
  pages.forEach((page, index) => {
    if (page['nativeTable'] !== true || page['layout'] !== 'data_table') return
    const items = Array.isArray(page['items']) ? page['items'] : []
    if (items.length === 0) return
    const body = Array.isArray(page['body']) ? page['body'] : page['body'] ? [page['body']] : []
    const text = (value: unknown, fallback: string): string =>
      typeof value === 'string' && value.trim() ? value : fallback
    const headers: [string, string, string] = [
      text(body[0], '项目'),
      text(body[1], '数值'),
      text(body[2], '说明'),
    ]
    const rows = items.slice(0, 8).map((item): [string, string, string] => {
      const row = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
      return [text(row['title'], ''), text(row['value'], ''), text(row['note'], '')]
    })
    out.push({ page: index, headers, rows })
  })
  return out
}

/** 解析 + 逐页校验；失败直接抛 `command.invalid`（计划阶段就能回绝）。 */
export function parseDesignDeck(
  rawPages: unknown,
  styleInput?: unknown,
  opts: { onTelemetry?: (telemetry: DeckTelemetry) => void } = {},
): DesignDeck {
  const input = asPagesInput(rawPages)
  if (!input) throw coded('command.invalid', 'pages 必须是页面数组、{pages:[…]} 或单个页面对象')
  // 高层页面（版式 + 内容）先摆成低层 spec；低层页面原样透传。
  const expanded = expandDeck(input.pages, styleInput)
  try {
    opts.onTelemetry?.(expanded.telemetry)
  } catch {
    // failure-safe：遥测旁路异常不得影响解析/校验
  }
  if (expanded.validation.errors.length > 0) {
    const detail = expanded.validation.errors
      .map((issue) => `${issue.path}: ${issue.message}`)
      .join('；')
    throw coded('command.invalid', `风格校验失败：${detail}`)
  }
  if (expanded.layoutErrors.length > 0) {
    const detail = expanded.layoutErrors
      .map((issue) => `p${issue.page} ${issue.path}: ${issue.message}`)
      .join('；')
    throw coded('command.invalid', `版式参数校验失败：${detail}`)
  }
  let parsed: ReturnType<typeof parseDeckSpec>
  try {
    parsed = parseDeckSpec(JSON.stringify({ pages: expanded.pages }), { localImages: true })
  } catch (error) {
    throw coded('command.invalid', `页面 spec 解析失败：${messageOf(error)}`)
  }
  if (!parsed.ok) throw coded('command.invalid', parsed.error)
  if (parsed.spec.pages.length > MAX_DECK_PAGES)
    throw coded('command.too-large', `页数 ${parsed.spec.pages.length} 超过上限 ${MAX_DECK_PAGES}`)
  return {
    spec: parsed.spec,
    issues: parsed.issues,
    notes: expanded.notes,
    nativeCharts: nativeChartsOf(expanded.pages, expanded.spec),
    nativeTables: nativeTablesOf(expanded.pages),
    imageStyles: imageStylesOf(expanded.pages),
    assetPlan: assetPlanOf(expanded.pages, expanded.brand?.productImages ?? []),
    telemetry: expanded.telemetry,
  }
}

/** 构建字节；图片下载失败不阻断整份 deck（按页记录）。 */
export async function buildDesignDeck(
  deck: DesignDeck,
  opts: { signal?: AbortSignal; baseDir?: string } = {},
): Promise<BuiltDesignDeck> {
  const cache = new Map<string, Promise<FetchedImage | null>>()
  const deps: BuildPageDeps = {
    fetchImage: (url) => fetchSpecImage(url, cache, opts.signal, opts.baseDir),
    imageDims: (bytes) => {
      const size = imageSizeFromBytes(bytes)
      return size ? { width: size.w, height: size.h } : null
    },
    fontMetrics: METRICS,
  }
  const built = await buildDeckPptx(deck.spec, deps)
  const bytes = await applyImageStyles(built.bytes, deck.imageStyles)
  return {
    bytes,
    pages: deck.spec.pages.length,
    issues: deck.issues,
    imageFailures: built.imageFailures,
    imageWarnings: built.imageWarnings,
    nativeCharts: deck.nativeCharts,
    nativeTables: deck.nativeTables,
    imageStyles: deck.imageStyles,
  }
}

/** 设计稿建完后，把 nativeChart 页面替换成真正的 PowerPoint 图表。 */
export async function applyNativeCharts(
  bytes: Uint8Array,
  charts: NativeChartSpec[],
): Promise<Uint8Array> {
  if (charts.length === 0) return bytes
  const opened = await openPptx(bytes)
  const px = 9525
  for (const chart of charts) {
    const result = runTxn(opened, {
      ops: [
        {
          op: 'addChart',
          target: { slide: chart.page },
          kind: 'bar',
          ...(chart.title ? { title: chart.title } : {}),
          categories: chart.categories,
          series: [{ name: chart.title ?? '数据', values: chart.values }],
          ...(chart.colorScheme ? { colorScheme: chart.colorScheme } : {}),
          offset: { x: 80 * px, y: 220 * px, cx: 620 * px, cy: 300 * px },
        },
      ],
    })
    if (!result.applied)
      throw coded(
        'command.invalid',
        `page ${chart.page}: 原生图表失败 — ${(result.failures ?? []).map((f) => f.error).join('; ')}`,
      )
  }
  return savePptx(opened)
}

/** 设计稿建完后，把 nativeTable 页面替换成真正的 PowerPoint 表格。 */
export async function applyNativeTables(
  bytes: Uint8Array,
  tables: NativeTableSpec[],
): Promise<Uint8Array> {
  if (tables.length === 0) return bytes
  const opened = await openPptx(bytes)
  const px = 9525
  for (const table of tables) {
    const rows = table.rows.length + 1
    const tableH = 44 + table.rows.length * 48
    const top = 220 + Math.max(0, (380 - tableH) / 2)
    const added = runTxn(opened, {
      ops: [
        {
          op: 'addTable',
          target: { slide: table.page },
          rows,
          cols: 3,
          offset: { x: 80 * px, y: top * px, cx: 1120 * px, cy: tableH * px },
        },
      ],
    })
    const tableId = (added.records?.[0] as { created?: string[] } | undefined)?.created?.[0]
    if (!added.applied || !tableId)
      throw coded(
        'command.invalid',
        `page ${table.page}: 原生表格创建失败 — ${(added.failures ?? []).map((f) => f.error).join('; ')}`,
      )

    const cells: any[] = []
    const cell = (row: number, col: number, text: string, header: boolean): void => {
      cells.push({
        op: 'setTableCell',
        target: { slide: table.page, el: tableId },
        row,
        col,
        paragraphs: [
          {
            runs: [
              {
                text,
                bold: header,
                ...(header ? { fontSize: 13 } : { fontSize: 12 }),
                fontFamily: 'Microsoft YaHei',
              },
            ],
          },
        ],
      })
    }
    table.headers.forEach((text, col) => cell(0, col, text, true))
    table.rows.forEach((row, i) => row.forEach((text, col) => cell(i + 1, col, text, false)))
    cells.push({
      op: 'setTableStyle',
      target: { slide: table.page, el: tableId },
      styleName: 'zebraGray',
    })
    const filled = runTxn(opened, { ops: cells })
    if (!filled.applied)
      throw coded(
        'command.invalid',
        `page ${table.page}: 原生表格写入失败 — ${(filled.failures ?? []).map((f) => f.error).join('; ')}`,
      )
  }
  return savePptx(opened)
}

/** 校验结果的紧凑文本：计划阶段 / dryRun 都回给模型看。 */
export function formatPageIssues(issues: DeckPageIssue[]): string[] {
  const lines: string[] = []
  for (const issue of issues) {
    if (issue.error) lines.push(`page ${issue.page}: 丢弃 — ${issue.error}`)
    for (const warning of issue.warnings ?? []) lines.push(`page ${issue.page}: 警告 — ${warning}`)
  }
  return lines
}
