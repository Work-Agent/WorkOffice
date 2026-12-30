// ─── DeckPlan（P0-B）：先整份规划，再逐页生成 ─────────────────────────
//
// 定位：DeckPlan 说明「整份汇报为什么这样组织、每部分讲什么、每页要表达什么、
// 篇幅如何分配」；负责章节树（agenda）、页面预算、页面内容目标与议程覆盖。
// 与旧 outline 分开：outline 只告诉引擎准备生成哪些页面；DeckPlan 是规划层。
//
// 规则（评审冻结版）：
//   - 议程覆盖率 100%：每个叶子议程项必须有章节入口（section 页或同标题页）
//     以及至少一张实质内容页（content/data）；
//   - 页面孤立率 0%：content/data/section 页必须归属合法 agendaId；
//   - 页面预算 min/target/max：>max error、<min error、<target warning；
//     章节页计入对应 agenda 预算；cover/agenda/closing/appendix 不计入；
//   - 实质页必须完整：title/keyMessage/evidence(≥1)/takeaway/brief；
//     keyMessage 不能只是标题复述；
//   - plan ↔ pages 强制对账：稳定 page.id ↔ 实际 page.planPageId（按顺序），
//     实际页必须落实 keyMessage、evidence、takeaway 文本（不是只 title/layout 匹配）。

import { LAYOUT_NAMES } from './layouts'
import { normalizeTypography } from './typography'
import { layoutFitIssues, planPageFitIssues } from './layout-fit'

export type PlanPageRole =
  | 'cover'
  | 'agenda'
  | 'section'
  | 'content'
  | 'data'
  | 'closing'
  | 'appendix'
export type PlanContentDensity = 'low' | 'medium' | 'high'
export type PlanPageType = 'cover' | 'content' | 'data' | 'closing'

export interface PageBudget {
  min: number
  target: number
  max: number
}

export interface PlanAgendaItem {
  id: string
  title: string
  parentId?: string
  goal?: string
  pageBudget?: PageBudget
}

export interface PlanPage {
  id: string
  title: string
  type: PlanPageType
  pageRole: PlanPageRole
  agendaId?: string
  layout: string
  keyMessage?: string
  evidence?: string[]
  takeaway?: string
  brief: string
  contentDensity: PlanContentDensity
  image_queries?: string[]
  chartTitle?: string
}

export interface DeckPlanV1 {
  v: 1
  title?: string
  goal: string
  coreHook: string
  agenda: PlanAgendaItem[]
  pages: PlanPage[]
}

export interface PlanIssue {
  path: string
  level: 'error' | 'warning'
  message: string
}

export interface PlanStats {
  plannedPages: number
  agendaCount: number
  leafAgendaCount: number
  coveredAgendaCount: number
  agendaCoverage: number
  contentPageCount: number
  orphanPageCount: number
  isolation: number
}

export interface DeckPlanValidation {
  errors: PlanIssue[]
  warnings: PlanIssue[]
  stats: PlanStats
  plan?: DeckPlanV1
}

const PAGE_TYPES = new Set(['cover', 'content', 'data', 'closing'])
const PAGE_ROLES = new Set([
  'cover',
  'agenda',
  'section',
  'content',
  'data',
  'closing',
  'appendix',
])
const DENSITIES = new Set(['low', 'medium', 'high'])
const NON_BUDGET_ROLES = new Set(['cover', 'agenda', 'closing', 'appendix'])
const AGENDA_KEYS = new Set(['id', 'title', 'parentId', 'goal', 'pageBudget'])
const PAGE_KEYS = new Set([
  'id',
  'title',
  'type',
  'pageRole',
  'agendaId',
  'layout',
  'keyMessage',
  'evidence',
  'takeaway',
  'brief',
  'contentDensity',
  'image_queries',
  'chartTitle',
])
const PLAN_KEYS = new Set(['v', 'title', 'goal', 'coreHook', 'agenda', 'pages'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function normText(value: string): string {
  return normalizeTypography(value).replace(/\s+/g, ' ').trim()
}

function parseIntValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

function parseMaybeJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  const text = raw.trim()
  if (!text.startsWith('{') && !text.startsWith('[')) return raw
  try {
    return JSON.parse(text)
  } catch {
    return raw
  }
}

export function pagesOfInput(raw: unknown): unknown[] | null {
  if (Array.isArray(raw)) return raw
  if (isRecord(raw)) {
    if (Array.isArray(raw['pages'])) return raw['pages'] as unknown[]
    if (Array.isArray(raw['elements'])) return [raw]
  }
  return null
}

function emptyStats(): PlanStats {
  return {
    plannedPages: 0,
    agendaCount: 0,
    leafAgendaCount: 0,
    coveredAgendaCount: 0,
    agendaCoverage: 0,
    contentPageCount: 0,
    orphanPageCount: 0,
    isolation: 0,
  }
}

function visibleTextOfPage(page: unknown): string {
  const out: string[] = []
  const NON_TEXT = new Set([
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
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      out.push(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (!isRecord(value)) return
    if (Array.isArray(value['elements'])) {
      for (const element of value['elements']) {
        if (!isRecord(element) || element['type'] !== 'text') continue
        const paragraphs = element['paragraphs']
        if (!Array.isArray(paragraphs)) continue
        for (const paragraph of paragraphs) {
          if (!isRecord(paragraph) || !Array.isArray(paragraph['runs'])) continue
          for (const run of paragraph['runs'])
            if (isRecord(run) && typeof run['text'] === 'string') out.push(run['text'])
        }
      }
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === 'elements' || NON_TEXT.has(key)) continue
      visit(child)
    }
  }
  visit(page)
  return out.join('\n')
}

export function validateDeckPlan(raw: unknown): DeckPlanValidation {
  const errors: PlanIssue[] = []
  const warnings: PlanIssue[] = []
  const stats = emptyStats()
  const err = (path: string, message: string): void => {
    errors.push({ path, level: 'error', message })
  }
  const warn = (path: string, message: string): void => {
    warnings.push({ path, level: 'warning', message })
  }
  const value = parseMaybeJson(raw)
  if (!isRecord(value)) {
    err('plan', '需要 DeckPlan 对象 { v:1, goal, coreHook, agenda, pages }')
    return { errors, warnings, stats }
  }
  for (const key of Object.keys(value))
    if (!PLAN_KEYS.has(key)) warn(`plan.${key}`, '未知字段（已忽略）')
  if (value['v'] !== 1) err('plan.v', '只支持 v: 1')
  if (!nonEmpty(value['goal'])) err('plan.goal', '必填：这份 PPT 要回答的问题/期望结论')
  if (!nonEmpty(value['coreHook'])) err('plan.coreHook', '必填：一句话核心结论')
  if (value['title'] !== undefined && typeof value['title'] !== 'string')
    err('plan.title', '需要字符串')

  const agendaRaw = value['agenda']
  const agenda: Array<Record<string, unknown>> = []
  if (!Array.isArray(agendaRaw) || agendaRaw.length === 0) {
    err('plan.agenda', '必填非空数组：先规划议程/章节')
  } else {
    for (const [index, item] of agendaRaw.entries()) {
      const path = `plan.agenda[${index}]`
      if (!isRecord(item)) {
        err(path, '需要对象 { id, title, parentId?, goal?, pageBudget? }')
        continue
      }
      for (const key of Object.keys(item))
        if (!AGENDA_KEYS.has(key)) warn(`${path}.${key}`, '未知字段（已忽略）')
      if (!nonEmpty(item['id'])) err(`${path}.id`, '必填非空字符串（稳定 id）')
      if (!nonEmpty(item['title'])) err(`${path}.title`, '必填非空字符串')
      if (item['parentId'] !== undefined && !nonEmpty(item['parentId']))
        err(`${path}.parentId`, '需要非空字符串')
      if (item['goal'] !== undefined && typeof item['goal'] !== 'string')
        err(`${path}.goal`, '需要字符串')
      if (item['pageBudget'] !== undefined) {
        const budget = item['pageBudget']
        if (!isRecord(budget)) err(`${path}.pageBudget`, '需要 { min, target, max }')
        else {
          const min = parseIntValue(budget['min'])
          const target = parseIntValue(budget['target'])
          const max = parseIntValue(budget['max'])
          if (min === null) err(`${path}.pageBudget.min`, '需要 ≥0 整数')
          if (target === null) err(`${path}.pageBudget.target`, '需要 ≥0 整数')
          if (max === null) err(`${path}.pageBudget.max`, '需要 ≥0 整数')
          if (min !== null && target !== null && min > target)
            err(`${path}.pageBudget`, `min (${min}) 不能大于 target (${target})`)
          if (target !== null && max !== null && target > max)
            err(`${path}.pageBudget`, `target (${target}) 不能大于 max (${max})`)
          for (const key of Object.keys(budget))
            if (!['min', 'target', 'max'].includes(key))
              warn(`${path}.pageBudget.${key}`, '未知字段（已忽略）')
        }
      }
      agenda.push(item)
    }
  }
  const agendaById = new Map<string, Record<string, unknown>>()
  agenda.forEach((item, index) => {
    const id = item['id']
    if (!nonEmpty(id)) return
    if (agendaById.has(id)) err(`plan.agenda[${index}].id`, `重复的议程 id「${id}」`)
    else agendaById.set(id, item)
  })
  const childCount = new Map<string, number>()
  agenda.forEach((item, index) => {
    const parentId = item['parentId']
    if (!nonEmpty(parentId)) return
    if (!agendaById.has(parentId))
      err(`plan.agenda[${index}].parentId`, `父级议程「${parentId}」不存在`)
    else childCount.set(parentId, (childCount.get(parentId) ?? 0) + 1)
    if (parentId === item['id']) err(`plan.agenda[${index}].parentId`, '不能把自己作为父级')
  })
  // 检测章节树循环
  for (const [index, item] of agenda.entries()) {
    const seen = new Set<unknown>()
    let cursor: Record<string, unknown> | undefined = item
    while (cursor) {
      const id = cursor['id']
      if (seen.has(id)) {
        err(`plan.agenda[${index}].parentId`, `议程树存在循环（${String(id)}）`)
        break
      }
      seen.add(id)
      const parentId: unknown = cursor['parentId']
      cursor = typeof parentId === 'string' ? agendaById.get(parentId) : undefined
    }
  }
  const agendaOrder = new Map<string, number>()
  agenda.forEach((item, index) => {
    if (nonEmpty(item['id']) && !agendaOrder.has(item['id'])) agendaOrder.set(item['id'], index)
  })
  const leafIds = agenda
    .filter((item) => nonEmpty(item['id']) && !(childCount.get(item['id']) ?? 0))
    .map((item) => item['id'] as string)

  const pagesRaw = value['pages']
  const pages: Array<Record<string, unknown>> = []
  if (!Array.isArray(pagesRaw) || pagesRaw.length === 0) {
    err('plan.pages', '必填非空数组：先规划每页内容目标')
  } else {
    const pageIds = new Set<string>()
    for (const [index, page] of pagesRaw.entries()) {
      const path = `plan.pages[${index}]`
      if (!isRecord(page)) {
        err(path, '需要 Page 对象')
        continue
      }
      for (const key of Object.keys(page))
        if (!PAGE_KEYS.has(key)) warn(`${path}.${key}`, '未知字段（已忽略）')
      if (!nonEmpty(page['id'])) err(`${path}.id`, '必填非空字符串（稳定 page id）')
      else if (pageIds.has(page['id'])) err(`${path}.id`, `重复的页面 id「${page['id']}」`)
      else pageIds.add(page['id'])
      if (!nonEmpty(page['title'])) err(`${path}.title`, '必填非空字符串')
      if (typeof page['type'] !== 'string' || !PAGE_TYPES.has(page['type']))
        err(`${path}.type`, '需要 cover / content / data / closing')
      if (typeof page['pageRole'] !== 'string' || !PAGE_ROLES.has(page['pageRole']))
        err(`${path}.pageRole`, '需要 cover / agenda / section / content / data / closing / appendix')
      if (typeof page['layout'] !== 'string' || !(LAYOUT_NAMES as readonly string[]).includes(page['layout']))
        err(`${path}.layout`, `未知版式「${String(page['layout'])}」`)
      if (!nonEmpty(page['brief'])) err(`${path}.brief`, '必填：页面展开说明')
      if (typeof page['contentDensity'] !== 'string' || !DENSITIES.has(page['contentDensity']))
        err(`${path}.contentDensity`, '需要 low / medium / high')
      if (page['image_queries'] !== undefined && !Array.isArray(page['image_queries']))
        err(`${path}.image_queries`, '需要字符串数组')
      const role = page['pageRole']
      const agendaId = page['agendaId']
      if (role === 'content' || role === 'data' || role === 'section') {
        if (!nonEmpty(agendaId)) err(`${path}.agendaId`, '必填：内容/章节页必须归属议程，不能孤立')
        else if (!agendaById.has(agendaId))
          err(`${path}.agendaId`, `议程「${agendaId}」不存在`)
      } else if (agendaId !== undefined) {
        if (!nonEmpty(agendaId)) err(`${path}.agendaId`, '需要非空字符串')
        else if (!agendaById.has(agendaId)) err(`${path}.agendaId`, `议程「${agendaId}」不存在`)
      }
      if (role === 'content' || role === 'data') {
        if (!nonEmpty(page['keyMessage'])) err(`${path}.keyMessage`, '实质内容页必填：核心观点')
        else if (nonEmpty(page['title']) && normText(page['keyMessage']) === normText(page['title']))
          err(`${path}.keyMessage`, '核心观点不能只是标题复述（需要表达观点/结论，而非重复标题）')
        const evidence = page['evidence']
        if (!Array.isArray(evidence) || evidence.length === 0)
          err(`${path}.evidence`, '实质内容页必填：至少一项支撑证据/数据')
        else {
          evidence.forEach((item, i) => {
            if (!nonEmpty(item))
              err(`${path}.evidence[${i}]`, '证据项不能为空字符串')
          })
        }
        if (!nonEmpty(page['takeaway'])) err(`${path}.takeaway`, '实质内容页必填：页面结论')
      } else if (page['evidence'] !== undefined && !Array.isArray(page['evidence']))
        err(`${path}.evidence`, '需要字符串数组')
      if (page['chartTitle'] !== undefined) {
        if (!nonEmpty(page['chartTitle'])) err(`${path}.chartTitle`, '需要非空字符串（或不传）')
        else if (nonEmpty(page['title']) && normText(page['chartTitle']) === normText(page['title']))
          err(`${path}.chartTitle`, '图表标题不能与页面标题重复（应说明指标或维度）')
      }
      if (page['keyMessage'] !== undefined && typeof page['keyMessage'] !== 'string')
        err(`${path}.keyMessage`, '需要字符串')
      if (page['takeaway'] !== undefined && typeof page['takeaway'] !== 'string')
        err(`${path}.takeaway`, '需要字符串')
      for (const issue of planPageFitIssues(
        {
          layout: typeof page['layout'] === 'string' ? page['layout'] : '',
          pageRole: typeof role === 'string' ? role : undefined,
          contentDensity: typeof page['contentDensity'] === 'string' ? page['contentDensity'] : undefined,
          ...(Array.isArray(page['evidence']) ? { evidence: page['evidence'] } : {}),
        },
        path,
      ))
        err(issue.path, issue.message)
      pages.push(page)
    }
  }

  // 议程覆盖率 / 孤立页 / 顺序
  let covered = 0
  let contentPages = 0
  let orphanPages = 0
  let previousOrder = -1
  for (const [index, page] of pages.entries()) {
    const role = page['pageRole']
    const agendaId = page['agendaId']
    const ordered = role === 'section' || role === 'content' || role === 'data'
    if (role === 'content' || role === 'data') contentPages += 1
    if (ordered) {
      if (!nonEmpty(agendaId) || !agendaById.has(agendaId)) {
        orphanPages += 1
      } else {
        const order = agendaOrder.get(agendaId)
        if (order !== undefined) {
          if (order < previousOrder)
            err(
              `plan.pages[${index}].agendaId`,
              `章节顺序回跳：议程「${agendaId}」出现在后续章节之后（必须与议程顺序一致）`,
            )
          previousOrder = Math.max(previousOrder, order)
        }
      }
    }
  }
  for (const leafId of leafIds) {
    const item = agendaById.get(leafId)
    const mapped = pages.filter((page) => page['agendaId'] === leafId)
    const sectionPages = mapped.filter((page) => page['pageRole'] === 'section')
    const chapterEntry =
      sectionPages.length > 0
        ? sectionPages.some(
            (page) =>
              nonEmpty(page['title']) &&
              nonEmpty(item?.['title']) &&
              normText(page['title']) === normText(item['title']),
          )
        : mapped.some(
            (page) =>
              nonEmpty(page['title']) &&
              nonEmpty(item?.['title']) &&
              normText(page['title']) === normText(item['title']),
          )
    if (
      sectionPages.length > 0 &&
      !sectionPages.some(
        (page) =>
          nonEmpty(page['title']) &&
          nonEmpty(item?.['title']) &&
          normText(page['title']) === normText(item['title']),
      )
    )
      err('plan.agenda', `议程「${leafId}」的章节页标题与议程标题不一致（目录/章节必须一致）`)
    const substantive = mapped.some(
      (page) => page['pageRole'] === 'content' || page['pageRole'] === 'data',
    )
    if (!chapterEntry)
      err('plan.agenda', `议程「${leafId}」缺少章节入口（section 页或与议程同标题的页面）`)
    if (!substantive)
      err('plan.agenda', `议程「${leafId}」缺少至少一张实质内容页（content/data）`)
    if (chapterEntry && substantive) covered += 1
    // 页面预算（章节页计入；cover/agenda/closing/appendix 不计入；父级统计含后代）
    const budgetRaw = item?.['pageBudget']
    if (isRecord(budgetRaw)) {
      const min = parseIntValue(budgetRaw['min'])
      const target = parseIntValue(budgetRaw['target'])
      const max = parseIntValue(budgetRaw['max'])
      if (min !== null && target !== null && max !== null) {
        const descendants = new Set<string>([leafId])
        let grew = true
        while (grew) {
          grew = false
          for (const candidate of agenda) {
            if (
              nonEmpty(candidate['id']) &&
              nonEmpty(candidate['parentId']) &&
              descendants.has(candidate['parentId']) &&
              !descendants.has(candidate['id'])
            ) {
              descendants.add(candidate['id'])
              grew = true
            }
          }
        }
        const count = pages.filter(
          (page) =>
            !NON_BUDGET_ROLES.has(String(page['pageRole'])) &&
            nonEmpty(page['agendaId']) &&
            descendants.has(page['agendaId'] as string),
        ).length
        const agendaIndex = agenda.findIndex((item2) => item2['id'] === leafId)
        const path = `plan.agenda[${agendaIndex}].pageBudget`
        if (count < min) err(path, `实际页数 ${count} 少于最少预算 ${min}`)
        else if (count > max) err(path, `实际页数 ${count} 超过最多预算 ${max}`)
        else if (count < target) warn(path, `实际页数 ${count} 未达到目标预算 ${target}`)
      }
    }
  }
  // 非叶子（Part）预算同样校验（若有）
  for (const [index, item] of agenda.entries()) {
    if (nonEmpty(item['id']) && (childCount.get(item['id']) ?? 0) > 0) {
      const budgetRaw = item['pageBudget']
      if (!isRecord(budgetRaw)) continue
      const min = parseIntValue(budgetRaw['min'])
      const target = parseIntValue(budgetRaw['target'])
      const max = parseIntValue(budgetRaw['max'])
      if (min === null || target === null || max === null) continue
      const descendants = new Set<string>([item['id'] as string])
      let grew = true
      while (grew) {
        grew = false
        for (const candidate of agenda) {
          if (
            nonEmpty(candidate['id']) &&
            nonEmpty(candidate['parentId']) &&
            descendants.has(candidate['parentId']) &&
            !descendants.has(candidate['id'])
          ) {
            descendants.add(candidate['id'])
            grew = true
          }
        }
      }
      const count = pages.filter(
        (page) =>
          !NON_BUDGET_ROLES.has(String(page['pageRole'])) &&
          nonEmpty(page['agendaId']) &&
          descendants.has(page['agendaId'] as string),
      ).length
      const path = `plan.agenda[${index}].pageBudget`
      if (count < min) err(path, `实际页数 ${count} 少于最少预算 ${min}`)
      else if (count > max) err(path, `实际页数 ${count} 超过最多预算 ${max}`)
      else if (count < target) warn(path, `实际页数 ${count} 未达到目标预算 ${target}`)
    }
  }

  stats.plannedPages = pages.length
  stats.agendaCount = agenda.length
  stats.leafAgendaCount = leafIds.length
  stats.coveredAgendaCount = covered
  stats.agendaCoverage = leafIds.length ? Math.round((covered / leafIds.length) * 100) : 0
  stats.contentPageCount = contentPages
  stats.orphanPageCount = orphanPages
  stats.isolation = contentPages ? Math.round((orphanPages / contentPages) * 100) : 0

  const plan = errors.length === 0 ? (value as unknown as DeckPlanV1) : undefined
  return { errors, warnings, stats, ...(plan ? { plan } : {}) }
}

/** 对账 DeckPlan 与实际 pages（强制稳定 planPageId，且检查内容落实）。 */
export function checkPlanPages(rawPlan: unknown, rawPages: unknown): DeckPlanValidation {
  const result = validateDeckPlan(rawPlan)
  const errors = [...result.errors]
  const warnings = [...result.warnings]
  const err = (path: string, message: string): void => {
    errors.push({ path, level: 'error', message })
  }
  const pages = pagesOfInput(rawPages)
  if (!pages) {
    err('pages', '需要页面数组、{pages:[…]} 或单页对象')
    return { ...result, errors, warnings }
  }
  const plan = result.plan
  if (!plan) return { ...result, errors, warnings }
  if (pages.length !== plan.pages.length)
    err('pages', `实际页数 ${pages.length} 与 DeckPlan 计划页数 ${plan.pages.length} 不一致`)
  const seenIds = new Set<string>()
  const planById = new Map(plan.pages.map((page) => [page.id, page]))
  for (const [index, rawPage] of pages.entries()) {
    const path = `pages[${index}]`
    if (!isRecord(rawPage)) {
      err(path, '需要页面对象')
      continue
    }
    const planPageId = rawPage['planPageId']
    if (!nonEmpty(planPageId)) {
      err(`${path}.planPageId`, 'planPageId 必填：与 DeckPlan page.id 稳定对账')
      continue
    }
    if (seenIds.has(planPageId)) err(`${path}.planPageId`, `重复的 planPageId「${planPageId}」`)
    seenIds.add(planPageId)
    const planned = planById.get(planPageId)
    if (!planned) {
      err(`${path}.planPageId`, `DeckPlan 中不存在 page id「${planPageId}」`)
      continue
    }
    const expectedAt = plan.pages[index]?.id
    if (expectedAt !== planPageId)
      err(`${path}.planPageId`, `页面顺序与 DeckPlan 不一致（计划第 ${index + 1} 页应为「${String(expectedAt)}」）`)
    if (typeof rawPage['title'] !== 'string' || rawPage['title'].trim() !== planned.title.trim())
      err(`${path}.title`, `与 DeckPlan「${planned.id}」标题不一致（计划：${planned.title}）`)
    if (typeof rawPage['type'] !== 'string' || rawPage['type'].trim() !== planned.type)
      err(`${path}.type`, `与 DeckPlan「${planned.id}」type 不一致（计划：${planned.type}）`)
    if (rawPage['layout'] !== planned.layout)
      err(`${path}.layout`, `与 DeckPlan「${planned.id}」layout 不一致（计划：${planned.layout}）`)
    if (
      rawPage['agendaId'] !== undefined &&
      planned.agendaId !== undefined &&
      rawPage['agendaId'] !== planned.agendaId
    )
      err(`${path}.agendaId`, `与 DeckPlan「${planned.id}」agendaId 不一致（计划：${planned.agendaId}）`)
    if (planned.chartTitle !== undefined && rawPage['chartTitle'] !== planned.chartTitle)
      err(`${path}.chartTitle`, `与 DeckPlan「${planned.id}」chartTitle 不一致（计划：${planned.chartTitle}）`)
    if (typeof rawPage['chartTitle'] === 'string' && rawPage['chartTitle'].trim()) {
      if (normText(rawPage['chartTitle']) === normText(planned.title))
        err(`${path}.chartTitle`, '图表标题不能与页面标题重复（应说明指标或维度）')
    }
    if (planned.layout === 'chart_with_insight') {
      const items = Array.isArray(rawPage['items']) ? rawPage['items'] : []
      const numeric = (value: unknown): boolean => {
        const cleaned = String(value ?? '').replace(/[,，%+\s]/g, '').replace(/^\+/, '')
        return /^-?\d+(?:\.\d+)?/.test(cleaned)
      }
      const serializable = items.filter((item) => {
        if (!item || typeof item !== 'object') return false
        const row = item as Record<string, unknown>
        return nonEmpty(row['title']) && numeric(row['value'] ?? row['title'])
      })
      if (items.length < 2 || serializable.length < items.length)
        warnings.push({
          path,
          level: 'warning',
          message: `图表页系列/类别名称或数值不完整（需要 ≥2 项且每项有标题与可解析数值；当前可用 ${serializable.length}/${items.length}）`,
        })
      const visible = normText(visibleTextOfPage(rawPage))
      const planText = normText(
        [planned.keyMessage ?? '', ...(planned.evidence ?? []), planned.takeaway ?? '', planned.brief].join(' '),
      )
      const combined = `${visible} ${planText}`
      if (!/(?:%|％|万元|亿元|千元|元|万|亿|单|人|家|件|台|套|次|个|小时|分钟|天|单位|口径)/.test(combined))
        warnings.push({ path, level: 'warning', message: '图表缺少单位/数据口径说明（建议在 evidence/body/footnote 标明）' })
      if (!/(?:19|20)\d{2}|Q[1-4]|[一二三四]季度|\d+\s*月|年度|全年|季度|月度|周|日/.test(combined))
        warnings.push({ path, level: 'warning', message: '图表缺少时间范围说明（建议在标题/evidence/body 标明）' })
    }
    for (const issue of layoutFitIssues(
      {
        layout: typeof rawPage['layout'] === 'string' ? rawPage['layout'] : '',
        contentDensity: planned.contentDensity,
        ...(Array.isArray(rawPage['items']) ? { items: rawPage['items'] } : {}),
        ...(Array.isArray(rawPage['images']) ? { images: rawPage['images'] } : {}),
        ...(Array.isArray(rawPage['productImages']) ? { productImages: rawPage['productImages'] } : {}),
      },
      path,
    ))
      err(issue.path, issue.message)
    if (planned.pageRole === 'content' || planned.pageRole === 'data') {
      const haystack = normText(visibleTextOfPage(rawPage))
      const missing: string[] = []
      if (planned.keyMessage && !haystack.includes(normText(planned.keyMessage)))
        missing.push(`核心观点「${planned.keyMessage}」`)
      for (const evidence of planned.evidence ?? []) {
        if (!haystack.includes(normText(evidence))) missing.push(`证据「${evidence}」`)
      }
      if (planned.takeaway && !haystack.includes(normText(planned.takeaway)))
        missing.push(`结论「${planned.takeaway}」`)
      if (missing.length > 0)
        err(path, `内容未落实 DeckPlan「${planned.id}」：缺少 ${missing.join('、')}`)
    }
  }
  for (const planned of plan.pages)
    if (!seenIds.has(planned.id))
      err('pages', `缺少 DeckPlan 页面「${planned.id}」`)
  return { ...result, errors, warnings, ...(result.plan ? { plan: result.plan } : {}) }
}

export function formatDeckPlanReport(validation: DeckPlanValidation, actualPages?: number): string[] {
  const { stats, errors, warnings } = validation
  const lines: string[] = []
  if (errors.length === 0)
    lines.push(
      `DeckPlan 检查通过：议程覆盖 ${stats.agendaCoverage}%（${stats.coveredAgendaCount}/${stats.leafAgendaCount}） · ` +
        `孤立页 ${stats.isolation}%（${stats.orphanPageCount}/${stats.contentPageCount}） · ` +
        `计划 ${stats.plannedPages} 页${actualPages !== undefined ? ` / 实际 ${actualPages} 页` : ''}`,
    )
  else
    lines.push(
      `DeckPlan 检查：${errors.length} error / ${warnings.length} warning · ` +
        `议程覆盖 ${stats.agendaCoverage}%（${stats.coveredAgendaCount}/${stats.leafAgendaCount}） · ` +
        `孤立页 ${stats.isolation}%（${stats.orphanPageCount}/${stats.contentPageCount}）`,
    )
  for (const issue of [...errors, ...warnings])
    lines.push(`${issue.level} ${issue.path}: ${issue.message}`)
  return lines
}
