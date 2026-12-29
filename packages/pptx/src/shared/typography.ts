// ─── 全局排版规范（P0-A）：数字语义识别 + 格式标准化 + 变更追踪 ────────
//
// 统一规则（不可绕过）：数字与中文单位/量词之间必须有一个半角空格；
// 普通数量/金额/人数等整数 ≥4 位加千分位；年份、日期、电话/账号/编号、
// 产品编码、百分比不拆；百分号前不加空格；中英文按明确语言边界加空格。
//
// 职责：本模块只做「格式标准化 + lint + 变更记录」，不做几何判断、不静默改数据：
//   - create：expandDeck 输出前统一规范化并写 notes；
//   - apply：pptx.apply 的文本 op 规范化并在回执写 notes；
//   - check：检查原始输入是否符合规范（不自动修复）；
//   - audit/渲染几何检查：另行基于实际字体度量与文字区域判断。

export interface TypographyChange {
  before: string
  after: string
}

const UNITS = [
  '个百分点',
  '百分点',
  '平方米',
  '百万元',
  '万元',
  '亿元',
  '万单',
  '千元',
  '小时',
  '分钟',
  '季度',
  '公里',
  '千米',
  '公斤',
  '千克',
  '毫升',
  '平米',
  '个月',
  '周岁',
  '百万',
  '千万',
  '万元',
  '万',
  '亿',
  '元',
  '人',
  '名',
  '位',
  '个',
  '家',
  '店',
  '单',
  '笔',
  '件',
  '台',
  '套',
  '张',
  '条',
  '项',
  '份',
  '页',
  '次',
  '天',
  '日',
  '周',
  '月',
  '年',
  '米',
  '克',
  '吨',
  '升',
  '岁',
  '层',
  '楼',
  '号',
  '版',
  '期',
  '款',
  '类',
  '种',
  '只',
  '辆',
  '架',
  '艘',
  '批',
  '组',
  '轮',
  '届',
  '折',
  '成',
  '倍',
].sort((a, b) => b.length - a.length)
const UNIT_ALT = UNITS.join('|')
const NUMBER_ALT = String.raw`[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)`
const RANGE_SEP = '[–—~\\-至到]'

// 保护区：URL / email / 路径 / 行内代码 / 日期时间 / hex / 产品编码（Q1、VIP5、SKU-001、5G）
const PROTECT_RE = new RegExp(
  [
    '`[^`\\n]*`',
    String.raw`(?:https?:\/\/|file:\/\/|www\.)[^\s]+`,
    String.raw`[\w.+-]+@[\w.-]+\.\w+`,
    String.raw`[A-Za-z]:\\[^\s]+`,
    String.raw`\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T ]\d{1,2}:\d{2}(?::\d{2})?)?\b`,
    String.raw`\b\d{1,2}:\d{2}(?::\d{2})?\b`,
    String.raw`#[0-9A-Fa-f]{6}(?:[0-9A-Fa-f]{2})?\b`,
    String.raw`\b[A-Za-z]+[-_]?\d+[A-Za-z0-9_-]*\b`,
    String.raw`\b\d+[A-Za-z]+[A-Za-z0-9_-]*\b`,
  ].join('|'),
  'g',
)

function maskProtected(text: string): { masked: string; tokens: string[] } {
  const tokens: string[] = []
  const masked = text.replace(PROTECT_RE, (token) => {
    const index = tokens.length
    tokens.push(token)
    return `\u0000${index}\u0000`
  })
  return { masked, tokens }
}

function unmaskProtected(text: string, tokens: string[]): string {
  return text.replace(/\u0000(\d+)\u0000/g, (_, index: string) => tokens[Number(index)] ?? '')
}

function groupNumber(raw: string, allowGroup: boolean): string {
  if (!allowGroup) return raw
  const sign = /^[+-]/.test(raw) ? raw[0]! : ''
  const body = sign ? raw.slice(1) : raw
  const [intPart = '', frac] = body.replace(/,/g, '').split('.')
  const grouped =
    intPart.length >= 4 ? intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : intPart
  return `${sign}${grouped}${frac !== undefined ? `.${frac}` : ''}`
}

function formatNumberWithUnit(
  number: string,
  unit: string,
  range?: { sep: string; end: string },
): string {
  const isPercent = unit === '%' || unit === '％'
  const isYear = unit === '年'
  const allowGroup = !isPercent && !isYear
  const first = groupNumber(number, allowGroup)
  const body = range
    ? `${first}${range.sep}${groupNumber(range.end, allowGroup)}`
    : first
  if (isPercent) return `${body}${unit}`
  return `${body} ${unit}`
}

function normalizeNumbersAndUnits(text: string): string {
  // 序数：第1季度 → 第 1 季度；第1 → 第 1（数字与量词由下面的数字规则处理）
  let out = text.replace(/第(?=\d)/g, '第 ')
  const re = new RegExp(
    `(${NUMBER_ALT})(?:\\s*(${RANGE_SEP})\\s*(${NUMBER_ALT}))?(\\s*)(${UNIT_ALT}|[%％])`,
    'g',
  )
  out = out.replace(re, (match, num: string, sep: string | undefined, end: string | undefined, _space: string, unit: string) => {
    // 范围缺少终点时退回原样匹配（理论上不会发生，保持防御）
    if (sep !== undefined && end === undefined) return match
    return formatNumberWithUnit(num, unit, sep !== undefined && end !== undefined ? { sep, end } : undefined)
  })
  return out
}

/** 规范化一段文本（幂等）。 */
export function normalizeTypography(input: string): string {
  if (!input || !/[0-9A-Za-z\u4e00-\u9fff]/.test(input)) return input
  const { masked, tokens } = maskProtected(input)
  let text = normalizeNumbersAndUnits(masked)
  // 中英文边界空格（只处理明确的语言边界；保护区已 mask，不拆编码/URL/路径）
  text = text.replace(/([\u4e00-\u9fff])([A-Za-z])/g, '$1 $2')
  text = text.replace(/([A-Za-z])([\u4e00-\u9fff])/g, '$1 $2')
  return unmaskProtected(text, tokens)
}

export function typographyChangeOf(text: string): TypographyChange | null {
  if (typeof text !== 'string' || !text) return null
  const after = normalizeTypography(text)
  return after === text ? null : { before: text, after }
}

export interface TypographyFinding {
  path: string
  before: string
  after: string
  message: string
}

/** 对原始页面输入做格式 lint（不自动修复；定位到字段路径）。 */
export function typographyPageFindings(page: unknown): TypographyFinding[] {
  const out: TypographyFinding[] = []
  const visit = (value: unknown, path: string): void => {
    if (typeof value === 'string') {
      const change = typographyChangeOf(value)
      if (change)
        out.push({
          path: path || 'text',
          before: change.before,
          after: change.after,
          message: `文本排版未规范化：${change.before} → ${change.after}`,
        })
      return
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`))
      return
    }
    if (!value || typeof value !== 'object') return
    const obj = value as Record<string, unknown>
    for (const [key, child] of Object.entries(obj)) {
      if (key === 'elements' && Array.isArray(child)) {
        if (path === '') visitElements(child)
        continue
      }
      if (NON_TEXT_KEYS.has(key)) continue
      visit(child, path ? `${path}.${key}` : key)
    }
  }
  const visitElements = (elements: unknown[]): void => {
    elements.forEach((element, elementIndex) => {
      if (!element || typeof element !== 'object') return
      const el = element as Record<string, unknown>
      if (el['type'] !== 'text') return
      const paragraphs = el['paragraphs']
      if (!Array.isArray(paragraphs)) return
      paragraphs.forEach((paragraph, pIndex) => {
        if (!paragraph || typeof paragraph !== 'object') return
        const runs = (paragraph as Record<string, unknown>)['runs']
        if (!Array.isArray(runs)) return
        runs.forEach((run, rIndex) => {
          if (!run || typeof run !== 'object') return
          const text = (run as Record<string, unknown>)['text']
          if (typeof text === 'string') {
            const change = typographyChangeOf(text)
            if (change)
              out.push({
                path: `elements[${elementIndex}].paragraphs[${pIndex}].runs[${rIndex}].text`,
                before: change.before,
                after: change.after,
                message: `文本排版未规范化：${change.before} → ${change.after}`,
              })
          }
        })
      })
    })
  }
  visit(page, '')
  return out
}

// 非文本字段（布局/样式/颜色/图片 URL 等）不参与文案排版检查
const NON_TEXT_KEYS = new Set([
  'layout',
  'type',
  'style',
  'tone',
  'density',
  'decor',
  'align',
  'imageRatio',
  'imageTint',
  'imageStyle',
  'background',
  'image',
  'images',
  'imageQueries',
  'logo',
  'productImages',
  'nativeChart',
  'nativeTable',
  'planPageId',
  'agendaId',
  'pageRole',
  'contentDensity',
])

/** 收集页面中会落入文本元素的字符串（用于 create 规范化/notes 与 lint）。 */
export function collectPageTextStrings(page: unknown): string[] {
  const out: string[] = []
  const visit = (value: unknown, path: string): void => {
    if (typeof value === 'string') {
      if (path) out.push(value)
      return
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`))
      return
    }
    if (!value || typeof value !== 'object') return
    const obj = value as Record<string, unknown>
    if (Array.isArray(obj['elements'])) {
      for (const element of obj['elements']) {
        if (!element || typeof element !== 'object') continue
        const el = element as Record<string, unknown>
        if (el['type'] !== 'text' || !Array.isArray(el['paragraphs'])) continue
        for (const paragraph of el['paragraphs']) {
          if (!paragraph || typeof paragraph !== 'object') continue
          const runs = (paragraph as Record<string, unknown>)['runs']
          if (!Array.isArray(runs)) continue
          for (const run of runs) {
            if (!run || typeof run !== 'object') continue
            const text = (run as Record<string, unknown>)['text']
            if (typeof text === 'string') out.push(text)
          }
        }
      }
    }
    for (const [key, child] of Object.entries(obj)) {
      if (key === 'elements' || NON_TEXT_KEYS.has(key)) continue
      visit(child, path ? `${path}.${key}` : key)
    }
  }
  visit(page, '')
  return out
}

/** 规范化元素里的文本 runs（只改 runs[].text，不改布局/几何/字体）。 */
export function normalizeElementsTypography(
  elements: readonly unknown[],
): { elements: unknown[]; changes: TypographyChange[] } {
  const changes: TypographyChange[] = []
  const normalizeText = (text: string): string => {
    const after = normalizeTypography(text)
    if (after !== text) changes.push({ before: text, after })
    return after
  }
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map((item) => walk(item))
    if (!value || typeof value !== 'object') return value
    const obj = value as Record<string, unknown>
    if (Array.isArray(obj['runs'])) {
      return {
        ...obj,
        runs: obj['runs'].map((run) => {
          if (!run || typeof run !== 'object') return run
          const item = run as Record<string, unknown>
          return typeof item['text'] === 'string'
            ? { ...item, text: normalizeText(item['text']) }
            : run
        }),
      }
    }
    const next: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(obj)) next[key] = walk(child)
    return next
  }
  const normalized = elements.map((element) => walk(element))
  return { elements: normalized, changes }
}

/** 规范化 paragraphs 数组里的 runs[].text（用于 apply/setText 等命令）。 */
export function normalizeParagraphsTypography(
  paragraphs: unknown,
): { paragraphs: unknown[]; changes: TypographyChange[] } {
  if (!Array.isArray(paragraphs)) return { paragraphs: [], changes: [] }
  const changes: TypographyChange[] = []
  const out = paragraphs.map((paragraph) => {
    if (!paragraph || typeof paragraph !== 'object') return paragraph
    const obj = paragraph as Record<string, unknown>
    if (!Array.isArray(obj['runs'])) return paragraph
    return {
      ...obj,
      runs: obj['runs'].map((run) => {
        if (!run || typeof run !== 'object') return run
        const item = run as Record<string, unknown>
        if (typeof item['text'] !== 'string') return run
        const after = normalizeTypography(item['text'])
        if (after !== item['text']) changes.push({ before: item['text'], after })
        return { ...item, text: after }
      }),
    }
  })
  return { paragraphs: out, changes }
}

export function summarizeTypographyChanges(changes: readonly TypographyChange[], max = 2): string {
  const examples = changes.slice(0, max).map((change) => `${change.before} → ${change.after}`)
  return examples.join('；') + (changes.length > max ? `；…共 ${changes.length} 处` : '')
}
