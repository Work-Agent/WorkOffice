// ─── DuckDB-Wasm 独立分析引擎（Phase 2）─────────────────────────────────
//
// - 独立 worker_threads + 独立 WASM 实例，与 xlsx-engine worker 隔离；
// - AsyncDuckDB 的 worker 协议由本模块的 worker 适配器承载；
// - 所有请求带超时 + death reject（Worker exit/error/terminate 时 pending 全部 reject）；
// - 只接受内部生成的 SQL / Arrow IPC；不访问工作区文件。

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import * as duckdb from '@duckdb/duckdb-wasm'
import * as arrow from 'apache-arrow'

import type { Relation } from './relation'
import {
  validateRegistrationPayloadForRelation,
  type RelationRegistrationPayload,
} from './registration-payload'
import { columnarBatchToArrowTable } from './xrb1-arrow'

export class DuckDbError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'DuckDbError'
    this.code = code
  }
}

const fail = (code: string, message: string): never => {
  throw new DuckDbError(code, message)
}

function mapDuckError(code: string, action: string, error: unknown): DuckDbError {
  const raw = error instanceof Error ? error.message : String(error)
  if (/_setThrew is not defined/i.test(raw)) {
    return new DuckDbError(
      code,
      `${action}失败：SQL 语法/表/列/类型或输入错误（DuckDB-Wasm MVP 异常路径）`,
    )
  }
  return new DuckDbError(code, `${action}失败：${raw}`)
}

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

export interface DuckDbAssets {
  nodeScript: string
  workerScript: string
  wasmPath: string
}

function defaultRequire(): NodeRequire {
  try {
    return createRequire(import.meta.url)
  } catch {
    return createRequire(join(process.cwd(), 'package.json'))
  }
}

export function resolveDuckDbAssets(assetsDir?: string): DuckDbAssets {
  const fileNames = {
    nodeScript: 'duckdb-node.cjs',
    workerScript: 'duckdb-node-mvp.worker.cjs',
    wasmPath: 'duckdb-mvp.wasm',
  }
  const tryDir = (dir: string): DuckDbAssets | null => {
    const resolved = {
      nodeScript: join(dir, fileNames.nodeScript),
      workerScript: join(dir, fileNames.workerScript),
      wasmPath: join(dir, fileNames.wasmPath),
    }
    return Object.values(resolved).every((path) => existsSync(path)) ? resolved : null
  }
  if (assetsDir) {
    const found = tryDir(assetsDir)
    if (found) return found
  }
  for (const relative of ['./duckdb', '../duckdb', '../engine/duckdb']) {
    try {
      const dir = fileURLToPath(new URL(relative, import.meta.url))
      const found = tryDir(dir)
      if (found) return found
    } catch {
      /* data: URL / 非同源路径：忽略 */
    }
  }
  try {
    const req = defaultRequire()
    return {
      nodeScript: req.resolve('@duckdb/duckdb-wasm/dist/duckdb-node.cjs'),
      workerScript: req.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-mvp.worker.cjs'),
      wasmPath: req.resolve('@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm'),
    }
  } catch {
    return fail(
      'engine.duckdb-unavailable',
      '找不到 DuckDB-Wasm 资产（dist/duckdb 或 @duckdb/duckdb-wasm）',
    )
  }
}

class DuckDbWorkerAdapter {
  readonly worker: Worker
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>()
  private readonly deathHandlers: Array<(reason: DuckDbError) => void> = []
  private death: DuckDbError | null = null
  private closing = false

  constructor(nodeScript: string, workerScript: string) {
    this.worker = new Worker(nodeScript, {
      workerData: { mod: workerScript, name: 'duckdb-analysis', type: 'commonjs' },
    })
    this.worker.on('message', (data) => this.dispatch('message', { data }))
    this.worker.on('error', (error) => {
      if (!this.closing) this.fail(error instanceof Error ? error : new Error(String(error)))
    })
    this.worker.on('exit', (code) => {
      if (this.closing || this.death) this.dispatch('close', { code })
      else this.fail(new Error(`DuckDB worker exited（code=${code}）`))
    })
  }

  addEventListener(type: string, fn: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  removeEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((item) => item !== fn),
    )
  }

  postMessage(message: unknown, transfer?: unknown[]): void {
    this.worker.postMessage(message, transfer as never)
  }

  terminate(): Promise<number> {
    this.closing = true
    return this.worker.terminate()
  }

  onDeath(handler: (reason: DuckDbError) => void): void {
    if (this.death) handler(this.death)
    else this.deathHandlers.push(handler)
  }

  private fail(reason: Error): void {
    if (this.death) return
    this.death = new DuckDbError('engine.duckdb-crashed', reason.message)
    for (const handler of this.deathHandlers.splice(0)) handler(this.death)
    this.dispatch('error', reason)
    this.dispatch('close', {})
  }

  private dispatch(type: string, event: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) {
      try {
        fn(event)
      } catch {
        /* 监听器异常不影响 worker 事件循环 */
      }
    }
  }
}

/** Relation 注册 IPC chunk 默认上限（50K 行 / 16MB，来自 100K+500K 注册与 E2E 复测）。 */
export const DEFAULT_REGISTRATION_CHUNK_ROWS = 50_000
export const DEFAULT_REGISTRATION_CHUNK_BYTES = 16 * 1024 * 1024

export interface RegistrationStageMs {
  prepareMs: number
  arrowBuildMs: number
  groupMs: number
  ipcEncodeMs: number
  dropMs: number
  beginMs: number
  insertMs: number
  commitMs: number
  rollbackMs: number
  recoveryMs: number
}

export interface DuckDbEngineOptions {
  assetsDir?: string
  /** 单次查询/插入默认超时（毫秒） */
  timeoutMs?: number
  maxResultRows?: number
  maxResultBytes?: number
  memoryLimitMb?: number
  /** Relation 注册时每个 IPC chunk 的最大行数（双上限之一） */
  registrationChunkRows?: number
  /** Relation 注册时每个 IPC chunk 的估算字节上限（双上限之一） */
  registrationChunkBytes?: number
}

export interface DuckDbQueryOptions {
  timeoutMs?: number
  maxRows?: number
  maxBytes?: number
}

export interface DuckDbQueryResult {
  sql: string
  columns: string[]
  columnTypes: Record<string, string>
  rows: Record<string, unknown>[]
  /** Arrow 结果总行数（截断前） */
  totalRows: number
  truncated: boolean
  elapsedMs: number
  bytes: number
}

function normalizeValue(value: unknown): unknown {
  if (typeof value === 'bigint') {
    const asNumber = Number(value)
    return Number.isSafeInteger(asNumber) ? asNumber : value.toString()
  }
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64')
  if (Array.isArray(value)) return value.map(normalizeValue)
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(record)) out[key] = normalizeValue(item)
    return out
  }
  return value
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(null)
    }, ms)
    timer.unref?.()
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(null)
      },
    )
  })
}


function withTimeoutReject<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(message))
    }, Math.max(1, ms))
    timer.unref?.()
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function positiveIntegerOption(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.max(1, Math.floor(value))
    : fallback
}

function escapeSqlLiteral(value: string): string {
  return value.replace(/'/g, "''")
}

function schemaKey(schema: arrow.Schema): string {
  return schema.fields
    .map(
      (field) =>
        `${field.name}:${field.type.toString()}:${field.nullable ? '1' : '0'}`,
    )
    .join('|')
}

function estimateRecordBatchIpcBytes(batch: arrow.RecordBatch): number {
  // payload + 保守的 IPC metadata/对齐开销；仅用于分组阈值，实际 IPC bytes
  // 会在编码后逐 chunk 记录，且单个 RecordBatch 超限时允许独立成 chunk。
  return batch.data.byteLength + 512 + batch.numCols * 64
}

export class DuckDbEngine {
  readonly version: string
  readonly assets: DuckDbAssets
  private readonly adapter: DuckDbWorkerAdapter
  private readonly db: duckdb.AsyncDuckDB
  private conn: duckdb.AsyncDuckDBConnection
  private readonly timeoutMs: number
  private readonly maxResultRows: number
  private readonly maxResultBytes: number
  private readonly registrationChunkRows: number
  private readonly registrationChunkBytes: number
  private registrationTail: Promise<void> = Promise.resolve()
  private closed = false
  private cleanupStarted = false
  private deathReason: string | null = null
  private pending = 0
  warnings: string[] = []

  private constructor(
    adapter: DuckDbWorkerAdapter,
    db: duckdb.AsyncDuckDB,
    conn: duckdb.AsyncDuckDBConnection,
    version: string,
    assets: DuckDbAssets,
    options: DuckDbEngineOptions,
  ) {
    this.adapter = adapter
    this.db = db
    this.conn = conn
    this.version = version
    this.assets = assets
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.maxResultRows = options.maxResultRows ?? 10_000
    this.maxResultBytes = options.maxResultBytes ?? 4 * 1024 * 1024
    this.registrationChunkRows = positiveIntegerOption(
      options.registrationChunkRows,
      DEFAULT_REGISTRATION_CHUNK_ROWS,
    )
    this.registrationChunkBytes = positiveIntegerOption(
      options.registrationChunkBytes,
      DEFAULT_REGISTRATION_CHUNK_BYTES,
    )
    this.adapter.onDeath((reason) => {
      this.closed = true
      this.deathReason = reason.message
      this.warnings.push(`engine.worker-crashed:${reason.message}`)
    })
  }

  static async create(options: DuckDbEngineOptions = {}): Promise<DuckDbEngine> {
    const assets = resolveDuckDbAssets(options.assetsDir)
    const adapter = new DuckDbWorkerAdapter(assets.nodeScript, assets.workerScript)
    const db = new duckdb.AsyncDuckDB(
      new duckdb.VoidLogger(),
      adapter as unknown as NonNullable<ConstructorParameters<typeof duckdb.AsyncDuckDB>[1]>,
    )
    try {
      await db.instantiate(assets.wasmPath, null, () => undefined)
      await db.open({ path: ':memory:', maximumThreads: 1 })
      const conn = await db.connect()
      const engine = new DuckDbEngine(
        adapter,
        db,
        conn,
        await db.getVersion(),
        assets,
        options,
      )
      // 分析引擎只允许已注册表的 SQL；关闭外部文件访问（失败则记录 warning）
      try {
        await engine.query('SET enable_external_access=false', { timeoutMs: 5000 })
      } catch (error) {
        engine.warnings.push(
          `engine.duckdb-settings-warning:${error instanceof Error ? error.message : String(error)}`,
        )
      }
      if (options.memoryLimitMb && options.memoryLimitMb > 0) {
        try {
          await engine.query(`SET memory_limit='${Math.floor(options.memoryLimitMb)}MB'`, {
            timeoutMs: 5000,
          })
        } catch (error) {
          engine.warnings.push(
            `engine.duckdb-memory-limit-warning:${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
      return engine
    } catch (error) {
      await adapter.terminate().catch(() => undefined)
      if (error instanceof DuckDbError) throw error
      return fail(
        'engine.duckdb-init-failed',
        `DuckDB-Wasm 初始化失败：${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  get alive(): boolean {
    return !this.closed
  }

  get pendingCount(): number {
    return this.pending
  }

  private async guard<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    if (this.closed)
      fail(
        'engine.duckdb-closed',
        this.deathReason ? `DuckDB 引擎已关闭：${this.deathReason}` : 'DuckDB 引擎已关闭',
      )
    this.pending += 1
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const death = new Promise<never>((_, reject) => {
        this.adapter.onDeath((reason) => reject(reason))
      })
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // 单线程 WASM 无法优雅中断；超时即终止独立 DuckDB worker，避免后台继续占用
          this.closed = true
          this.deathReason = `${label} 超时（${timeoutMs}ms）`
          void this.adapter.terminate().catch(() => undefined)
          reject(new DuckDbError('engine.timeout', `${label} 超时（${timeoutMs}ms）`))
        }, Math.max(1, timeoutMs))
      })
      return await Promise.race([promise, death, timeout])
    } finally {
      if (timer) clearTimeout(timer)
      this.pending -= 1
    }
  }

  /** 执行内部生成的 SQL；结果有行/字节上限，超限截断并标记 truncated。 */
  async query(sql: string, options: DuckDbQueryOptions = {}): Promise<DuckDbQueryResult> {
    const start = performance.now()
    const timeoutMs = options.timeoutMs ?? this.timeoutMs
    const maxRows = Math.max(1, options.maxRows ?? this.maxResultRows)
    const maxBytes = Math.max(1, options.maxBytes ?? this.maxResultBytes)
    let table: Awaited<ReturnType<duckdb.AsyncDuckDBConnection['query']>>
    try {
      table = await this.guard(this.conn.query(sql), timeoutMs, 'duckdb.query')
    } catch (error) {
      if (error instanceof DuckDbError) throw error
      throw mapDuckError('engine.duckdb-query-failed', 'DuckDB 查询', error)
    }
    const fields = table.schema.fields
    const columns = fields.map((field) => field.name)
    const columnTypes = Object.fromEntries(
      fields.map((field) => [field.name, String(field.type)]),
    )
    const totalRows = table.numRows
    const rows: Record<string, unknown>[] = []
    let bytes = 0
    let truncated = false
    const array = table.toArray()
    for (let index = 0; index < array.length; index += 1) {
      if (rows.length >= maxRows) {
        truncated = true
        break
      }
      const raw = array[index]!.toJSON() as Record<string, unknown>
      const row: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(raw)) row[key] = normalizeValue(value)
      const rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8')
      if (bytes + rowBytes > maxBytes) {
        truncated = true
        break
      }
      bytes += rowBytes
      rows.push(row)
    }
    if (totalRows > rows.length) truncated = true
    return {
      sql,
      columns,
      columnTypes,
      rows,
      totalRows,
      truncated,
      elapsedMs: Math.round((performance.now() - start) * 10) / 10,
      bytes,
    }
  }

  async dropTable(name: string): Promise<void> {
    await this.query(`DROP TABLE IF EXISTS ${quoteIdentifier(name)}`)
  }

  async insertArrowIPC(
    name: string,
    ipc: Uint8Array,
    options: { create: boolean; timeoutMs?: number },
  ): Promise<{ elapsedMs: number; bytes: number }> {
    const start = performance.now()
    const timeoutMs = options.timeoutMs ?? this.timeoutMs
    if (!(ipc instanceof Uint8Array) || ipc.byteLength < 8) {
      fail(
        'engine.duckdb-insert-failed',
        'DuckDB Arrow 写入失败：IPC 数据为空或过短',
      )
    }
    const magic = new DataView(ipc.buffer, ipc.byteOffset, ipc.byteLength).getUint32(0, true)
    if (magic !== 0xffffffff) {
      fail(
        'engine.duckdb-insert-failed',
        'DuckDB Arrow 写入失败：IPC stream 头非法（缺少 continuation 标记）',
      )
    }
    try {
      await this.guard(
        this.conn.insertArrowFromIPCStream(ipc, { name, create: options.create }),
        timeoutMs,
        'duckdb.insertArrow',
      )
    } catch (error) {
      if (error instanceof DuckDbError) throw error
      throw mapDuckError('engine.duckdb-insert-failed', 'DuckDB Arrow 写入', error)
    }
    return {
      elapsedMs: Math.round((performance.now() - start) * 10) / 10,
      bytes: ipc.byteLength,
    }
  }

  private async withRegistrationLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.registrationTail
    const current = previous.then(fn, fn)
    this.registrationTail = current.then(
      () => undefined,
      () => undefined,
    )
    return current
  }

  private failClosed(code: string, message: string): DuckDbError {
    const wasClosed = this.closed
    this.closed = true
    if (!this.deathReason) this.deathReason = message
    if (!wasClosed) {
      this.warnings.push(`${code}:${message}`)
    }
    void this.adapter.terminate().catch(() => 0)
    return new DuckDbError(code, message)
  }

  private async executeRegisterSql(sql: string, label: string): Promise<void> {
    try {
      await this.guard(this.conn.query(sql), this.timeoutMs, label)
    } catch (error) {
      if (error instanceof DuckDbError) throw error
      throw mapDuckError('engine.duckdb-query-failed', 'DuckDB 注册 SQL', error)
    }
  }

  private async queryTableExistsOn(
    conn: duckdb.AsyncDuckDBConnection,
    table: string,
  ): Promise<boolean> {
    const escaped = escapeSqlLiteral(table)
    let result: Awaited<ReturnType<duckdb.AsyncDuckDBConnection['query']>>
    try {
      result = await this.guard(
        conn.query(
          `SELECT COUNT(*) AS n FROM duckdb_tables() WHERE table_name = '${escaped}'`,
        ),
        this.timeoutMs,
        'duckdb.table-exists',
      )
    } catch (error) {
      if (error instanceof DuckDbError) throw error
      throw mapDuckError('engine.duckdb-query-failed', 'DuckDB 表存在检查', error)
    }
    const first = result.toArray()[0] as
      | { toJSON?: () => Record<string, unknown> }
      | undefined
    const row = first?.toJSON?.() ?? {}
    return Number(row.n ?? 0) > 0
  }

  private async recoverConnection(
    table: string,
    tableExistedBefore: boolean | null,
  ): Promise<void> {
    if (this.closed || this.cleanupStarted) {
      fail(
        'engine.duckdb-closed',
        this.deathReason ? `DuckDB 引擎已关闭：${this.deathReason}` : 'DuckDB 引擎已关闭',
      )
    }
    const previous = this.conn
    await withTimeout(previous.close().catch(() => undefined), 500)
    let next: duckdb.AsyncDuckDBConnection
    try {
      next = await withTimeoutReject(
        this.db.connect(),
        this.timeoutMs,
        `DuckDB connection 重建超时（${this.timeoutMs}ms）`,
      )
    } catch (error) {
      throw this.failClosed(
        'engine.duckdb-recovery-failed',
        `DuckDB connection 重建失败：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    try {
      // 读写能力 verify：SELECT + 临时表 CREATE/DROP；不会留下持久对象。
      await this.guard(next.query('SELECT 1 AS n'), this.timeoutMs, 'duckdb.recovery-read')
      const probe = `__xlsx_recovery_probe_${Date.now().toString(36)}_${Math.floor(
        Math.random() * 1_000_000,
      ).toString(36)}`
      await this.guard(
        next.query(`CREATE TEMP TABLE "${probe}" (v INTEGER)`),
        this.timeoutMs,
        'duckdb.recovery-write',
      )
      await this.guard(
        next.query(`DROP TABLE IF EXISTS "${probe}"`),
        this.timeoutMs,
        'duckdb.recovery-write',
      )
      if (tableExistedBefore === true) {
        // 旧表必须仍然可查询；空表也能成功执行 LIMIT 1。
        await this.guard(
          next.query(`SELECT 1 AS ok FROM ${quoteIdentifier(table)} LIMIT 1`),
          this.timeoutMs,
          'duckdb.recovery-old-table',
        )
      } else if (tableExistedBefore === false) {
        const exists = await this.queryTableExistsOn(next, table)
        if (exists) {
          await withTimeout(
            next.query(`DROP TABLE IF EXISTS ${quoteIdentifier(table)}`).catch(() => undefined),
            500,
          )
          throw new Error(`注册失败回滚后仍存在残留表：${table}`)
        }
      }
    } catch (error) {
      await withTimeout(next.close().catch(() => undefined), 500)
      if (this.closed) throw error
      throw this.failClosed(
        'engine.duckdb-recovery-failed',
        `DuckDB connection 恢复校验失败：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    this.conn = next
    this.warnings.push('engine.duckdb-connection-recovered')
  }

  private async registerRelationLocked(
    relation: Relation,
    table: string,
    start: number,
    payload?: RelationRegistrationPayload,
  ): Promise<{
    table: string
    insertedRows: number
    batches: number
    chunks: number
    chunkRows: number[]
    chunkIpcBytes: number[]
    arrowBytes: number
    elapsedMs: number
    stageMs: RegistrationStageMs
  }> {
    if (this.closed) {
      fail(
        'engine.duckdb-closed',
        this.deathReason ? `DuckDB 引擎已关闭：${this.deathReason}` : 'DuckDB 引擎已关闭',
      )
    }
    if (relation.batches.length === 0) {
      fail('relation.empty', 'Relation 没有可注册的批次')
    }
    const stageMs: RegistrationStageMs = {
      prepareMs: 0,
      arrowBuildMs: 0,
      groupMs: 0,
      ipcEncodeMs: 0,
      dropMs: 0,
      beginMs: 0,
      insertMs: 0,
      commitMs: 0,
      rollbackMs: 0,
      recoveryMs: 0,
    }
    const excluded = new Set(relation.excludedRows)
    const select = relation.columns.map((column) => ({
      ordinal: column.ordinal,
      name: column.id,
    }))
    let rawRowBase = 0
    let created = false
    let insertedRows = 0
    let arrowBytes = 0
    let sourceBatches = 0
    let chunks = 0
    const chunkRowsList: number[] = []
    const chunkIpcBytesList: number[] = []
    let transactionStarted = false
    let workerTouched = false
    let tableExistedBefore: boolean | null = null
    try {
      workerTouched = true
      const tPrepare = performance.now()
      tableExistedBefore = await this.queryTableExistsOn(this.conn, table)
      stageMs.prepareMs += performance.now() - tPrepare

      const tBegin = performance.now()
      await this.executeRegisterSql('BEGIN TRANSACTION', 'duckdb.register-begin')
      transactionStarted = true
      stageMs.beginMs += performance.now() - tBegin

      const tDrop = performance.now()
      await this.executeRegisterSql(
        `DROP TABLE IF EXISTS ${quoteIdentifier(table)}`,
        'duckdb.register-drop',
      )
      stageMs.dropMs += performance.now() - tDrop

      let chunkBatches: arrow.RecordBatch[] = []
      let chunkSchema: arrow.Schema | null = null
      let chunkSchemaKey = ''
      let currentChunkRows = 0
      let currentChunkBytes = 0

      const flushChunk = async (): Promise<void> => {
        if (chunkBatches.length === 0 || !chunkSchema) return
        const tGroup = performance.now()
        // 合并已有 RecordBatch（共享 payload buffer），不从 ColumnarBatch 重建大表。
        const grouped = new arrow.Table(chunkSchema, chunkBatches)
        stageMs.groupMs += performance.now() - tGroup
        const tIpc = performance.now()
        const ipc = arrow.tableToIPC(grouped, 'stream')
        stageMs.ipcEncodeMs += performance.now() - tIpc
        // insertArrowFromIPCStream 会 transfer/detach ipc.buffer；长度必须在 insert 前记录。
        const ipcBytes = ipc.byteLength
        const tInsert = performance.now()
        await this.insertArrowIPC(table, ipc, {
          create: !created,
          timeoutMs: this.timeoutMs,
        })
        stageMs.insertMs += performance.now() - tInsert
        created = true
        chunks += 1
        arrowBytes += ipcBytes
        chunkRowsList.push(currentChunkRows)
        chunkIpcBytesList.push(ipcBytes)
        chunkBatches = []
        chunkSchema = null
        chunkSchemaKey = ''
        currentChunkRows = 0
        currentChunkBytes = 0
      }

      for (let batchIndex = 0; batchIndex < relation.batches.length; batchIndex += 1) {
        const batch = relation.batches[batchIndex]!
        const rawUtf8 = payload?.rawUtf8ByBatch[batchIndex]
        const batchAbsoluteStart = relation.source.range.startRow + rawRowBase
        const hasExcluded = relation.excludedRows.some(
          (row) => row >= batchAbsoluteStart && row < batchAbsoluteStart + batch.rowCount,
        )
        const tBuild = performance.now()
        const built = columnarBatchToArrowTable(batch, {
          ...(hasExcluded
            ? {
                rowFilter: (rowOffset: number) =>
                  !excluded.has(batchAbsoluteStart + rowOffset),
              }
            : {}),
          select,
          ...(rawUtf8 && rawUtf8.size > 0 ? { rawUtf8 } : {}),
        })
        stageMs.arrowBuildMs += performance.now() - tBuild
        sourceBatches += 1
        for (const recordBatch of built.table.batches) {
          const recordSchemaKey = schemaKey(recordBatch.schema)
          const estimate = estimateRecordBatchIpcBytes(recordBatch)
          if (chunkBatches.length > 0) {
            const schemaChanged = recordSchemaKey !== chunkSchemaKey
            const exceedsRows = currentChunkRows + recordBatch.numRows > this.registrationChunkRows
            const exceedsBytes = currentChunkBytes + estimate > this.registrationChunkBytes
            if (schemaChanged || exceedsRows || exceedsBytes) await flushChunk()
          }
          if (chunkBatches.length === 0) {
            chunkSchema = recordBatch.schema
            chunkSchemaKey = recordSchemaKey
            currentChunkRows = 0
            currentChunkBytes = 0
          }
          chunkBatches.push(recordBatch)
          currentChunkRows += recordBatch.numRows
          currentChunkBytes += estimate
          insertedRows += recordBatch.numRows
          // 到达任一上限立即结束当前 chunk；单个超限 RecordBatch 也允许独立成 chunk。
          if (
            currentChunkRows >= this.registrationChunkRows ||
            currentChunkBytes >= this.registrationChunkBytes
          ) {
            await flushChunk()
          }
        }
        rawRowBase += batch.rowCount
      }
      await flushChunk()
      if (!created) {
        fail('relation.empty', 'Relation 没有可注册的批次')
      }
      const tCommit = performance.now()
      await this.executeRegisterSql('COMMIT', 'duckdb.register-commit')
      transactionStarted = false
      stageMs.commitMs += performance.now() - tCommit
      return {
        table,
        insertedRows,
        batches: sourceBatches,
        chunks,
        chunkRows: chunkRowsList,
        chunkIpcBytes: chunkIpcBytesList,
        arrowBytes,
        elapsedMs: Math.round((performance.now() - start) * 10) / 10,
        stageMs,
      }
    } catch (error) {
      // 保留既有错误契约：DB/worker 错误已是 DuckDbError；Arrow 构建等本地
      // 错误保持原始 code（如 xrb1-arrow.invalid-batch），不伪装成 DB 错误。
      const original = error
      if (this.closed || !workerTouched) throw original
      if (transactionStarted) {
        const tRollback = performance.now()
        try {
          await this.guard(
            this.conn.query('ROLLBACK'),
            Math.min(this.timeoutMs, 5000),
            'duckdb.rollback',
          )
        } catch {
          /* rollback 失败也继续尝试 connection 恢复 */
        }
        stageMs.rollbackMs += performance.now() - tRollback
        transactionStarted = false
      }
      if (this.closed) throw original
      const tRecovery = performance.now()
      try {
        await this.recoverConnection(table, tableExistedBefore)
        stageMs.recoveryMs += performance.now() - tRecovery
      } catch (recoveryError) {
        throw recoveryError
      }
      throw original
    }
  }

  /**
   * 把 Relation 注册为 DuckDB 表（表名=relation.name，列名=稳定内部列 ID）。
   * 按行数+字节双上限合并已有 RecordBatch 为 IPC chunk；事务原子替换；
   * per-engine 注册串行化；失败时回滚并重建 connection，无法恢复则 fail closed。
   * 自动剔除 excludedRows（表头/汇总行）与项目外系统列（styleIndex）。
   */
  async registerRelation(
    relation: Relation,
    payload?: RelationRegistrationPayload,
  ): Promise<{
    table: string
    insertedRows: number
    batches: number
    chunks: number
    chunkRows: number[]
    chunkIpcBytes: number[]
    arrowBytes: number
    elapsedMs: number
    stageMs: RegistrationStageMs
  }> {
    const start = performance.now()
    const table = relation.name
    if (!table) fail('relation.invalid-name', 'Relation 名称为空')
    validateRegistrationPayloadForRelation(relation, payload)
    return this.withRegistrationLock(() =>
      this.registerRelationLocked(relation, table, start, payload),
    )
  }

  async close(): Promise<void> {
    if (this.cleanupStarted) return
    this.cleanupStarted = true
    const wasClosed = this.closed
    this.closed = true
    // 超时/崩溃时 worker 已终止：conn.close 会永远等不到回包，跳过并直接清理 worker/db。
    if (!wasClosed) {
      await withTimeout(this.conn.close().catch(() => undefined), 500)
    }
    await withTimeout(this.adapter.terminate().catch(() => 0), 500)
    await withTimeout(this.db.terminate().catch(() => undefined), 500)
  }

  /** 测试/诊断：模拟 worker 崩溃（不经过 close 的 closing 标记）。 */
  async crashWorkerForTest(): Promise<void> {
    await this.adapter.worker.terminate().catch(() => undefined)
  }
}
