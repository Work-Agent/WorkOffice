// ─── 非 PPTX 演示文稿导入（.ppt、.odp/.otp） ──────────────────────────
//
// 编辑器只认 OOXML 包：PowerPoint 97-2003 二进制（.ppt）和 ODF 演示文稿
// （.odp/.otp）都不能直接打开。这里的策略与 GenOffice 一致——打开时转成同名
// .pptx 副本，之后读写都落在副本上，原文件永不改写：
//
//   a.ppt  →  a.pptx（已存在则直接使用）
//   a.odp  →  a.pptx
//
// 转换器来自 GenOffice 的 `@genoffice/ppt2pptx` 与 `@genoffice/odf2ooxml`。
// 引擎只做两件事：调用转换、把 ref 重定向到副本；页面看到的始终是标准 PPTX。

import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import JSZip from 'jszip'
import { LegacyPptError, convertPptToPptx } from '@genoffice/ppt2pptx'
import { OdfConvertError, convertOdpToPptx } from '@genoffice/odf2ooxml'

import { MAX_FILE_BYTES } from '../shared/runtime'

export interface DeckIo {
  read(ref: string): Promise<Uint8Array>
  write(ref: string, bytes: Uint8Array): Promise<void>
}

export type DeckImportFormat = 'ppt' | 'odp'

export interface DeckStorage {
  /** 实际承载 pptx 字节的 ref（非 PPTX 来源时是 .pptx 副本）。 */
  ref: string
  /** 打开时传入的 ref（.ppt / .odp / .otp 或普通 .pptx）。 */
  sourceRef: string
  bytes: Uint8Array
  /** true = 来源不是 PPTX，已转换到副本。 */
  legacy: boolean
  format: 'pptx' | DeckImportFormat
  persisted: boolean
  created: boolean
  warnings: string[]
}

const LEGACY_PPT_EXT = /\.ppt$/i
const ODF_DECK_EXT = /\.(odp|otp)$/i
const LEGACY_EXTS = /\.(ppt|odp|otp)$/i
const DECK_EXTS = /\.(pptx|pptm|potx|ppt|odp|otp)$/i
const NATIVE_EXTS = /\.(pptx|pptm|potx)$/i

type ImportKind = 'ppt' | 'odp'

function pathOf(ref: string): string {
  return ref.split(/[?#]/, 1)[0] ?? ref
}

export function isLegacyDeckRef(ref: string): boolean {
  return LEGACY_EXTS.test(pathOf(ref))
}

export function isDeckRef(ref: string): boolean {
  return DECK_EXTS.test(pathOf(ref))
}

export function isNativeDeckRef(ref: string): boolean {
  return NATIVE_EXTS.test(pathOf(ref))
}

function importKindOf(ref: string): ImportKind | null {
  const path = pathOf(ref)
  if (LEGACY_PPT_EXT.test(path)) return 'ppt'
  if (ODF_DECK_EXT.test(path)) return 'odp'
  return null
}

/** `a.ppt` / `a.odp` → `a.pptx`；查询串 / 片段原样保留。 */
export function legacyDeckCopyRef(ref: string): string {
  const match = /^(.*)\.(ppt|odp|otp)([?#].*)?$/i.exec(ref)
  return match ? `${match[1]}.pptx${match[3] ?? ''}` : `${ref}.pptx`
}

const storageRefs = new Map<string, string>()

export function deckStorageRefOf(ref: string): string {
  return storageRefs.get(ref) ?? (isLegacyDeckRef(ref) ? legacyDeckCopyRef(ref) : ref)
}

export function clearDeckStorageRefs(): void {
  storageRefs.clear()
}

/** 无命令上下文（资源适配器）时使用的 Node 文件通道。 */
export const nodeDeckIo: DeckIo = {
  async read(ref) {
    return new Uint8Array(await readFile(fileURLToPath(ref)))
  },
  async write(ref, bytes) {
    await writeFile(fileURLToPath(ref), bytes)
  },
}

function fail(message: string): never {
  throw new Error(`command.invalid: ${message}`)
}

function messageOf(error: unknown): string {
  if (error instanceof LegacyPptError) return `${error.message}（${error.code}）`
  if (error instanceof OdfConvertError) return `${error.message}（${error.code}）`
  return error instanceof Error ? error.message : String(error)
}

async function readRequired(io: DeckIo, ref: string): Promise<Uint8Array> {
  try {
    return await io.read(ref)
  } catch (error) {
    throw new Error(
      `resource.not-found: 读取失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

async function readOptional(io: DeckIo, ref: string): Promise<Uint8Array | null> {
  try {
    return await io.read(ref)
  } catch {
    return null
  }
}

function isPptxPackage(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) return false
  // 至少是个 ZIP；具体 OOXML 校验由页面 / guardPackage 负责。
  return true
}

/**
 * 找一个可写的副本 ref：
 *   - 目标不存在 → 直接用；
 *   - 目标已是 PPTX 包 → 视为上次导入的副本（保留用户的编辑）；
 *   - 目标被非 PPTX 文件占用 → 依次试 `a.imported.pptx` / `a.imported-2.pptx`。
 */
async function chooseCopyRef(io: DeckIo, base: string): Promise<string> {
  const first = await readOptional(io, base)
  if (!first || isPptxPackage(first)) return base
  const match = /^(.*)\.pptx([?#].*)?$/i.exec(base)
  const stem = match?.[1] ?? base
  const tail = match?.[2] ?? ''
  for (let index = 1; index <= 50; index += 1) {
    const candidate = `${stem}.imported${index === 1 ? '' : `-${index}`}.pptx${tail}`
    const bytes = await readOptional(io, candidate)
    if (!bytes || isPptxPackage(bytes)) return candidate
  }
  fail(`无法为 ${base} 找到可用的 .pptx 副本名`)
}

/** 固定 zip 时间戳：转换结果对同一源文件稳定，读侧与写侧 hash 才对得上。 */
const ZIP_EPOCH = new Date(Date.UTC(2000, 0, 1))

async function stablePptxBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(bytes)
  zip.forEach((_path, entry) => {
    entry.date = ZIP_EPOCH
  })
  return new Uint8Array(
    await zip.generateAsync({
      type: 'uint8array',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    }),
  )
}

function droppedWarnings(dropped: ReadonlyArray<{ what: string; count: number }>): string[] {
  return dropped.map((item) => `未转换：${item.what} ×${item.count}`)
}

async function convertDeck(
  kind: ImportKind,
  bytes: Uint8Array,
): Promise<{ pptx: Uint8Array; warnings: string[] }> {
  if (kind === 'ppt') {
    const converted = await convertPptToPptx(bytes)
    return { pptx: await stablePptxBytes(converted.bytes), warnings: converted.warnings }
  }
  const converted = await convertOdpToPptx(bytes)
  return { pptx: await stablePptxBytes(converted.pptx), warnings: droppedWarnings(converted.dropped) }
}

function labelOf(kind: ImportKind): string {
  return kind === 'ppt' ? '旧版 .ppt' : 'ODF .odp'
}

/**
 * 读取 ref 对应的可编辑 PPTX 字节。
 *
 * - 原生 PPTX/PPTM/POTX：原样返回；
 * - .ppt/.odp/.otp：已有同名 .pptx 就用它，否则转换并落盘；
 * - 扩展名是导入格式但内容其实是 PPTX（改名文件）：按原生 PPTX 处理。
 */
export async function loadDeckStorage(
  ref: string,
  io: DeckIo,
  options: { persist?: boolean } = {},
): Promise<DeckStorage> {
  const mapped = storageRefs.get(ref)
  if (mapped && mapped !== ref) {
    const saved = await readOptional(io, mapped)
    if (saved && isPptxPackage(saved)) {
      const kind = importKindOf(ref)
      return {
        ref: mapped,
        sourceRef: ref,
        bytes: saved,
        legacy: true,
        format: kind ?? 'ppt',
        persisted: true,
        created: false,
        warnings: [],
      }
    }
    storageRefs.delete(ref)
  }

  const source = await readRequired(io, ref)
  if (source.byteLength > MAX_FILE_BYTES) {
    fail(`文件 ${source.byteLength} 字节超过演示文稿导入上限（${MAX_FILE_BYTES / 1024 / 1024} MB）`)
  }
  if (isPptxPackage(source) && isNativeDeckRef(ref)) {
    storageRefs.set(ref, ref)
    return {
      ref,
      sourceRef: ref,
      bytes: source,
      legacy: false,
      format: 'pptx',
      persisted: true,
      created: false,
      warnings: [],
    }
  }
  // 改名文件：.ppt 内容其实是 pptx（ZIP），直接按原生处理。
  if (isPptxPackage(source) && !isLegacyDeckRef(ref)) {
    storageRefs.set(ref, ref)
    return {
      ref,
      sourceRef: ref,
      bytes: source,
      legacy: false,
      format: 'pptx',
      persisted: true,
      created: false,
      warnings: [],
    }
  }
  const kind = importKindOf(ref)
  if (!kind) fail(`不是演示文稿：${ref}`)
  const format: DeckImportFormat = kind

  const target = await chooseCopyRef(io, legacyDeckCopyRef(ref))
  const existing = await readOptional(io, target)
  if (existing && isPptxPackage(existing)) {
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

  let converted: { pptx: Uint8Array; warnings: string[] }
  try {
    converted = await convertDeck(kind, source)
  } catch (error) {
    fail(`${labelOf(kind)} 无法导入：${messageOf(error)}`)
  }

  storageRefs.set(ref, target)
  if (options.persist === false) {
    return {
      ref: target,
      sourceRef: ref,
      bytes: converted.pptx,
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
    await io.write(target, converted.pptx)
  } catch (error) {
    persisted = false
    warnings.push(
      `无法写入 .pptx 副本 ${target}：${error instanceof Error ? error.message : String(error)}` +
        '；本次只在内存中打开，编辑无法保存回磁盘。',
    )
  }
  return {
    ref: target,
    sourceRef: ref,
    bytes: converted.pptx,
    legacy: true,
    format,
    persisted,
    created: persisted,
    warnings,
  }
}
