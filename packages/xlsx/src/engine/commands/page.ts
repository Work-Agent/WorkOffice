// ─── xlsx.page：页面通道（单入口 + 租约令牌） ───────────────────
//
// 只读 op（status/open/chunk/meta/range）不要求令牌：页面在 attach 之前
// 就要用它们建模型。写与结算 op 一律要求 attach 发放的 token —— 这是
// 「宿主不给 ctx.origin」时区分页面与助手的唯一可靠依据。
//
// 打开有两条路：
//   wasm 可用 → `meta`（open 元数据）+ `range`（read_range），页面不读整份字节；
//   wasm 不可用 → `meta` 只给薄清单，页面回退到 `open/chunk` 整份字节。

import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve as resolvePath } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { PluginContext } from '@work-studio/sdk'

import { MAX_CSV_EXPORT_CHARS } from '../../editor-shared/ipc-channels'
import { DEFAULT_CSV_DIALECT, encodeCsvBytes, type CsvDialect } from '../../shared/csv'
import type { XlsxSaveRequest } from '../../shared/save-request'
import { baselineOf, csvTextFromView, isCsvPath, sourceOf } from '../csv-source'
import { readRedactions } from '../redactions'
import { readPivotDefinition, readSlicerState } from '../pivots'
import { readExternalLinks, readExternalLinkUsage } from '../links'
import { readQueries } from '../queries'
import {
  assertWritable,
  forgetUnlocked,
  passwordRequired,
  unlockedBytes,
  unlockPath,
  workbookIsEncrypted,
} from '../crypto'
import { isTsvPath } from '../ref'
import { CommandError, invalid, stale } from '../errors'
import { assertXlsxPackage, bytesOfPlan, bytesOfSaveRequest, planSaveRequest } from '../gateway'
import { saveViaWasm } from '../archive'
import { engineDegradedReasons, engineKindNow, loadWasmEngine, wasmUnavailableReason } from '../wasm'
import { limits } from '../limits'
import { hashOfFile, rememberHash, sha256File, sha256Hex } from '../hash'
import { withLock } from '../lock'
import { recalcFormulaValues } from '../recalc'
import {
  assertExt,
  assertXlsxFile,
  MAX_FILE_BYTES,
  pathOf,
  maxFileBytes,
  tierOf,
  XLSX_EXTS,
  type XlsxFile,
} from '../ref'
import { pageMeta, resetViews, tsParseBudget } from '../read'
import { emitOpenProgress } from '../open-progress'
import { tryStreamPatchSave, type StreamSaveResult } from '../stream-save'
import { sortCsvToFile } from '../csv-sort'
import { listZipPartsFromPath } from '../../shared/zip-raw'
import type { EngineTransport } from '../transport'
import { getScope } from '../scope'
import { attachLease, detachLease, pendingOf, reportLease, settlePending, verifyLease } from '../state'
import { wasmFilterRows, wasmFindCells, wasmFormulaCells, wasmRange, wasmRowOutline } from '../wasm-read'
import { pageRecalc } from '../wasm-recalc'

/** 单块读取上限：4 MiB。 */
const MAX_CHUNK_BYTES = 4 * 1024 * 1024

const READ_OPS = new Set([
  'status',
  'open',
  'chunk',
  'meta',
  'range',
  // 页面流式查找 / 行大纲（渲染端 findWorkbookCells / readWorkbookRowOutline）
  'findCells',
  'rowOutline',
  // 公式索引与侧车重算：只读文件、不产生字节（重算只是把工作簿导入
  // IronCalc 算一遍，结果回给页面）。
  'formulas',
  'recalc',
  // 流式大表的 AutoFilter：wasm filter_rows（值列表/隐藏行掩码），纯读无令牌。
  'filterRows',
  'draftStatus',
  'draftLoad',
  // 脱敏部件：只读、无令牌（打开时读一次；读不出来就报 unreadable）。
  'redactions',
  // 透视表定义：页面刷新与切片器恢复要读它；纯读，无令牌。
  'pivotDefinition',
  // 切片器控件：打开时恢复面板要读它；纯读，无令牌。
  'slicers',
  // 外部链接：面板列表与「断开」前的引用单元格扫描；纯读，无令牌。
  'externalLinks',
  'externalLinkUsage',
  // 查询与连接（只读列表）；纯读，无令牌。
  'queries',
  // 加密工作簿：用密码解密到内存。打开前就要用，所以不要求令牌。
  'unlock',
])
const SAVE_OPS = new Set(['save', 'saveAs', 'saveBegin', 'saveChunk', 'saveCommit'])
const TOKEN_OPS = new Set(['report', 'detach', 'pending', 'ack', 'draft', 'draftClear'])

/// `xlsx.page` 接受的全部 op。引擎分发用它导出的集合，`commands.json` 的
/// `args.op.enum` 也从这份清单生成（index.ts 直接引用 PAGE_OPS）——
/// 宿主在进引擎前按清单校验 op，漏登记就是「参数非法：op」
/// （加密工作簿的 `unlock` 曾因此打不开）。
export const PAGE_OPS = [
  ...READ_OPS,
  ...SAVE_OPS,
  ...TOKEN_OPS,
  'exportCsv',
  'sortSave',
  'sortUndo',
  'attach',
] as const

type AnyRecord = Record<string, unknown>

function argsOf(raw: unknown): AnyRecord {
  if (raw === undefined || raw === null || raw === '') return {}
  if (typeof raw === 'object') return raw as AnyRecord
  if (typeof raw !== 'string') invalid('input 必须是 JSON 字符串')
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      invalid('input 必须是 JSON 对象')
    return parsed as AnyRecord
  } catch (error) {
    if (error instanceof CommandError) throw error
    invalid(`input 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
}

function numberArg(value: unknown, name: string): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) invalid(`${name} 必须是非负数字`)
  return Math.floor(parsed)
}

function asBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (Array.isArray(value)) return new Uint8Array(value as number[])
  return null
}

async function readSlice(path: string, offset: number, length: number): Promise<Uint8Array> {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, offset)
    return new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead)
  } finally {
    await handle.close()
  }
}

export async function page(input: AnyRecord, ctx?: PluginContext): Promise<unknown> {
  const ref = String(input.ref ?? '')
  const op = String(input.op ?? '')
  if (!ref) invalid('缺少 ref')
  if (!op) invalid('缺少 op')

  const args = argsOf(input.input)
  const file = await assertXlsxFile(ref)
  if (file.legacyCreated && ctx) ctx.changed?.(file.storageRef ?? file.ref, 'structure')

  if (op === 'attach') return attachOp(input, file, args)
  if (READ_OPS.has(op)) return readOp(op, file, args)
  if (op === 'exportCsv') return exportCsvOp(file, input, args, ctx)
  if (op === 'sortSave') return sortSaveOp(file, input, args, ctx)
  if (op === 'sortUndo') return sortUndoOp(file, input, args, ctx)
  if (SAVE_OPS.has(op)) return saveOp(op, file, input, args, ctx)
  if (TOKEN_OPS.has(op)) return settleOp(op, file, input, args)
  throw new CommandError('command.unsupported', `未知页面 op：${op}`)
}

async function attachOp(input: AnyRecord, file: XlsxFile, args: AnyRecord): Promise<unknown> {
  const pageId = String(input.pageId ?? args.pageId ?? '')
  if (!pageId) invalid('attach 缺少 pageId')
  const hash = await hashOfFile(file)
  const lease = attachLease(file.ref, {
    pageId,
    hash,
    ...(args.takeover === true ? { takeover: true } : {}),
  })
  return {
    ref: file.ref,
    name: file.name,
    size: file.size,
    token: lease.token,
    hash: lease.hash,
    docRev: lease.docRev,
    structureEpoch: lease.structureEpoch,
    pending: [],
  }
}

async function readOp(op: string, file: XlsxFile, args: AnyRecord): Promise<unknown> {
  // CSV 会话：磁盘上的是 CSV，读的是物化基线。哈希始终是**磁盘 CSV** 的
  // （CAS / `baseHash` 靠它），只有体积与切片来自基线（§4.5）。
  // `status` 只要文件身份/格式，不读也不物化基线（39MB CSV 的物化很重）。
  const isCsv = isCsvPath(file.path)
  const csv = isCsv && op !== 'status' ? await sourceOf(file) : null
  // 加密工作簿：解密后的字节在内存里，体积/切片都以它为准。
  const plain = csv || isCsv ? undefined : unlockedBytes(file.path)
  const total = csv ? csv.baseline.byteLength : plain ? plain.byteLength : file.size

  if (op === 'status' || op === 'open') {
    // 加密包不是 zip：open/status 先如实报“要密码”，页面据此弹输入框。
    if ((await workbookIsEncrypted(file.path)) && unlockedBytes(file.path) === undefined) {
      if (op === 'status')
        return { ref: file.ref, name: file.name, size: file.size, passwordRequired: true }
      passwordRequired()
    }
    const hash = await hashOfFile(file)
    return {
      ref: file.ref,
      name: file.name,
      // `open` 给的是页面读字节用的体积：CSV 用物化基线（20 MB 的 CSV 可能
      // 物化成 80 MB 的 XLSX，拿源体积判上限会直接爆在浏览器里）。
      size: op === 'open' ? total : file.size,
      ...(op === 'status'
        ? {
            mtime: file.mtime,
            // 能力位与限额诚实上报（页面/诊断据此调整策略）：wasm 单线程
            // 构建无 progressive、无真取消；CSV 走 TS 底座不算引擎降级。
            ...(isCsv
              ? {}
              : {
                  engine: engineKindNow(),
                  degraded: [
                    ...engineDegradedReasons(),
                    ...(wasmUnavailableReason() ? [wasmUnavailableReason()!] : []),
                  ],
                }),
            limits: {
              maxRangeCells: limits().maxRangeCells,
              maxFindMatches: limits().maxFindMatches,
              maxRows: limits().maxRows,
              maxColumns: limits().maxColumns,
            },
          }
        : {}),
      hash,
      tier: tierOf(file.size),
      format: isCsv ? 'csv' : (file.legacyFormat ?? 'xlsx'),
      ...(op === 'open' && csv ? { baselineSize: total } : {}),
      ...(file.legacyFormat
        ? { sourceName: file.sourceName, importRef: file.storageRef, warnings: [] }
        : {}),
    }
  }

  if (op === 'chunk') {
    const expected = String(args.hash ?? '')
    if (!expected) invalid('chunk 缺少 hash')
    const actual = await hashOfFile(file)
    if (actual !== expected)
      stale(`文件已变化（hash ${expected.slice(0, 8)}… → ${actual.slice(0, 8)}…），请重新 open`)
    const offset = numberArg(args.offset ?? 0, 'offset')
    const length = Math.min(numberArg(args.length ?? 1024 * 1024, 'length') || 1, MAX_CHUNK_BYTES)
    if (offset > total) invalid(`offset 越界：${offset} > ${total}`)
    const end = Math.min(offset + length, total)
    const bytes = csv
      ? csv.baseline.subarray(offset, end)
      : plain
        ? plain.subarray(offset, end)
        : await readSlice(file.path, offset, end - offset)
    const next = offset + bytes.byteLength
    return { ref: file.ref, hash: actual, bytes, offset, next, eof: next >= total, size: total }
  }

  // 加密工作簿：解密并缓存到内存（页面 reload 后 open/meta 就能读到）。
  if (op === 'unlock') return { size: await unlockPath(file.path, args['password']) }

  // 脱敏标记：只读、无令牌。放在 meta 之前，因为它不需要整份哈希。
  if (op === 'redactions') return readRedactions(file.path)
  if (op === 'pivotDefinition')
    return readPivotDefinition(file.path, args['path'], args['cachePath'])
  if (op === 'slicers') return readSlicerState(file.path)
  if (op === 'externalLinks') return readExternalLinks(file.path)
  if (op === 'queries') return readQueries(file.path)

  const hash = await hashOfFile(file)
  if (op === 'externalLinkUsage') return readExternalLinkUsage(file, hash)
  if (op === 'findCells') {
    const found = await wasmFindCells(file, hash, {
      sheetId:
        typeof args.sheetId === 'string' && args.sheetId
          ? args.sheetId
          : typeof args.sheet === 'string' && args.sheet
            ? args.sheet
            : undefined,
      query: String(args.query ?? ''),
      matchCase: args.matchCase === true,
      matchEntireCell: args.matchEntireCell === true,
      lookIn: (typeof args.lookIn === 'string' ? args.lookIn : 'both') as never,
      wildcards: args.wildcards === true,
      ...(args.resumeAt && typeof args.resumeAt === 'object'
        ? { resumeAt: args.resumeAt as never }
        : {}),
      limit: Number.isFinite(Number(args.limit)) ? Number(args.limit) : 1_000,
    })
    if (!found)
      throw new CommandError('command.unsupported', '查找需要 wasm 引擎（当前为 TS 底座）；请回退本地扫描')
    return found
  }
  if (op === 'rowOutline') {
    const outline = await wasmRowOutline(file, hash, args)
    if (!outline)
      throw new CommandError('command.unsupported', '行大纲需要 wasm 引擎（当前为 TS 底座）')
    return outline
  }
  if (op === 'meta') return pageMeta(file, hash)
  if (op === 'formulas') return wasmFormulaCells(file, hash, args)
  if (op === 'recalc') return pageRecalc(file, hash, args)
  if (op === 'filterRows') {
    if (csv) throw new CommandError('command.unsupported', 'CSV 会话不支持 wasm 大筛选')
    return wasmFilterRows(file, hash, args)
  }

  if (op === 'draftStatus' || op === 'draftLoad') {
    const draftPath = recoveryPath(file.ref)
    const info = await stat(draftPath).catch(() => null)
    if (!info?.isFile()) return { exists: false }
    return {
      exists: true,
      at: info.mtimeMs,
      size: info.size,
      ...(op === 'draftLoad' ? { bytes: new Uint8Array(await readFile(draftPath)) } : {}),
    }
  }

  const baseHash = typeof args.baseHash === 'string' ? args.baseHash : ''
  if (baseHash && baseHash !== hash)
    stale(`文件已变化（hash ${baseHash.slice(0, 8)}… → ${hash.slice(0, 8)}…），请重新 meta`)
  return wasmRange(file, hash, args as never)
}

// ─── CSV 导出（写盘，但**不**写工作簿） ───────────────────────────────

/**
 * Data › 导出 CSV：把页面序列化好的文本写成文件。
 *
 * 与 save / saveAs 的区别，每一条都影响正确性：
 *   - 目标是用户刚选的文件（`save:` token），不是工作簿 ref：不跑 CAS、不进
 *     `withLock(file.ref)`、也不 `rememberHash`（那份缓存按 xlsx 的 mtime 失效，
 *     给 .csv 记哈希只会污染它）。
 *   - 产物是文本，不是 ZIP：不能 `assertXlsxPackage`。
 *   - 目标是任意文本扩展名：不能 `assertExt`（它只放行 xlsx / xlsm / xltx）。
 *     但**反向**要挡住它们：把 CSV 文本写进 `.xlsx` 名字等于造一个坏文件，
 *     用户下次打开只会看到“文件已损坏”。
 *   - 令牌照验：导出也是写盘，和 save 同一条租约（没有页面就没有导出）。
 */
async function exportCsvOp(
  file: XlsxFile,
  input: AnyRecord,
  args: AnyRecord,
  ctx: PluginContext | undefined,
): Promise<unknown> {
  const token = String(input.token ?? args.token ?? '')
  verifyLease(file.ref, token)
  if (!ctx?.fs) throw new CommandError('command.unsupported', '宿主未提供写入通道')

  const saveToken = String(args.saveToken ?? '')
  if (!saveToken.startsWith('save:'))
    invalid('缺少 save: token（导出 CSV 先用 shell/native.saveFile 取 token）')
  const content = args.content
  if (typeof content !== 'string') invalid('exportCsv 需要 content（CSV 文本）')
  if (content.length > MAX_CSV_EXPORT_CHARS)
    invalid(`CSV 文本 ${content.length} 字符超过 ${MAX_CSV_EXPORT_CHARS} 上限`)

  const target = getScope().files.resolveSave(saveToken)
  const ext = extname(target).toLowerCase()
  if (XLSX_EXTS.has(ext))
    invalid(`导出 CSV 不能写到 ${ext} 文件：请选 .csv / .txt（${basename(target)}）`)

  const ref = pathToFileURL(target).href
  const bytes = encodeCsvBytes(content)
  if (bytes.byteLength > MAX_FILE_BYTES)
    invalid(`CSV 产物 ${bytes.byteLength} 字节超过 ${MAX_FILE_BYTES} 上限`)
  await ctx.fs.write(ref, bytes)
  const info = await stat(target)
  ctx.changed?.(ref, 'content')
  return {
    ref,
    name: basename(target),
    size: bytes.byteLength,
    chars: content.length,
    at: info.mtimeMs,
  }
}

// 原地排序的撤销记录：排序前复制一份源 CSV 到插件临时区，撤销时原子恢复。
// 最多保留 3 层（同一 ref），撤销一次即可回到排序前（WPS 式「可撤销」）。
interface SortUndoRecord {
  readonly token: string
  readonly ref: string
  readonly backupPath: string
  readonly previousHash: string
  readonly currentHash: string
  readonly createdAt: number
}

const sortUndoStacks = new Map<string, SortUndoRecord[]>()
const MAX_SORT_UNDO = 3

// ─── 大表排序并另存副本（CSV/TSV，流式外部归并） ──────────────────────

/**
 * 大 CSV/TSV 排序并另存新文件：不经过 Univer、不物化 XLSX 基线，引擎按块
 * 外部归并排序后原子写到 `save:` token 目标。原文件不变，当前会话/撤销不受影响。
 */
async function sortSaveOp(
  file: XlsxFile,
  input: AnyRecord,
  args: AnyRecord,
  ctx?: PluginContext,
): Promise<unknown> {
  const token = String(input.token ?? args.token ?? '')
  const lease = verifyLease(file.ref, token)
  if (!isCsvPath(file.path))
    throw new CommandError(
      'command.unsupported',
      '大表排序当前仅支持 CSV/TSV；xlsx 大表排序将在后续版本提供。',
    )
  const inPlace = args.inPlace === true
  let target: string
  if (inPlace) {
    // 页面确认「放弃未保存修改并排序」时显式带 discardEdits：大 CSV 流式
    // 会话无法落盘写回，继续原地排序会从磁盘重载、丢弃未保存修改。
    if (lease.dirty && args.discardEdits !== true)
      invalid('当前工作簿有未保存修改，请先保存后再排序')
    target = file.path
  } else {
    const saveToken = String(args.saveToken ?? '')
    if (!saveToken.startsWith('save:'))
      invalid('缺少 save: token（排序另存先用 shell/native.saveFile 取 token）')
    target = getScope().files.resolveSave(saveToken)
    const ext = extname(target).toLowerCase()
    if (ext !== '.csv' && ext !== '.tsv')
      invalid(`排序另存副本目标必须是 .csv / .tsv：${basename(target)}`)
    if (resolvePath(target) === resolvePath(file.path))
      invalid('排序另存副本不能覆盖源文件；请选择新的文件名')
  }

  const lim = limits()
  if (file.size > lim.maxCsvSourceBytes)
    throw new CommandError(
      'command.too-large',
      `CSV 源文件 ${(file.size / 1048576).toFixed(1)} MB 超过排序上限 ` +
        `${(lim.maxCsvSourceBytes / 1048576).toFixed(0)} MB。`,
    )

  const rawKeys = Array.isArray(args.keys)
    ? (args.keys as unknown[])
    : [
        {
          column: args.column,
          order: args.order,
          numeric: args.numeric,
        },
      ]
  if (rawKeys.length === 0 || rawKeys.length > 3) invalid('keys 必须为 1..3 个排序键')
  const keys = rawKeys.map((raw, index) => {
    if (!raw || typeof raw !== 'object') invalid(`keys[${index}] 必须是对象`)
    const entry = raw as Record<string, unknown>
    const column = Number(entry['column'])
    if (!Number.isInteger(column) || column < 0 || column >= 16_384)
      invalid(`keys[${index}].column 非法：${String(entry['column'])}`)
    const orderRaw = String(entry['order'] ?? 'asc').toLowerCase()
    const order: 'asc' | 'desc' =
      orderRaw === 'asc' || orderRaw === 'a'
        ? 'asc'
        : orderRaw === 'desc' || orderRaw === 'd'
          ? 'desc'
          : (invalid(`keys[${index}].order 非法：${orderRaw}（可用 asc / desc）`) as never)
    const numericRaw = entry['numeric']
    const numeric: boolean | 'auto' =
      numericRaw === true ? true : numericRaw === false ? false : 'auto'
    return { column, order, numeric }
  })
  const hasHeader = args.hasHeader !== false
  const delimiterArg =
    typeof args.delimiter === 'string' && args.delimiter ? args.delimiter : undefined
  const chunkRowsRaw = Number(args.chunkRows)
  const chunkRows =
    Number.isFinite(chunkRowsRaw) && chunkRowsRaw >= 100
      ? Math.min(1_000_000, Math.floor(chunkRowsRaw))
      : undefined

  const runSort = async (): Promise<unknown> => {
    const beforeHash = await hashOfFile(file)
    // 临时副本与源文件同目录：写完后原子替换（WPS 式「排序当前文件」），
    // 不留副本文件；排序期间源被外部改动则取消，不覆盖别人写入。
    const tmpTarget = `${target}.${randomUUID()}.sorttmp`
    let backupPath = ''
    let result: Awaited<ReturnType<typeof sortCsvToFile>>
    let lastSortProgressAt = 0
    const onSortProgress = (progress: {
      phase: 'read' | 'merge'
      rows: number
      runs: number
      totalRows?: number
    }): void => {
      const now = Date.now()
      if (now - lastSortProgressAt < 120) return
      lastSortProgressAt = now
      const fraction =
        progress.phase === 'merge' && progress.totalRows
          ? 0.1 + 0.9 * Math.min(1, progress.rows / progress.totalRows)
          : 0.05
      emitOpenProgress(file.ref, 'sort', Math.max(0, Math.min(1, fraction)))
    }
    try {
      result = await sortCsvToFile({
        inputPath: file.path,
        outputPath: tmpTarget,
        keys,
        hasHeader,
        ...(inPlace ? { onProgress: onSortProgress } : {}),
        ...(delimiterArg === undefined ? {} : { delimiter: delimiterArg }),
        ...(chunkRows === undefined ? {} : { chunkRows }),
        workDir: getScope().tempDir,
      })
      if (inPlace) emitOpenProgress(file.ref, 'sort', 1)
      const afterHash = await hashOfFile(file)
      if (afterHash !== beforeHash)
        throw new CommandError(
          'command.stale',
          inPlace ? '源 CSV 在排序期间被修改，已取消排序' : '源 CSV 在排序期间被修改，已取消排序另存',
        )
      if (inPlace) {
        // 排序前留一份原文件备份（撤销用）；同临时区，不污染工作区。
        const undoDir = join(getScope().tempDir, 'sort-undo')
        await mkdir(undoDir, { recursive: true })
        backupPath = join(undoDir, `${randomUUID()}.csv`)
        await copyFile(file.path, backupPath)
      }
      await rename(tmpTarget, target)
    } catch (error) {
      await rm(tmpTarget, { force: true }).catch(() => undefined)
      if (backupPath) await rm(backupPath, { force: true }).catch(() => undefined)
      if (error instanceof CommandError) throw error
      invalid(
        `${inPlace ? '排序' : '排序另存'}失败：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const info = await stat(target)
    const hash = await sha256File(target)
    const targetRef = pathToFileURL(target).href
    let undoToken: string | undefined
    if (inPlace) {
      // 新哈希同步进租约 + 哈希缓存；旧视图清掉，下一次 meta 会按新哈希重开。
      reportLease(file.ref, { token, hash, dirty: false })
      rememberHash(file.path, info.size, info.mtimeMs, hash)
      resetViews()
      undoToken = randomUUID()
      const stack = sortUndoStacks.get(file.ref) ?? []
      stack.push({
        token: undoToken,
        ref: file.ref,
        backupPath,
        previousHash: beforeHash,
        currentHash: hash,
        createdAt: Date.now(),
      })
      while (stack.length > MAX_SORT_UNDO) {
        const evicted = stack.shift()
        if (evicted) await rm(evicted.backupPath, { force: true }).catch(() => undefined)
      }
      sortUndoStacks.set(file.ref, stack)
    }
    ctx?.changed?.(targetRef, 'content')
    return {
      ref: targetRef,
      name: basename(target),
      size: info.size,
      hash,
      inPlace,
      ...(undoToken ? { undoToken } : {}),
      rows: result.rows,
      runs: result.runs,
      elapsedMs: result.elapsedMs,
      keys: result.keys,
      delimiter: result.delimiter,
      encoding: result.encoding,
      at: Date.now(),
    }
  }
  return inPlace ? withLock(file.ref, runSort) : runSort()
}

/** 撤销最近一次原地排序：把备份原子恢复回源文件，租约/哈希缓存同步。 */
async function sortUndoOp(
  file: XlsxFile,
  input: AnyRecord,
  args: AnyRecord,
  ctx?: PluginContext,
): Promise<unknown> {
  const token = String(input.token ?? args.token ?? '')
  const lease = verifyLease(file.ref, token)
  if (!isCsvPath(file.path))
    throw new CommandError('command.unsupported', '撤销排序仅支持 CSV/TSV')
  const undoToken = String(args.undoToken ?? '')
  if (!undoToken) invalid('缺少 undoToken')
  const stack = sortUndoStacks.get(file.ref) ?? []
  const record = stack.find((entry) => entry.token === undoToken)
  if (!record) invalid('没有可撤销的排序（可能已撤销或备份已过期）')
  if (lease.dirty) invalid('当前工作簿有未保存修改，请先保存后再撤销排序')
  return withLock(file.ref, async () => {
    const currentHash = await hashOfFile(file)
    if (currentHash !== record.currentHash)
      throw new CommandError('command.stale', '文件在排序后已被修改，无法撤销排序')
    const tmpTarget = `${file.path}.${randomUUID()}.undotmp`
    try {
      await copyFile(record.backupPath, tmpTarget)
      const restoredHash = await sha256File(tmpTarget)
      if (restoredHash !== record.previousHash)
        throw new CommandError('command.invalid', '排序备份已损坏，无法撤销')
      await rename(tmpTarget, file.path)
    } catch (error) {
      await rm(tmpTarget, { force: true }).catch(() => undefined)
      if (error instanceof CommandError) throw error
      invalid(`撤销排序失败：${error instanceof Error ? error.message : String(error)}`)
    }
    const info = await stat(file.path)
    const hash = await sha256File(file.path)
    reportLease(file.ref, { token, hash, dirty: false })
    rememberHash(file.path, info.size, info.mtimeMs, hash)
    resetViews()
    const remaining = stack.filter((entry) => entry.token !== undoToken)
    if (remaining.length > 0) sortUndoStacks.set(file.ref, remaining)
    else sortUndoStacks.delete(file.ref)
    await rm(record.backupPath, { force: true }).catch(() => undefined)
    ctx?.changed?.(file.ref, 'content')
    return {
      ref: file.ref,
      name: basename(file.path),
      size: info.size,
      hash,
      undone: true,
      at: Date.now(),
    }
  })
}

// ─── 写 ───────────────────────────────────────────────────────────────

/** 分块保存的在途缓冲：一次保存一个 transferId，完成后立刻释放。 */
const transfers = new Map<string, { size: number; chunks: Map<number, Uint8Array> }>()

async function saveOp(
  op: string,
  file: XlsxFile,
  input: AnyRecord,
  args: AnyRecord,
  ctx: PluginContext | undefined,
): Promise<unknown> {
  const token = String(input.token ?? args.token ?? '')
  verifyLease(file.ref, token)
  if (!ctx?.fs) throw new CommandError('command.unsupported', '宿主未提供写入通道')
  // 加密工作簿暂不支持写回（写明文会把加密文件静默降级）。
  await assertWritable(file.path)

  if (op === 'saveBegin') {
    const transferId = randomUUID()
    transfers.set(transferId, { size: numberArg(args.size ?? 0, 'size'), chunks: new Map() })
    return { transferId }
  }

  if (op === 'saveChunk') {
    const transferId = String(args.transferId ?? '')
    const transfer = transfers.get(transferId)
    if (!transfer) invalid(`保存批次不存在：${transferId}`)
    const seq = numberArg(args.seq ?? 0, 'seq')
    const bytes = asBytes(args.bytes)
    if (!bytes) invalid('saveChunk 缺少 bytes')
    transfer.chunks.set(seq, bytes)
    return { transferId, received: transfer.chunks.size }
  }

  if (op === 'saveCommit') {
    const transferId = String(args.transferId ?? '')
    const transfer = transfers.get(transferId)
    if (!transfer) invalid(`保存批次不存在：${transferId}`)
    transfers.delete(transferId)
    const seqs = [...transfer.chunks.keys()].sort((a, b) => a - b)
    if (seqs.length !== transfer.chunks.size) invalid('保存批次序号不连续')
    const total = [...transfer.chunks.values()].reduce((sum, chunk) => sum + chunk.byteLength, 0)
    if (transfer.size > 0 && total !== transfer.size)
      invalid(`保存数据不完整：收到 ${total} 字节，期望 ${transfer.size}`)
    const bytes = new Uint8Array(total)
    let at = 0
    for (const seq of seqs) {
      const chunk = transfer.chunks.get(seq)!
      bytes.set(chunk, at)
      at += chunk.byteLength
    }
    if (isCsvPath(file.path)) return writeCsvBytes(file, bytes, args, ctx, 1)
    return writeBytes(file, bytes, args, ctx, 1)
  }

  if (op === 'saveAs') {
    const saveToken = String(args.saveToken ?? '')
    if (!saveToken.startsWith('save:')) invalid('缺少 save: token（另存为先用 shell/native.saveFile 取 token）')
    const target = getScope().files.resolveSave(saveToken)
    const ref = pathToFileURL(target).href

    // 目标 .csv：写的是文本，不走 ZIP 包校验（§4.4）。源可以是 xlsx（导出副本，
    // 会话不切），也可以是 csv（切到新 ref）。
    if (isCsvPath(target)) {
      const source = (await sourceOf(file))?.dialect ?? DEFAULT_CSV_DIALECT
      // 目标是 .tsv 时方言由扩展名决定：源是 xlsx 时默认方言是逗号，写进去会错列。
      const dialect = isTsvPath(target) ? { ...source, delimiter: '\t' as const } : source
      const text = await csvTextOfSave(file, args, dialect)
      const csvBytes = encodeCsvBytes(text, { bom: dialect.bom, encoding: dialect.encoding })
      if (csvBytes.byteLength > MAX_FILE_BYTES)
        invalid(`CSV 产物 ${csvBytes.byteLength} 字节超过 ${MAX_FILE_BYTES} 上限`)
      await ctx.fs.write(ref, csvBytes)
      const csvInfo = await stat(target)
      const csvHash = sha256Hex(csvBytes)
      rememberHash(target, csvInfo.size, csvInfo.mtimeMs, csvHash)
      ctx.changed?.(ref, 'content')
      return {
        ref,
        hash: csvHash,
        size: csvBytes.byteLength,
        at: Date.now(),
        applied: 1,
        format: 'csv',
        path: target,
      }
    }

    assertExt(target)
    const provided = asBytes(args.bytes)
    if (!provided) invalid('saveAs 需要 bytes')
    const bytes = provided
    checkBytes(bytes)
    const targetPath = pathOf(ref)
    await ctx.fs.write(ref, bytes)
    const info = await stat(targetPath)
    const hash = sha256Hex(bytes)
    rememberHash(targetPath, info.size, info.mtimeMs, hash)
    ctx.changed?.(ref, 'content')
    return { ref, hash, size: bytes.byteLength, at: Date.now(), applied: 1 }
  }

  // CSV 会话：产物是文本，没有 ZIP 可组包。
  if (isCsvPath(file.path)) return saveCsv(file, args, ctx)

  const provided = asBytes(args.bytes)
  let bytes = provided
  let applied = 1
  let notices: string[] = []
  if (!bytes) {
    const request = (args.request ?? null) as XlsxSaveRequest | null
    if (!request) invalid('save 需要 bytes 或 request')
    // 大表流式保存：目标 sheet XML 解压超阈值且请求是纯单元格编辑时，走
    // Rust `save_archive.stream_patches`（JS 不整表 parse/rebuild，内存不随表大小涨）。
    if (!isCsvPath(file.path) && unlockedBytes(file.path) === undefined) {
      const sourcePath = file.storageRef ? pathOf(file.storageRef) : file.path
      const engine = await loadWasmEngine(getScope().tempDir)
      if (engine) {
        const streamed = await tryStreamPatchSave(file, request, engine, sourcePath)
        if (streamed) {
          try {
            return await writeStreamedSave(
              file,
              streamed,
              engine,
              args,
              ctx,
              Array.isArray(request.edits) ? request.edits.length : 1,
            )
          } finally {
            for (const name of streamed.tempNames) {
              await rm(join(engine.tempDir, name), { force: true }).catch(() => undefined)
            }
          }
        }
      }
    }
    const baseline = await baselineOf(file)

    // 先重算，再把 stale 缓存值和新写的公式值一起交给 gateway（顺序不能反）。
    const recalculated = await formulaValuesForSave(baseline, request)
    notices = recalculated.notices
    const { formulaValues } = recalculated

    const plan = await planSaveRequest(baseline, { ...request, formulaValues })
    const engine = await loadWasmEngine(getScope().tempDir)
    if (engine) {
      try {
        bytes = await saveViaWasm(engine, baseline, plan)
      } catch (error) {
        notices.push(`save-archive-failed:${error instanceof Error ? error.message.slice(0, 120) : String(error)}`)
        bytes = (await bytesOfPlan(baseline, plan)).bytes
      }
    } else {
      bytes = (await bytesOfPlan(baseline, plan)).bytes
    }
    applied = Array.isArray(request.edits) ? request.edits.length : 1
  }
  return writeBytes(file, bytes, args, ctx, applied, notices)
}

function checkBytes(bytes: Uint8Array): void {
  const limit = maxFileBytes()
  if (bytes.byteLength > limit)
    invalid(`保存产物 ${bytes.byteLength} 字节超过 ${limit} 上限`)
  assertXlsxPackage(bytes)
}

/** 流式保存产物落盘：直接从引擎临时输出原子替换目标文件，不把整份字节读进内存。 */
async function writeStreamedSave(
  file: XlsxFile,
  streamed: StreamSaveResult,
  engine: EngineTransport,
  args: AnyRecord,
  ctx: PluginContext,
  applied: number,
): Promise<unknown> {
  void engine
  const baseHash = typeof args.baseHash === 'string' ? args.baseHash : ''
  return withLock(file.ref, async () => {
    const current = await hashOfFile(file)
    if (baseHash && baseHash !== current)
      stale(`文件已变化（hash ${baseHash.slice(0, 8)}… → ${current.slice(0, 8)}…），请重新打开`)
    const target = file.storageRef ?? file.ref
    const targetPath = pathOf(target)
    const outputInfo = await stat(streamed.outputHostPath)
    const outputLimit = maxFileBytes()
    if (outputInfo.size > outputLimit)
      invalid(`保存产物 ${outputInfo.size} 字节超过 ${outputLimit} 上限`)
    let parts: Map<string, unknown>
    try {
      parts = await listZipPartsFromPath(streamed.outputHostPath)
    } catch (error) {
      invalid(`保存产物不是有效的 XLSX 包：${error instanceof Error ? error.message : String(error)}`)
    }
    if (!parts.has('[Content_Types].xml') || !parts.has('xl/workbook.xml'))
      invalid('XLSX 包缺少 [Content_Types].xml 或 xl/workbook.xml')
    const tmp = `${targetPath}.${randomUUID()}.tmp`
    try {
      await copyFile(streamed.outputHostPath, tmp)
      await rename(tmp, targetPath)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined)
      throw error
    }
    const info = await stat(targetPath)
    const hash = await sha256File(targetPath)
    rememberHash(file.path, info.size, info.mtimeMs, hash)
    ctx.changed?.(target, 'content')
    return {
      ref: file.ref,
      ...(target !== file.ref ? { savedRef: target } : {}),
      hash,
      size: info.size,
      at: Date.now(),
      applied,
      ...(streamed.notices.length > 0 ? { notices: streamed.notices } : {}),
    }
  })
}

async function writeBytes(
  file: XlsxFile,
  bytes: Uint8Array,
  args: AnyRecord,
  ctx: PluginContext,
  applied: number,
  notices: string[] = [],
): Promise<unknown> {
  checkBytes(bytes)
  const baseHash = typeof args.baseHash === 'string' ? args.baseHash : ''
  return withLock(file.ref, async () => {
    const current = await hashOfFile(file)
    if (baseHash && baseHash !== current)
      stale(`文件已变化（hash ${baseHash.slice(0, 8)}… → ${current.slice(0, 8)}…），请重新打开`)

    const target = file.storageRef ?? file.ref
    await ctx.fs.write(target, bytes)
    const info = await stat(file.path)
    const hash = sha256Hex(bytes)
    rememberHash(file.path, info.size, info.mtimeMs, hash)
    ctx.changed?.(target, 'content')
    return {
      ref: file.ref,
      ...(target !== file.ref ? { savedRef: target } : {}),
      hash,
      size: bytes.byteLength,
      at: Date.now(),
      applied,
      ...(notices.length > 0 ? { notices } : {}),
    }
  })
}

/**
 * CSV 会话的保存：产物是文本（UTF-8 按方言 BOM），所以不跑 `planCellEditsToXlsx`
 * 与 `assertXlsxPackage`，CAS 仍对**磁盘 CSV 哈希**（外部改动会 stale）。
 *
 * 页面在时有两条载荷：
 *   1. `csvText`：renderer 已经把显示值序列化好了（含方言）；
 *   2. `bytes` / `request`：无页面 / 兼容路径，引擎自己转换后再序列化。
 */
async function saveCsv(
  file: XlsxFile,
  args: AnyRecord,
  ctx: PluginContext,
): Promise<unknown> {
  // 大 CSV（流式 wasm 会话）没有整份页面模型：直接用 request 写回 CSV 需要
  // 整份基线 + JS 组包（会卡死/OOM）。页面完整加载后走 csvText 路径，仍可保存。
  if (typeof args.csvText !== 'string' && !asBytes(args.bytes)) {
    const budget = await tsParseBudget(file)
    if (budget.exceeded)
      throw new CommandError(
        'command.too-large',
        `大 CSV（${budget.detail}）流式会话：写回需要完整加载为表格，或另存为 .xlsx；` +
          '当前规模不支持直接由引擎整包重写 CSV。',
      )
  }
  const source = await sourceOf(file)
  const dialect = source?.dialect ?? DEFAULT_CSV_DIALECT
  const text = await csvTextOfSave(file, args, dialect)
  const bytes = encodeCsvBytes(text, { bom: dialect.bom, encoding: dialect.encoding })
  const applied = Array.isArray((args.request as XlsxSaveRequest | null)?.edits)
    ? ((args.request as XlsxSaveRequest).edits?.length ?? 1)
    : 1
  return writeCsvBytes(file, bytes, args, ctx, applied)
}

async function csvTextOfSave(
  file: XlsxFile,
  args: AnyRecord,
  dialect: CsvDialect,
): Promise<string> {
  if (typeof args.csvText === 'string') {
    if (args.csvText.length > MAX_CSV_EXPORT_CHARS)
      invalid(`CSV 文本 ${args.csvText.length} 字符超过 ${MAX_CSV_EXPORT_CHARS} 上限`)
    return args.csvText
  }
  const provided = asBytes(args.bytes)
  if (provided) return await csvTextFromView(provided, dialect)
  const request = (args.request ?? null) as XlsxSaveRequest | null
  if (!request) invalid('CSV 保存需要 csvText / bytes / request 之一')
  // 无页面：先在物化基线上组包（值 / 行列增删已由 apply 白名单卡过），再从结果取单表值。
  const source = await sourceOf(file)
  const baseline = source ? source.baseline : await baselineOf(file)
  const plan = await planSaveRequest(baseline, request)
  const engine = await loadWasmEngine(getScope().tempDir)
  let xlsx: Uint8Array
  if (engine) {
    try {
      xlsx = await saveViaWasm(engine, baseline, plan)
    } catch {
      xlsx = (await bytesOfPlan(baseline, plan)).bytes
    }
  } else {
    xlsx = (await bytesOfPlan(baseline, plan)).bytes
  }
  return await csvTextFromView(xlsx, dialect)
}

async function writeCsvBytes(
  file: XlsxFile,
  bytes: Uint8Array,
  args: AnyRecord,
  ctx: PluginContext,
  applied: number,
): Promise<unknown> {
  if (bytes.byteLength > MAX_FILE_BYTES)
    invalid(`CSV 产物 ${bytes.byteLength} 字节超过 ${MAX_FILE_BYTES} 上限`)
  const baseHash = typeof args.baseHash === 'string' ? args.baseHash : ''
  return withLock(file.ref, async () => {
    const current = await hashOfFile(file)
    if (baseHash && baseHash !== current)
      stale(`文件已变化（hash ${baseHash.slice(0, 8)}… → ${current.slice(0, 8)}…），请重新打开`)
    await ctx.fs.write(file.ref, bytes)
    const info = await stat(file.path)
    const hash = sha256Hex(bytes)
    rememberHash(file.path, info.size, info.mtimeMs, hash)
    ctx.changed?.(file.ref, 'content')
    return { ref: file.ref, hash, size: bytes.byteLength, at: Date.now(), applied, format: 'csv' }
  })
}

/** 恢复副本路径：插件数据目录，按 ref 哈希分文件（一个文件一份草稿）。 */
function recoveryPath(ref: string): string {
  const key = sha256Hex(new TextEncoder().encode(ref))
  return join(getScope().dataDir, 'recovery', `${key}.xlsx`)
}

async function formulaValuesForSave(baseline: Uint8Array, request: XlsxSaveRequest) {
  const existing = request.formulaValues ?? []
  try {
    const result = await recalcFormulaValues(baseline, request)
    return { formulaValues: result.formulaValues ?? existing, notices: result.notices }
  } catch (error) {
    const reason = error instanceof Error ? error.message.slice(0, 160) : String(error)
    return { formulaValues: existing, notices: [`recalc-failed:${reason}`] }
  }
}

/** 请求只属于目标工作簿的目标页面：其它标签即使有有效令牌也不能领取/结算。 */
function assertRequestTarget(
  request: { ref: string; pageId: string },
  lease: { ref: string; pageId: string },
): void {
  if (request.ref !== lease.ref || request.pageId !== lease.pageId)
    throw new CommandError(
      'denied',
      `该请求属于其它页面（目标 ${request.ref} / pageId=${request.pageId.slice(0, 8)}…，` +
        `当前 ${lease.ref} / pageId=${lease.pageId.slice(0, 8)}…）`,
    )
}

async function settleOp(op: string, file: XlsxFile, input: AnyRecord, args: AnyRecord): Promise<unknown> {
  const token = String(input.token ?? args.token ?? '')
  if (op === 'detach') {
    detachLease(file.ref, token)
    // 页面关闭：释放解密缓存（明文字节没有理由常驻内存）。
    forgetUnlocked(file.path)
    return { ok: true }
  }

  if (op === 'pending') {
    const lease = verifyLease(file.ref, token)
    const id = String(args.id ?? '')
    const request = pendingOf(id)
    if (!request) throw new CommandError('command.not-found', `pending 不存在：${id}`)
    assertRequestTarget(request, lease)
    return request
  }

  if (op === 'ack') {
    const lease = verifyLease(file.ref, token)
    const id = String(args.id ?? '')
    const pendingRequest = pendingOf(id)
    if (pendingRequest) assertRequestTarget(pendingRequest, lease)
    const ok = args.ok === true
    let payload: Record<string, unknown> = {}
    const raw = args.payload
    if (typeof raw === 'string' && raw) {
      try {
        payload = JSON.parse(raw) as Record<string, unknown>
      } catch {
        invalid('ack.payload 不是合法 JSON')
      }
    } else if (raw && typeof raw === 'object') {
      payload = raw as Record<string, unknown>
    }
    if (!settlePending(id, ok, payload as never))
      throw new CommandError('command.not-found', `pending 不存在：${id}`)
    return { ok: true }
  }

  if (op === 'draft' || op === 'draftClear') {
    return withLock(file.ref, async () => {
      verifyLease(file.ref, token)
      const draftPath = recoveryPath(file.ref)
      if (op === 'draftClear') {
        await rm(draftPath, { force: true })
        return { ok: true }
      }
      if (typeof args.baseHash === 'string' && await hashOfFile(await assertXlsxFile(file.ref)) !== args.baseHash) {
        stale('磁盘文件已改变，保留已有恢复副本')
      }
      const provided = asBytes(args.bytes)
      const bytes = provided ?? (await (async () => {
        const request = (args.request ?? null) as XlsxSaveRequest | null
        if (!request) invalid('draft 需要 bytes 或 request')
        const baseline = await baselineOf(file)
        const { formulaValues } = await formulaValuesForSave(baseline, request)
        return (await bytesOfSaveRequest(baseline, { ...request, formulaValues })).bytes
      })())
      checkBytes(bytes)
      await mkdir(dirname(draftPath), { recursive: true })
      const pending = `${draftPath}.${randomUUID()}.tmp`
      try {
        await writeFile(pending, bytes, { flag: 'wx' })
        verifyLease(file.ref, token)
        await rename(pending, draftPath)
      } finally {
        await rm(pending, { force: true }).catch(() => undefined)
      }
      const info = await stat(draftPath)
      return { ok: true, at: info.mtimeMs, size: info.size }
    })
  }
  const lease = reportLease(file.ref, {
    token,
    ...(typeof args.hash === 'string' ? { hash: args.hash } : {}),
    ...(typeof args.docRev === 'number' ? { docRev: args.docRev } : {}),
    ...(typeof args.structureEpoch === 'number' ? { structureEpoch: args.structureEpoch } : {}),
    ...(typeof args.dirty === 'boolean' ? { dirty: args.dirty } : {}),
    ...(typeof args.selection === 'string' ? { selection: args.selection } : {}),
  })
  return {
    ok: true,
    hash: lease.hash,
    docRev: lease.docRev,
    structureEpoch: lease.structureEpoch,
    dirty: lease.dirty,
  }
}

export { MAX_CHUNK_BYTES }
