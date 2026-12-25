// ─── 引擎传输抽象 ─────────────────────────────────────────────────────
//
// 唯一实现是 `wasm`（worker_threads + node:wasi，见 wasm.ts）。
// 不引入任何原生二进制；把调用/超时/临时区这一面抽象出来，
// 调用方（sessions/wasm-read/page/gateway）不依赖具体实现。

export type EngineKind = 'wasm'

export interface EngineInvokeOptions {
  /** 请求超时（毫秒）；缺省按 `limits.timeoutForCommand(request.command)`。 */
  timeoutMs?: number
}

export interface EngineTransport {
  readonly kind: EngineKind
  readonly tempDir: string
  /** true=调用不阻塞主线程（worker）；false=进程内同步 WASM（回退路径）。 */
  readonly background?: boolean
  /** 协议版本（宿主启动时断言）。 */
  protocolVersion(): number
  /** XRB1 导出 ABI 版本；0 = 旧 wasm 无导出能力。 */
  exportAbiVersion?(): number
  /** 宿主路径 → guest 路径（只允许临时区内的文件）。 */
  guestPath(fileName: string): string
  /** 在临时区里落一个 guest 可见的文件，返回 guest 路径。 */
  writeTemp(fileName: string, content: string | Uint8Array): Promise<string>
  /** 发一个请求；`ok !== true` 时抛带 code 的错误（engine.* / command.*）。 */
  invoke<T = unknown>(
    request: Record<string, unknown>,
    opts?: EngineInvokeOptions,
  ): Promise<T>
  /**
   * 取下一帧 XRB1 二进制数据（Phase 0.5）。返回的 Uint8Array 是独立拷贝，
   * guest 内存已 wasi_free；调用方负责解码或 transfer。
   */
  exportNext?(
    exportId: string,
    maxBytes: number,
    opts?: EngineInvokeOptions,
  ): Promise<Uint8Array>
  /** 主动关闭传输（重置/卸载时调用；wasm worker 由 wasm.ts 另行终止）。 */
  close?(): void | Promise<void>
}
