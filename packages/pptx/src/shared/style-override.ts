// ─── StyleOverride：字段级覆盖与合并核心（P2-A） ───────────────────────
//
// 规范（P2 设计 §3 已冻结）：
//   - 普通对象（colors/font/scale/backgrounds/chart）字段级合并；
//   - 数组（chart.series）整体替换，不按索引合并；chart.series: [] 是 error；
//   - null 只允许清空可选字段（backgrounds / backgrounds.role / chart），清空后
//     回到既有 fallback（cover/section/closing→bg，content→bgContent，图表→单 accent）；
//   - 必填字段为 null → `override.null-forbidden` error；
//   - 未提供（undefined）不覆盖；未知字段 → warning（不静默吞掉）；
//   - 不改 P0 的 validateStyleSpec；合并结果由调用方统一再校验；
//   - 纯函数：不修改 base 对象，相同输入相同输出；
//   - 记录本层写入/清空路径（provenance.overrides）与字段最终来源（origins，内部）。

import {
  BACKGROUND_ROLES,
  PALETTE_KEYS,
  SCALE_KEYS,
  normalizeHex,
  type BackgroundRole,
  type StyleBackgrounds,
  type StylePalette,
  type StyleScale,
  type StyleSpec,
} from './style-spec'
import type { BrandKit } from './brand'
import type {
  ProvenanceLayer,
  StyleFieldOrigin,
  StyleIgnoredField,
  StyleIssueWithOrigin,
  StyleOverrideRecord,
} from './style-provenance'

/** P2-A 覆盖键面：只包含 P0/P1 已接受的键（避免改变旧输入输出）。 */
export interface StyleOverride {
  /** 选择 base 预设（由 router 处理，不进合并） */
  preset?: string
  colors?: Partial<StylePalette>
  font?: { title?: string; body?: string }
  scale?: Partial<StyleScale>
  /** null = 清空全部显式背景角色（回到既有 fallback）；role: null = 只清该角色 */
  backgrounds?: Partial<Record<BackgroundRole, string | null>> | null
  /** null = 清空显式图表配色（回到单 accent 回退）；{ series: [] } = 非法输入 error */
  chart?: { series?: string[] | null } | null
  /** 由 Brand Kit 归一化层处理，不在这里重复应用 */
  brand?: BrandKit
}

const PASS_THROUGH_KEYS = new Set(['preset', 'name', 'brand'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function cloneSpec(base: StyleSpec): StyleSpec {
  return {
    ...base,
    palette: { ...base.palette },
    font: { ...base.font },
    scale: { ...base.scale },
    layouts: [...base.layouts],
    ...(base.backgrounds ? { backgrounds: { ...base.backgrounds } } : {}),
    ...(base.chart ? { chart: { series: [...base.chart.series] } } : {}),
  }
}

export interface OverrideApplyResult {
  spec: StyleSpec
  /** 本层实际写入/清空的 spec 字段路径（按处理顺序） */
  changedPaths: string[]
  /** 合并后累计的字段最终来源：path → 最后写入层 */
  origins: Record<string, StyleFieldOrigin>
  warnings: StyleIssueWithOrigin[]
  errors: StyleIssueWithOrigin[]
  ignored: StyleIgnoredField[]
}

/**
 * 把一层 override 合并到 base 上。不修改 base（返回新对象）。
 * `layer` 用于 origins / ignored 的来源标注。
 */
export function applyOverride(
  base: StyleSpec,
  overrideInput: StyleOverride | Record<string, unknown> | null | undefined,
  layer: ProvenanceLayer,
): OverrideApplyResult {
  const spec = cloneSpec(base)
  const changedPaths: string[] = []
  const origins: Record<string, StyleFieldOrigin> = {}
  const warnings: StyleIssueWithOrigin[] = []
  const errors: StyleIssueWithOrigin[] = []
  const ignored: StyleIgnoredField[] = []

  const markChanged = (path: string): void => {
    changedPaths.push(path)
    origins[path] = { path, layer }
  }
  const ignore = (path: string, reason: string): void => {
    ignored.push({ layer, path, reason })
  }
  const nullForbidden = (path: string, specPath: string, what: string): void => {
    errors.push({
      path,
      message: `override.null-forbidden: 必填${what}不能用 null 清空（保留原值请不要提供该字段）`,
      origin: { path: specPath, layer },
    })
  }

  if (overrideInput === undefined || overrideInput === null) {
    return { spec, changedPaths, origins, warnings, errors, ignored }
  }
  if (!isRecord(overrideInput)) {
    errors.push({ path: 'style', message: 'style 覆盖需要对象', origin: { path: 'style', layer } })
    return { spec, changedPaths, origins, warnings, errors, ignored }
  }
  const override = overrideInput as StyleOverride & Record<string, unknown>

  // ── 未知顶层键：warning + provenance.ignored（不中断） ──
  const KNOWN = new Set(['colors', 'font', 'scale', 'backgrounds', 'chart'])
  for (const key of Object.keys(override)) {
    if (PASS_THROUGH_KEYS.has(key) || KNOWN.has(key)) continue
    warnings.push({ path: key, message: '未知字段，已忽略' })
    ignore(key, '未知字段，已忽略')
  }

  // ── colors ──
  if (override.colors !== undefined) {
    if (!isRecord(override.colors)) {
      warnings.push({ path: 'colors', message: '需要对象，已忽略' })
      ignore('colors', '需要对象')
    } else {
      for (const [key, value] of Object.entries(override.colors)) {
        if (!(PALETTE_KEYS as readonly string[]).includes(key)) {
          warnings.push({
            path: `colors.${key}`,
            message: `未知配色槽位（可用 ${PALETTE_KEYS.join(' / ')}），已忽略`,
          })
          ignore(`colors.${key}`, '未知配色槽位')
          continue
        }
        const specPath = `palette.${key}`
        if (value === null) {
          nullForbidden(`colors.${key}`, specPath, '配色槽位')
          continue
        }
        const hex = normalizeHex(value)
        if (!hex) {
          warnings.push({
            path: `colors.${key}`,
            message: `需要 #RRGGBB（当前「${String(value)}」），已忽略`,
          })
          ignore(`colors.${key}`, '颜色值不合法')
          continue
        }
        ;(spec.palette as unknown as Record<string, string>)[key] = hex
        markChanged(specPath)
      }
    }
  }

  // ── font ──
  if (override.font !== undefined) {
    if (override.font === null) {
      nullForbidden('font', 'font', '对象')
    } else if (!isRecord(override.font)) {
      warnings.push({ path: 'font', message: '需要 { title?, body? }，已忽略' })
      ignore('font', '需要对象')
    } else {
      for (const [key, value] of Object.entries(override.font)) {
        if (key !== 'title' && key !== 'body') {
          warnings.push({ path: `font.${key}`, message: '未知字体角色，已忽略' })
          ignore(`font.${key}`, '未知字体角色')
          continue
        }
        const specPath = `font.${key}`
        if (value === null) {
          nullForbidden(`font.${key}`, specPath, '字体角色')
          continue
        }
        if (typeof value !== 'string' || !value.trim()) {
          warnings.push({ path: `font.${key}`, message: '需要非空字体名，已忽略' })
          ignore(`font.${key}`, '字体名不合法')
          continue
        }
        spec.font[key] = value.trim()
        markChanged(specPath)
      }
    }
  }

  // ── scale ──
  if (override.scale !== undefined) {
    if (override.scale === null) {
      nullForbidden('scale', 'scale', '对象')
    } else if (!isRecord(override.scale)) {
      errors.push({ path: 'scale', message: '需要对象 { cover?, h1?, … }', origin: { path: 'scale', layer } })
    } else {
      for (const [key, value] of Object.entries(override.scale)) {
        if (!(SCALE_KEYS as readonly string[]).includes(key)) {
          warnings.push({ path: `scale.${key}`, message: '未知字号键，已忽略' })
          ignore(`scale.${key}`, '未知字号键')
          continue
        }
        const specPath = `scale.${key}`
        if (value === null) {
          nullForbidden(`scale.${key}`, specPath, '字号')
          continue
        }
        // 非数字/超范围不在这里修正：交给统一 validateStyleSpec 报错（带 origin）
        ;(spec.scale as unknown as Record<string, unknown>)[key] = value
        markChanged(specPath)
      }
    }
  }

  // ── backgrounds（可选，允许 null 清空） ──
  if (override.backgrounds !== undefined) {
    if (override.backgrounds === null) {
      if (spec.backgrounds !== undefined) {
        delete spec.backgrounds
        markChanged('backgrounds')
      }
    } else if (!isRecord(override.backgrounds)) {
      errors.push({
        path: 'backgrounds',
        message: '需要对象 { cover?, content?, section?, closing? }',
        origin: { path: 'backgrounds', layer },
      })
    } else {
      const next: Record<string, string> = spec.backgrounds ? { ...spec.backgrounds } : {}
      for (const [role, value] of Object.entries(override.backgrounds)) {
        if (!(BACKGROUND_ROLES as readonly string[]).includes(role)) {
          warnings.push({ path: `backgrounds.${role}`, message: '未知背景角色，已忽略' })
          ignore(`backgrounds.${role}`, '未知背景角色')
          continue
        }
        const specPath = `backgrounds.${role}`
        if (value === null) {
          if (role in next) {
            delete next[role]
            markChanged(specPath)
          }
          continue
        }
        const hex = normalizeHex(value)
        if (!hex) {
          errors.push({
            path: specPath,
            message: `需要 #RRGGBB（当前「${String(value)}」）`,
            origin: { path: specPath, layer },
          })
          continue
        }
        next[role] = hex
        markChanged(specPath)
      }
      if (Object.keys(next).length > 0) spec.backgrounds = next as StyleBackgrounds
      else if (spec.backgrounds !== undefined) delete spec.backgrounds
    }
  }

  // ── chart（可选；null 清空，series 数组整体替换） ──
  if (override.chart !== undefined) {
    if (override.chart === null) {
      if (spec.chart !== undefined) {
        delete spec.chart
        markChanged('chart')
      }
    } else if (!isRecord(override.chart)) {
      errors.push({ path: 'chart', message: '需要 { series: string[] }', origin: { path: 'chart', layer } })
    } else {
      for (const key of Object.keys(override.chart)) {
        if (key === 'series') continue
        warnings.push({ path: `chart.${key}`, message: '未知图表字段，已忽略' })
        ignore(`chart.${key}`, '未知图表字段')
      }
      const raw = (override.chart as Record<string, unknown>)['series']
      if (raw === null) {
        nullForbidden(
          'chart.series',
          'chart.series',
          '图表系列色（清空整个 chart 请用 chart: null）',
        )
      } else if (!Array.isArray(raw) || raw.length === 0) {
        errors.push({
          path: 'chart.series',
          message: '需要至少 1 个 #RRGGBB 颜色',
          origin: { path: 'chart.series', layer },
        })
      } else {
        const series: string[] = []
        let ok = true
        for (const [index, value] of raw.entries()) {
          const hex = normalizeHex(value)
          if (!hex) {
            errors.push({
              path: `chart.series[${index}]`,
              message: `需要 #RRGGBB（当前「${String(value)}」）`,
              origin: { path: `chart.series[${index}]`, layer },
            })
            ok = false
          } else series.push(hex)
        }
        if (ok) {
          spec.chart = { series }
          markChanged('chart.series')
        }
      }
    }
  }

  return { spec, changedPaths, origins, warnings, errors, ignored }
}

export interface StyleLayerInput {
  layer: ProvenanceLayer
  override?: StyleOverride | Record<string, unknown> | null
  /** 可读标签（Brand Kit 名称 / style_template id 等） */
  label?: string
}

export interface StyleLayersResult {
  spec: StyleSpec
  /** 字段最终来源（最后写入层） */
  origins: Record<string, StyleFieldOrigin>
  /** 各层实际写入/清空路径（按执行顺序，只记录有路径的层） */
  overrides: StyleOverrideRecord[]
  warnings: StyleIssueWithOrigin[]
  errors: StyleIssueWithOrigin[]
  ignored: StyleIgnoredField[]
}

/**
 * 按顺序应用多层覆盖：preset（base 已定）→ style_template → brand → style_override。
 * 纯函数，不修改 base。
 */
export function applyStyleLayers(base: StyleSpec, layers: readonly StyleLayerInput[]): StyleLayersResult {
  let spec = cloneSpec(base)
  const origins: Record<string, StyleFieldOrigin> = {}
  const overrides: StyleOverrideRecord[] = []
  const warnings: StyleIssueWithOrigin[] = []
  const errors: StyleIssueWithOrigin[] = []
  const ignored: StyleIgnoredField[] = []

  for (const layer of layers) {
    if (layer.override === undefined || layer.override === null) continue
    const result = applyOverride(spec, layer.override, layer.layer)
    spec = result.spec
    Object.assign(origins, result.origins)
    warnings.push(...result.warnings)
    errors.push(...result.errors)
    ignored.push(...result.ignored)
    if (result.changedPaths.length > 0)
      overrides.push({
        layer: layer.layer,
        paths: result.changedPaths,
        ...(layer.label ? { label: layer.label } : {}),
      })
  }
  return { spec, origins, overrides, warnings, errors, ignored }
}

// ─── Brand Kit 归一化（只应用一次） ────────────────────────────────────

export interface BrandSource {
  layer: ProvenanceLayer
  brand?: BrandKit | null
}

/**
 * 把多个 Brand Kit 来源归一成一个 BrandKit：
 * 按传入顺序低→高（后出现的覆盖先出现的）；colors/fonts 字段级合并，
 * 标量（name/logo/voice）后出现的非空值优先，productImages 非空数组整体替换。
 * 归一后由管线作为单一 `layer: 'brand'` 应用，避免重复应用/顺序依赖。
 */
export function mergeBrandKits(sources: readonly BrandSource[]): BrandKit | undefined {
  let merged: BrandKit | undefined
  for (const source of sources) {
    const brand = source.brand
    if (!brand) continue
    if (!merged) {
      merged = {
        ...brand,
        ...(brand.colors ? { colors: { ...brand.colors } } : {}),
        ...(brand.fonts ? { fonts: { ...brand.fonts } } : {}),
        ...(brand.productImages ? { productImages: [...brand.productImages] } : {}),
      }
      continue
    }
    merged = {
      ...merged,
      ...(brand.name !== undefined ? { name: brand.name } : {}),
      ...(brand.logo !== undefined ? { logo: brand.logo } : {}),
      ...(brand.voice !== undefined ? { voice: brand.voice } : {}),
      ...(brand.productImages && brand.productImages.length > 0
        ? { productImages: [...brand.productImages] }
        : {}),
      ...(brand.colors || merged.colors
        ? { colors: { ...(merged.colors ?? {}), ...(brand.colors ?? {}) } }
        : {}),
      ...(brand.fonts || merged.fonts
        ? { fonts: { ...(merged.fonts ?? {}), ...(brand.fonts ?? {}) } }
        : {}),
    }
  }
  return merged
}

/** Brand Kit → 单一 override 层输入（colors / font 两个字段面）。 */
export function brandOverrideOf(brand: BrandKit): StyleOverride {
  return {
    ...(brand.colors ? { colors: brand.colors as Partial<StylePalette> } : {}),
    ...(brand.fonts ? { font: brand.fonts } : {}),
  }
}
