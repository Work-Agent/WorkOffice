/**
 * 网格与参考线设置（视图 ▸ 显示 ▸ 网格设置…）的偏好与纯逻辑。
 *
 * 网格不写进文件：PowerPoint 把「显示网格 / 对齐网格 / 间距」存成用户偏好，
 * 这里同样落 localStorage（与缩放/标尺一致），拖动时的吸附由 `SlideCanvas` 用
 * 这些网格线并入元素吸附目标（`snap.ts` 的 computeSnap）。
 */

export interface GridPrefs {
  /** 网格间距（画布 px，按 FIT_WIDTH 视口） */
  spacingPx: number
  /** 显示网格线 */
  show: boolean
  /** 拖动时对齐网格 */
  snap: boolean
  /** 拖动时对齐其他对象/参考线（智能参考线） */
  snapObjects: boolean
}

export const GRID_SPACING_MIN = 4
export const GRID_SPACING_MAX = 200

export const DEFAULT_GRID_PREFS: GridPrefs = {
  spacingPx: 20,
  show: false,
  snap: false,
  snapObjects: true,
}

const KEY = 'slides.gridPrefs'

export function loadGridPrefs(): GridPrefs {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return DEFAULT_GRID_PREFS
    const parsed = JSON.parse(raw) as Partial<GridPrefs>
    return {
      spacingPx: clampSpacing(parsed.spacingPx ?? DEFAULT_GRID_PREFS.spacingPx),
      show: parsed.show === true,
      snap: parsed.snap === true,
      snapObjects: parsed.snapObjects !== false,
    }
  } catch {
    return DEFAULT_GRID_PREFS
  }
}

export function saveGridPrefs(prefs: GridPrefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs))
  } catch {
    /* 存储不可用时只在本次会话生效 */
  }
}

export const clampSpacing = (value: number): number =>
  Math.min(GRID_SPACING_MAX, Math.max(GRID_SPACING_MIN, Math.round(value)))

/** 网格线（画布坐标）：竖线从 0 起每 spacing 一条，水平同理 */
export function gridLines(
  spacingPx: number,
  widthPx: number,
  heightPx: number,
): { v: number[]; h: number[] } {
  const step = clampSpacing(spacingPx)
  const v: number[] = []
  const h: number[] = []
  for (let x = step; x < widthPx; x += step) v.push(x)
  for (let y = step; y < heightPx; y += step) h.push(y)
  return { v, h }
}
