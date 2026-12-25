// ─── 打开进度事件（引擎 → 页面启动进度条）─────────────────────────────
//
// 通过既有的 `<pluginId>/events` 广播（`scope.events.emit`），不改 SDK/宿主：
//   prepare               读取/物化前
//   materialize-csv-read  CSV 第一遍：量行列
//   materialize-csv-write CSV 第二遍 + 压缩成 XLSX 基线
//   engine-open           引擎打开/建索引（wasm 单线程可能耗时数秒）
//   engine-ready          元数据就绪，页面可准备界面
//
// 页面启动早期（React 挂载前）订阅 `xlsx/events`，按 ref 认领自己的进度。

import { getScope } from './scope'

export type OpenProgressPhase =
  | 'prepare'
  | 'materialize-csv-read'
  | 'materialize-csv-write'
  | 'sort'
  | 'engine-open'
  | 'engine-ready'

export interface OpenProgressPayload {
  readonly ref: string
  readonly phase: OpenProgressPhase
  readonly fraction: number
  readonly at: number
}

export function emitOpenProgress(
  ref: string,
  phase: OpenProgressPhase,
  fraction: number,
): void {
  try {
    const scope = getScope() as unknown as {
      events?: { emit?: (name: string, data?: unknown) => void }
    }
    if (typeof scope?.events?.emit !== 'function') return
    const clamped = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0))
    const payload: OpenProgressPayload = { ref, phase, fraction: clamped, at: Date.now() }
    scope.events.emit('open-progress', payload)
  } catch {
    /* 未激活/资源 worker：无进度通道，静默 */
  }
}
