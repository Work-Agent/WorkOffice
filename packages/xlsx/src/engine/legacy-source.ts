// ─── 旧版工作簿导入：.xls / .xlsb / .ods / .ots → .xlsx 副本 ────────────
//
// 与 docx 的旧版导入同一策略：原文件永不改写，打开时在同目录生成一个
// `.xlsx` 副本（已存在则复用），之后的读写、保存都落在副本上。
//
// 转换本身由上游 Rust 引擎的 `convert_workbook`（calamine）完成——本地
// `dist/xlsx-engine.wasm` 已经带这段逻辑，这里只负责把源字节送进 wasm、
// 取回转换结果并按命名规则落盘。

import { randomUUID } from 'node:crypto'
import { open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

import { CommandError, invalid } from './errors'
import { MAX_FILE_BYTES, type XlsxFile } from './ref'
import { getScope } from './scope'
import { loadWasmEngine, wasmUnavailableReason } from './wasm'

export const LEGACY_XLSX_EXTS = new Set(['.xls', '.xlsb', '.ods', '.ots'])

export function isLegacyXlsxPath(path: string): boolean {
  return LEGACY_XLSX_EXTS.has(extname(path).toLowerCase())
}

export function legacyCopyPath(path: string): string {
  const ext = extname(path)
  const stem = ext ? path.slice(0, -ext.length) : path
  return `${stem}.xlsx`
}

async function isZipFile(path: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(path, 'r')
    const head = new Uint8Array(4)
    const { bytesRead } = await handle.read(head, 0, 4, 0)
    return bytesRead >= 2 && head[0] === 0x50 && head[1] === 0x4b
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

async function exists(path: string): Promise<boolean> {
  return Boolean(await stat(path).catch(() => null))
}

/**
 * 副本命名：`a.xls` → `a.xlsx`；被非 xlsx 文件占用则试 `a.imported.xlsx` /
 * `a.imported-2.xlsx`，绝不覆盖用户已有文件（与 docx 旧版导入一致）。
 */
async function chooseCopyPath(sourcePath: string): Promise<string> {
  const base = legacyCopyPath(sourcePath)
  if (!(await exists(base)) || (await isZipFile(base))) return base
  const dir = dirname(base)
  const stem = basename(base, '.xlsx')
  for (let index = 1; index <= 50; index += 1) {
    const candidate = join(dir, `${stem}.imported${index === 1 ? '' : `-${index}`}.xlsx`)
    if (!(await exists(candidate)) || (await isZipFile(candidate))) return candidate
  }
  invalid(`无法为 ${basename(sourcePath)} 找到可用的 .xlsx 副本名`)
}

/** 把一段旧版工作簿字节交给 wasm 引擎的 convert_workbook，返回 xlsx 字节。 */
function tempDirForImport(): string {
  try {
    return getScope().tempDir
  } catch {
    // 资源 worker 线程里没有 lifecycle.activate：导入 still needs a scratch dir.
    return tmpdir()
  }
}

async function convertWorkbookBytes(source: Uint8Array): Promise<{ bytes: Uint8Array; sheets: number; cells: number }> {
  const engine = await loadWasmEngine(tempDirForImport())
  if (!engine) {
    const reason = wasmUnavailableReason() ?? 'engine-unavailable'
    throw new CommandError(
      'command.unsupported',
      `导入旧版工作簿需要 wasm 引擎（当前不可用：${reason}）`,
    )
  }
  const id = randomUUID()
  const srcName = `legacy-${id}.bin`
  const dstName = `legacy-${id}.xlsx`
  const srcGuest = engine.guestPath(srcName)
  const dstGuest = engine.guestPath(dstName)
  try {
    await engine.writeTemp(srcName, source)
    const result = await engine.invoke<{ sheets?: number; cells?: number }>({
      version: 1,
      requestId: `convert-${id.slice(0, 8)}`,
      command: 'convert_workbook',
      path: srcGuest,
      targetPath: dstGuest,
    })
    const out = new Uint8Array(await readFile(join(engine.tempDir, dstName)))
    if (out[0] !== 0x50 || out[1] !== 0x4b) {
      throw new CommandError('command.invalid', '旧版工作簿转换产物不是有效的 XLSX 包')
    }
    if (out.byteLength > MAX_FILE_BYTES) {
      throw new CommandError(
        'command.too-large',
        `转换后的工作簿 ${out.byteLength} 字节超过 ${MAX_FILE_BYTES} 上限`,
      )
    }
    return { bytes: out, sheets: Number(result?.sheets ?? 0), cells: Number(result?.cells ?? 0) }
  } finally {
    await rm(join(engine.tempDir, srcName), { force: true }).catch(() => undefined)
    await rm(join(engine.tempDir, dstName), { force: true }).catch(() => undefined)
  }
}

/**
 * 把旧版工作簿 ref 解析为可编辑的 `.xlsx` 副本。
 *
 * 返回值保留原始 ref（命令与租约的身份），`path` / `size` / `mtime` 指向副本；
 * `storageRef` 是副本的 file:// ref，写路径与 `ctx.changed` 用它。
 */
export async function resolveLegacyWorkbook(file: XlsxFile): Promise<XlsxFile> {
  const copyPath = await chooseCopyPath(file.path)
  const legacyFormat = extname(file.path).slice(1).toLowerCase()
  let created = false
  if (!(await exists(copyPath))) {
    const source = new Uint8Array(await readFile(file.path))
    if (source.byteLength > MAX_FILE_BYTES) {
      invalid(`工作簿 ${source.byteLength} 字节超过 ${MAX_FILE_BYTES} 上限`)
    }
    let converted: { bytes: Uint8Array }
    try {
      converted = await convertWorkbookBytes(source)
    } catch (error) {
      if (error instanceof CommandError) throw error
      invalid(`旧版工作簿无法导入：${error instanceof Error ? error.message : String(error)}`)
    }
    const pending = join(
      dirname(copyPath),
      `.${basename(copyPath)}.${randomUUID().slice(0, 8)}.tmp`,
    )
    try {
      await writeFile(pending, converted.bytes)
      await rename(pending, copyPath)
      created = true
    } finally {
      await rm(pending, { force: true }).catch(() => undefined)
    }
  }
  const info = await stat(copyPath)
  return {
    ...file,
    name: basename(copyPath),
    path: copyPath,
    size: info.size,
    mtime: info.mtimeMs,
    sourceRef: file.ref,
    sourceName: basename(file.path),
    storageRef: pathToFileURL(copyPath).href,
    legacyFormat,
    legacyCreated: created,
  }
}
