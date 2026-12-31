// ─── 统一 OCR 结果协议（OCR-004） ───────────────────────────────────
//
// 两层缓存身份：
//   - identity：跨入口兼容层（文档指纹 + 页 + 几何 + 语言 + 坐标规范版本）
//   - variant：精确追溯层（engine / backend / version / modelVersion /
//     configHash / render dpi/scale/preprocess）
//
// 纯函数、无 Node / DOM 依赖；engine 与页面构建共用（页面通过 host 调用）。

export const OCR_SCHEMA_VERSION = 1
export const OCR_COORD_SPACE_VERSION = 1
export const OCR_COMPAT_POLICY_VERSION = 'v1' as const

export type OcrBackend =
  | 'tesseract.js'
  | 'tesseract-wasm'
  | 'external'
  | 'system-cli'

export type OcrPageStatus =
  | 'completed'
  | 'partial'
  | 'failed'
  | 'empty'
  | 'skipped-text-layer'
  | 'text-layer'

export type OcrJobStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'cancelled'
  | 'failed'
  | 'completed'

export type OcrConfidenceSource = 'engine' | 'derived' | 'unavailable'

export interface OcrConfidence {
  value?: number
  source: OcrConfidenceSource
}

export type OcrRect = [number, number, number, number]

export interface OcrPageGeometry {
  widthPt: number
  heightPt: number
  rotate: number
  cropBox?: OcrRect
  userUnit?: number
  coordSpace: 'pdf-user-space'
  coordSpaceVersion: number
}

export interface OcrResultIdentity {
  schemaVersion: number
  documentFingerprint: string
  pageIndex: number
  pageGeometryHash: string
  languages: string[]
  coordSpace: 'pdf-user-space'
  coordSpaceVersion: number
}

export interface OcrEngineCapabilities {
  wordConfidence: boolean
  lineConfidence: boolean
  pageConfidence: boolean
  paperShare: boolean
  version: boolean
  configurableDpi: boolean
}

export interface OcrEngineMeta {
  id: string
  backend: OcrBackend
  version?: string
  languages: string[]
  modelVersion?: string
  configHash: string
  capabilities?: OcrEngineCapabilities
}

export interface OcrRenderMeta {
  dpi?: number
  scale?: number
  maxEdge?: number
  maxPixels?: number
  grayscale?: boolean
  preprocess?: string
}

export interface OcrWordResult {
  text: string
  bbox: OcrRect
  confidence?: OcrConfidence
  separatorBefore?: string
  needsReview?: boolean
}

export interface OcrLineResult {
  text: string
  bbox?: OcrRect
  confidence?: OcrConfidence
  words?: OcrWordResult[]
  needsReview?: boolean
  warnings?: string[]
}

export interface OcrQuality {
  status: 'accepted' | 'low-confidence' | 'rejected' | 'needs-review'
  warnings: string[]
  metrics?: {
    meanConfidence?: number
    weightedConfidence?: number
    lowConfidenceShare?: number
    textCoverage?: number
    paperShare?: number
    charCount?: number
  }
}

export interface OcrPageResult {
  schemaVersion: number
  identity: OcrResultIdentity
  page: OcrPageGeometry
  status: OcrPageStatus
  source: 'text-layer' | 'ocr'
  engine: OcrEngineMeta
  render: OcrRenderMeta
  pageConfidence?: OcrConfidence
  quality?: OcrQuality
  lines: OcrLineResult[]
  textLayer?: {
    charCount: number
    detectedBy: 'threshold' | 'forced' | 'context'
  }
  failure?: { code: string; message?: string }
  warnings: string[]
  createdAt: number
  elapsedMs?: number
}

export type OcrFailStatus = Extract<OcrPageStatus, 'failed'>

export interface OcrQualityRequirement {
  exactOnly?: boolean
  acceptLowConfidence?: boolean
  acceptNeedsReview?: boolean
  minPageConfidence?: number
  minLineConfidence?: number
  /** 允许跨引擎 / 跨配置 Compatible Hit；默认 true */
  allowCrossEngine?: boolean
  compatPolicyVersion?: string
}

export const DEFAULT_QUALITY_REQUIREMENT: Required<
  Pick<
    OcrQualityRequirement,
    'acceptLowConfidence' | 'acceptNeedsReview' | 'allowCrossEngine'
  >
> = {
  acceptLowConfidence: true,
  acceptNeedsReview: true,
  allowCrossEngine: true,
}

// ─── 纯 JS SHA-256（浏览器 / Node / 测试同构，无 node:crypto 依赖） ──

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits))
}

export function sha256Hex(input: string | Uint8Array): string {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input
  const bitLen = data.length * 8
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64
  const buf = new Uint8Array(paddedLen)
  buf.set(data)
  buf[data.length] = 0x80
  const view = new DataView(buf.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)
  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3)
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const t1 = (h + s1 + ch + K[i]! + w[i]!) >>> 0
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (s0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((value) => value.toString(16).padStart(8, '0'))
    .join('')
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key]
      if (item !== undefined) out[key] = sortValue(item)
    }
    return out
  }
  return value
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value))
}

export function normalizeLanguages(languages: readonly string[] | undefined): string[] {
  return [...new Set((languages ?? []).map((lang) => lang.trim()).filter(Boolean))].sort()
}

export function normRot(rotate: number): number {
  return ((Math.trunc(rotate) % 360) + 360) % 360
}

export function normalizePageGeometry(input: {
  widthPt: number
  heightPt: number
  rotate?: number
  cropBox?: OcrRect
  userUnit?: number
  coordSpaceVersion?: number
}): OcrPageGeometry {
  const widthPt = Math.max(0, Number(input.widthPt) || 0)
  const heightPt = Math.max(0, Number(input.heightPt) || 0)
  const userUnit = Number.isFinite(input.userUnit) && (input.userUnit ?? 0) > 0 ? input.userUnit! : 1
  const crop = input.cropBox && input.cropBox.length === 4
    ? (input.cropBox.map((n) => Number(n) || 0) as OcrRect)
    : ([0, 0, widthPt, heightPt] as OcrRect)
  return {
    widthPt,
    heightPt,
    rotate: normRot(input.rotate ?? 0),
    cropBox: crop,
    userUnit,
    coordSpace: 'pdf-user-space',
    coordSpaceVersion: input.coordSpaceVersion ?? OCR_COORD_SPACE_VERSION,
  }
}

export function pageGeometryHash(geom: OcrPageGeometry): string {
  const g = normalizePageGeometry(geom)
  return sha256Hex(
    canonicalJson({
      widthPt: roundGeometry(g.widthPt),
      heightPt: roundGeometry(g.heightPt),
      rotate: g.rotate,
      cropBox: g.cropBox?.map(roundGeometry),
      userUnit: roundGeometry(g.userUnit ?? 1),
      coordSpace: g.coordSpace,
      coordSpaceVersion: g.coordSpaceVersion,
    }),
  )
}

function roundGeometry(value: number): number {
  return Math.round(value * 1000) / 1000
}

export function buildOcrIdentity(input: {
  schemaVersion?: number
  documentFingerprint: string
  pageIndex: number
  page: OcrPageGeometry | Parameters<typeof normalizePageGeometry>[0]
  languages: readonly string[]
}): OcrResultIdentity {
  const page = 'coordSpace' in input.page ? normalizePageGeometry(input.page) : normalizePageGeometry(input.page)
  return {
    schemaVersion: input.schemaVersion ?? OCR_SCHEMA_VERSION,
    documentFingerprint: input.documentFingerprint,
    pageIndex: input.pageIndex,
    pageGeometryHash: pageGeometryHash(page),
    languages: normalizeLanguages(input.languages),
    coordSpace: 'pdf-user-space',
    coordSpaceVersion: page.coordSpaceVersion,
  }
}

export function identityKeyOf(identity: OcrResultIdentity): string {
  return sha256Hex(
    canonicalJson({
      schemaVersion: identity.schemaVersion,
      documentFingerprint: identity.documentFingerprint,
      pageIndex: identity.pageIndex,
      pageGeometryHash: identity.pageGeometryHash,
      languages: normalizeLanguages(identity.languages),
      coordSpace: identity.coordSpace,
      coordSpaceVersion: identity.coordSpaceVersion,
    }),
  )
}

export function variantFingerprintOf(input: {
  engine: OcrEngineMeta
  render?: OcrRenderMeta
}): string {
  const engine = input.engine
  const render = input.render ?? {}
  return sha256Hex(
    canonicalJson({
      id: engine.id,
      backend: engine.backend,
      version: engine.version ?? null,
      languages: normalizeLanguages(engine.languages),
      modelVersion: engine.modelVersion ?? null,
      configHash: engine.configHash,
      render: {
        dpi: render.dpi ?? null,
        scale: render.scale ?? null,
        maxEdge: render.maxEdge ?? null,
        maxPixels: render.maxPixels ?? null,
        grayscale: render.grayscale ?? null,
        preprocess: render.preprocess ?? null,
      },
    }),
  )
}

export function resultKeyOf(result: Pick<OcrPageResult, 'identity' | 'engine' | 'render'>): {
  identityKey: string
  variantKey: string
  resultKey: string
} {
  const identityKey = identityKeyOf(result.identity)
  const variantKey = variantFingerprintOf(result)
  return {
    identityKey,
    variantKey,
    resultKey: sha256Hex(`${identityKey}\n${variantKey}`),
  }
}

export function sameIdentity(a: OcrResultIdentity, b: OcrResultIdentity): boolean {
  return identityKeyOf(a) === identityKeyOf(b)
}

/**
 * Compatible Hit 判定：兼容规则版本 + identity 维度 + 状态 + 质量要求。
 * 不检查 engine / backend / version / DPI / 预处理（这些属于可追溯 variant）。
 */
export function isCompatibleOcrResult(
  candidate: OcrPageResult,
  request: {
    identity: OcrResultIdentity
    requirement?: OcrQualityRequirement
  },
): boolean {
  const req = request.requirement ?? {}
  if ((req.compatPolicyVersion ?? OCR_COMPAT_POLICY_VERSION) !== OCR_COMPAT_POLICY_VERSION) {
    return false
  }
  if ((req.allowCrossEngine ?? DEFAULT_QUALITY_REQUIREMENT.allowCrossEngine) === false) {
    return false
  }
  if (!sameIdentity(candidate.identity, request.identity)) return false
  if (candidate.status === 'failed') return false
  if (candidate.quality?.status === 'rejected') return false

  const qualityStatus = candidate.quality?.status
  if (
    (req.acceptLowConfidence ?? DEFAULT_QUALITY_REQUIREMENT.acceptLowConfidence) === false &&
    (qualityStatus === 'low-confidence' || qualityStatus === 'needs-review')
  ) {
    return false
  }
  if (
    (req.acceptNeedsReview ?? DEFAULT_QUALITY_REQUIREMENT.acceptNeedsReview) === false &&
    (qualityStatus === 'needs-review' ||
      candidate.lines.some((line) => line.needsReview || line.words?.some((w) => w.needsReview)))
  ) {
    return false
  }
  if (req.minPageConfidence !== undefined) {
    const value = candidate.pageConfidence?.value
    if (value === undefined || value < req.minPageConfidence) return false
  }
  if (req.minLineConfidence !== undefined) {
    for (const line of candidate.lines) {
      const value = line.confidence?.value
      if (value !== undefined && value < req.minLineConfidence) return false
    }
  }
  return true
}

/** 多个 Compatible 候选中挑选一条：质量优先，其次置信度、行数、时间。 */
export function chooseCompatibleOcrResult(
  candidates: readonly OcrPageResult[],
  request: {
    identity: OcrResultIdentity
    requirement?: OcrQualityRequirement
  },
): OcrPageResult | null {
  const usable = candidates.filter((candidate) => isCompatibleOcrResult(candidate, request))
  if (usable.length === 0) return null
  const score = (candidate: OcrPageResult): number => {
    const rank: Record<string, number> = {
      accepted: 4,
      'low-confidence': 2,
      'needs-review': 2,
      rejected: 0,
    }
    const quality = rank[candidate.quality?.status ?? ''] ?? 1
    const confidence = candidate.pageConfidence?.value ?? -1
    const lines = Math.min(candidate.lines.length, 10_000) / 1_000_000
    return quality * 100 + confidence + lines
  }
  return (
    usable.slice().sort((a, b) => {
      const delta = score(b) - score(a)
      if (Math.abs(delta) > 1e-9) return delta
      return (b.createdAt ?? 0) - (a.createdAt ?? 0)
    })[0] ?? null
  )
}

// ─── 坐标辅助（归一化框 / 显示框 → PDF 用户空间） ──────────────────

/** 归一化左下原点 [x,y,w,h] → PDF 用户空间矩形（含 CropBox 原点偏移）。 */
export function normalizedBoxToUserRect(
  box: readonly [number, number, number, number],
  view: { x: number; y: number; width: number; height: number },
): OcrRect {
  const [nx, ny, nw, nh] = box
  const x1 = view.x + nx * view.width
  const y1 = view.y + ny * view.height
  const x2 = x1 + nw * view.width
  const y2 = y1 + nh * view.height
  return [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)]
}

/**
 * 归一化「左下原点 [x0,y0,x1,y1]」显示框 → PDF 用户空间。
 * 与 renderer 的 boxToDisp + viewToPdf 完全同构。
 */
export function displayNormBoxToPdfRect(
  box: readonly [number, number, number, number],
  geom: {
    pw: number
    ph: number
    rot: number
    x0?: number
    y0?: number
    userUnit?: number
  },
): OcrRect {
  const [nx0, ny0, nx1, ny1] = box
  const unit = geom.userUnit && geom.userUnit > 0 ? geom.userUnit : 1
  const pw = geom.pw / unit
  const ph = geom.ph / unit
  const dispW = normRot(geom.rot) % 180 === 0 ? pw : ph
  const dispH = normRot(geom.rot) % 180 === 0 ? ph : pw
  const left = nx0 * dispW
  const top = (1 - ny1) * dispH
  const right = nx1 * dispW
  const bottom = (1 - ny0) * dispH
  const toPdf = (vx: number, vy: number): [number, number] => {
    const x0 = geom.x0 ?? 0
    const y0 = geom.y0 ?? 0
    switch (normRot(geom.rot)) {
      case 90:
        return [x0 + vy, y0 + vx]
      case 180:
        return [x0 + pw - vx, y0 + vy]
      case 270:
        return [x0 + pw - vy, y0 + ph - vx]
      default:
        return [x0 + vx, y0 + ph - vy]
    }
  }
  const [ax, ay] = toPdf(left, top)
  const [bx, by] = toPdf(right, bottom)
  return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)]
}

// ─── 结果 → 消费模型（共享纯函数，engine / host 复用） ─────────────

export { endsNoSpaceScript } from './ocr-text-rules'
import { endsNoSpaceScript } from './ocr-text-rules'

export interface OcrEntryItemLike {
  start: number
  end: number
  x: number
  y: number
  w: number
  h: number
  wholeBox?: boolean
}

export interface OcrEntryWordLike {
  text: string
  rect: OcrRect
  spaceAfter: boolean
}

export interface OcrEntryLike {
  text: string
  items: OcrEntryItemLike[]
  words: OcrEntryWordLike[]
}

/** OcrPageResult → 搜索 / 叠加层共用的文本与词框（PDF 用户空间）。 */
export function ocrResultToEntryData(result: OcrPageResult): OcrEntryLike {
  let text = ''
  const items: OcrEntryItemLike[] = []
  const words: OcrEntryWordLike[] = []
  for (let lineIndex = 0; lineIndex < result.lines.length; lineIndex++) {
    const line = result.lines[lineIndex]!
    if (lineIndex > 0) text += '\n'
    const lineWords = line.words && line.words.length > 0 ? line.words : null
    if (lineWords) {
      for (let i = 0; i < lineWords.length; i++) {
        const word = lineWords[i]!
        if (i > 0 && word.separatorBefore) text += word.separatorBefore
        const start = text.length
        text += word.text
        const rect = word.bbox
        items.push({
          start,
          end: text.length,
          x: rect[0],
          y: rect[1],
          w: rect[2] - rect[0],
          h: rect[3] - rect[1],
        })
        const next = lineWords[i + 1]
        words.push({
          text: word.text,
          rect,
          spaceAfter: next
            ? Boolean(next.separatorBefore && next.separatorBefore.length > 0)
            : !endsNoSpaceScript(word.text),
        })
      }
      continue
    }
    const start = text.length
    text += line.text
    const rect = line.bbox ?? [0, 0, 0, 0]
    items.push({
      start,
      end: text.length,
      x: rect[0],
      y: rect[1],
      w: rect[2] - rect[0],
      h: rect[3] - rect[1],
      wholeBox: true,
    })
    words.push({
      text: line.text,
      rect,
      spaceAfter: !endsNoSpaceScript(line.text),
    })
  }
  return { text, items, words }
}

/** 页面结果的可复用性（缓存写入策略）：failed 不入持久缓存；rejected 可保留但不作为正常复用。 */
export function cacheableOcrStatus(result: Pick<OcrPageResult, 'status'>): boolean {
  return result.status !== 'failed'
}
