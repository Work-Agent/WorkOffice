/**
 * 排版内核切换开关（批次 4 的第一步）。
 *
 * 新内核（行盒 `line-metrics-next.ts`、字体 `text-layout/font-rules`、表格
 * `table-layout/*`）已是默认；经 Word 探针 truth 验证（字体 130/130、表格
 * autofit 76/76、行盒 10/10 用例一致）。`?layoutKernel=legacy` 或
 * localStorage 可回退旧实现，用于紧急回滚与对照。
 *
 * 取值优先级：
 *   1. URL 查询参数 `?layoutKernel=next|legacy`（开发/回归用）
 *   2. localStorage `aidocs.layoutKernel`
 *   3. 默认 `next`
 *
 * 只在此处读环境，避免每个文件各写一份判断。
 */

export type LayoutKernel = 'legacy' | 'next'

const STORAGE_KEY = 'aidocs.layoutKernel'

/** 当前生效的内核；SSR / 测试环境读不到环境变量时默认 next */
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
  return 'next'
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
 * 表格列宽走 `table-layout/*`：76 条上游 Word autofit truth 全过；`?layoutKernel=legacy`
 * 可回退 `convert.ts` 里的旧实现（`pnpm -C packages/docx compare:kernels` 可并排看差异）。
 */
export function usesNextTableLayout(): boolean {
  return layoutKernel() === 'next'
}

/**
 * 行盒接缝是否走新内核（`line-box.ts` 的六个排版高度/几何函数）。
 *
 * `line-metrics-next` 的 10 个行盒用例与旧实现 0 差异；默认 next，
 * `?layoutKernel=legacy` 可回退旧实现。
 */
export function usesNextLineBox(): boolean {
  return layoutKernel() === 'next'
}

/**
 * 字体解析接缝是否走新内核（`text-layout/font-rules`）。
 *
 * 新内核字体链 / 行高因子经 130 条上游 Word truth 验证全过（旧实现 39/130）；
 * 默认 next，`?layoutKernel=legacy` 可回退。
 */
export function usesNextFonts(): boolean {
  return layoutKernel() === 'next'
}
