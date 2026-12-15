/**
 * Word 内置表格样式库（表格设计 ▸ 表格样式）。
 *
 * 引擎 pin 里带着 Word 的全部内置表格样式定义（`BUILT_IN_TABLE_STYLES`，按
 * 普通表格 / 网格表 / 列表三组），以及把它们按文档读出方式解析出来的显示信息
 * （`builtInTableStyleInfos`）。本地原来只有 5 个手写预设 + 文档里已定义的样式，
 * 这里把内置样式接上：
 *   - `TABLE_STYLE_ENTRIES`：画廊卡片表（id / 名称 / 分组）；
 *   - `builtInTableStyleUpsert`：把内置样式的 `w:style` 定义转成 `StyleUpsert`，
 *     选一个文档里还没定义的内置样式时写进 styles.xml（否则文件里只有一个悬空的
 *     `tblStyleId`，Word 打开看不到样式，编辑器也画不出来）；
 *   - `tableStyleCardPreview`：画廊卡片的小预览（底纹 / 首行 / 边框取色）。
 */
import {
  BUILT_IN_TABLE_STYLES,
  builtInTableStyle,
  builtInTableStyleInfos,
  type BuiltInTableStyleGroup,
  type StyleInfo,
  type StyleUpsert,
  type TableStyleDisplay,
  type ThemeColors,
} from '@genoffice/docx-engine'

export interface TableStyleEntry {
  styleId: string
  name: string
  group: BuiltInTableStyleGroup
}

/** 画廊按 Word 的三个分组排：普通表格 / 网格表 / 列表 */
export const TABLE_STYLE_GROUPS: ReadonlyArray<BuiltInTableStyleGroup> = ['plain', 'grid', 'list']

/** 全部内置表格样式（顺序与 Word 的一致） */
export const TABLE_STYLE_ENTRIES: readonly TableStyleEntry[] = BUILT_IN_TABLE_STYLES.map(
  ({ styleId, name, group }) => ({ styleId, name, group }),
)

/** 内置样式的定义 → 样式写回项；未知 id 返回 null */
export function builtInTableStyleUpsert(styleId: string): StyleUpsert | null {
  const builtIn = builtInTableStyle(styleId)
  if (!builtIn) return null
  return {
    styleId,
    type: 'table',
    name: builtIn.name,
    builtIn: true,
    replace: true,
    // w:style 原文：样式写回只换 styleId，其余（tblPr / tblStylePr 各组条件格式）原样
    sourceXml: builtIn.xml,
  }
}

let cachedInfos: { theme: ThemeColors | null; infos: Promise<Map<string, StyleInfo>> } | null = null

/** 内置样式按主题解析出的显示信息（画廊预览用；同一主题只算一次） */
export function loadBuiltInTableStyleInfos(theme: ThemeColors | null): Promise<Map<string, StyleInfo>> {
  if (!cachedInfos || cachedInfos.theme !== theme) {
    cachedInfos = { theme, infos: builtInTableStyleInfos(theme) }
  }
  return cachedInfos.infos
}

export interface TableCardPreview {
  background?: string
  borderColor?: string
  borderTopColor?: string
}

/** 画廊卡片预览：隔行底纹 > 整表底纹；首行底纹当顶边、整表边框当边色 */
export function tableStyleCardPreview(display: TableStyleDisplay | undefined): TableCardPreview {
  const band1 = display?.band1Fill
  const band2 = display?.band2Fill
  const background = band1
    ? `repeating-linear-gradient(to bottom,#${band1} 0 50%,#${band2 ?? band1} 50% 100%)`
    : display?.fill
      ? `#${display.fill}`
      : undefined
  const edge = display?.borders?.top?.color ?? display?.borders?.left?.color
  const firstRow = display?.firstRow?.fill
  return {
    ...(background ? { background } : {}),
    ...(edge ? { borderColor: `#${edge}` } : {}),
    ...(firstRow ? { borderTopColor: `#${firstRow}` } : {}),
  }
}
