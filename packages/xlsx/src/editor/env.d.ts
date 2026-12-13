/// <reference types="vite/client" />

declare module '*.md?raw' {
  const content: string
  export default content
}

import type { DesktopApi } from '../shared/desktop-api'
import type { ProjectApi } from '@genoffice/project-store'
import type { EditorBridge } from '@xlsx/page/bridge'
import type { SheetLike } from '@xlsx/shared/sheet-types'

/** 页面注入的启动数据（见 src/page/main.ts）。 */
export interface XlsxBoot {
  sessionId: string
  data: {
    name: string
    ref: string
    version: string
    size?: number
    sheets: SheetLike[]
    restoredFromRecovery?: boolean
  }
  epoch: number
  bytes?: Uint8Array
}

/** App.tsx 暴露给页面代理的编辑器句柄（P3 由 agent 桥使用）。 */
export interface XlsxProEditorBridge {
  hasWorkbook(): boolean
  context(): unknown
  readCells(addresses: string[], sheetId?: string): unknown
  sheets(): ReadonlyArray<{ id: string; name: string }>
  focusSheet(sheetId: string, address?: string): void
  /** 页面内查找（agent 用）：按 hashed-text 匹配可见单元格。 */
  findCells(
    sheetId: string | undefined,
    maxResults: number,
    test: (text: string) => boolean,
  ): unknown
  /** 页面内定位到区域（agent 用），>10k 单元格拒绝。 */
  selectRange(sheetId: string, range: string): Promise<{ ok: boolean; error?: string }>
  applyOps(ops: unknown[], dryRun: boolean): Promise<unknown>
  save(): Promise<{ ok: boolean; path?: string; error?: string }>
  docRev(): number
  structureEpoch(): number
  undo(): boolean
  undoDepth(): number
}

/**
 * 框架自带的拼写引擎（Electron 侧由 preload 从 webFrame 桥出来）。
 * 宿主没有提供时 SpellingDialog 显示 "不可用"，不会报错。
 */
interface NativeSpellBridge {
  isWordMisspelled(word: string): boolean
  getWordSuggestions(word: string): string[]
}

declare global {
  interface Window {
    readonly desktopApi: DesktopApi
    readonly projectApi: ProjectApi
    /** 框架的拼写引擎（Electron 由 preload 从 webFrame 桥出；页面桥未接时为空）。 */
    readonly nativeSpell?: NativeSpellBridge
    /** 编辑器唯一的 I/O 出口：取字节、保存、主题、脏态。 */
    __xlsxPlus?: EditorBridge
    /** 页面启动数据（见 src/page/main.ts）。 */
    __xlsxBoot?: XlsxBoot
    /** App.tsx 暴露给页面代理的编辑器句柄。 */
    __xlsxEditor?: XlsxProEditorBridge
  }
}

export {}
