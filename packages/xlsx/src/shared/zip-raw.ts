// ─── ZIP 原始条目读取（不解压） ────────────────────────────────────────
//
// 用来断言 I1：`save_archive` 之后，**未被改动的条目压缩流逐字节不变**。
// 用解压后的 hash 比对是不够的 —— JSZip 那类实现会重压缩整包，解压内容
// 一样但压缩流全变了，正是我们要禁止的行为。
//
// 只实现读取（central directory → local header → 压缩数据切片），不写包。

export interface RawZipEntry {
  readonly name: string
  /** 压缩后的原始字节（含 deflate 头，不含 local header）。 */
  readonly raw: Uint8Array
  readonly method: number
}

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50

export function rawZipEntries(bytes: Uint8Array): Map<string, RawZipEntry> {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const eocd = findEocd(view)
  const count = view.readUInt16LE(eocd + 10)
  let cursor = view.readUInt32LE(eocd + 16)
  const entries = new Map<string, RawZipEntry>()
  for (let index = 0; index < count; index += 1) {
    if (view.readUInt32LE(cursor) !== CENTRAL_SIGNATURE)
      throw new Error('ZIP central directory 损坏')
    const method = view.readUInt16LE(cursor + 10)
    const compressedSize = view.readUInt32LE(cursor + 20)
    const nameLength = view.readUInt16LE(cursor + 28)
    const extraLength = view.readUInt16LE(cursor + 30)
    const commentLength = view.readUInt16LE(cursor + 32)
    const localOffset = view.readUInt32LE(cursor + 42)
    const name = view.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    if (view.readUInt32LE(localOffset) !== LOCAL_SIGNATURE)
      throw new Error(`ZIP local header 损坏：${name}`)
    const localNameLength = view.readUInt16LE(localOffset + 26)
    const localExtraLength = view.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    entries.set(name, {
      name,
      raw: new Uint8Array(bytes.buffer, bytes.byteOffset + dataStart, compressedSize),
      method,
    })
    cursor += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

function findEocd(view: Buffer): number {
  const earliest = Math.max(0, view.length - 22 - 0xffff)
  for (let offset = view.length - 22; offset >= earliest; offset -= 1) {
    if (view.readUInt32LE(offset) === EOCD_SIGNATURE) return offset
  }
  throw new Error('找不到 ZIP EOCD（不是 zip 包，或是 zip64 且无兼容记录）')
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false
  for (let index = 0; index < left.byteLength; index += 1)
    if (left[index] !== right[index]) return false
  return true
}

/**
 * 断言：`touched` 之外的条目压缩流逐字节不变。
 * 返回被意外改动的条目名（空数组 = 通过），便于调用方决定报错还是告警。
 */
export function driftedEntries(
  before: Uint8Array,
  after: Uint8Array,
  touched: Iterable<string>,
): string[] {
  const keep = new Set(touched)
  const beforeEntries = rawZipEntries(before)
  const afterEntries = rawZipEntries(after)
  const drifted: string[] = []
  for (const [name, entry] of beforeEntries) {
    if (keep.has(name)) continue
    const next = afterEntries.get(name)
    if (!next || !sameBytes(entry.raw, next.raw)) drifted.push(name)
  }
  return drifted
}

// ─── 按文件路径随机读（大文件不整份进内存） ────────────────────────────
//
// 上面的 `rawZipEntries` 需要整份字节（用于小文件的漂移比对）。大文件的只读
// 部件（脱敏、外部链接、查询、透视表、audit）走这里：读尾部找 EOCD → 读中央
// 目录 → 只读目标 entry 的压缩段再解压，主进程内存与文件体积无关。
// zip64 明确抛 `Zip64UnsupportedError`，调用方回退旧的整份读路径并记录。

import { open, type FileHandle } from 'node:fs/promises'
import { inflateSync } from 'fflate'

export interface ZipPartIndex {
  readonly name: string
  readonly method: number
  readonly compressedSize: number
  readonly uncompressedSize: number
  readonly localOffset: number
}

export class Zip64UnsupportedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'Zip64UnsupportedError'
  }
}

export interface ZipPathReader {
  readonly parts: Map<string, ZipPartIndex>
  has(part: string): boolean
  read(part: string): Promise<Uint8Array | null>
  readText(part: string): Promise<string | null>
  close(): Promise<void>
}

async function readAt(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length)
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled)
    if (bytesRead <= 0) break
    filled += bytesRead
  }
  return filled === length ? buffer : buffer.subarray(0, filled)
}

async function listZipPartsWithHandle(handle: FileHandle): Promise<Map<string, ZipPartIndex>> {
  const { size } = await handle.stat()
  if (size < 22) throw new Error('不是有效的 ZIP 包（过短）')
  const tailLength = Math.min(size, 22 + 0xffff + 64 * 1024)
  const tail = await readAt(handle, size - tailLength, tailLength)
  let eocd = -1
  for (let offset = tail.length - 22; offset >= 0; offset -= 1) {
    if (tail.readUInt32LE(offset) === EOCD_SIGNATURE) {
      eocd = offset
      break
    }
  }
  if (eocd < 0) throw new Error('找不到 ZIP EOCD（不是 zip 包，或是 zip64 且无兼容记录）')
  let count = tail.readUInt16LE(eocd + 10)
  let cdSize = tail.readUInt32LE(eocd + 12)
  let cdOffset = tail.readUInt32LE(eocd + 16)
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    // ZIP64 EOCD（Rust `large_file(true)` 等写法会强制带 ZIP64 扩展字段）
    const locatorAt = eocd - 20
    if (locatorAt < 0 || tail.readUInt32LE(locatorAt) !== 0x07064b50)
      throw new Zip64UnsupportedError('zip64 EOCD 缺少 locator')
    const zip64Offset = Number(tail.readBigUInt64LE(locatorAt + 8))
    const record = await readAt(handle, zip64Offset, 56)
    if (record.length < 56 || record.readUInt32LE(0) !== 0x06064b50)
      throw new Zip64UnsupportedError('zip64 EOCD 损坏')
    count = Number(record.readBigUInt64LE(32))
    cdSize = Number(record.readBigUInt64LE(40))
    cdOffset = Number(record.readBigUInt64LE(48))
  }
  const cd = await readAt(handle, cdOffset, cdSize)
  const entries = new Map<string, ZipPartIndex>()
  let cursor = 0
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > cd.length || cd.readUInt32LE(cursor) !== CENTRAL_SIGNATURE)
      throw new Error('ZIP central directory 损坏')
    const method = cd.readUInt16LE(cursor + 10)
    let compressedSize = cd.readUInt32LE(cursor + 20)
    let uncompressedSize = cd.readUInt32LE(cursor + 24)
    const nameLength = cd.readUInt16LE(cursor + 28)
    const extraLength = cd.readUInt16LE(cursor + 30)
    const commentLength = cd.readUInt16LE(cursor + 32)
    const diskStart = cd.readUInt16LE(cursor + 34)
    let localOffset = cd.readUInt32LE(cursor + 42)
    const nameStart = cursor + 46
    const name = cd.subarray(nameStart, nameStart + nameLength).toString('utf8')
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localOffset === 0xffffffff ||
      diskStart === 0xffff
    ) {
      // ZIP64 extra field（id=0x0001）：按需包含 uncompressed/compressed/offset/disk
      let extraAt = nameStart + nameLength
      const extraEnd = extraAt + extraLength
      let field: Buffer | null = null
      while (extraAt + 4 <= extraEnd) {
        const id = cd.readUInt16LE(extraAt)
        const size = cd.readUInt16LE(extraAt + 2)
        extraAt += 4
        if (id === 0x0001) {
          field = cd.subarray(extraAt, Math.min(extraEnd, extraAt + size))
          break
        }
        extraAt += size
      }
      if (!field) throw new Zip64UnsupportedError(`zip64 entry 缺少 extra 字段：${name}`)
      let at = 0
      const next64 = (label: string): number => {
        if (at + 8 > field.length)
          throw new Zip64UnsupportedError(`zip64 extra 过短（${label}）：${name}`)
        const value = Number(field.readBigUInt64LE(at))
        at += 8
        return value
      }
      if (uncompressedSize === 0xffffffff) uncompressedSize = next64('uncompressedSize')
      if (compressedSize === 0xffffffff) compressedSize = next64('compressedSize')
      if (localOffset === 0xffffffff) localOffset = next64('localOffset')
    }
    entries.set(name, { name, method, compressedSize, uncompressedSize, localOffset })
    cursor += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

/** 打开一个按路径随机读的 ZIP 读取器（复用同一个 fd 与中央目录）。 */
export async function openZipReader(path: string): Promise<ZipPathReader> {
  const handle = await open(path, 'r')
  let closed = false
  try {
    const parts = await listZipPartsWithHandle(handle)
    const read = async (part: string): Promise<Uint8Array | null> => {
      const entry = parts.get(part)
      if (!entry) return null
      const header = await readAt(handle, entry.localOffset, 30)
      if (header.length < 30 || header.readUInt32LE(0) !== LOCAL_SIGNATURE)
        throw new Error(`ZIP local header 损坏：${part}`)
      const nameLength = header.readUInt16LE(26)
      const extraLength = header.readUInt16LE(28)
      const dataStart = entry.localOffset + 30 + nameLength + extraLength
      const raw = new Uint8Array(await readAt(handle, dataStart, entry.compressedSize))
      if (entry.method === 0) return raw
      if (entry.method === 8) return new Uint8Array(inflateSync(raw))
      throw new Error(`不支持的压缩方法：${entry.method}（${part}）`)
    }
    return {
      parts,
      has: (part) => parts.has(part),
      read,
      async readText(part) {
        try {
          const bytes = await read(part)
          return bytes === null ? null : new TextDecoder('utf-8').decode(bytes)
        } catch {
          return null
        }
      },
      async close() {
        if (closed) return
        closed = true
        await handle.close().catch(() => undefined)
      },
    }
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }
}

/** 只读中央目录，列出包里所有部件（不读文件内容）。 */
export async function listZipPartsFromPath(path: string): Promise<Map<string, ZipPartIndex>> {
  const reader = await openZipReader(path)
  try {
    return reader.parts
  } finally {
    await reader.close()
  }
}

/** 只读并解压一个部件；部件不存在返回 null。 */
export async function readZipPartFromPath(
  path: string,
  part: string,
): Promise<Uint8Array | null> {
  const reader = await openZipReader(path)
  try {
    return await reader.read(part)
  } finally {
    await reader.close()
  }
}

/** 读部件文本（UTF-8）；不存在或读取失败返回 null。 */
export async function readZipPartTextFromPath(path: string, part: string): Promise<string | null> {
  const reader = await openZipReader(path)
  try {
    return await reader.readText(part)
  } finally {
    await reader.close()
  }
}

// ─── 流式读取与文件到文件漂移比对（大文件保存/扫描用）─────────────────

import { createReadStream } from 'node:fs'
import type { Readable } from 'node:stream'
import { createInflateRaw } from 'node:zlib'

async function dataOffsetOf(handle: FileHandle, entry: ZipPartIndex): Promise<number> {
  const header = Buffer.alloc(30)
  const { bytesRead } = await handle.read(header, 0, 30, entry.localOffset)
  if (bytesRead < 30 || header.readUInt32LE(0) !== LOCAL_SIGNATURE)
    throw new Error(`ZIP local header 损坏：${entry.name}`)
  const nameLength = header.readUInt16LE(26)
  const extraLength = header.readUInt16LE(28)
  return entry.localOffset + 30 + nameLength + extraLength
}

/** 以只读流方式解压一个部件（大文件行扫描/补丁用；内存按块）。 */
export async function openZipPartStream(path: string, part: string): Promise<Readable | null> {
  const handle = await open(path, 'r')
  let entry: ZipPartIndex | undefined
  let dataStart = 0
  try {
    const entries = await listZipPartsWithHandle(handle)
    entry = entries.get(part)
    if (!entry) return null
    dataStart = await dataOffsetOf(handle, entry)
  } finally {
    await handle.close()
  }
  if (entry.compressedSize === 0) {
    const { Readable: ReadableClass } = await import('node:stream')
    return ReadableClass.from([])
  }
  const raw = createReadStream(path, {
    start: dataStart,
    end: dataStart + entry.compressedSize - 1,
    highWaterMark: 1 << 20,
  })
  if (entry.method === 0) return raw
  if (entry.method !== 8) {
    raw.destroy()
    throw new Error(`不支持的压缩方法：${entry.method}（${part}）`)
  }
  const inflate = createInflateRaw()
  raw.on('error', (error) => inflate.destroy(error))
  const out = raw.pipe(inflate)
  out.on('close', () => raw.destroy())
  return out
}

async function sameFileRange(
  left: FileHandle,
  leftOffset: number,
  right: FileHandle,
  rightOffset: number,
  length: number,
): Promise<boolean> {
  const chunk = 1 << 20
  const a = Buffer.alloc(chunk)
  const b = Buffer.alloc(chunk)
  let at = 0
  while (at < length) {
    const size = Math.min(chunk, length - at)
    const [ra, rb] = await Promise.all([
      left.read(a, 0, size, leftOffset + at),
      right.read(b, 0, size, rightOffset + at),
    ])
    if (ra.bytesRead !== rb.bytesRead || ra.bytesRead === 0) return false
    if (Buffer.compare(a.subarray(0, ra.bytesRead), b.subarray(0, rb.bytesRead)) !== 0) return false
    at += ra.bytesRead
  }
  return true
}

/**
 * 文件到文件的漂移比对（不把整份 zip 读进内存）：未涉及条目的压缩流必须逐字节
 * 相同。返回被意外改动的条目名。
 */
export async function driftedEntriesFromPaths(
  beforePath: string,
  afterPath: string,
  touched: Iterable<string>,
): Promise<string[]> {
  const before = await listZipPartsFromPath(beforePath)
  const after = await listZipPartsFromPath(afterPath)
  const keep = new Set(touched)
  const drifted: string[] = []
  const left = await open(beforePath, 'r')
  const right = await open(afterPath, 'r')
  try {
    for (const [name, b] of before) {
      if (keep.has(name)) continue
      const a = after.get(name)
      if (!a || a.method !== b.method || a.compressedSize !== b.compressedSize) {
        drifted.push(name)
        continue
      }
      const bStart = await dataOffsetOf(left, b)
      const aStart = await dataOffsetOf(right, a)
      const same = await sameFileRange(left, bStart, right, aStart, b.compressedSize)
      if (!same) drifted.push(name)
    }
  } finally {
    await left.close().catch(() => undefined)
    await right.close().catch(() => undefined)
  }
  return drifted
}
