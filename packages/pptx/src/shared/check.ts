// ─── 设计稿检查（页面与执行点共用） ───────────────────────────────────
//
// pptx_check 的全部逻辑都在这里，四个投影：
//   1. outline：核心 hook / 每页 type+layout / 占位符 / 版式重复；
//   2. pages：逐页解析页面 spec，并和 outline 条目、style.md 调色板对账；
//   3. audit：几何审计（越界 / 文字溢出 / 重叠 / 图片变形），每条带 setTransform；
//   4. skeleton：从现有 deck 抽出可复用的版面骨架。
//
// 只依赖 `OpenedPptx` + pptx-render / pipelines 的纯函数，所以同一份代码能跑在
// 两个地方：执行点（磁盘字节）与页面（活的 OpenedPptx，含未保存修改）。

import type { OpenedPptx } from '@genoffice/pptx-engine'
import { elementDurableId, slideDurableId } from '@genoffice/pptx-engine/identity'
import { auditSlideFindings, type AuditFinding } from '@genoffice/pipelines/slides/layout-audit'
import type { OutlineIssue } from '@genoffice/pipelines/slides/outline'
import { parseOutlineCompat } from './outline'
import {
  checkPlanPages,
  formatDeckPlanReport,
  pagesOfInput,
  validateDeckPlan,
} from './deck-plan'
import { parsePageSpecObject } from '@genoffice/pipelines/slides/page-spec'
import {
  checkPageAgainstOutline,
  offPaletteColors,
  stylePalette,
} from '@genoffice/pipelines/slides/stage-check'
import {
  buildRenderSlide,
  EMU_PER_PX_96,
  HeuristicMetrics,
  imageSizeFromBytes,
  type RenderSlide,
} from '@genoffice/pptx-render'
import { coded } from '../engine/abi'
import { assetFindings } from './assets'
import { expandDeck } from './design'
import { cropRetention, type ImageSize } from './image-crop'
import { rhythmFindings } from './rhythm'
import { unsafeFontsOf } from './fonts'
import {
  checkDeckLength,
  describeLength,
  lengthOfOutline,
  parseDeckLength,
  type DeckLength,
  type LengthFinding,
} from './length'
import { findingSeverity, rubricFindings } from './rubric'
import { presetColors } from './styles'
import { typographyPageFindings } from './typography'
import { formatTextFitFindings, predictTextFit, type TextMeasure } from './text-fit'
import { typographyLayoutFindings, typographySourceFindings } from './typography-layout'
import { stylesBlock } from './style-guide'
import {
  extractLayoutSkeleton,
  formatSkeletonForPrompt,
  type LayoutSkeleton,
  type SkeletonRole,
} from './skeleton'

/** 设计稿画布；与 `genoffice create --spec` 一致。 */
export const SPEC_CANVAS_W = 1280
export const SPEC_CANVAS_H = 720

const MAX_REPORT_LINES = 200

export interface CheckParams {
  outline?: unknown
  /** DeckPlan v1（整份汇报规划；可选 pages 对账） */
  plan?: unknown
  pages?: unknown
  /** 预设 id / 中文名 / `{preset}` / `{colors}` / style.md 文本 */
  style?: unknown
  /** 列出可用风格预设 */
  styles?: unknown
  /** 长度契约：页数 / 时长 / auto */
  length?: unknown
  audit?: unknown
  /** 整份 PPT 质量门禁（需要 plan + pages）：汇总计划/排版/版式适配/页面内容阻断 */
  quality?: unknown
  /** P1-A 文本容量预测（warning；不自动改写/缩小字号） */
  fit?: unknown
  skeleton?: unknown
  slide?: unknown
}

/** 接受数组、`{pages:[…]}` 或单页对象；与 `genoffice create --spec` 同语义。 */
export function asPagesInput(raw: unknown): { pages: unknown[] } | null {
  if (Array.isArray(raw)) return { pages: raw }
  if (raw && typeof raw === 'object' && Array.isArray((raw as { pages?: unknown }).pages))
    return raw as { pages: unknown[] }
  if (raw && typeof raw === 'object' && 'elements' in (raw as object)) return { pages: [raw] }
  return null
}

function clip(lines: string[]): string[] {
  return lines.length <= MAX_REPORT_LINES
    ? lines
    : [...lines.slice(0, MAX_REPORT_LINES), `…（还有 ${lines.length - MAX_REPORT_LINES} 行）`]
}

function outlineOf(raw: unknown) {
  const parsed = parseOutlineCompat(typeof raw === 'string' ? raw : JSON.stringify(raw))
  if (!parsed.ok) throw coded('command.invalid', `outline 解析失败：${parsed.error}`)
  return parsed
}

function formatLengthFindings(findings: LengthFinding[], length: DeckLength): string[] {
  if (findings.length === 0) return [`长度契约通过：${describeLength(length)}`]
  return findings.map(
    (finding) => `${finding.level === 'error' ? 'error' : 'warning'}: ${finding.message}`,
  )
}

const TEXT_FIT_METRICS = new HeuristicMetrics()

function textFitMeasure(): TextMeasure {
  return (text, style) =>
    TEXT_FIT_METRICS.measure(text, {
      fontFamily: style.fontFamily ?? 'Arial',
      fontSizePx: style.fontSizePx,
      bold: Boolean(style.bold),
      italic: false,
    })
}

function textFitOf(params: CheckParams): ReturnType<typeof predictTextFit> {
  const pages = params.pages === undefined ? null : pagesOfInput(params.pages)
  if (!pages) return []
  const deck = expandDeck(pages, params.style)
  return predictTextFit(deck.pages, textFitMeasure())
}

function qualityBlock(params: CheckParams): string[] {
  if (params.plan === undefined || params.pages === undefined)
    return ['整份 PPT 质量门禁：未通过 · 需要同时提供 plan 与 pages']
  const pages = pagesOfInput(params.pages)
  if (!pages) return ['整份 PPT 质量门禁：未通过 · pages 格式不合法']
  const planValidation = checkPlanPages(params.plan, params.pages)
  const planErrors = planValidation.errors.length
  let typographyErrors = 0
  for (const rawPage of pages) typographyErrors += typographyPageFindings(rawPage).length
  const deck = expandDeck(pages, params.style)
  const styleErrors = deck.validation.errors.length
  const layoutErrors = deck.layoutErrors.length
  let pageBlocking = 0
  for (const expanded of deck.pages) {
    const elements = Array.isArray(expanded['elements']) ? expanded['elements'] : []
    const background =
      typeof expanded['background'] === 'string' ? expanded['background'] : '#FFFFFF'
    for (const finding of rubricFindings(elements as never[], background))
      if (findingSeverity(finding) === 'blocking') pageBlocking += 1
  }
  const length = parseDeckLength(params.length)
  const lengthErrors = length
    ? checkDeckLength(pages.length, length).filter((f) => f.level === 'error').length
    : 0
  const fitWarnings = textFitOf(params)
  const warningCount = planValidation.warnings.length + fitWarnings.length
  const total =
    planErrors + typographyErrors + styleErrors + layoutErrors + pageBlocking + lengthErrors
  const stats = planValidation.stats
  if (total === 0) {
    const lines = [
      `整份 PPT 质量门禁：通过（议程覆盖 ${stats.agendaCoverage}%（${stats.coveredAgendaCount}/${stats.leafAgendaCount}） · ` +
        `孤立页 ${stats.isolation}% · 阻断 0 · 警告 ${warningCount}）`,
    ]
    for (const issue of planValidation.warnings.slice(0, 6))
      lines.push(`warning ${issue.path}: ${issue.message}`)
    for (const f of fitWarnings.slice(0, 6))
      lines.push(
        `warning text_fit p${f.page} 文本[${f.element}]: 预计 ${f.currentLines} 行 / 可容纳约 ${f.capacityLines} 行，` +
          `超出约 ${f.overflowPx}px；建议：${f.suggestion}`,
      )
    return lines
  }
  const parts: string[] = []
  if (planErrors) parts.push(`DeckPlan ${planErrors}`)
  if (typographyErrors) parts.push(`排版格式 ${typographyErrors}`)
  if (styleErrors) parts.push(`样式 ${styleErrors}`)
  if (layoutErrors) parts.push(`版式参数 ${layoutErrors}`)
  if (pageBlocking) parts.push(`页面内容 ${pageBlocking}`)
  if (lengthErrors) parts.push(`长度 ${lengthErrors}`)
  const lines = [
    `整份 PPT 质量门禁：未通过 · 阻断 ${total}（${parts.join(' / ')}） · 警告 ${warningCount}`,
    ...planValidation.errors.slice(0, 8).map((issue) => `plan ${issue.path}: ${issue.message}`),
  ]
  if (planValidation.errors.length > 8)
    lines.push(`plan … 还有 ${planValidation.errors.length - 8} 条 DeckPlan 阻断`)
  return lines
}

export interface QualityTelemetrySummary {
  blockingCount: number
  warningCount: number
  ruleKindCounts: Record<string, number>
}

/** 结构化质量门禁摘要（遥测旁路用；不含任何文案/路径）。 */
export function qualityTelemetryOf(params: CheckParams): QualityTelemetrySummary | null {
  if (params.plan === undefined || params.pages === undefined) return null
  const pages = pagesOfInput(params.pages)
  if (!pages) return null
  const planValidation = checkPlanPages(params.plan, params.pages)
  const planErrors = planValidation.errors.length
  let typographyErrors = 0
  for (const rawPage of pages) typographyErrors += typographyPageFindings(rawPage).length
  const deck = expandDeck(pages, params.style)
  const styleErrors = deck.validation.errors.length
  const layoutErrors = deck.layoutErrors.length
  let pageBlocking = 0
  for (const expanded of deck.pages) {
    const elements = Array.isArray(expanded['elements']) ? expanded['elements'] : []
    const background =
      typeof expanded['background'] === 'string' ? expanded['background'] : '#FFFFFF'
    for (const finding of rubricFindings(elements as never[], background))
      if (findingSeverity(finding) === 'blocking') pageBlocking += 1
  }
  const length = parseDeckLength(params.length)
  const lengthErrors = length
    ? checkDeckLength(pages.length, length).filter((f) => f.level === 'error').length
    : 0
  const fitWarnings = textFitOf(params)
  const warningCount = planValidation.warnings.length + fitWarnings.length
  const blockingCount =
    planErrors + typographyErrors + styleErrors + layoutErrors + pageBlocking + lengthErrors
  const ruleKindCounts: Record<string, number> = {}
  if (planErrors > 0) ruleKindCounts['deckplan'] = planErrors
  if (typographyErrors > 0) ruleKindCounts['typography'] = typographyErrors
  if (styleErrors > 0) ruleKindCounts['style'] = styleErrors
  if (layoutErrors > 0) ruleKindCounts['layout'] = layoutErrors
  if (pageBlocking > 0) ruleKindCounts['page_content'] = pageBlocking
  if (lengthErrors > 0) ruleKindCounts['length'] = lengthErrors
  if (planValidation.warnings.length + fitWarnings.length > 0) {
    ruleKindCounts['text_fit'] = fitWarnings.length
    const otherWarnings = planValidation.warnings.length
    if (otherWarnings > 0) ruleKindCounts['deckplan'] = (ruleKindCounts['deckplan'] ?? 0) + otherWarnings
  }
  return { blockingCount, warningCount, ruleKindCounts }
}

function planBlock(rawPlan: unknown, rawPages: unknown): string[] {
  const hasPages = rawPages !== undefined
  const validation = hasPages ? checkPlanPages(rawPlan, rawPages) : validateDeckPlan(rawPlan)
  const pages = hasPages ? pagesOfInput(rawPages) : null
  return formatDeckPlanReport(validation, pages?.length)
}

function formatOutlineIssues(issues: OutlineIssue[], pages: number): string[] {
  if (issues.length === 0) return [`outline 检查通过：${pages} 页，无错误 / 警告。`]
  const errors = issues.filter((i) => i.level === 'error').length
  const lines = [`outline 检查：${pages} 页 · ${errors} error / ${issues.length - errors} warning`]
  for (const issue of issues) {
    const where = issue.page === undefined ? 'deck' : `p${issue.page}`
    lines.push(`${issue.level === 'error' ? 'error' : 'warning'} ${where}: ${issue.message}`)
  }
  if (errors > 0) lines.push('error 必须改完再写页面；warning 是建议。')
  return lines
}

/**
 * 逐页解析页面 spec，再和 outline 条目、调色板对账。
 * 高层页面（版式 + 内容）先按同一套展开逻辑摆成低层 spec，再来检查——
 * 检查的是"真正会落盘的那一页"。
 */
function pagesBlock(raw: unknown, outlineRaw: unknown, styleInput: unknown): string[] {
  const input = asPagesInput(raw)
  if (!input) throw coded('command.invalid', 'pages 必须是页面数组、{pages:[…]} 或单个页面对象')
  if (input.pages.length === 0) throw coded('command.invalid', 'pages 是空的')

  const deck = expandDeck(input.pages, styleInput)
  const assets = assetFindings(input.pages, deck.brand?.productImages ?? [])
  const rhythm = rhythmFindings(input.pages)
  const rawPages = deck.pages
  const outline = outlineRaw === undefined ? null : outlineOf(outlineRaw)
  const entries = outline?.outline.pages ?? null
  const palette = deck.spec
    ? new Set(presetColors(deck.spec))
    : deck.markdown
      ? stylePalette(deck.markdown)
      : null

  const lines: string[] = [
    `pages 检查：${rawPages.length} 页${entries ? ` · outline ${entries.length} 页` : ''}${
      deck.spec ? ` · 风格 ${deck.spec.label}` : palette && palette.size > 0 ? ' · style 调色板' : ''
    }`,
    ...deck.validation.errors.map((issue) => `error style: ${issue.path}: ${issue.message}`),
    ...deck.notes,
  ]
  if (entries && entries.length !== rawPages.length)
    lines.push(`error deck: ${rawPages.length} 份页面 spec 对 ${entries.length} 条 outline —— 页数必须一致`)

  for (const [index, rawPage] of rawPages.entries()) {
    // 参数化版式 schema 错误：直接逐页报错（带字段路径），不展开/不静默截断。
    const paramErrors = deck.layoutErrors.filter((issue) => issue.page === index)
    if (paramErrors.length > 0) {
      for (const issue of paramErrors) lines.push(`p${index} error: ${issue.path}: ${issue.message}`)
      continue
    }
    const parsed = parsePageSpecObject(rawPage, SPEC_CANVAS_W, SPEC_CANVAS_H, { localImages: true })
    if (!parsed.ok) {
      lines.push(`p${index} error: 丢弃 — ${parsed.error}`)
      continue
    }
    const issues = [...parsed.warnings]
    for (const finding of assets.filter((item) => item.page === index))
      issues.push(`warning: ${finding.message}`)
    for (const finding of rhythm.filter((item) => item.page === index))
      issues.push(`warning: ${finding.message}`)
    const sourcePage = input.pages[index]
    // check 只检查原始输入是否符合全局排版规范，不偷偷修复（create/apply 才自动规范化）。
    for (const finding of typographyPageFindings(sourcePage))
      issues.push(`blocking: ${finding.path}: ${finding.message}`)
    const rawElements =
      sourcePage && typeof sourcePage === 'object' && Array.isArray((sourcePage as { elements?: unknown }).elements)
        ? ((sourcePage as { elements: never[] }).elements)
        : []
    const unsafeFonts = unsafeFontsOf(rawElements)
    if (unsafeFonts.length > 0)
      issues.push(
        `blocking: 字体不在安全清单 → ${unsafeFonts.join(' / ')}（PowerPoint 会替换，换行会变）`,
      )
    const elements = (parsed.spec as { elements?: never[] }).elements ?? []
    const background = (parsed.spec as { background?: string }).background
    for (const finding of rubricFindings(elements, background)) {
      const severity = findingSeverity(finding) === 'blocking' ? 'blocking' : 'warning'
      issues.push(`${severity}: ${finding}`)
    }
    if (entries) {
      const entry = entries[index]
      if (!entry) lines.push(`p${index} error: outline 里没有这一页`)
      else
        for (const issue of checkPageAgainstOutline(rawPage, parsed.spec, entry, index))
          issues.push(`${issue.level === 'error' ? 'error' : 'warning'}: ${issue.message}`)
    }
    if (palette && palette.size > 0) {
      const off = offPaletteColors(parsed.spec, palette)
      if (off.length > 0)
        issues.push(
          `warning: 这些颜色不在${deck.spec ? '预设' : ' style.md '}的调色板里 → ${off.join(' ')}`,
        )
    }
    if (issues.length === 0) lines.push(`p${index} ok`)
    else for (const issue of issues) lines.push(`p${index} ${issue}`)
  }
  return lines
}

// ─── 几何审计 ────────────────────────────────────────────────────────

export interface SlideAudit {
  /** 0-based 页序 */
  slide: number
  /** durable slide id（`s_*`），与 pptx_apply 的 target.slide 一致 */
  id: string
  findings: AuditFinding[]
}

/** 按原生像素尺寸排版整份 deck（骨架抽取 / 审计共用）。 */
export function renderSlides(opened: OpenedPptx): RenderSlide[] {
  const fitWidthPx = opened.deck.size.cx / EMU_PER_PX_96
  return opened.deck.slides.map((slide, index) =>
    buildRenderSlide(slide, opened.deck.size, { fitWidthPx, slideNo: index + 1 }),
  )
}

export function auditOpened(opened: OpenedPptx, only?: number): SlideAudit[] {
  const out: SlideAudit[] = []
  const sizes = new Map<string, { w: number; h: number } | null>()
  for (const [index, slide] of opened.deck.slides.entries()) {
    if (only !== undefined && only !== index) continue
    const ids = new Map(slide.elements.map((el) => [el.id, elementDurableId(el) ?? el.id]))
    const pictures = new Map<string, string>()
    for (const el of slide.elements) {
      if (el.type === 'picture' && !el.tile && el.mediaRef) pictures.set(el.id, el.mediaRef)
    }
    const pictureSize = (sourceId: string) => {
      const ref = pictures.get(sourceId)
      if (!ref) return undefined
      let cached = sizes.get(ref)
      if (cached === undefined) {
        const bytes = opened.archive.readBytes(ref)
        const size = bytes ? imageSizeFromBytes(bytes) : undefined
        cached = size ? { w: size.w, h: size.h } : null
        sizes.set(ref, cached)
      }
      return cached ?? undefined
    }
    const rendered = buildRenderSlide(slide, opened.deck.size, {
      fitWidthPx: opened.deck.size.cx / EMU_PER_PX_96,
      slideNo: index + 1,
    })
    const slideId = slideDurableId(slide)
    const vendorFindings = auditSlideFindings(rendered, (id) => ids.get(id) ?? id, {
      pictureSize,
    }).map(
      (finding) =>
        finding.suggest
          ? {
              ...finding,
              suggest: {
                ...finding.suggest,
                target: { slide: slideId, el: finding.suggest.target.el },
              },
            }
          : finding,
    )
    const typoFindings = typographyLayoutFindings(
      rendered,
      (id) => ids.get(id) ?? id,
    ) as unknown as typeof vendorFindings
    const sourceTypoFindings = typographySourceFindings(
      slide.elements,
      (id) => ids.get(id) ?? id,
    ) as unknown as typeof vendorFindings
    const findings = [...vendorFindings, ...sourceTypoFindings, ...typoFindings]
    out.push({ slide: index, id: slideId, findings })
  }
  return out
}

export function formatAuditReport(report: SlideAudit[], totalPages: number): string {
  const count = report.reduce((sum, page) => sum + page.findings.length, 0)
  const lines = [
    count === 0
      ? `几何审计通过：${report.length}/${totalPages} 页，无越界 / 文字溢出 / 重叠 / 图片变形 / 文本排版阻断。`
      : `几何审计：${report.length}/${totalPages} 页，${count} 个问题。`,
  ]
  let hasOp = false
  for (const page of report) {
    for (const finding of page.findings) {
      lines.push(
        `[${page.slide}] ${page.id} ${finding.el} ${finding.level} ${finding.code}: ${finding.message}`,
      )
      if (finding.suggest) {
        hasOp = true
        lines.push(
          `    → ${JSON.stringify({
            op: 'setTransform',
            target: finding.suggest.target,
            box: finding.suggest.box,
            ...(finding.suggest.rotDeg !== undefined ? { rotDeg: finding.suggest.rotDeg } : {}),
          })}`,
        )
      } else if (finding.code === 'text_overflow' && finding.overflowPx) {
        // 文字溢出没有固定几何解：给一条“只加高”的完整 setTransform（box 四个数都要给）。
        const emu = (px: number) => Math.round(px * 9525)
        const b = finding.box
        lines.push(
          `    → 可以加高：${JSON.stringify({
            op: 'setTransform',
            target: { slide: page.id, el: finding.el },
            box: { x: emu(b.x), y: emu(b.y), cx: emu(b.w), cy: emu(b.h + finding.overflowPx) },
          })}（或减小字号 / 删文案）`,
        )
      } else if (finding.code === 'text_overflow_width' && finding.overflowPx) {
        lines.push('    → 把框加宽或减小字号（wrap 已开，宽了就不再溢出）')
      }
    }
  }
  if (hasOp) lines.push('修法：把 → 后面的 op 原样放进 pptx_apply（可一次提交多条）。')
  return lines.join('\n')
}

// ─── 版面骨架 ────────────────────────────────────────────────────────

function skeletonOf(opened: OpenedPptx): LayoutSkeleton | null {
  return extractLayoutSkeleton(renderSlides(opened))
}

/**
 * 版面骨架：从当前 deck 抽出来的"骨架"（背景 / 标题框 / 品牌图槽 / 装饰形状）。
 * 抄进 style.md 后下一次按它生成，标题和 logo 就不会逐页漂移。
 */
export function skeletonText(opened: OpenedPptx): string {
  const skeleton = skeletonOf(opened)
  if (!skeleton) return '这个 deck 没有可复用的版面骨架（页数太少或每页都是自由版式）。'
  const roles: SkeletonRole[] = ['cover', 'content', 'closing']
  const blocks = roles
    .map((role) => formatSkeletonForPrompt(skeleton, role))
    .filter((text) => text.length > 0)
  const header =
    `版面骨架（canvas ${skeleton.canvas.w}×${skeleton.canvas.h} px）——把它抄进 style.md，` +
    '下一次按这些固定盒位生成，标题/品牌图/装饰就不会逐页漂移。'
  return [header, ...blocks].join('\n\n')
}

// ─── 统一入口 ────────────────────────────────────────────────────────

/**
 * `loadOpened` 只在需要看文档（audit / skeleton）时才调用：只检查 outline 或
 * pages 时不必打开文件。
 */
export type ImageDims = (url: string) => Promise<ImageSize | null>

async function imageCropBlock(
  raw: unknown,
  styleInput: unknown,
  imageDims: ImageDims,
): Promise<string[]> {
  const input = asPagesInput(raw)
  if (!input) return []
  const deck = expandDeck(input.pages, styleInput)
  const lines: string[] = []
  for (const [index, page] of deck.pages.entries()) {
    const elements = Array.isArray(page['elements']) ? page['elements'] : []
    for (const rawElement of elements) {
      if (!rawElement || typeof rawElement !== 'object') continue
      const element = rawElement as Record<string, unknown>
      if (element['type'] !== 'image' || typeof element['url'] !== 'string') continue
      const size = await imageDims(element['url'])
      const kept = size
        ? cropRetention(size, { w: Number(element['w']), h: Number(element['h']) })
        : null
      if (kept !== null && kept < 0.6)
        lines.push(
          `p${index} blocking: 图片 ${String(element['url']).slice(0, 80)} 中心裁剪后只保留 ${Math.round(kept * 100)}%；盒子比例接近原图或先裁图`,
        )
    }
  }
  return lines
}

export async function runCheck(
  params: CheckParams,
  loadOpened: () => Promise<OpenedPptx>,
  imageDims?: ImageDims,
): Promise<string> {
  const hasOutline = params.outline !== undefined
  const hasPlan = params.plan !== undefined
  const hasPages = params.pages !== undefined
  const wantsSkeleton = params.skeleton === true
  const wantsStyles = params.styles === true
  const length = parseDeckLength(params.length) ?? (hasOutline ? lengthOfOutline(params.outline) : null)
  const wantsLength = length !== null
  // 没给 outline/pages 就是想审现有文件；给了就默认只做对账（audit 显式要跑）。
  const wantsAudit =
    params.audit === true || (!hasOutline && !hasPlan && !hasPages && !wantsSkeleton && !wantsStyles && !wantsLength)
  const needsOpened = wantsAudit || wantsSkeleton || (wantsLength && !hasOutline && !hasPlan && !hasPages)

  const blocks: string[] = []
  if (params.quality === true) blocks.push(qualityBlock(params).join('\n'))
  if (wantsStyles) blocks.push(stylesBlock(params['style']))
  if (params.fit === true && hasPages) {
    blocks.push(formatTextFitFindings(textFitOf(params)).join('\n'))
  }
  if (hasPlan) {
    blocks.push(planBlock(params.plan, params.pages).join('\n'))
    if (length && !hasPages) {
      const planValidation = validateDeckPlan(params.plan)
      blocks.push(
        formatLengthFindings(
          checkDeckLength(planValidation.stats.plannedPages, length),
          length,
        ).join('\n'),
      )
    }
  }
  if (hasOutline) {
    const outline = outlineOf(params.outline)
    blocks.push(formatOutlineIssues(outline.issues, outline.outline.pages.length).join('\n'))
    if (length) blocks.push(formatLengthFindings(checkDeckLength(outline.outline.pages.length, length), length).join('\n'))
  }
  if (hasPages) {
    const pages = asPagesInput(params.pages)
    blocks.push(pagesBlock(params.pages, params.outline, params.style).join('\n'))
    if (length && pages)
      blocks.push(formatLengthFindings(checkDeckLength(pages.pages.length, length), length).join('\n'))
    if (imageDims) {
      const crop = await imageCropBlock(params.pages, params.style, imageDims)
      if (crop.length > 0) blocks.push(crop.join('\n'))
    }
  }

  if (needsOpened) {
    const opened = await loadOpened()
    if (wantsLength && !hasOutline && !hasPlan && !hasPages && length)
      blocks.push(
        formatLengthFindings(checkDeckLength(opened.deck.slides.length, length), length).join('\n'),
      )
    if (wantsAudit) {
      const only =
        typeof params.slide === 'number' && Number.isInteger(params.slide) ? params.slide : undefined
      const total = only === undefined ? opened.deck.slides.length : 1
      blocks.push(formatAuditReport(auditOpened(opened, only), total))
    }
    if (wantsSkeleton) blocks.push(skeletonText(opened))
  }

  if (blocks.length === 0)
    throw coded('command.invalid', '没有可检查的内容：给 outline / pages，或省略它们来审计该文件')
  return clip(blocks.join('\n\n').split('\n')).join('\n')
}
