// ─── 文本 worker_thread 客户端（text-client / OCR 服务共用） ─────────
//
// 每个任务起一个短命 worker（dist/text.js），完成即退出；超时 terminate。
// 错误映射用 worker 回传的结构化 { name, code }。

import { Worker } from 'node:worker_threads'
import { messageOf } from './ref'
import type { TextTask } from './text'

export const TIMEOUT_MS = 20_000

interface WorkerError {
  name?: string
  code?: number
  message?: string
}

function errorOf(error: WorkerError | undefined): Error {
  const name = error?.name ?? ''
  const message = String(error?.message ?? 'PDF 文本抽取失败')
  if (/PasswordException/.test(name)) {
    // PDF.js PasswordResponses: 1 = NEED_PASSWORD, 2 = INCORRECT_PASSWORD
    return new Error(
      error?.code === 2
        ? `pdf.wrong-password: ${message}`
        : `pdf.encrypted: 需要打开密码（可在 pdf.read 带 password 重试）`,
    )
  }
  if (/InvalidPDF|FormatError|XRefParse|UnknownErrorException/.test(name)) {
    return new Error(`pdf.corrupt: ${message}`)
  }
  return new Error(`command.failed: ${message}`)
}

export function textWorkerScriptUrl(): URL {
  return import.meta.url.includes('/chunks/')
    ? new URL('../text.js', import.meta.url)
    : new URL('./text.js', import.meta.url)
}

function deadlineOf(task: TextTask): number {
  if (task.kind === 'ocrRecognize') return 30_000 + 5_000 * Math.max(1, task.targets.length)
  if (task.kind === 'ocr') return 30_000 + 5_000 * task.maxPages
  if (task.kind === 'ocrInspect') return 30_000
  return TIMEOUT_MS
}

export function runWorker<T>(task: TextTask, timeoutMs?: number): Promise<T> {
  const deadline = timeoutMs ?? deadlineOf(task)
  return new Promise<T>((resolve, reject) => {
    let worker: Worker
    try {
      worker = new Worker(textWorkerScriptUrl(), {
        workerData: { task },
      })
    } catch (error) {
      reject(new Error(`command.failed: 文本 worker 启动失败：${messageOf(error)}`))
      return
    }

    let settled = false
    const finish = (run: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void worker.terminate().catch(() => undefined)
      run()
    }
    const timer = setTimeout(() => {
      finish(() => reject(new Error('command.timeout: PDF 文本抽取超时')))
    }, deadline)

    worker.once(
      'message',
      (message: { ok?: boolean; result?: unknown; error?: WorkerError }) => {
        finish(() => {
          if (message?.ok === true) resolve(message.result as T)
          else reject(errorOf(message?.error))
        })
      },
    )
    worker.once('error', (error) => {
      finish(() => reject(new Error(`command.failed: PDF 文本 worker 失败：${messageOf(error)}`)))
    })
    worker.once('exit', (code) => {
      if (code !== 0) {
        finish(() => reject(new Error(`command.failed: PDF 文本 worker 退出：${code}`)))
      }
    })
  })
}
