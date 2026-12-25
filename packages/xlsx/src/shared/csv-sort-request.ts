// ─── 大 CSV 排序请求解析（Univer sort-range 参数 → 引擎 sortSave 请求）──
//
// 大表流式会话里就地排序会触发「需要完整加载」并失败；App 拦截
// `sheet.command.sort-range` 后把列规则/表头标记转成引擎 `sortSave` 的
// `{ keys, hasHeader }`。这里只做纯数据转换，方便单测。

export interface CsvSortRequestKey {
  readonly column: number
  readonly order: 'a' | 'd'
}

export interface CsvSortRequest {
  readonly keys: CsvSortRequestKey[]
  readonly hasHeader: boolean
}

export interface CsvHeaderProbe {
  readonly firstRow: readonly unknown[]
  readonly secondRow: readonly unknown[]
}

function isNumericLike(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return false
    return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)
  }
  return false
}

/// 第二行里常见的「数据」文本形态（单列全是文本时，仅靠类型差异无法区分表头
/// 与数据；日期/编码这类形态仍能提供强证据）。
function looksLikeDataText(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (text === '') return false
  return (
    /^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/.test(text) ||
    /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(text) ||
    /^[A-Za-z]{1,4}[-_]?\d{3,}$/.test(text) ||
    /^0\d{2,}$/.test(text)
  )
}

/// 快捷排序（Ribbon 升序/降序）对 Univer 只传 hasTitle=false；当选区从第 0 行
/// 开始且首行是文本、下一行出现数值/布尔/数据形态文本时，按「含表头」处理，
/// 避免把表头排进数据。
///
/// 注意分母只统计「首行非空且文本」的候选列：整表/整行选区常带出右侧一片空列，
/// 若把空列算进 columns，11 列数据的表头会被 26 列宽度稀释成 11 < 13 而误判为
/// 无表头，最终把表头一起排序。
export function looksLikeCsvHeaderRow(probe: CsvHeaderProbe | undefined): boolean {
  if (!probe) return false
  const width = Math.min(
    Math.max(probe.firstRow.length, probe.secondRow.length),
    64,
  )
  if (width === 0) return false
  let candidates = 0
  let evidence = 0
  let firstRowDataLike = 0
  let secondRowNonEmpty = 0
  for (let index = 0; index < width; index += 1) {
    const first = probe.firstRow[index]
    const second = probe.secondRow[index]
    if (typeof first !== 'string' || first.trim() === '' || isNumericLike(first)) continue
    candidates += 1
    if (looksLikeDataText(first)) firstRowDataLike += 1
    if (
      (typeof second === 'string' && second.trim() !== '') ||
      typeof second === 'number' ||
      typeof second === 'boolean'
    ) {
      secondRowNonEmpty += 1
    }
    if (
      typeof second === 'number' ||
      typeof second === 'boolean' ||
      isNumericLike(second) ||
      (looksLikeDataText(second) && !looksLikeDataText(first))
    ) {
      evidence += 1
    }
  }
  if (candidates === 0) return false
  if (evidence >= 1) return true
  // 全是文本列（姓名/城市等）没有类型差异可用；首行是普通文本、次行有内容，
  // 且首行本身不像数据（订单号/日期），按表头处理，避免误把标题排进数据。
  return firstRowDataLike === 0 && secondRowNonEmpty >= 1
}

/// 从 `sheet.command.sort-range` 的 params 还原排序请求；非法/空规则返回 null。
export function sortRequestFromSortRangeParams(
  params: unknown,
  headerProbe?: CsvHeaderProbe,
): CsvSortRequest | null {
  if (!params || typeof params !== 'object') return null
  const shape = params as {
    range?: { startRow?: unknown; endRow?: unknown }
    orderRules?: unknown
    hasTitle?: unknown
    __hasTitleChosen?: unknown
  }
  if (!Array.isArray(shape.orderRules)) return null
  const keys: CsvSortRequestKey[] = []
  for (const raw of shape.orderRules) {
    if (!raw || typeof raw !== 'object') continue
    const rule = raw as { colIndex?: unknown; type?: unknown }
    const column = Number(rule.colIndex)
    if (!Number.isInteger(column) || column < 0 || column >= 16_384) continue
    const type = String(rule.type ?? 'asc').toLowerCase()
    keys.push({ column, order: type === 'desc' || type === 'd' ? 'd' : 'a' })
    if (keys.length >= 3) break
  }
  if (keys.length === 0) return null
  let hasHeader = shape.hasTitle === true
  // 用户在排序选项/自定义排序里显式勾选或取消「数据包含标题」时不再用探测
  // 覆盖（否则取消勾选会被启发式又改回 true）。
  if (!hasHeader && shape.__hasTitleChosen !== true) {
    const startRow = Number(shape.range?.startRow ?? 0)
    const endRow = Number(shape.range?.endRow ?? 0)
    if (startRow === 0 && endRow > 0) hasHeader = looksLikeCsvHeaderRow(headerProbe)
  }
  return { keys, hasHeader }
}
