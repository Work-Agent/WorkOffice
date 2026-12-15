// ─── 页面队列：WorkStudio events + pending + ack ───────────────────────
//
// 旧宿主的 agent-request 页面代理已不存在。这里用插件自己的事件通道
// 复刻同一语义：引擎 emit request → 页面取正文 → 执行 → ack。
// Agent 的写永远经过页面 PM 事务，最后仍由 docx.save 落盘。

import type { Editor } from '@tiptap/core'
import { Selection, TextSelection } from '@tiptap/pm/state'
import { normalizeSearchText } from '../../../../shared/search'
import type { FileActionContext } from '../editor/file-actions'
import { buildDocBytes, save } from '../editor/file-actions'
import { findDocxBlocks, readMany } from '../engine/read'
import { TRACK_IGNORE } from '../editor/editor/revisions'
import { carryDocSeen, markDocSeen } from '../editor/ai/tools'
import { DOC_MIRROR_META } from '../editor/editor/streaming-tail-guard'
import { isPhasedContentPending } from '../editor/phased-content'
import { applyCommandBatch } from './command-batch'
import type { DocxHost } from './host'
import type { PageRequest, Receipt } from './env'

interface QueueOptions {
  ref: string
  pageId: string
  host: DocxHost
  locator?: string
}

interface AckPayload {
  data?: unknown
  receipt?: Receipt
  error?: { code: string; message: string }
}

function bridge() {
  return window.workStudio
}

function editorOf(): Editor | null {
  return (window.__docx?.getEditor() as Editor | null | undefined) ?? null
}

function ctxOf(): FileActionContext | null {
  return (window.__docx?.getCtx() as FileActionContext | null | undefined) ?? null
}

function coded(error: unknown): { code: string; message: string } {
  const message = error instanceof Error ? error.message : String(error)
  const match = /^([a-z][a-z0-9.-]*):\s*(.*)$/i.exec(message)
  return match
    ? { code: match[1]!, message: match[2] || message }
    : { code: 'command.invalid', message }
}

async function ack(pageId: string, id: string, payload: AckPayload): Promise<void> {
  await bridge().command('docx', 'docx', 'ack', {
    id,
    pageId,
    ok: !payload.error,
    payload: JSON.stringify(payload),
  })
}

export function installPageQueue(options: QueueOptions) {
  const { ref, pageId, host } = options
  // 必须先订阅本插件 events，否则 receipt / request 不会投递到页面。
  void bridge().subscribe('docx', 'events').catch(() => undefined)
  let docRev = 0
  let attached: Editor | null = null
  let reportTimer: ReturnType<typeof setTimeout> | null = null
  let closed = false
  let initialLocator = options.locator?.startsWith('docx:block:') ? options.locator : null

  const sendReport = () =>
    bridge()
      .command('docx', 'docx', 'report', {
        ref,
        pageId,
        docRev,
        hash: host.getHash(),
      })
      .catch(() => undefined)

  const report = (): void => {
    if (reportTimer) return
    reportTimer = setTimeout(() => {
      reportTimer = null
      void sendReport()
    }, 200)
  }

  /**
   * 立即把租约同步给引擎（跳过 200ms 防抖）。
   * 页面请求（read / apply）结束后必须落地：否则引擎手上的 docRev / hash 比页面旧，
   * 紧跟着的下一条 docx.apply 会拿到 “页面基线已变（docRev 19 → 17）” 这种倒退读数。
   */
  const flushReport = async (): Promise<void> => {
    if (reportTimer) {
      clearTimeout(reportTimer)
      reportTimer = null
    }
    await sendReport()
  }

  const locate = (editor: Editor, locator: string, query?: string): void => {
    const index = Number(/^docx:block:(\d+)$/.exec(locator)?.[1] ?? -1)
    const doc = editor.state.doc
    const node = doc.maybeChild(index)
    if (!node) throw new Error('command.stale-index: 找不到原段落，请重新查找')
    const needle = normalizeSearchText(query ?? '')
    if (needle && !normalizeSearchText(node.textContent).includes(needle)) {
      throw new Error('command.stale-index: 原段落内容已变化，请重新查找')
    }
    let start = 0
    for (let i = 0; i < index; i++) start += doc.child(i).nodeSize
    const selection = node.isTextblock
      ? TextSelection.create(doc, start + 1, start + node.nodeSize - 1)
      : Selection.near(doc.resolve(start), 1)
    editor.view.dispatch(editor.state.tr.setSelection(selection).scrollIntoView())
    editor.view.focus()
  }

  const attachEditor = (editor: Editor): void => {
    if (attached === editor) return
    attached = editor
    editor.on('transaction', ({ transaction }) => {
      if (!transaction.docChanged) return
      // 镜像属性事务（保存后的 blockId/docxIndex 重锚、aiChanged 旗标清除）不改内容也不动块序：
      // 抬 docRev 只会让 Agent 手上的读数凭空过期（一次保存后紧跟的 apply 被判 stale）。
      if (transaction.getMeta(DOC_MIRROR_META)) return
      docRev++
      report()
    })
  }

  const poll = setInterval(() => {
    const editor = editorOf()
    if (!editor) return
    attachEditor(editor)
    // 编辑器先挂载空白文档，正文及分块加载完成后才能按原文下标定位。
    if (!initialLocator || ctxOf()?.doc?.filePath !== ref || isPhasedContentPending()) return
    const locator = initialLocator
    initialLocator = null
    try {
      locate(editor, locator)
    } catch (error) {
      console.warn('[docx] 定位失败：', coded(error).message)
    }
  }, 200)

  // 心跳：更新 pageId 的 lastSeen，供诊断；租约本身不按时间失效。
  const heartbeat = setInterval(() => {
    if (!closed) report()
  }, 15_000)

  const handleRead = async (request: Extract<PageRequest, { type: 'read' }>): Promise<AckPayload> => {
    const ctx = ctxOf()
    const editor = editorOf()
    if (!editor || !ctx?.doc) throw new Error('command.page-unavailable: 文档尚未加载完成')
    attachEditor(editor)
    const revision = docRev
    const bytes = await buildDocBytes(ctx)
    if (revision !== docRev) throw new Error('command.stale-index: 读取期间页面已修改，请重读')
    if (!bytes) throw new Error('command.page-unavailable: 无法序列化当前文档')
    // 先同步租约，避免 Agent 刚 read 完的 docRev 在 apply 时被判 stale-index。
    await flushReport()
    // 引擎侧的「读到了当前文档」：工具层的新鲜度基线（docBaseline）跟着刷新，
    // 不然接下来的动作型命令（accept_changes / add_comment / …）会被错判成“用户改过文档”。
    markDocSeen(editor)
    if (request.what === 'find') {
      return { data: {
        source: 'page',
        doc: ctx.doc.fileName,
        hash: host.getHash(),
        docRev: revision,
        ...findDocxBlocks(bytes, ref, String(request.params['query'] ?? '')),
      } }
    }
    return {
      data: {
        text: readMany(bytes, {
          ...request.params,
          what: request.what,
          name: ctx.doc.fileName,
        }),
        hash: host.getHash(),
        docRev: revision,
        doc: ctx.doc.fileName,
      },
    }
  }

  const handleApply = async (request: Extract<PageRequest, { type: 'apply' }>): Promise<AckPayload> => {
    const editor = editorOf()
    const ctx = ctxOf()
    if (!editor || !ctx?.doc) throw new Error('command.page-unavailable: 编辑器尚未就绪')
    attachEditor(editor)
    if (request.docRev !== undefined && request.docRev !== docRev) {
      throw new Error('command.stale-index: 当前页面已修改，请重新读取')
    }
    if (request.baseHash && request.baseHash !== host.getHash()) {
      throw new Error('command.stale: 文件基线已变化，请重新读取')
    }
    const beforeDoc = editor.state.doc
    const snapshot = editor.getJSON()
    const revisions = editor.storage.trackChanges
    const previousTracking = revisions.enabled
    // 整批回滚只在这里做一次（快照是执行前的 PM JSON）：以前 command-batch 里先回滚一次、
    // 这里再回滚一次，一次失败就多发一个文档事务（docRev 跳两格、doc 对象换两次）。
    // 什么都没改（校验阶段就失败）时不回写，连这一次 setContent 也省掉。
    const restore = (): boolean => {
      if (editor.state.doc === beforeDoc) return false
      editor.chain().setMeta(TRACK_IGNORE, true).setContent(snapshot).run()
      return true
    }
    let applied = 0
    try {
      if (request.trackChanges && !request.dryRun) revisions.enabled = true
      const outcome = await applyCommandBatch(editor, request.commands, ctx, {
        dryRun: request.dryRun,
      })
      applied = outcome.applied
      if (request.dryRun) {
        restore()
        // 预演回滚换了一份 doc 对象：基线原样就是进批前那份时，跟着换到新对象
        carryDocSeen(editor, beforeDoc)
        await flushReport()
        return { data: { applied, dryRun: true } }
      }
      if (!outcome.mutated && !outcome.appStateMutated)
        return { receipt: host.lastReceipt() ?? ({ applied: 0 } as Receipt) }
      // 批注 / 脚注 / 页眉页脚 / 页面设置 / 样式 / 水印存在 React state 里：
      // 等一次渲染，让 fileCtxRef.current 带上新的 accessor 结果再序列化。
      if (outcome.appStateMutated) await new Promise<void>((resolve) => setTimeout(resolve, 0))
      const liveCtx = ctxOf()
      if (!liveCtx?.doc) throw new Error('command.page-unavailable: 文档已关闭')
      host.setOrigin('agent')
      const ok = await save(liveCtx, false, true)
      if (!ok) throw new Error(`command.invalid: ${host.lastError() ?? '保存失败'}`)
      // save receipt 的 applied 只表示“一次 agent 保存”；这里回真实命令数。
      // 本次 apply 不是“用户改文档”：刷新工具层基线，并把新 docRev 立刻同步给引擎（不等 200ms 防抖）。
      markDocSeen(editor)
      await flushReport()
      return { receipt: { ...(host.lastReceipt() ?? {}), applied } as Receipt }
    } catch (error) {
      let rolledBack = false
      try {
        rolledBack = restore()
      } catch {
        /* 回滚失败则保留页面当前状态 */
      }
      // 只有真回滚过（页面被改动又复原）才续基线，而且用 carryDocSeen：基线本来就是进批前
      // 那份文档时才续——若失败原因是「用户改过文档」，基线指向更早的文档，这里不会吞掉它。
      if (rolledBack) carryDocSeen(editor, beforeDoc)
      await flushReport().catch(() => undefined)
      throw error
    } finally {
      revisions.enabled = previousTracking
      host.setOrigin('page')
    }
  }

  const handle = async (request: PageRequest): Promise<void> => {
    try {
      if (request.type === 'locate') {
        const editor = editorOf()
        if (!editor) throw new Error('command.page-unavailable: 编辑器尚未就绪')
        attachEditor(editor)
        if (request.docRev !== undefined && request.docRev !== docRev)
          throw new Error('command.stale-index: 页面已修改，请重新查找')
        locate(editor, request.locator, request.query)
        await ack(pageId, request.id, { data: { located: true } })
        return
      }
      const payload = request.type === 'read'
        ? await handleRead(request)
        : await handleApply(request)
      await ack(pageId, request.id, payload)
    } catch (error) {
      await ack(pageId, request.id, { error: coded(error) })
    }
  }

  const handlePending = async (requests: PageRequest[]): Promise<void> => {
    for (const request of requests) await handle(request)
  }

  const off = bridge().onUpdate((update) => {
    if (closed) return
    if (update.domain !== 'docx' || update.resource !== 'events') return
    if (update.type !== 'event' || update.event !== 'request') return
    const data = update.data as { id?: unknown; ref?: unknown } | null
    if (data?.ref !== ref || typeof data.id !== 'string') return
    const { id } = data
    void bridge()
      .command<PageRequest | null>('docx', 'docx', 'pending', { id, pageId, ref })
      .then((result) => {
        if (result.ok && result.data) return handle(result.data)
      })
      .catch(() => undefined)
  })

  const onVisible = (): void => {
    if (!closed && !document.hidden) report()
  }
  document.addEventListener('visibilitychange', onVisible)
  window.addEventListener('focus', onVisible)

  window.addEventListener('pagehide', () => {
    if (closed) return
    closed = true
    clearInterval(poll)
    clearInterval(heartbeat)
    if (reportTimer) clearTimeout(reportTimer)
    off()
    document.removeEventListener('visibilitychange', onVisible)
    window.removeEventListener('focus', onVisible)
    void bridge().command('docx', 'docx', 'detach', { ref, pageId }).catch(() => undefined)
  })

  return {
    handlePending,
    touch: report,
    dispose(): void {
      if (closed) return
      closed = true
      clearInterval(poll)
      clearInterval(heartbeat)
      if (reportTimer) clearTimeout(reportTimer)
      off()
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
    },
  }
}

export type PageQueue = ReturnType<typeof installPageQueue>
