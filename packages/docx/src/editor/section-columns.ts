import type { SectionSettings } from '@genoffice/docx-engine'

/** 分栏对话框交给节设置的变化（与 ColumnsDialog 的 ColumnsDialogValue 同形） */
export interface ColumnsPayload {
  columns: number
  /** unequal columns, twips; absent for equal ones */
  colWidths?: number[]
  /** the gap after each unequal column but the last, twips */
  colSpaces?: number[]
  /** the gap between equal columns, twips */
  colSpace?: number
  lineBetween?: boolean
  scope?: 'section' | 'whole' | 'forward'
}

const validLengths = (list: number[] | undefined, n: number, min: number): list is number[] =>
  list?.length === n && list.every((w) => Number.isFinite(w) && w >= min)

/** 回到等宽分栏：去掉不等宽列表（与上游 inEqualColumns 相同语义） */
function inEqualColumns(section: SectionSettings, columns: number): SectionSettings {
  const { colWidths: _widths, colSpaces: _spaces, colEqualWidth: _equal, ...rest } = section
  return {
    ...rest,
    columns,
    ...(section.colEqualWidth === false ? { colEqualWidth: true } : {}),
  }
}

/** 把分栏对话框的值写到 section 上；不等宽按宽度比例缩放（沿用上游 withColumns） */
export function withColumns(
  section: SectionSettings,
  { columns, colWidths, colSpaces, colSpace, lineBetween }: ColumnsPayload,
  from: SectionSettings,
): SectionSettings {
  const unequal = columns > 1 && validLengths(colWidths, columns, 1)
  const gap = colSpace !== undefined && Number.isFinite(colSpace) && colSpace >= 0 ? colSpace : null
  const spaces = unequal && validLengths(colSpaces, columns - 1, 0) ? colSpaces : null
  const gaps = (s: SectionSettings): number =>
    spaces ? spaces.reduce((sum, w) => sum + w, 0) : (gap ?? s.colSpace ?? 720) * (columns - 1)
  const textWidthOf = (s: SectionSettings): number =>
    s.pageWidth - s.marginLeft - s.marginRight - gaps(s)
  const scale = textWidthOf(section) / textWidthOf(from)
  const { colSep: _sep, colSpaces: _spaces, ...next } = unequal
    ? {
        ...section,
        columns,
        colWidths: colWidths.map((w) => Math.round(scale > 0 ? w * scale : w)),
        colEqualWidth: false,
      }
    : inEqualColumns(section, columns)
  return {
    ...next,
    ...(spaces && { colSpaces: spaces }),
    ...(gap !== null && { colSpace: gap }),
    ...(lineBetween && columns > 1 && { colSep: true }),
    ...(!lineBetween || columns <= 1 ? { colSep: false } : {}),
  }
}
