// ─── docx_apply：混合命令批（页面路径） ────────────────────────────────
//
// 三组命令按**原顺序**执行：
//   blocks  → PM 直接编辑（校验就在它自己的位置上做，因为块索引会被前序命令移动）
//   editor  → 连续的一段 op 合成一次 executeOps（一个事务、一次撤销）
//   actions → executeTool 的专用动作（HTML 片段 / 图表 / 修订）
//
// 失败语义：整批回滚。执行前抓一份 PM JSON 快照，任何一条被拒就恢复——这样
// 「批内一条被拒 = 整批不落盘」对模型成立（回执带 index 与 code）。

import type { Editor } from '@tiptap/core'
import { BLANK_BULLET_NUM_ID, BLANK_ORDERED_NUM_ID } from '@genoffice/docx-engine'
import type { FileActionContext } from '../editor/file-actions'
import { executeTool } from '../editor/ai/tools'
import { executeOps } from '../editor/ai/ops'
import { TRACK_IGNORE } from '../editor/editor/revisions'
import { findNumId, type NumIds } from '../editor/ai/protocol'
import { groupOf } from '../tools/catalog'
import {
  BlockCommandError,
  MAX_COMMANDS,
  planBlockCommand,
} from './block-commands'

interface Command {
  op?: unknown
  [key: string]: unknown
}

/** 修改 App 状态、需要页面 accessor 的动作：dryRun 时不执行（无法只预览不落地）。 */
const APP_STATE_ACTIONS = new Set([
  'reply_comment',
  'resolve_comment',
  'insert_footnote',
  'insert_endnote',
  'delete_note',
  'edit_note',
  'add_comment',
  'delete_comment',
  'set_header_footer',
  'set_page_setup',
  'insert_section_break',
  'define_style',
  'set_watermark',
])

export interface BatchResult {
  applied: number
  /** PM 文档发生改变 */
  mutated: boolean
  /** App 侧状态（批注 / 脚注 / 页眉页脚 / 页面设置 / 样式 / 水印）发生改变：需要等一次渲染再 save */
  appStateMutated: boolean
  summary: string
}

export function numIdsFor(ctx: FileActionContext): NumIds {
  const blocks = ctx.doc?.parsed.blocks ?? []
  const isBlank = ctx.doc?.isBlank === true
  return {
    bullet: findNumId(blocks, 'bullet') ?? (isBlank ? BLANK_BULLET_NUM_ID : null),
    ordered: findNumId(blocks, 'ordered') ?? (isBlank ? BLANK_ORDERED_NUM_ID : null),
  }
}

export async function applyCommandBatch(
  editor: Editor,
  raw: unknown,
  ctx: FileActionContext,
  options?: { dryRun?: boolean },
): Promise<BatchResult> {
  if (!Array.isArray(raw)) throw new BlockCommandError('command.invalid', 'commands 必须是数组')
  if (raw.length === 0) return { applied: 0, mutated: false, appStateMutated: false, summary: '没有命令' }
  if (raw.length > MAX_COMMANDS)
    throw new BlockCommandError(
      'command.too-large',
      `批上限 ${MAX_COMMANDS} 条（收到 ${raw.length}）`,
    )

  const commands = raw as Command[]
  // 先做纯粹的「名字对不对」检查：拼错 op 不该走到半批。
  const groups = commands.map((command, index) => {
    const op = String(command.op ?? '')
    const group = groupOf(op)
    if (!group)
      throw new BlockCommandError(
        'command.not-found',
        `commands[${index}]：未知 op「${op || '(空)'}」（用 docx_guide 取可用 op）`,
      )
    return group
  })

  const snapshot = editor.getJSON()
  const numIds = numIdsFor(ctx)
  // 页面 accessor 同时供 editor op（applyStyle）和 actions 使用。
  const access = window.__docx?.agentAccess?.()
  let applied = 0
  let mutated = false
  let appStateMutated = false
  let pending: Array<Record<string, unknown>> = []

  const flushOps = (): void => {
    if (pending.length === 0) return
    const batch = pending
    pending = []
    const outcome = executeOps(editor, batch, {
      numIds,
      styles: access?.extras?.styles,
    })
    if (!outcome.ok)
      throw new BlockCommandError(
        'command.invalid',
        `op 被拒绝：${outcome.error ?? '未知原因'}`,
      )
    applied += batch.length
    mutated = true
  }

  try {
    for (const [index, command] of commands.entries()) {
      const group = groups[index]

      if (group === 'editor') {
        const { op: _op, ...fields } = command
        pending.push({ op: String(command.op), ...fields })
        continue
      }

      // 顺序不能乱：先落掉累积的 op，再执行块命令 / 动作。
      flushOps()

      if (group === 'actions') {
        // dryRun 不能只预览 App 状态动作：跳过执行，避免留下半条批注/脚注。
        if (options?.dryRun && APP_STATE_ACTIONS.has(String(command.op))) {
          applied += 1
          continue
        }
        const outcome = await executeTool(
          editor,
          { id: 'docx-apply', name: String(command.op), input: { ...command } } as never,
          numIds,
          undefined,
          undefined,
          null,
          access?.comments,
          access?.hf,
          undefined,
          access?.pageSetup,
          access?.extras,
          access?.notes,
        )
        if (outcome.isError)
          throw new BlockCommandError(
            'command.invalid',
            `commands[${index}]（${String(command.op)}）：${outcome.output}`,
          )
        applied += 1
        mutated ||= outcome.mutated
        // 这些动作会改 App 状态（批注/脚注/页眉页脚/页面设置/样式/水印），
        // 即使 PM doc 没变也要在渲染后 save。
        appStateMutated = true
        continue
      }

      const planned = planBlockCommand(editor, command, index)
      planned.run()
      applied += 1
      mutated = true
    }
    flushOps()
  } catch (error) {
    // 整批回滚（快照是执行前的 PM JSON）。
    try {
      editor.chain().setMeta(TRACK_IGNORE, true).setContent(snapshot).run()
    } catch {
      /* 回滚失败就让错误原样上抛，页面会在下次保存时写入当前模型 */
    }
    throw error
  }

  return { applied, mutated, appStateMutated, summary: `applied=${applied}` }
}
