/**
 * 排版内核切换开关（批次 4 的第一步）。
 *
 * 新内核（`line-metrics-next.ts` / `text-layout/*` / `table-layout/*` /
 * `next-pagination/*`）已经在仓库里，但默认**不生效**：渲染路径仍走旧实现。
 * 这个模块只负责回答“某个接缝要不要走新内核”，让切换是一个可回滚的开关，
 * 而不是一次性改 import。
 *
 * 取值优先级：
 *   1. URL 查询参数 `?layoutKernel=next`（开发/回归用）
 *   2. localStorage `aidocs.layoutKernel`
 *   3. 默认 `legacy`
 *
 * 只在此处读环境，避免每个文件各写一份判断。
 */

export type LayoutKernel = 'legacy' | 'next'

const STORAGE_KEY = 'aidocs.layoutKernel'

/** 当前生效的内核；SSR / 测试环境读不到环境变量时回落 legacy */
export function layoutKernel(): LayoutKernel {
  try {
    const fromUrl =
      typeof location !== 'undefined'
        ? new URLSearchParams(location.search).get('layoutKernel')
        : null
    if (fromUrl === 'next' || fromUrl === 'legacy') return fromUrl
    const stored = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null
    if (stored === 'next' || stored === 'legacy') return stored
  } catch {
    /* 私有模式 / 无 DOM：用默认值 */
  }
  return 'legacy'
}

/** 显式设置（开发工具、测试用）；传 null 清除偏好 */
export function setLayoutKernel(kernel: LayoutKernel | null): void {
  try {
    if (kernel === null) localStorage.removeItem(STORAGE_KEY)
    else localStorage.setItem(STORAGE_KEY, kernel)
  } catch {
    /* 私有模式：本次会话内不生效，下次启动仍旧默认 */
  }
}

/**
 * 表格列宽接缝是否走新内核（`table-layout/*`）。
 *
 * 这是批次 4 里风险最低、最容易验证的一处：`table-layout` 的
 * `expandAutofitColWidths` 与 `convert.ts` 里的旧实现同签名，
 * `pnpm -C packages/docx compare:kernels` 能并排看差异。
 * 其余接缝（行盒 / 分页 / 字体 CSS）等 golden 语料就位后再开。
 */
export function usesNextTableLayout(): boolean {
  return layoutKernel() === 'next'
}

/**
 * 行盒接缝是否走新内核（`line-box.ts` 的六个排版高度/几何函数）。
 *
 * `compare:kernels` 的 10 个行盒用例与旧实现 0 差异；字体链（17/20 有差异）
 * 与表格列宽（3/4 有差异）仍等 golden 语料，所以默认仍是 legacy。
 */
export function usesNextLineBox(): boolean {
  return layoutKernel() === 'next'
}

/**
 * 字体解析接缝是否走新内核（`text-layout/font-rules`）。
 *
 * 新内核字体链 / 行高因子与旧实现 20 个样本里 17 个有差异，默认仍走 legacy；
 * 打开开关后 `font-seam.ts` 把两边共有的字体函数切到新内核。
 */
export function usesNextFonts(): boolean {
  return layoutKernel() === 'next'
}
