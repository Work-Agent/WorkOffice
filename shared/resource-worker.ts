import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'

const WORKER_ROLE = 'workoffice-resource'
const IDLE_MS = 8_000
const TIMEOUT_MS = 60_000

type Reply<Result> =
  | { id: number; ok: true; result: Result }
  | { id: number; ok: false; message: string }

/** Reuse the plugin bundle as a worker entry so parser code and assets stay in one package. */
export function resourceWorker<Request, Result>(
  moduleUrl: string,
  run: (request: Request) => Promise<Result>,
) {
  if (!isMainThread && workerData?.role === WORKER_ROLE && parentPort) {
    const port = parentPort
    let queue = Promise.resolve()
    port.on('message', ({ id, input }: { id: number; input: Request }) => {
      queue = queue.then(async () => {
        try {
          const result = await run(input)
          port.postMessage({ id, ok: true, result } satisfies Reply<Result>)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          port.postMessage({ id, ok: false, message } satisfies Reply<Result>)
        }
      })
    })
  }

  let worker: Worker | undefined
  let nextId = 0
  let idle: ReturnType<typeof setTimeout> | undefined
  const pending = new Map<number, {
    resolve(result: Result): void
    reject(error: Error): void
    timer: ReturnType<typeof setTimeout>
  }>()

  const close = (reason = new Error('文档后台任务已停止')): void => {
    if (idle) clearTimeout(idle)
    idle = undefined
    const previous = worker
    worker = undefined
    if (previous) void previous.terminate().catch(() => undefined)
    for (const request of pending.values()) {
      clearTimeout(request.timer)
      request.reject(reason)
    }
    pending.clear()
  }

  return {
    close,
    request(input: Request): Promise<Result> {
      if (!isMainThread) return Promise.reject(new Error('文档后台任务不能递归启动'))
      if (idle) clearTimeout(idle)
      return new Promise<Result>((resolve, reject) => {
        if (!worker) {
          const thread = new Worker(new URL(moduleUrl), {
            workerData: { role: WORKER_ROLE },
            resourceLimits: { maxOldGenerationSizeMb: 512 },
          })
          worker = thread
          thread.on('message', (reply: Reply<Result>) => {
            if (worker !== thread) return
            const request = pending.get(reply.id)
            if (!request) return
            clearTimeout(request.timer)
            pending.delete(reply.id)
            if (reply.ok) request.resolve(reply.result)
            else request.reject(new Error(reply.message))
            if (!pending.size) {
              thread.unref()
              idle = setTimeout(close, IDLE_MS)
              idle.unref()
            }
          })
          thread.on('error', (error) => {
            if (worker === thread) close(error)
          })
          thread.on('exit', (code) => {
            if (worker === thread) close(new Error(`文档后台任务异常退出（${code}）`))
          })
        }
        const id = ++nextId
        worker.ref()
        const timer = setTimeout(() => close(new Error('文档后台任务超时')), TIMEOUT_MS)
        pending.set(id, { resolve, reject, timer })
        try {
          worker.postMessage({ id, input })
        } catch (error) {
          close(error instanceof Error ? error : new Error(String(error)))
        }
      })
    },
  }
}
