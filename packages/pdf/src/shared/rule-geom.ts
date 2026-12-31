// ─── 表格线（页面规则）几何 ─────────────────────────────────────────
//
// 从 pdf.js 的 path buffer 里读出「横向 / 纵向直线」的纯几何部分：
// 变换矩阵、子路径拆分、直线判定、细长填充矩形取中线。
// operator list 的遍历在 GenOffice renderer 的 page-rules 中（那里才有 pdfjs 运行时）。
//
// 坐标一律是 PDF user space（y 向上），与文本项、版面 bbox 同一空间。

/** [x1, y1, x2, y2]，x1 ≤ x2、y1 ≤ y2；横线 y1 === y2，竖线 x1 === x2。 */
export type PageRule = readonly [number, number, number, number]

export type Matrix = [number, number, number, number, number, number]

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0]

/** 直线允许的漂移（沿长度方向以外），超过就不算横平竖直。 */
const AXIS_TOLERANCE = 0.5
/** 短于此长度的线段不算表格线。 */
const MIN_RULE_LENGTH = 6
/** 厚于此值的填充矩形 / 描边不算线，而是框。 */
const MAX_RULE_THICKNESS = 2.5

/** m × n（PDF 行向量顺序：先应用 m，再应用 n）。 */
export function mul(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ]
}

export function applyMatrix(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
}

/** pdf.js path buffer 的绘制指令（DrawOPS，display build 不导出）。 */
const DRAW_MOVE = 0
const DRAW_LINE = 1
const DRAW_CURVE = 2
const DRAW_QUAD = 3
const DRAW_CLOSE = 4

/** 一条子路径：user space 的点，直边段（点索引对），是否含曲线。 */
export interface Subpath {
  pts: [number, number][]
  segs: [number, number][]
  curved: boolean
}

/** 把 pdf.js 的 path buffer 拆成子路径，每个点都过 CTM。 */
export function readSubpaths(buffer: ArrayLike<number>, ctm: Matrix): Subpath[] {
  const out: Subpath[] = []
  let current: Subpath | null = null
  const begin = (start: [number, number]): Subpath => {
    const subpath: Subpath = { pts: [start], segs: [], curved: false }
    out.push(subpath)
    return subpath
  }
  for (let i = 0; i < buffer.length; ) {
    const op = buffer[i++]
    switch (op) {
      case DRAW_MOVE:
        current = begin(applyMatrix(ctm, buffer[i]!, buffer[i + 1]!))
        i += 2
        break
      case DRAW_LINE: {
        current ??= begin(applyMatrix(ctm, buffer[i]!, buffer[i + 1]!))
        current.pts.push(applyMatrix(ctm, buffer[i]!, buffer[i + 1]!))
        current.segs.push([current.pts.length - 2, current.pts.length - 1])
        i += 2
        break
      }
      case DRAW_CURVE:
      case DRAW_QUAD: {
        const n = op === DRAW_CURVE ? 6 : 4
        const ex = buffer[i + n - 2]!
        const ey = buffer[i + n - 1]!
        current ??= begin(applyMatrix(ctm, ex, ey))
        current.curved = true
        current.pts.push(applyMatrix(ctm, ex, ey))
        i += n
        break
      }
      case DRAW_CLOSE:
        if (current && current.pts.length > 1) current.segs.push([current.pts.length - 1, 0])
        // closePath 之后的新线段从子路径起点开始
        if (current) current = begin(current.pts[0]!)
        break
      default:
        // 未知指令：剩下的 buffer 不能再安全解码
        return out
    }
  }
  return out
}

/** 满足长度与轴向要求的线段；否则 null。 */
export function ruleOf(a: [number, number], b: [number, number]): PageRule | null {
  const dx = Math.abs(b[0] - a[0])
  const dy = Math.abs(b[1] - a[1])
  if (dy <= AXIS_TOLERANCE && dx >= MIN_RULE_LENGTH) {
    const y = (a[1] + b[1]) / 2
    return [Math.min(a[0], b[0]), y, Math.max(a[0], b[0]), y]
  }
  if (dx <= AXIS_TOLERANCE && dy >= MIN_RULE_LENGTH) {
    const x = (a[0] + b[0]) / 2
    return [x, Math.min(a[1], b[1]), x, Math.max(a[1], b[1])]
  }
  return null
}

/** 细长轴对齐填充矩形的中心线。 */
export function filledRule(subpath: Subpath): PageRule | null {
  if (subpath.curved || subpath.pts.length < 4) return null
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const [x, y] of subpath.pts) {
    x0 = Math.min(x0, x)
    y0 = Math.min(y0, y)
    x1 = Math.max(x1, x)
    y1 = Math.max(y1, y)
  }
  // 所有顶点必须落在包围盒四角，且四角都用上
  const eps = 0.01
  const corners = new Set<number>()
  for (const [x, y] of subpath.pts) {
    const cx = Math.abs(x - x0) <= eps ? 0 : Math.abs(x - x1) <= eps ? 1 : -1
    const cy = Math.abs(y - y0) <= eps ? 0 : Math.abs(y - y1) <= eps ? 2 : -1
    if (cx < 0 || cy < 0) return null
    corners.add(cx + cy)
  }
  if (corners.size !== 4) return null
  const w = x1 - x0
  const h = y1 - y0
  if (h <= MAX_RULE_THICKNESS && w >= MIN_RULE_LENGTH && h < w) {
    const y = (y0 + y1) / 2
    return [x0, y, x1, y]
  }
  if (w <= MAX_RULE_THICKNESS && h >= MIN_RULE_LENGTH && w < h) {
    const x = (x0 + x1) / 2
    return [x, y0, x, y1]
  }
  return null
}

/** 描边的设备宽度 ≈ lineWidth × √|det(CTM)|；宽笔画像色带而不是线。 */
export function strokeWidthInUserSpace(lineWidth: number, ctm: Matrix): number {
  const det = Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2])
  return lineWidth * Math.sqrt(det)
}

/** 只保留包围盒有交叠的竖线 x 坐标（升序去重），用于表格列边界。 */
export function verticalRuleXs(
  rules: readonly PageRule[],
  bbox: readonly [number, number, number, number],
  tolerance = 1,
): number[] {
  const xs: number[] = []
  for (const rule of rules) {
    const [x1, y1, x2, y2] = rule
    if (Math.abs(x1 - x2) > 0.01) continue
    if (Math.max(y1, bbox[1]) > Math.min(y2, bbox[3])) continue
    if (x1 < bbox[0] - tolerance || x1 > bbox[2] + tolerance) continue
    xs.push(x1)
  }
  const sorted = xs.sort((a, b) => a - b)
  const out: number[] = []
  for (const x of sorted) {
    if (out.length === 0 || x - out[out.length - 1]! > tolerance) out.push(x)
  }
  return out
}
