// ─── 单文件守卫 ───────────────────────────────────────────────────────
//
// 插件只接受「一个工作簿文件」：目录、非 file:// 来源、错误扩展名一律拒绝。
// 工作簿可以是 xlsx / xlsm / xltx，也可以是 csv（CSV 会话：物化成 XLSX 基线
// 再走同一条读路，权威文件仍是 .csv）。这是 §0 的边界，不是建议 ——
// 资源适配器、命令、页面通道都从这里过。

import { stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { invalid, notFound } from './errors'
import { limits } from './limits'
import { isLegacyXlsxPath, resolveLegacyWorkbook } from './legacy-source'

export const XLSX_EXTS = new Set(['.xlsx', '.xlsm', '.xltx'])
/**
 * CSV 会话：`.csv` 不以原字字节入读路，而是先物化成 XLSX 基线
 * （`engine/csv-source.ts`）；磁盘上的权威文件仍是 `.csv`。
 */
export const CSV_EXTS = new Set(['.csv', '.tsv'])
/** 制表符分隔：扩展名就是方言，别让嗅探器在"表头比正文更像表格"时换列。 */
export const TSV_EXTS = new Set(['.tsv'])

/** wasm 底座的上限（实测 150 MB 舒适）；TS 解析低于此值。 */
export const MAX_FILE_BYTES = 150 * 1024 * 1024

/** 当前引擎允许的单文件体积上限（纯 wasm 引擎，默认 150 MB）。 */
export function maxFileBytes(): number {
  return limits().maxFileBytes
}
/** 页面走 TS 解析时的舒适上限。 */
export const PAGE_PARSE_BYTES = 64 * 1024 * 1024

export type Tier = 'normal' | 'readOnlyOversized'

export interface XlsxFile {
  ref: string
  path: string
  name: string
  size: number
  mtime: number
  /** 旧版来源（.xls/.xlsb/.ods/.ots）的原始 ref；普通/CSV 文件没有。 */
  sourceRef?: string
  sourceName?: string
  /** 旧版导入实际承载字节的 .xlsx 副本 ref（写路径与 changed 用它）。 */
  storageRef?: string
  /** xls / xlsb / ods / ots：来源格式。 */
  legacyFormat?: string
  /** 本次调用是否刚生成副本（用于通知宿主）。 */
  legacyCreated?: boolean
}

/** `file://` → 绝对路径；其它协议直接拒。 */
export function pathOf(ref: string): string {
  let url: URL
  try {
    url = new URL(ref)
  } catch {
    invalid(`ref 必须是 file:// 地址：${ref}`)
  }
  if (url.protocol !== 'file:') invalid(`只支持 file:// 的单个文件：${ref}`)
  return fileURLToPath(url)
}

export function isCsvPath(path: string): boolean {
  return CSV_EXTS.has(extname(path).toLowerCase())
}

export function isTsvPath(path: string): boolean {
  return TSV_EXTS.has(extname(path).toLowerCase())
}

export function assertExt(path: string): void {
  const ext = extname(path).toLowerCase()
  if (!XLSX_EXTS.has(ext) && !CSV_EXTS.has(ext))
    invalid(`只支持 xlsx / xlsm / xltx / csv / tsv：${basename(path)}`)
}

/** 读路径可接受的扩展名：原生 XLSX + CSV/TSV + 旧版导入（.xls/.xlsb/.ods/.ots）。 */
function assertReadableExt(path: string): void {
  const ext = extname(path).toLowerCase()
  if (XLSX_EXTS.has(ext) || CSV_EXTS.has(ext) || isLegacyXlsxPath(path)) return
  invalid(`只支持 xlsx / xlsm / xltx / xls / xlsb / ods / ots / csv / tsv：${basename(path)}`)
}

/** 读取前守卫：必须存在、是普通文件、扩展名正确、不超上限。 */
export async function assertXlsxFile(ref: string): Promise<XlsxFile> {
  const path = pathOf(ref)
  const info = await stat(path).catch(() => null)
  if (!info) notFound(`文件不存在：${ref}`)
  if (!info.isFile()) invalid(`不是单个文件：${ref}`)
  assertReadableExt(path)
  const sizeLimit = maxFileBytes()
  if (info.size > sizeLimit)
    invalid(`工作簿 ${info.size} 字节超过 ${sizeLimit} 上限`)
  const file: XlsxFile = { ref, path, name: basename(path), size: info.size, mtime: info.mtimeMs }
  if (isLegacyXlsxPath(path)) return await resolveLegacyWorkbook(file)
  return file
}

export function tierOf(size: number): Tier {
  return size > PAGE_PARSE_BYTES ? 'readOnlyOversized' : 'normal'
}
