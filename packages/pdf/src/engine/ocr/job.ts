// ─── 后台全文 OCR 任务（OCR-006） ───────────────────────────────────
//
// Job / 结果 / 文档生命周期解耦：
//   - Job manifest 持久化到 scope.dataDir/ocr-jobs/<jobId>.json
//   - 每页结果由 Result Store 保存；Job 取消 / 失败不删除已完成结果
//   - 文档关闭不删除结果；文档内容变化 → 旧 Job 标记 stale（failed: stale-document）
//   - 暂停 / 取消 / 恢复在 chunk 边界生效；恢复跳过已完成页，只重试未完成 / 失败页
//   - 预算：maxPages / maxRuntimeMs / perPageTimeoutMs / maxCacheWriteBytes / maxMemoryBytes
//   - 后台并发固定 1；交互请求由主进程事件循环优先处理

import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { OcrJobStatus } from '../../shared/ocr-contract'
import { assertPdfFile, type PdfFile } from '../ref'
import {
  currentOcrBackendSignature,
  ocrPagesCoverage,
  ocrDocumentInfoForJob,
  ocrFileFactsForJob,
  ocrPagesBatchForJob,
  type OcrServiceOptions,
} from './service'

export interface OcrJobBudgets {
  maxPages: number
  maxRuntimeMs: number
  perPageTimeoutMs: number
  maxCacheWriteBytes: number
  maxMemoryBytes: number
}

export const DEFAULT_OCR_JOB_BUDGETS: OcrJobBudgets = {
  maxPages: 500,
  maxRuntimeMs: 30 * 60 * 1000,
  perPageTimeoutMs: 60_000,
  maxCacheWriteBytes: 64 * 1024 * 1024,
  maxMemoryBytes: 128 * 1024 * 1024,
}

export interface OcrJobManifest {
  version: 1
  jobId: string
  ref: string
  documentFingerprint: string
  backendSignature: string
  status: OcrJobStatus
  pages: number[]
  pagesDone: number[]
  pagesFailed: Array<{ page: number; error: string; attempts: number }>
  pagesPending: number[]
  budgets: OcrJobBudgets
  usage: {
    pagesAttempted: number
    runtimeMs: number
    cacheWriteBytes: number
    /** 任务运行期间观测到的 JS heap 增量峰值（字节，best-effort） */
    memoryBytes?: number
  }
  options: {
    forceOcr?: boolean
    retainLowConfidence?: boolean
    langs?: string[]
  }
  createdAt: number
  updatedAt: number
  error?: string
  reason?: string
}

interface JobRuntime {
  manifest: OcrJobManifest
  control: 'run' | 'pause' | 'cancel'
  password?: string
  promise?: Promise<void>
}

const jobs = new Map<string, JobRuntime>()
const resumeLocks = new Map<string, Promise<OcrJobManifest | null>>()
let jobsDir = ''
let defaultBudgets: OcrJobBudgets = { ...DEFAULT_OCR_JOB_BUDGETS }
let chunkSize = Number(process.env['WORKSTUDIO_PDF_OCR_JOB_CHUNK_SIZE']) > 0
  ? Math.max(1, Math.trunc(Number(process.env['WORKSTUDIO_PDF_OCR_JOB_CHUNK_SIZE'])))
  : 20

export function configureOcrJobs(input: {
  dataDir: string
  budgets?: Partial<OcrJobBudgets>
}): void {
  jobsDir = join(input.dataDir, 'ocr-jobs')
  defaultBudgets = {
    ...DEFAULT_OCR_JOB_BUDGETS,
    ...Object.fromEntries(
      Object.entries(input.budgets ?? {}).filter(([, value]) =>
        typeof value === 'number' && Number.isFinite(value) && value > 0,
      ),
    ),
  } as OcrJobBudgets
}

export function configureOcrJobsForTests(input: { dataDir: string; chunkSize?: number }): void {
  configureOcrJobs(input)
  if (input.chunkSize) chunkSize = Math.max(1, Math.trunc(input.chunkSize))
}

function manifestPath(jobId: string): string {
  return join(jobsDir, `${jobId}.json`)
}

async function persistManifest(manifest: OcrJobManifest): Promise<void> {
  if (!jobsDir) return
  await mkdir(jobsDir, { recursive: true })
  const tmp = `${manifestPath(manifest.jobId)}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`
  const payload = { ...manifest, updatedAt: Date.now() }
  await writeFile(tmp, JSON.stringify(payload), { encoding: 'utf8', flag: 'wx' })
  try {
    await rename(tmp, manifestPath(manifest.jobId))
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}

function cloneManifest(manifest: OcrJobManifest): OcrJobManifest {
  const { password: _password, ...rest } = manifest as OcrJobManifest & { password?: string }
  return JSON.parse(JSON.stringify(rest)) as OcrJobManifest
}

async function loadManifest(jobId: string): Promise<OcrJobManifest | null> {
  const runtime = jobs.get(jobId)
  if (runtime) return runtime.manifest
  if (!jobsDir) return null
  try {
    const parsed = JSON.parse(await readFile(manifestPath(jobId), 'utf8')) as OcrJobManifest
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.pages)) return null
    return parsed
  } catch {
    return null
  }
}

function pendingFrom(manifest: OcrJobManifest): number[] {
  const done = new Set(manifest.pagesDone)
  return manifest.pages.filter((page) => !done.has(page))
}

async function runJob(runtime: JobRuntime, file: PdfFile): Promise<void> {
  const manifest = runtime.manifest
  let lastTick = Date.now()
  const addRuntime = (): void => {
    const now = Date.now()
    manifest.usage.runtimeMs += now - lastTick
    lastTick = now
  }
  if (manifest.status === 'completed' || manifest.status === 'cancelled') return
  manifest.status = 'running'
  manifest.error = undefined
  manifest.reason = undefined
  await persistManifest(manifest)

  const heapBaseline = process.memoryUsage().heapUsed
  const recordMemory = (): void => {
    const delta = Math.max(0, process.memoryUsage().heapUsed - heapBaseline)
    manifest.usage.memoryBytes = Math.max(manifest.usage.memoryBytes ?? 0, delta)
  }
  const todo = pendingFrom(manifest)
  try {
    for (let offset = 0; offset < todo.length; offset += chunkSize) {
      if (runtime.control === 'cancel') {
        addRuntime()
        manifest.status = 'cancelled'
        manifest.reason = 'user-cancelled'
        manifest.pagesPending = pendingFrom(manifest)
        runtime.control = 'run'
        await persistManifest(manifest)
        return
      }
      if (runtime.control === 'pause') {
        addRuntime()
        manifest.status = 'paused'
        manifest.reason = manifest.reason ?? 'user-paused'
        manifest.pagesPending = pendingFrom(manifest)
        runtime.control = 'run'
        await persistManifest(manifest)
        return
      }
      if (manifest.usage.runtimeMs + (Date.now() - lastTick) > manifest.budgets.maxRuntimeMs) {
        addRuntime()
        manifest.status = 'failed'
        manifest.error = 'runtime-budget-exceeded'
        manifest.pagesPending = pendingFrom(manifest)
        await persistManifest(manifest)
        return
      }
      const facts = await ocrFileFactsForJob(file)
      if (facts.hash !== manifest.documentFingerprint) {
        addRuntime()
        manifest.status = 'failed'
        manifest.error = 'stale-document'
        manifest.pagesPending = pendingFrom(manifest)
        await persistManifest(manifest)
        return
      }
      const batch = todo.slice(offset, offset + chunkSize)
      const options: OcrServiceOptions = {
        ...(runtime.password ? { password: runtime.password } : {}),
        ...(manifest.options.langs ? { langs: manifest.options.langs } : {}),
        ...(manifest.options.forceOcr ? { forceOcr: true } : {}),
        ...(manifest.options.retainLowConfidence ? { retainLowConfidence: true } : {}),
      }
      let outcomes
      try {
        const remainingBudget = Math.max(
          1,
          manifest.budgets.maxRuntimeMs - (manifest.usage.runtimeMs + (Date.now() - lastTick)),
        )
        const batchTimeout = Math.max(
          100,
          Math.min(remainingBudget, manifest.budgets.perPageTimeoutMs * batch.length),
        )
        const result = await ocrPagesBatchForJob(file, batch, options, batchTimeout)
        outcomes = result.outcomes
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        for (const page of batch) {
          const existing = manifest.pagesFailed.find((item) => item.page === page)
          if (existing) {
            existing.error = message
            existing.attempts += 1
          } else {
            manifest.pagesFailed.push({ page, error: message, attempts: 1 })
          }
          manifest.usage.pagesAttempted += 1
        }
        manifest.pagesPending = pendingFrom(manifest)
        addRuntime()
        await persistManifest(manifest)
        continue
      }
      const byPage = new Map(outcomes.map((outcome) => [outcome.page, outcome]))
      for (const page of batch) {
        const outcome = byPage.get(page)
        manifest.usage.pagesAttempted += 1
        if (!outcome || outcome.error) {
          const message = outcome?.error ?? 'ocr-failed'
          const existing = manifest.pagesFailed.find((item) => item.page === page)
          if (existing) {
            existing.error = message
            existing.attempts += 1
          } else {
            manifest.pagesFailed.push({ page, error: message, attempts: 1 })
          }
          continue
        }
        manifest.pagesFailed = manifest.pagesFailed.filter((item) => item.page !== page)
        if (!manifest.pagesDone.includes(page)) manifest.pagesDone.push(page)
        manifest.pagesDone.sort((a, b) => a - b)
        if (outcome.result && !outcome.hit) {
          manifest.usage.cacheWriteBytes += new TextEncoder().encode(JSON.stringify(outcome.result)).byteLength
        }
      }
      manifest.pagesPending = pendingFrom(manifest)
      addRuntime()
      recordMemory()
      await persistManifest(manifest)
      if (manifest.usage.runtimeMs > manifest.budgets.maxRuntimeMs) {
        manifest.status = 'failed'
        manifest.error = 'runtime-budget-exceeded'
        await persistManifest(manifest)
        return
      }
      if ((manifest.usage.memoryBytes ?? 0) > manifest.budgets.maxMemoryBytes) {
        manifest.status = 'failed'
        manifest.error = 'memory-budget-exceeded'
        await persistManifest(manifest)
        return
      }
      if (manifest.usage.cacheWriteBytes > manifest.budgets.maxCacheWriteBytes) {
        manifest.status = 'failed'
        manifest.error = 'cache-write-budget-exceeded'
        await persistManifest(manifest)
        return
      }
    }
    addRuntime()
    manifest.pagesPending = pendingFrom(manifest)
    if (manifest.usage.runtimeMs > manifest.budgets.maxRuntimeMs) {
      manifest.status = 'failed'
      manifest.error = 'runtime-budget-exceeded'
      await persistManifest(manifest)
      return
    }
    if (manifest.pagesFailed.length > 0) {
      manifest.status = 'failed'
      manifest.error = 'pages-failed'
    } else if (manifest.pagesDone.length === manifest.pages.length) {
      manifest.status = 'completed'
    } else {
      manifest.status = 'failed'
      manifest.error = 'pages-incomplete'
    }
    await persistManifest(manifest)
  } catch (error) {
    addRuntime()
    manifest.status = 'failed'
    manifest.error = error instanceof Error ? error.message : String(error)
    await persistManifest(manifest).catch(() => undefined)
  }
}

function budgetNumber(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback
}

export async function startOcrJob(input: {
  ref: string
  maxPages?: number
  maxRuntimeMs?: number
  perPageTimeoutMs?: number
  maxCacheWriteBytes?: number
  maxMemoryBytes?: number
  password?: string
  langs?: string[]
  forceOcr?: boolean
  retainLowConfidence?: boolean
  wait?: boolean
}): Promise<OcrJobManifest> {
  const file = await assertPdfFile(input.ref)
  const info = await ocrDocumentInfoForJob(file, {
    ...(input.password ? { password: input.password } : {}),
    ...(input.langs ? { langs: input.langs } : {}),
  })
  const budgets: OcrJobBudgets = {
    maxPages: Math.min(2000, budgetNumber(input.maxPages, defaultBudgets.maxPages)),
    maxRuntimeMs: budgetNumber(input.maxRuntimeMs, defaultBudgets.maxRuntimeMs),
    perPageTimeoutMs: budgetNumber(input.perPageTimeoutMs, defaultBudgets.perPageTimeoutMs),
    maxCacheWriteBytes: budgetNumber(input.maxCacheWriteBytes, defaultBudgets.maxCacheWriteBytes),
    maxMemoryBytes: budgetNumber(input.maxMemoryBytes, defaultBudgets.maxMemoryBytes),
  }
  const pageCount = Math.max(1, info.pageCount)
  const limit = Math.min(pageCount, budgets.maxPages)
  const pages = Array.from({ length: limit }, (_, i) => i + 1)
  const now = Date.now()
  const manifest: OcrJobManifest = {
    version: 1,
    jobId: `ocr-${now.toString(36)}-${randomUUID().slice(0, 8)}`,
    ref: input.ref,
    documentFingerprint: info.facts.hash,
    backendSignature: info.backendSignature,
    status: 'queued',
    pages,
    pagesDone: [],
    pagesFailed: [],
    pagesPending: [...pages],
    budgets,
    usage: { pagesAttempted: 0, runtimeMs: 0, cacheWriteBytes: 0, memoryBytes: 0 },
    options: {
      ...(input.forceOcr ? { forceOcr: true } : {}),
      ...(input.retainLowConfidence ? { retainLowConfidence: true } : {}),
      ...(input.langs ? { langs: input.langs } : {}),
    },
    createdAt: now,
    updatedAt: now,
  }
  const runtime: JobRuntime = { manifest, control: 'run', ...(input.password ? { password: input.password } : {}) }
  jobs.set(manifest.jobId, runtime)
  try {
    await persistManifest(manifest)
  } catch (error) {
    // 初始 manifest 未落盘：不要留下无法恢复的内存 runtime
    jobs.delete(manifest.jobId)
    throw error
  }
  runtime.promise = runJob(runtime, file).finally(() => {
    // keep runtime for status queries; allow manifests to be GC'd later
  })
  if (input.wait === true) await runtime.promise
  return cloneManifest(manifest)
}

export async function statusOcrJob(jobId: string): Promise<OcrJobManifest | null> {
  const manifest = await loadManifest(jobId)
  return manifest ? cloneManifest(manifest) : null
}

export async function listOcrJobs(): Promise<Array<Pick<OcrJobManifest, 'jobId' | 'ref' | 'status' | 'pagesDone' | 'pages' | 'createdAt' | 'updatedAt' | 'error'>>> {
  const out: Array<Pick<OcrJobManifest, 'jobId' | 'ref' | 'status' | 'pagesDone' | 'pages' | 'createdAt' | 'updatedAt' | 'error'>> = []
  const names = jobsDir ? await readdir(jobsDir).catch(() => []) : []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const jobId = name.slice(0, -5)
    const manifest = await loadManifest(jobId)
    if (!manifest) continue
    out.push({
      jobId: manifest.jobId,
      ref: manifest.ref,
      status: manifest.status,
      pagesDone: [...manifest.pagesDone],
      pages: [...manifest.pages],
      createdAt: manifest.createdAt,
      updatedAt: manifest.updatedAt,
      ...(manifest.error ? { error: manifest.error } : {}),
    })
  }
  out.sort((a, b) => b.createdAt - a.createdAt)
  return out
}

export async function pauseOcrJob(jobId: string): Promise<OcrJobManifest | null> {
  const runtime = jobs.get(jobId)
  if (runtime) {
    if (runtime.manifest.status === 'completed' || runtime.manifest.status === 'cancelled') {
      return cloneManifest(runtime.manifest)
    }
    runtime.control = 'pause'
    runtime.manifest.reason = 'user-paused'
    if (runtime.promise) await runtime.promise.catch(() => undefined)
    const settled = runtime.manifest.status as string
    if (settled !== 'paused' && settled !== 'completed' && settled !== 'cancelled') {
      runtime.manifest.status = 'paused'
      runtime.manifest.reason = 'user-paused'
      runtime.manifest.pagesPending = pendingFrom(runtime.manifest)
      await persistManifest(runtime.manifest).catch(() => undefined)
    }
    return cloneManifest(runtime.manifest)
  }
  const manifest = await loadManifest(jobId)
  if (!manifest) return null
  if (manifest.status === 'queued' || manifest.status === 'running') {
    manifest.status = 'paused'
    manifest.reason = 'user-paused'
    await persistManifest(manifest)
  }
  return cloneManifest(manifest)
}

export async function cancelOcrJob(jobId: string): Promise<OcrJobManifest | null> {
  const runtime = jobs.get(jobId)
  if (runtime) {
    if (runtime.manifest.status === 'completed' || runtime.manifest.status === 'cancelled') {
      return cloneManifest(runtime.manifest)
    }
    runtime.control = 'cancel'
    runtime.manifest.reason = 'user-cancelled'
    if (runtime.promise) await runtime.promise.catch(() => undefined)
    const settled = runtime.manifest.status as string
    if (settled !== 'cancelled') {
      runtime.manifest.status = 'cancelled'
      runtime.manifest.reason = 'user-cancelled'
      runtime.manifest.pagesPending = pendingFrom(runtime.manifest)
      await persistManifest(runtime.manifest).catch(() => undefined)
    }
    return cloneManifest(runtime.manifest)
  }
  const manifest = await loadManifest(jobId)
  if (!manifest) return null
  manifest.status = 'cancelled'
  manifest.reason = 'user-cancelled'
  await persistManifest(manifest)
  return cloneManifest(manifest)
}

async function verifyDonePages(
  manifest: OcrJobManifest,
  file: PdfFile,
  runtime: JobRuntime,
): Promise<number[]> {
  if (manifest.pagesDone.length === 0) return []
  const options: OcrServiceOptions = {
    ...(runtime.password ? { password: runtime.password } : {}),
    ...(manifest.options.langs ? { langs: manifest.options.langs } : {}),
    ...(manifest.options.forceOcr ? { forceOcr: true } : {}),
    ...(manifest.options.retainLowConfidence ? { retainLowConfidence: true } : {}),
  }
  const missing: number[] = []
  for (let offset = 0; offset < manifest.pagesDone.length; offset += chunkSize) {
    const batch = manifest.pagesDone.slice(offset, offset + chunkSize)
    try {
      const coverage = await ocrPagesCoverage(file, batch, options)
      missing.push(...coverage.missing)
    } catch {
      missing.push(...batch)
    }
  }
  if (missing.length > 0) {
    const missingSet = new Set(missing)
    manifest.pagesDone = manifest.pagesDone.filter((page) => !missingSet.has(page))
    manifest.pagesPending = pendingFrom(manifest)
  }
  return missing
}

/**
 * 跨进程 resume 锁：多窗口 / 多进程共享 dataDir 时，同一个 jobId 的恢复必须串行；
 * 锁内再读取最新 manifest，后到进程看到 completed 后只做 Store 校验、不重复 OCR。
 */
async function withJobResumeLock<T>(jobId: string, run: () => Promise<T>): Promise<T> {
  if (!jobsDir) return run()
  await mkdir(jobsDir, { recursive: true })
  const lockPath = join(jobsDir, `.${jobId}.resume.lock`)
  const started = Date.now()
  let handle: Awaited<ReturnType<typeof open>> | undefined
  for (;;) {
    try {
      handle = await open(lockPath, 'wx')
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'EEXIST') throw error
      try {
        const info = await stat(lockPath)
        if (Date.now() - info.mtimeMs > 60_000) {
          await rm(lockPath, { force: true })
          continue
        }
      } catch {
        continue
      }
      if (Date.now() - started > 30_000) {
        throw new Error(`OCR job resume lock timeout: ${jobId}`)
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
  try {
    await handle.writeFile(`${process.pid} ${Date.now()}\n`).catch(() => undefined)
    return await run()
  } finally {
    await handle.close().catch(() => undefined)
    await rm(lockPath, { force: true }).catch(() => undefined)
  }
}

async function resumeOcrJobInner(
  jobId: string,
  options: { password?: string; wait?: boolean; langs?: string[]; forceOcr?: boolean } = {},
): Promise<OcrJobManifest | null> {
  let runtime = jobs.get(jobId)
  if (!runtime) {
    const manifest = await loadManifest(jobId)
    if (!manifest) return null
    runtime = { manifest, control: 'run' }
    jobs.set(jobId, runtime)
  }
  const manifest = runtime.manifest
  if (runtime.promise) await runtime.promise.catch(() => undefined)
  const file = await assertPdfFile(manifest.ref)
  const facts = await ocrFileFactsForJob(file)
  if (facts.hash !== manifest.documentFingerprint) {
    manifest.status = 'failed'
    manifest.error = 'stale-document'
    await persistManifest(manifest)
    return cloneManifest(manifest)
  }
  if (!runtime.password && options.password) {
    runtime.password = options.password
  }
  const signature = currentOcrBackendSignature(options.langs ?? manifest.options.langs)
  if (signature !== manifest.backendSignature) {
    manifest.status = 'failed'
    manifest.error = 'stale-config'
    await persistManifest(manifest)
    return cloneManifest(manifest)
  }
  // 恢复前用 Result Store / 文本层实际状态校正 manifest.pagesDone，不只相信 manifest
  const missing = await verifyDonePages(manifest, file, runtime)
  if (manifest.status === 'completed' && missing.length === 0) {
    return cloneManifest(manifest)
  }
  if (manifest.status === 'completed' && missing.length > 0) {
    manifest.status = 'failed'
    manifest.error = 'pages-incomplete'
    manifest.reason = 'store-verification-missing'
  }
  manifest.pagesPending = pendingFrom(manifest)
  manifest.status = 'queued'
  manifest.error = undefined
  manifest.reason = undefined
  runtime.control = 'run'
  await persistManifest(manifest)
  runtime.promise = runJob(runtime, file).finally(() => undefined)
  if (options.wait === true) await runtime.promise
  return cloneManifest(manifest)
}

export async function resumeOcrJob(
  jobId: string,
  options: { password?: string; wait?: boolean; langs?: string[]; forceOcr?: boolean } = {},
): Promise<OcrJobManifest | null> {
  const previous = resumeLocks.get(jobId)
  const run = (previous ?? Promise.resolve(null))
    .catch(() => null)
    .then(() => withJobResumeLock(jobId, () => resumeOcrJobInner(jobId, options)))
  resumeLocks.set(jobId, run)
  try {
    const manifest = await run
    if (options.wait === true && manifest && manifest.status !== 'completed') {
      const runtime = jobs.get(jobId)
      if (runtime?.promise) {
        await runtime.promise.catch(() => undefined)
        return cloneManifest(runtime.manifest)
      }
    }
    return manifest
  } finally {
    if (resumeLocks.get(jobId) === run) resumeLocks.delete(jobId)
  }
}

export async function shutdownOcrJobs(): Promise<void> {
  for (const runtime of jobs.values()) {
    if (runtime.manifest.status === 'running' || runtime.manifest.status === 'queued') {
      runtime.control = 'pause'
    }
  }
  await Promise.all([...jobs.values()].map((runtime) => runtime.promise?.catch(() => undefined)))
  for (const runtime of jobs.values()) {
    await persistManifest(runtime.manifest).catch(() => undefined)
  }
}

export function resetOcrJobsForTests(): void {
  jobs.clear()
}
