// ─── 构建状态：把"先看再修"从建议变成命令前置条件 ─────────────────────
//
// 状态落在 `<deck 目录>/.workstudio/tmp/pptx/<refHash8>/build.json`：
//   - 与渲染产物同目录，天然按 deck 隔离、重跑覆盖；
//   - 隐藏目录：不进资源树、不进 ls/find；
//   - 只通过命令读写，agent 不直接编辑。
//
// 状态机：
//   planned（assets 记下 visual 与查询词）
//     → picked（每张有图页都有 visionApproved 的候选）
//     → created（deck 落盘）
//     → rendered（PNG 与 deckHash 记下）
//     → reviewed（评审结论覆盖渲染页）
//   apply 之后 deckHash 变 → render/review 失效，必须重跑。

import { createHash } from 'node:crypto'
import { IMAGE_LAYOUTS, imagesOf } from '../shared/assets'
import type { DesignPage } from '../shared/layouts'

export interface PlannedPage {
  page: number
  layout: string
  requiresImage: boolean
  queries: string[]
}

/** 素材来源：落到每张入选图，不再只靠整份 deck 的 visual。 */
export const ASSET_SOURCE_KINDS = [
  'local',
  'brand',
  'web',
  'stock',
  'generated',
  'graphic',
  'provided',
] as const
export type AssetSource = (typeof ASSET_SOURCE_KINDS)[number]

export function isAssetSource(value: string): value is AssetSource {
  return (ASSET_SOURCE_KINDS as readonly string[]).includes(value)
}

/** 一张入选素材：出处与"真的看过"都要留痕。 */
export interface PickedAsset {
  page: number
  image: string
  caption?: string
  query?: string
  domain?: string
  pageUrl?: string
  /** local / brand / web / stock / generated / graphic / provided */
  source?: AssetSource
  /** 许可或使用限制（如 "CC BY 4.0" / "internal only"）；不强制，但建议记录。 */
  license?: string
  /** 必须为 true 才会被 create 接受；无视觉能力的模型拿不到 true。 */
  visionApproved: boolean
  pickedAt: number
}

export interface RenderedPage {
  index: number
  ref: string
  width: number
  height: number
  bytes: number
}

export interface RenderState {
  deckHash: string
  at: number
  pages: RenderedPage[]
}

export interface ReviewVerdict {
  page: number
  severity: 'ok' | 'blocking' | 'polish'
  issue?: string
  fix?: Record<string, unknown>
}

export interface ReviewState {
  deckHash: string
  round: number
  at: number
  verdicts: ReviewVerdict[]
}

export interface BuildState {
  ref: string
  /** 主视觉来源：首轮就必须定下来。 */
  visual?: 'web' | 'stock' | 'ai' | 'graphic' | 'provided'
  pages: PlannedPage[]
  assets: PickedAsset[]
  render?: RenderState
  review?: ReviewState
  updatedAt: number
}

export interface BuildProblem {
  code: string
  message: string
  pages?: number[]
}

/** 状态目录：与 render 默认落点同一个公式，改一处两边都对。 */
export function stateDirOf(ref: string): string {
  const path = ref.split(/[?#]/, 1)[0] ?? ref
  const dir = path.slice(0, path.lastIndexOf('/') + 1)
  const hash = createHash('sha256').update(path).digest('hex').slice(0, 8)
  return `${dir}.workstudio/tmp/pptx/${hash}`
}

export function statePathOf(ref: string): string {
  return `${stateDirOf(ref)}/build.json`
}

export function emptyState(ref: string): BuildState {
  return { ref, pages: [], assets: [], updatedAt: Date.now() }
}

interface StateIo {
  fs: {
    read(ref: string): Promise<Uint8Array>
    write(ref: string, bytes: Uint8Array): Promise<void>
  }
}

export async function loadState(ctx: StateIo, ref: string): Promise<BuildState> {
  const raw = await ctx.fs.read(statePathOf(ref)).catch(() => null)
  if (!raw || raw.byteLength === 0) return emptyState(ref)
  try {
    const parsed = JSON.parse(new TextDecoder().decode(raw)) as BuildState
    return {
      ...emptyState(ref),
      ...parsed,
      pages: parsed.pages ?? [],
      assets: parsed.assets ?? [],
    }
  } catch {
    // 状态坏了就当没有：宁可重跑流程，也不猜。
    return emptyState(ref)
  }
}

export async function saveState(
  ctx: StateIo,
  ref: string,
  state: BuildState,
): Promise<BuildState> {
  const next: BuildState = { ...state, ref, updatedAt: Date.now() }
  await ctx.fs.write(
    statePathOf(ref),
    new TextEncoder().encode(JSON.stringify(next, null, 2)),
  )
  return next
}

export function planOf(pages: readonly unknown[]): PlannedPage[] {
  return pages.map((raw, page) => {
    const value =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as DesignPage)
        : {}
    const queries = (value.imageQueries ?? [])
      .map((query) => String(query).trim())
      .filter((query) => query.length > 0)
    const layout = value.layout ?? ''
    return {
      page,
      layout,
      requiresImage: IMAGE_LAYOUTS.has(layout),
      queries,
    }
  })
}

function plannedPages(state: BuildState): PlannedPage[] {
  return state.pages.filter((page) => page.requiresImage)
}

/** create 前：每张有图页都得有"看过"的素材。 */
export function missingAssets(state: BuildState): BuildProblem | null {
  const picked = new Set(
    state.assets.filter((asset) => asset.visionApproved).map((asset) => asset.page),
  )
  const missing = plannedPages(state)
    .filter((page) => !picked.has(page.page))
    .map((page) => page.page)
  if (missing.length === 0) return null
  return {
    code: 'asset.missing',
    message: `这些页还没有经过视觉确认的素材（picks）：${missing.join(', ')}；先用 web_search/browser_extract 取候选并看图，或改用无图版式`,
    pages: missing,
  }
}

/** create 前：页面里出现的图必须来自 picks，不能是模型凭记忆写的 URL。 */
export function unverifiedImages(
  state: BuildState,
  pages: readonly unknown[],
): BuildProblem | null {
  const approved = new Set(
    state.assets.filter((asset) => asset.visionApproved).map((asset) => asset.image),
  )
  const offenders: number[] = []
  pages.forEach((raw, page) => {
    const value =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as DesignPage)
        : {}
    for (const image of imagesOf(value)) {
      if (!approved.has(image)) offenders.push(page)
    }
  })
  if (offenders.length === 0) return null
  return {
    code: 'asset.unverified',
    message: `这些页用了未经过确认的图片（不在 picks 里）：${[...new Set(offenders)].join(', ')}；图片 URL 只能来自 web_image_search/browser_extract 的候选或用户提供`,
    pages: [...new Set(offenders)],
  }
}

/** review 前：必须已经渲染过当前这份字节。 */
export function renderGate(
  state: BuildState,
  deckHash: string,
): BuildProblem | null {
  if (!state.render) {
    return {
      code: 'visual.not-rendered',
      message: '还没有渲染过：先 pptx.render，再用 read 看封面/正文/数据/结尾',
    }
  }
  if (state.render.deckHash !== deckHash) {
    return {
      code: 'visual.stale-render',
      message: `渲染产物的版本(${state.render.deckHash.slice(0, 8)})与当前文件(${deckHash.slice(0, 8)})不一致：重新 render 再看`,
    }
  }
  return null
}

/** deliver 前：评审结论必须覆盖当前版本，且没有未处理的阻断项。 */
export function deliverGate(
  state: BuildState,
  deckHash: string,
): BuildProblem | null {
  const renderProblem = renderGate(state, deckHash)
  if (renderProblem) return renderProblem
  const review = state.review
  if (!review) {
    return {
      code: 'visual.not-reviewed',
      message:
        '没有评审回执：先 pptx.render → read 看几张 → pptx.review 提交结论；只说"几何审计通过"不等于视觉核对通过',
    }
  }
  if (review.deckHash !== deckHash) {
    return {
      code: 'visual.stale-review',
      message: `评审回执绑定的是旧版本(${review.deckHash.slice(0, 8)})：apply 之后要重新 render + review`,
    }
  }
  const blocking = review.verdicts.filter(
    (verdict) => verdict.severity === 'blocking',
  )
  if (blocking.length > 0) {
    return {
      code: 'visual.blocking-open',
      message: `还有 ${blocking.length} 个阻断项没处理：${blocking
        .map((verdict) => `第${verdict.page + 1}页 ${verdict.issue ?? ''}`.trim())
        .join('；')}`,
      pages: blocking.map((verdict) => verdict.page),
    }
  }
  const provenance = provenanceGate(state)
  if (provenance) return provenance
  const rendered = new Set(state.render?.pages.map((page) => page.index) ?? [])
  const reviewed = new Set(review.verdicts.map((verdict) => verdict.page))
  const uncovered = [...rendered].filter((page) => !reviewed.has(page))
  if (uncovered.length > 0) {
    return {
      code: 'visual.partial-review',
      message: `这些渲染页没有评审结论：${uncovered.join(', ')}`,
      pages: uncovered,
    }
  }
  return null
}

/** 交付时的素材清单：每张入选图连同出处，供回复与图注直接引用。 */
export interface ImageSource {
  page: number
  image: string
  domain: string
  pageUrl: string
  query: string
  caption: string
  source: AssetSource | ''
  license: string
}

export function imageSourcesOf(state: BuildState): ImageSource[] {
  return state.assets
    .filter((asset) => asset.visionApproved)
    .map((asset) => ({
      page: asset.page,
      image: asset.image,
      domain: asset.domain ?? '',
      pageUrl: asset.pageUrl ?? '',
      query: asset.query ?? '',
      caption: asset.caption ?? '',
      source: asset.source ?? '',
      license: asset.license ?? '',
    }))
}

/**
 * 出处闸：用了网络素材就必须答得出"这张图哪来的"。
 * 本地/用户提供的图不做要求（路径本身就是出处）。
 */
export function provenanceGate(state: BuildState): BuildProblem | null {
  const networkVisual = state.visual === 'web' || state.visual === 'stock'
  const isNetwork = (asset: PickedAsset): boolean =>
    asset.source === 'web' ||
    asset.source === 'stock' ||
    (!asset.source && networkVisual)
  const offenders = state.assets
    .filter((asset) => asset.visionApproved && isNetwork(asset))
    .filter((asset) => !asset.pageUrl || !asset.domain)
    .map((asset) => asset.page)
  if (offenders.length === 0) return null
  return {
    code: 'asset.provenance',
    message: `这些页的素材缺出处（domain/pageUrl）：${[...new Set(offenders)].join(', ')}；用 browser_extract 从文章取图时自带 pageUrl，图注写"图源：<站点>《标题》"`,
    pages: [...new Set(offenders)],
  }
}
