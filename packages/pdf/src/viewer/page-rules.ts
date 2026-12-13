// ─── 页面规则（表格线）提取 ─────────────────────────────────────────
//
// 从一页的 pdf.js operator list 里读出横 / 竖直线（表格的行列线），
// 不渲染、不写盘。纯几何部分在 shared/rule-geom.ts。
//
// 语义与上游 renderer/page-rules.ts 一致（当前 pin 没有该文件 → 本地实现）：
// - 描边直线段：与水平/垂直偏差 ≤0.5pt、长度 ≥6pt、线宽 ≤2.5pt；
// - 填充的轴对齐细长矩形（≤2.5pt 厚、≥6pt 长）取中心线；
// - 坐标经 CTM（cm / q-Q / Form XObject 矩阵）换到 PDF user space；
// - 曲线、纯裁剪、宽描边、填充框、标注外观都不算。
//
// 用途：表格导出时用真实表格线校正列边界（文本层聚类在缺字/字距变化时
// 容易把两列并成一列）。

import type { PDFPageProxy } from 'pdfjs-dist'
import { AnnotationMode, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs'
import {
  IDENTITY,
  filledRule,
  mul,
  readSubpaths,
  ruleOf,
  strokeWidthInUserSpace,
  type Matrix,
  type PageRule,
} from '../shared/rule-geom'

export type { PageRule } from '../shared/rule-geom'

const STROKE_OPS = new Set<number>([
  OPS.stroke,
  OPS.closeStroke,
  OPS.fillStroke,
  OPS.eoFillStroke,
  OPS.closeFillStroke,
  OPS.closeEOFillStroke,
])

const FILL_OPS = new Set<number>([
  OPS.fill,
  OPS.eoFill,
  OPS.fillStroke,
  OPS.eoFillStroke,
  OPS.closeFillStroke,
  OPS.closeEOFillStroke,
])

/** 描边宽度上限（user space） */
const MAX_RULE_THICKNESS = 2.5

interface GState {
  ctm: Matrix
  lineWidth: number
}

/** 一页的横 / 竖表格线。失败时返回空数组（版面回退到文本聚类）。 */
export async function extractPageRules(page: PDFPageProxy): Promise<PageRule[]> {
  const ops = await page.getOperatorList({ annotationMode: AnnotationMode.DISABLE })
  const rules: PageRule[] = []
  const seen = new Set<string>()
  const push = (rule: PageRule | null): void => {
    if (!rule || !Number.isFinite(rule[0] + rule[1] + rule[2] + rule[3])) return
    const key = rule.map((value) => value.toFixed(2)).join(',')
    if (seen.has(key)) return
    seen.add(key)
    rules.push(rule)
  }

  let state: GState = { ctm: IDENTITY, lineWidth: 1 }
  const stack: GState[] = []
  const { fnArray, argsArray } = ops
  for (let i = 0; i < fnArray.length; i += 1) {
    const fn = fnArray[i]
    const args = argsArray[i] as unknown[]
    switch (fn) {
      case OPS.save:
        stack.push(state)
        break
      case OPS.restore:
        state = stack.pop() ?? state
        break
      case OPS.transform:
        state = { ...state, ctm: mul(args as Matrix, state.ctm) }
        break
      case OPS.setLineWidth:
        state = { ...state, lineWidth: Number(args[0]) || 0 }
        break
      case OPS.setGState:
        for (const [key, value] of (args[0] as [string, unknown][] | undefined) ?? []) {
          if (key === 'LW' && typeof value === 'number') state = { ...state, lineWidth: value }
        }
        break
      case OPS.paintFormXObjectBegin: {
        stack.push(state)
        const matrix = args[0] as ArrayLike<number> | null | undefined
        if (matrix && matrix.length === 6) {
          state = { ...state, ctm: mul(Array.from(matrix) as Matrix, state.ctm) }
        }
        break
      }
      case OPS.paintFormXObjectEnd:
        state = stack.pop() ?? state
        break
      case OPS.constructPath: {
        // pdf.js 5+/6：args = [paintOp, [path buffer | null], minMax | null]
        const paint = args[0] as number
        const buffer = (args[1] as (ArrayLike<number> | null)[] | undefined)?.[0]
        if (!buffer) break
        const stroked = STROKE_OPS.has(paint)
        const filled = FILL_OPS.has(paint)
        if (!stroked && !filled) break // endPath：裁剪或空操作
        const subpaths = readSubpaths(buffer, state.ctm)
        if (stroked && strokeWidthInUserSpace(state.lineWidth, state.ctm) <= MAX_RULE_THICKNESS) {
          for (const subpath of subpaths) {
            for (const [a, b] of subpath.segs) {
              push(ruleOf(subpath.pts[a]!, subpath.pts[b]!))
            }
          }
        }
        if (filled) {
          for (const subpath of subpaths) push(filledRule(subpath))
        }
        break
      }
      default:
        break
    }
  }
  return rules
}
