// ─── 加密工作簿（CFB / MS-OFFCRYPTO）：解密打开（只读） ────────────────
//
// 加密的 xlsx 不是 zip，而是 CFB(OLE2)：`EncryptionInfo` + `EncryptedPackage`。
// 这里只做“识别 + 用密码解密到内存”，解密后的字节在**进程内存**里（不落临时
// 文件，避免明文残留）。保存加密工作簿尚未实现，所以所有写路径都显式拒绝
// （见 `assertWritable`）—— 宁可只读，也不能把明文写回原文件。
//
// 解密用 `officecrypto-tool`（Agile / Standard AES），与上游 docx 加密同一套。

import { open, readFile, stat } from 'node:fs/promises'

import officeCrypto from 'officecrypto-tool'

import { CommandError, invalid } from './errors'
import { limits } from './limits'

/** 解密后的整包字节，key 为磁盘绝对路径；LRU 最多 2 份（每份可达数十 MB）。 */
const MAX_UNLOCKED = 2
const unlocked = new Map<string, Uint8Array>()

/** CFB 魔数 `D0 CF 11 E0 A1 B1 1A E1`。 */
export function isEncryptedBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 8 &&
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 &&
    bytes[5] === 0xb1 &&
    bytes[6] === 0x1a &&
    bytes[7] === 0xe1
  )
}

/** 需要密码：页面据此弹输入框，而不是报“不是有效的 xlsx”。 */
export function passwordRequired(): never {
  throw new CommandError('command.password-required', '工作簿已加密：需要密码才能打开')
}

export function unlockedBytes(path: string): Uint8Array | undefined {
  const hit = unlocked.get(path)
  if (hit) {
    // 命中即刷新为最近使用
    unlocked.delete(path)
    unlocked.set(path, hit)
  }
  return hit
}

export function forgetUnlocked(path: string): void {
  unlocked.delete(path)
}

/** 磁盘上的这份文件是不是加密包（只读 8 字节，不解密）。 */
export async function workbookIsEncrypted(path: string): Promise<boolean> {
  // 只看魔数：加密包可能有几十 MB，别为了 8 个字节整份读进来。
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(path, 'r')
    const head = new Uint8Array(8)
    const { bytesRead } = await handle.read(head, 0, 8, 0)
    return isEncryptedBytes(head.subarray(0, bytesRead))
  } catch (error) {
    return invalid(`读取工作簿失败：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/**
 * 工作簿字节：已解密则给内存里的 zip，否则给磁盘字节；磁盘是加密包而还没
 * 解密时抛 `command.password-required`（绝不把 CFB 当成 xlsx 去解析）。
 */
export async function bytesOfPath(path: string): Promise<Uint8Array> {
  const hit = unlocked.get(path)
  if (hit) return hit
  const bytes = new Uint8Array(await readFile(path))
  if (isEncryptedBytes(bytes)) passwordRequired()
  return bytes
}

/** 用密码解密并缓存到内存；密码错误 / 不是加密包都明确报错。 */
export async function unlockPath(path: string, password: unknown): Promise<number> {
  // 加密包需要整份读入 + 整份解密：超过上限明确拒，不要半路 OOM。
  const info = await stat(path).catch(() => null)
  const maxBytes = limits().maxUnlockBytes
  if (info && info.size > maxBytes)
    throw new CommandError(
      'command.too-large',
      `加密工作簿 ${(info.size / 1048576).toFixed(1)} MB 超过解锁上限 ` +
        `${(maxBytes / 1048576).toFixed(0)} MB（解密需要整份进内存）。`,
    )
  const bytes = new Uint8Array(await readFile(path))
  if (!isEncryptedBytes(bytes)) return bytes.byteLength
  if (typeof password !== 'string' || password.length === 0) invalid('请输入密码')
  let plain: Buffer
  try {
    plain = await officeCrypto.decrypt(Buffer.from(bytes), { password })
  } catch {
    invalid('密码不正确，无法解密工作簿')
  }
  const out = new Uint8Array(plain)
  // 解密结果必须是 zip：防住“密码碰巧解出垃圾”这种情况。
  if (out[0] !== 0x50 || out[1] !== 0x4b)
    invalid('解密结果不是有效的 xlsx 包（密码可能不正确）')
  unlocked.delete(path)
  unlocked.set(path, out)
  while (unlocked.size > MAX_UNLOCKED) {
    const oldest = unlocked.keys().next().value
    if (oldest === undefined) break
    unlocked.delete(oldest)
  }
  return out.byteLength
}

/**
 * 写路径守卫：加密工作簿目前只读。
 * 明文写回会把用户的加密文件变成不加密的文件 —— 这类“静默降级”不能接受。
 */
export async function assertWritable(path: string): Promise<void> {
  if (await workbookIsEncrypted(path))
    invalid('加密工作簿目前为只读：保存/另存尚未实现（编辑内容不会写回原文件）')
}
