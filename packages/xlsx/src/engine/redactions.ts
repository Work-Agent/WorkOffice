// ─── 脱敏部件的读取（页面打开时一次） ──────────────────────────────────
//
// 标记只存在 `xl/gxRedactions.json` 里，是"读者选择不让人看"的唯一记录。
// 因此这里的失败语义只有一个方向：**读不出来就报 unreadable**，绝不降级成
// "没有任何标记"（那正好会把用户藏起来的值交出去）。保存侧对应地发 null，
// 让 gateway 保持文件里原有的部件不动。

import { readFile } from 'node:fs/promises'
import { bytesOfPath } from './crypto'
import { inflateSync } from 'fflate'

import {
  parseRedactionPart,
  REDACTION_PART_PATH,
  type SheetRedactionState,
} from '@genoffice/xlsx-gateway/gateway/xlsx-redaction'

import { rawZipEntries } from '../shared/zip-raw'
import { isCsvPath } from './ref'

export type RedactionsReadResult =
  | { readonly status: 'absent' }
  | { readonly status: 'unreadable'; readonly error: string }
  | { readonly status: 'ok'; readonly states: SheetRedactionState[]; readonly source: 'part' }

/** 部件在包里的解压文本；不在包里返回 null。 */
function readPartText(bytes: Uint8Array): string | null {
  const entry = rawZipEntries(bytes).get(REDACTION_PART_PATH)
  if (!entry) return null
  // 0 = stored，8 = deflate：这两种是这个部件会出现的全部形态。
  const payload = entry.method === 0 ? entry.raw : inflateSync(entry.raw)
  return new TextDecoder('utf-8').decode(payload)
}

export async function readRedactions(path: string): Promise<RedactionsReadResult> {
  // CSV 会话（物化基线）不可能带脱敏部件：当作 absent，而不是去解基线。
  if (isCsvPath(path)) return { status: 'absent' }
  let bytes: Uint8Array
  try {
    bytes = await bytesOfPath(path)
  } catch (error) {
    return {
      status: 'unreadable',
      error: `读取工作簿失败，脱敏标记无法确认：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  let text: string | null
  try {
    text = readPartText(bytes)
  } catch (error) {
    return {
      status: 'unreadable',
      error: `脱敏部件所在包结构损坏：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (text === null) return { status: 'absent' }
  try {
    return { status: 'ok', states: parseRedactionPart(text), source: 'part' }
  } catch (error) {
    return {
      status: 'unreadable',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
