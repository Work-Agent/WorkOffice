// ─── 大工作簿预算（limits）────────────────────────────────────────────
//
// 一处集中所有「大文件」相关的阈值与超时：
//   - wasm 引擎上限（超过上限会让单线程 wasm 索引过久，
//     宁可明确 command.too-large 也不进入「打开了但卡住」的状态）；
//   - 协议/结构上限（单次 range 格数、行/列上限，与渲染端一致）；
//   - 每个引擎命令的请求超时（`wasm.ts` 工作线程按它终止/回收）。
//
// 全部可由插件设置 `xlsx.limits` 覆盖（`PluginScopeSettings` 是 SDK 现有能力，
// 不改 SDK）。fake scope（测试）没有 settings 时回落默认值。

import { getScope } from './scope'

export interface XlsxEngineTimeouts {
  open: number
  readRange: number
  find: number
  filter: number
  formulas: number
  recalc: number
  save: number
  exportNext: number
  analysis: number
  default: number
}

export interface XlsxLimits {
  /** 单文件体积上限（当前 wasm 引擎可承接范围）。 */
  maxFileBytes: number
  /** 单次 `xlsx.page {op:'range'}` 允许的最大格数（与渲染端 10 万格对齐）。 */
  maxRangeCells: number
  /** 引擎 `find_cells` 单页上限（与 Rust MAX_FIND_MATCHES 对齐）。 */
  maxFindMatches: number
  /** Excel 结构上限。 */
  maxRows: number
  maxColumns: number
  /** wasm 引擎可承接的工作簿上限（V2 增量索引上线后可上调）。 */
  wasmMaxBytes: number
  wasmMaxCells: number
  wasmMaxRows: number
  /** 整份进内存的路径上限：加密解锁 / CSV 源读取。 */
  maxUnlockBytes: number
  maxCsvSourceBytes: number
  /** 保存前重算（IronCalc 全量导入）的体积上限；超过则保留缓存值并提示。 */
  maxRecalcBytes: number
  /** 触发流式行补丁保存的 sheet XML 解压体积阈值（超过不走整表字符串补丁）。 */
  maxInlinePatchPartBytes: number
  /** 单次流式保存允许的补丁单元格数上限（与 Rust MAX_PATCHED_CELLS 对齐）。 */
  maxStreamPatchCells: number
  /** Phase 2/3 分析引擎预算。 */
  analysisMaxResultRows: number
  analysisMaxResultBytes: number
  /** DuckDB-Wasm 分析引擎单实例内存上限（MB，SET memory_limit） */
  analysisMemoryLimitMb: number
  analysisCacheMaxBytes: number
  analysisCacheMaxEntries: number
  analysisCacheTtlMs: number
  analysisPivotMaxColumns: number
  analysisProfileSampleThreshold: number
  analysisProfileAutoSampleRows: number
  analysisProfileExactMaxRows: number
  /** T6 批量 queries 预算（条数/总行/总字节；批内子查询共享已注册关系） */
  analysisBatchMaxQueries: number
  analysisBatchMaxTotalRows: number
  analysisBatchMaxTotalBytes: number
  /** T5 异常索引内存预算（计数完整保存；结构化样例受条数/字节/rawValue 截断约束） */
  analysisAnomalyIndexMaxItems: number
  analysisAnomalyIndexMaxBytes: number
  analysisAnomalyRawValueMaxChars: number
  /**
   * C3 Owned Raw Utf8 生产开关（opt-in）：默认 'materialized'，仅显式设为
   * 'owned-raw-utf8' 才在 flat XLSX fresh 路径启用 Owned Relation 存储。
   */
  analysisRelationStorageMode: 'materialized' | 'owned-raw-utf8'
  /** C3：单 Relation Owned 字节预算（默认 256 MiB；超限回退 materialized） */
  analysisOwnedRawMaxBytesPerRelation: number
  /** C3：内存 LRU Owned retention budget（默认 512 MiB；非进程硬上限） */
  analysisOwnedRawCacheMaxBytes: number
  timeouts: XlsxEngineTimeouts
}

export const DEFAULT_LIMITS: XlsxLimits = {
  maxFileBytes: 150 * 1024 * 1024,
  maxRangeCells: 100_000,
  maxFindMatches: 100_000,
  maxRows: 1_048_576,
  maxColumns: 16_384,
  // 当前交付目标覆盖 100 万行 × 20 列（约 2000 万格，含表头）：
  // 体积沿用 MAX_FILE_BYTES（150 MB），格数放到 2500 万；内存预算由导出分批、
  // L2 流式缓存写入与引用大小阈值共同控制。
  wasmMaxBytes: 150 * 1024 * 1024,
  wasmMaxCells: 25_000_000,
  wasmMaxRows: 1_048_576,
  maxUnlockBytes: 100 * 1024 * 1024,
  maxCsvSourceBytes: 64 * 1024 * 1024,
  maxRecalcBytes: 64 * 1024 * 1024,
  maxInlinePatchPartBytes: 64 * 1024 * 1024,
  maxStreamPatchCells: 4_000_000,
  analysisMaxResultRows: 10_000,
  analysisMaxResultBytes: 4 * 1024 * 1024,
  analysisMemoryLimitMb: 512,
  analysisCacheMaxBytes: 128 * 1024 * 1024,
  analysisCacheMaxEntries: 1000,
  analysisCacheTtlMs: 30 * 24 * 60 * 60 * 1000,
  analysisPivotMaxColumns: 200,
  analysisProfileSampleThreshold: 50_000,
  analysisProfileAutoSampleRows: 256,
  analysisProfileExactMaxRows: 200_000,
  analysisBatchMaxQueries: 20,
  analysisBatchMaxTotalRows: 100_000,
  analysisBatchMaxTotalBytes: 16 * 1024 * 1024,
  analysisAnomalyIndexMaxItems: 10_000,
  analysisAnomalyIndexMaxBytes: 4 * 1024 * 1024,
  analysisAnomalyRawValueMaxChars: 256,
  analysisRelationStorageMode: 'materialized',
  analysisOwnedRawMaxBytesPerRelation: 256 * 1024 * 1024,
  analysisOwnedRawCacheMaxBytes: 512 * 1024 * 1024,
  timeouts: {
    open: 60_000,
    readRange: 180_000,
    find: 120_000,
    filter: 120_000,
    formulas: 60_000,
    recalc: 180_000,
    save: 180_000,
    exportNext: 120_000,
    analysis: 60_000,
    default: 120_000,
  },
}

interface ScopeWithSettings {
  settings?: { get?: (key: string, fallback: unknown) => unknown }
}

function readOverride(key: string): unknown {
  try {
    const scope = getScope() as unknown as ScopeWithSettings
    if (typeof scope?.settings?.get === 'function') return scope.settings.get(key, undefined)
  } catch {
    /* 资源 worker 线程 / 测试 fake scope 没有 settings */
  }
  return undefined
}

function positive(value: unknown): number | undefined {
  // 配置可来自 JS API/内部入口：拒绝 NaN/±Infinity/小数/超出安全整数范围等，
  // 非法值统一回落默认值；保留数值字符串兼容。
  if (typeof value !== 'number' && typeof value !== 'string') return undefined
  if (typeof value === 'string' && value.trim() === '') return undefined
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

/** 读取（合并设置覆盖后的）限额。 */
export function limits(): XlsxLimits {
  const override = readOverride('xlsx.limits')
  if (!override || typeof override !== 'object') return DEFAULT_LIMITS
  const raw = override as Partial<XlsxLimits> & { timeouts?: Partial<XlsxEngineTimeouts> }
  const timeouts: XlsxEngineTimeouts = {
    open: positive(raw.timeouts?.open) ?? DEFAULT_LIMITS.timeouts.open,
    readRange: positive(raw.timeouts?.readRange) ?? DEFAULT_LIMITS.timeouts.readRange,
    find: positive(raw.timeouts?.find) ?? DEFAULT_LIMITS.timeouts.find,
    filter: positive(raw.timeouts?.filter) ?? DEFAULT_LIMITS.timeouts.filter,
    formulas: positive(raw.timeouts?.formulas) ?? DEFAULT_LIMITS.timeouts.formulas,
    recalc: positive(raw.timeouts?.recalc) ?? DEFAULT_LIMITS.timeouts.recalc,
    save: positive(raw.timeouts?.save) ?? DEFAULT_LIMITS.timeouts.save,
    exportNext: positive(raw.timeouts?.exportNext) ?? DEFAULT_LIMITS.timeouts.exportNext,
    analysis: positive(raw.timeouts?.analysis) ?? DEFAULT_LIMITS.timeouts.analysis,
    default: positive(raw.timeouts?.default) ?? DEFAULT_LIMITS.timeouts.default,
  }
  return {
    maxFileBytes: positive(raw.maxFileBytes) ?? DEFAULT_LIMITS.maxFileBytes,
    maxRangeCells: positive(raw.maxRangeCells) ?? DEFAULT_LIMITS.maxRangeCells,
    maxFindMatches: positive(raw.maxFindMatches) ?? DEFAULT_LIMITS.maxFindMatches,
    maxRows: positive(raw.maxRows) ?? DEFAULT_LIMITS.maxRows,
    maxColumns: positive(raw.maxColumns) ?? DEFAULT_LIMITS.maxColumns,
    wasmMaxBytes: positive(raw.wasmMaxBytes) ?? DEFAULT_LIMITS.wasmMaxBytes,
    wasmMaxCells: positive(raw.wasmMaxCells) ?? DEFAULT_LIMITS.wasmMaxCells,
    wasmMaxRows: positive(raw.wasmMaxRows) ?? DEFAULT_LIMITS.wasmMaxRows,
    maxUnlockBytes: positive(raw.maxUnlockBytes) ?? DEFAULT_LIMITS.maxUnlockBytes,
    maxCsvSourceBytes: positive(raw.maxCsvSourceBytes) ?? DEFAULT_LIMITS.maxCsvSourceBytes,
    maxRecalcBytes: positive(raw.maxRecalcBytes) ?? DEFAULT_LIMITS.maxRecalcBytes,
    maxInlinePatchPartBytes:
      positive(raw.maxInlinePatchPartBytes) ?? DEFAULT_LIMITS.maxInlinePatchPartBytes,
    maxStreamPatchCells: positive(raw.maxStreamPatchCells) ?? DEFAULT_LIMITS.maxStreamPatchCells,
    analysisMaxResultRows:
      positive(raw.analysisMaxResultRows) ?? DEFAULT_LIMITS.analysisMaxResultRows,
    analysisMaxResultBytes:
      positive(raw.analysisMaxResultBytes) ?? DEFAULT_LIMITS.analysisMaxResultBytes,
    analysisMemoryLimitMb:
      positive(raw.analysisMemoryLimitMb) ?? DEFAULT_LIMITS.analysisMemoryLimitMb,
    analysisCacheMaxBytes:
      positive(raw.analysisCacheMaxBytes) ?? DEFAULT_LIMITS.analysisCacheMaxBytes,
    analysisCacheMaxEntries:
      positive(raw.analysisCacheMaxEntries) ?? DEFAULT_LIMITS.analysisCacheMaxEntries,
    analysisCacheTtlMs:
      positive(raw.analysisCacheTtlMs) ?? DEFAULT_LIMITS.analysisCacheTtlMs,
    analysisPivotMaxColumns:
      positive(raw.analysisPivotMaxColumns) ?? DEFAULT_LIMITS.analysisPivotMaxColumns,
    analysisProfileSampleThreshold:
      positive(raw.analysisProfileSampleThreshold) ??
      DEFAULT_LIMITS.analysisProfileSampleThreshold,
    analysisProfileAutoSampleRows:
      positive(raw.analysisProfileAutoSampleRows) ??
      DEFAULT_LIMITS.analysisProfileAutoSampleRows,
    analysisProfileExactMaxRows:
      positive(raw.analysisProfileExactMaxRows) ??
      DEFAULT_LIMITS.analysisProfileExactMaxRows,
    analysisBatchMaxQueries:
      positive(raw.analysisBatchMaxQueries) ?? DEFAULT_LIMITS.analysisBatchMaxQueries,
    analysisBatchMaxTotalRows:
      positive(raw.analysisBatchMaxTotalRows) ?? DEFAULT_LIMITS.analysisBatchMaxTotalRows,
    analysisBatchMaxTotalBytes:
      positive(raw.analysisBatchMaxTotalBytes) ?? DEFAULT_LIMITS.analysisBatchMaxTotalBytes,
    analysisAnomalyIndexMaxItems:
      positive(raw.analysisAnomalyIndexMaxItems) ??
      DEFAULT_LIMITS.analysisAnomalyIndexMaxItems,
    analysisAnomalyIndexMaxBytes:
      positive(raw.analysisAnomalyIndexMaxBytes) ??
      DEFAULT_LIMITS.analysisAnomalyIndexMaxBytes,
    analysisAnomalyRawValueMaxChars:
      positive(raw.analysisAnomalyRawValueMaxChars) ??
      DEFAULT_LIMITS.analysisAnomalyRawValueMaxChars,
    analysisRelationStorageMode:
      raw.analysisRelationStorageMode === 'owned-raw-utf8'
        ? 'owned-raw-utf8'
        : DEFAULT_LIMITS.analysisRelationStorageMode,
    analysisOwnedRawMaxBytesPerRelation:
      positive(raw.analysisOwnedRawMaxBytesPerRelation) ??
      DEFAULT_LIMITS.analysisOwnedRawMaxBytesPerRelation,
    analysisOwnedRawCacheMaxBytes:
      positive(raw.analysisOwnedRawCacheMaxBytes) ??
      DEFAULT_LIMITS.analysisOwnedRawCacheMaxBytes,
    timeouts,
  }
}

/** 按命令取请求超时（毫秒）。`cmd` 是协议里的 `command` 字段。 */
export function timeoutForCommand(command: unknown): number {
  const t = limits().timeouts
  switch (String(command ?? '')) {
    case 'open':
      return t.open
    case 'read_range':
      return t.readRange
    case 'find_cells':
      return t.find
    case 'filter_rows':
      return t.filter
    case 'read_formula_cells':
      return t.formulas
    case 'recalc_cells':
      return t.recalc
    case 'save_archive':
      return t.save
    case 'export_relation_next':
      return t.exportNext
    default:
      return t.default
  }
}
