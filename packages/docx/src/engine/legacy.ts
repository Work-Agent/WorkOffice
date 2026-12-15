// ─── 非 DOCX Word 文档导入（.doc/.dot、.odt/.ott、.hwp/.hwpx） ────────
//
// 编辑器只认 OOXML 包：旧版 Word、ODF 文本、韩文 HWP 都不能直接打开，也没有
// 写回器。这里的策略与 GenOffice 一致——打开时转成同名 .docx 副本，之后的
// 读写都落在副本上，原文件永不改写：
//
//   a.doc  →  a.docx（已存在则直接使用）
//   a.odt  →  a.docx
//   a.hwp  →  a.docx
//
// 转换器来自 GenOffice 的 `@genoffice/doc2docx` / `@genoffice/odf2ooxml` /
// `@genoffice/hwp2docx`。引擎只做两件事：调用转换、把 ref 重定向到副本；
// 页面看到的始终是标准 DOCX。

import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import JSZip from 'jszip'
import {
  convertLegacyDocToDocx,
  hasOle2Signature,
  isLegacyDocError,
} from '@genoffice/doc2docx'
import { convertHwpToDocx, HwpConvertError } from '@genoffice/hwp2docx'
import { convertOdtToDocx, OdfConvertError } from '@genoffice/odf2ooxml'

import { isDocxPackage } from './read'

/** 引擎 / 资源适配器共用的最小文件通道。 */
export interface WordIo {
  read(ref: string): Promise<Uint8Array>
  write(ref: string, bytes: Uint8Array): Promise<void>
}

export type WordImportFormat = 'legacy-doc' | 'odt' | 'hwp'

export interface WordStorage {
  /** 实际承载 docx 字节的 ref（非 DOCX 来源时是 .docx 副本）。 */
  ref: string
  /** 打开时传入的 ref（.doc / .dot / .odt / .hwp 或普通 .docx）。 */
  sourceRef: string
  bytes: Uint8Array
  /** true = 来源不是 DOCX，已转换到副本。 */
  legacy: boolean
  /** DOCX 原生访问是 `docx`；导入来源记录具体转换器。 */
  format: 'docx' | WordImportFormat
  /** 副本是否真的写到了磁盘；false 时只在内存里打开。 */
  persisted: boolean
  /** 本次是否新建了 .docx 副本（用于通知宿主刷新文件列表）。 */
  created: boolean
  warnings: string[]
}

/** 旧版导入的输入上限：GenOffice 转换器自身是 256 MiB。 */
const MAX_LEGACY_BYTES = 256 * 1024 * 1024

const LEGACY_DOC_EXT = /\.(doc|dot)$/i
const ODF_TEXT_EXT = /\.(odt|ott)$/i
const HWP_EXT = /\.(hwp|hwpx)$/i
const LEGACY_EXTS = /\.(doc|dot|odt|ott|hwp|hwpx)$/i
const WORD_EXTS = /\.(docx|docm|dotx|doc|dot|odt|ott|hwp|hwpx)$/i
const NATIVE_EXTS = /\.(docx|docm|dotx)$/i

type ImportKind = 'doc' | 'odt' | 'hwp'

function importKindOf(ref: string): ImportKind | null {
  const path = ref.split(/[?#]/, 1)[0] ?? ref
  if (LEGACY_DOC_EXT.test(path)) return 'doc'
  if (ODF_TEXT_EXT.test(path)) return 'odt'
  if (HWP_EXT.test(path)) return 'hwp'
  return null
}

function importFormatOf(kind: ImportKind): WordImportFormat {
  return kind === 'doc' ? 'legacy-doc' : kind
}

/** 无命令上下文（资源 read / grep）时使用的 Node 文件通道。 */
export const nodeWordIo: WordIo = {
  async read(ref) {
    return new Uint8Array(await readFile(fileURLToPath(ref)))
  },
  async write(ref, bytes) {
    await writeFile(fileURLToPath(ref), bytes)
  },
}

export function isLegacyDocRef(ref: string): boolean {
  return LEGACY_EXTS.test(ref.split(/[?#]/, 1)[0] ?? ref)
}

/** 页面 / 命令可以寻址的 Word ref（含旧版来源）。 */
export function isWordRef(ref: string): boolean {
  return WORD_EXTS.test(ref.split(/[?#]/, 1)[0] ?? ref)
}

/** 只能新建的原生 OOXML ref；导入格式只有打开转换，没有新建。 */
export function isNativeWordRef(ref: string): boolean {
  return NATIVE_EXTS.test(ref.split(/[?#]/, 1)[0] ?? ref)
}

/** `a.doc` / `a.odt` / `a.hwp` → `a.docx`；查询串 / 片段原样保留。 */
export function legacyCopyRef(ref: string): string {
  const match = /^(.*)\.(doc|dot|odt|ott|hwp|hwpx)([?#].*)?$/i.exec(ref)
  return match ? `${match[1]}.docx${match[3] ?? ''}` : `${ref}.docx`
}

/** ref → 实际承载字节的副本；页面打开前也能按命名规则推导。 */
const storageRefs = new Map<string, string>()

export function storageRefOf(ref: string): string {
  return storageRefs.get(ref) ?? (isLegacyDocRef(ref) ? legacyCopyRef(ref) : ref)
}

/** 插件停用时丢掉 ref 映射，下次装载重新按磁盘状态解析。 */
export function clearWordStorageRefs(): void {
  storageRefs.clear()
}

function invalid(message: string): never {
  throw new Error(`command.invalid: ${message}`)
}

async function readRequired(io: WordIo, ref: string): Promise<Uint8Array> {
  try {
    return await io.read(ref)
  } catch (error) {
    throw new Error(
      `resource.not-found: 读取失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

async function readOptional(io: WordIo, ref: string): Promise<Uint8Array | null> {
  try {
    return await io.read(ref)
  } catch {
    return null
  }
}

/**
 * 找一个可写的副本 ref：
 *   - 目标不存在 → 直接用；
 *   - 目标已是 DOCX 包 → 视为上次导入的副本（保留用户的编辑）；
 *   - 目标被非 DOCX 文件占用 → 依次试 `a.imported.docx` / `a.imported-2.docx`，
 *     绝不覆盖用户已有的同名文件。后缀不带空格，避免 URL 里的裸空格。
 */
async function chooseCopyRef(io: WordIo, base: string): Promise<string> {
  const first = await readOptional(io, base)
  if (!first || isDocxPackage(first)) return base
  const match = /^(.*)\.docx([?#].*)?$/i.exec(base)
  const stem = match?.[1] ?? base
  const tail = match?.[2] ?? ''
  for (let index = 1; index <= 50; index += 1) {
    const candidate = `${stem}.imported${index === 1 ? '' : `-${index}`}.docx${tail}`
    const bytes = await readOptional(io, candidate)
    if (!bytes || isDocxPackage(bytes)) return candidate
  }
  invalid(`无法为 ${base} 找到可用的 .docx 副本名`)
}

function errorText(error: unknown): string {
  if (isLegacyDocError(error)) return `${error.message}（${error.code}）`
  if (error instanceof OdfConvertError) return `${error.message}（${error.code}）`
  if (error instanceof HwpConvertError) return `${error.message}（${error.code}）`
  return error instanceof Error ? error.message : String(error)
}

function droppedWarnings(dropped: ReadonlyArray<{ what: string; count: number }>): string[] {
  return dropped.map((item) => `未转换：${item.what} ×${item.count}`)
}

function importLabel(kind: ImportKind): string {
  if (kind === 'doc') return '旧版 .doc'
  if (kind === 'odt') return 'ODF .odt'
  return 'HWP .hwp'
}

/** 固定 zip 条目与 core.xml 的时间戳：转换结果必须对同一 .doc 稳定，否则读/写两侧的 hash 对不上。 */
const ZIP_EPOCH = new Date(Date.UTC(2000, 0, 1))
const ZIP_EPOCH_ISO = '2000-01-01T00:00:00Z'
const CORE_PATH = 'docProps/core.xml'

async function stableDocxBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(bytes)
  zip.forEach((_path, entry) => {
    entry.date = ZIP_EPOCH
  })
  // 空白模板的 core.xml 用“现在”写 created / modified；固定掉它，转换才是幂等的。
  const core = zip.file(CORE_PATH)
  if (core) {
    const xml = await core.async('string')
    zip.file(
      CORE_PATH,
      xml.replace(
        /(<dcterms:(created|modified)\b[^>]*>)[^<]*(<\/dcterms:\2>)/g,
        (_match, open: string, name: string, close: string) =>
          `${open}${ZIP_EPOCH_ISO}${close}`,
      ),
    )
    // zip.file() 替换条目会重新带一个“现在”的 mtime，必须再固定一次。
    const replaced = zip.file(CORE_PATH)
    if (replaced) replaced.date = ZIP_EPOCH
  }
  return new Uint8Array(
    await zip.generateAsync({
      type: 'uint8array',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    }),
  )
}

async function convertLegacy(
  kind: ImportKind,
  bytes: Uint8Array,
): Promise<{ docx: Uint8Array; warnings: string[] }> {
  if (kind === 'doc') {
    const converted = await convertLegacyDocToDocx(bytes)
    return { docx: await stableDocxBytes(converted.docx), warnings: converted.warnings }
  }
  if (kind === 'odt') {
    const converted = await convertOdtToDocx(bytes)
    return { docx: await stableDocxBytes(converted.docx), warnings: droppedWarnings(converted.dropped) }
  }
  const converted = await convertHwpToDocx(bytes)
  return { docx: await stableDocxBytes(converted.docx), warnings: droppedWarnings(converted.dropped) }
}

/**
 * 读取 ref 对应的可编辑 DOCX 字节。
 *
 * - 原生 DOCX/.docm/.dotx：原样返回；
 * - .doc/.dot/.odt/.ott/.hwp/.hwpx：已有同名 .docx 就用它，否则转换并落盘；
 * - 扩展名是导入格式但内容其实是 DOCX（改名文件）：按原生 DOCX 处理。
 *
 * 转换失败抛 `command.invalid`；副本写不进去时仍返回内存中的 DOCX，
 * 把原因放进 warnings，页面可以打开但保存会失败。
 */
export async function loadWordStorage(
  ref: string,
  io: WordIo,
  options: { persist?: boolean } = {},
): Promise<WordStorage> {
  const mapped = storageRefs.get(ref)
  if (mapped && mapped !== ref) {
    const saved = await readOptional(io, mapped)
    if (saved && isDocxPackage(saved)) {
      const kind = importKindOf(ref)
      return {
        ref: mapped,
        sourceRef: ref,
        bytes: saved,
        legacy: true,
        format: kind ? importFormatOf(kind) : 'legacy-doc',
        persisted: true,
        created: false,
        warnings: [],
      }
    }
    storageRefs.delete(ref)
  }

  const source = await readRequired(io, ref)
  if (source.byteLength > MAX_LEGACY_BYTES) {
    invalid(`文件 ${source.byteLength} 字节超过旧版 Word 导入上限（256 MB）`)
  }
  if (isDocxPackage(source)) {
    storageRefs.set(ref, ref)
    return {
      ref,
      sourceRef: ref,
      bytes: source,
      legacy: false,
      format: 'docx',
      persisted: true,
      created: false,
      warnings: [],
    }
  }

  const kind = importKindOf(ref)
  if (!kind) invalid(`不是 Word 文档：${ref}`)
  if (kind === 'doc' && !hasOle2Signature(source)) {
    invalid(`不是 Word 97-2003 复合文档：${source.byteLength === 0 ? '文件为空' : '缺少 OLE2 头'}`)
  }
  const format = importFormatOf(kind)

  const target = await chooseCopyRef(io, legacyCopyRef(ref))
  const existing = await readOptional(io, target)
  if (existing && isDocxPackage(existing)) {
    storageRefs.set(ref, target)
    return {
      ref: target,
      sourceRef: ref,
      bytes: existing,
      legacy: true,
      format,
      persisted: true,
      created: false,
      warnings: [],
    }
  }

  let converted: { docx: Uint8Array; warnings: string[] }
  try {
    converted = await convertLegacy(kind, source)
  } catch (error) {
    invalid(`${importLabel(kind)} 无法导入：${errorText(error)}`)
  }

  storageRefs.set(ref, target)
  // 只读路径（资源 read / docx.read）不落盘：转换结果只在内存里回答本次读取，
  // 真正打开页面时再由 load 写副本。
  if (options.persist === false) {
    return {
      ref: target,
      sourceRef: ref,
      bytes: converted.docx,
      legacy: true,
      format,
      persisted: false,
      created: false,
      warnings: converted.warnings,
    }
  }

  const warnings = [...converted.warnings]
  let persisted = true
  try {
    await io.write(target, converted.docx)
  } catch (error) {
    persisted = false
    warnings.push(
      `无法写入 .docx 副本 ${target}：${error instanceof Error ? error.message : String(error)}` +
        '；本次只在内存中打开，编辑无法保存回磁盘。',
    )
  }
  return {
    ref: target,
    sourceRef: ref,
    bytes: converted.docx,
    legacy: true,
    format,
    persisted,
    created: persisted,
    warnings,
  }
}
