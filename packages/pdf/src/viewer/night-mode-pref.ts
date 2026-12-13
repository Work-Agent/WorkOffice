// ─── 夜间阅读偏好 ───────────────────────────────────────────────────
//
// 只反色页面位图（`.pdf-night .pdf-page-content canvas`），工具栏 / 侧栏
// 跟随 WorkStudio 主题。`auto` = 界面深色时开启（与上游默认一致）。
//
// 选择存在插件设置 `view.nightMode`（设置页与工具栏共用），不写 localStorage。

import { useEffect, useState } from 'react'
import type { NightModeChoice } from '../shared/settings'

export function uiThemeIsDark(): boolean {
  const attr = typeof document !== 'undefined' ? document.documentElement.dataset['theme'] : undefined
  if (attr === 'dark') return true
  if (attr === 'light') return false
  return globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false
}

/** 'auto' 跟随界面主题；'on' / 'off' 由用户显式指定。 */
export function resolveNightMode(choice: NightModeChoice, dark = uiThemeIsDark()): boolean {
  if (choice === 'on') return true
  if (choice === 'off') return false
  return dark
}

/** 工具栏按钮的三态循环：auto → on → off → auto。 */
export function nextNightMode(choice: NightModeChoice): NightModeChoice {
  return choice === 'auto' ? 'on' : choice === 'on' ? 'off' : 'auto'
}

/** 观察宿主主题变化（data-theme 属性 + 系统偏好）。 */
export function useUiThemeIsDark(): boolean {
  const [dark, setDark] = useState(uiThemeIsDark)
  useEffect(() => {
    const update = (): void => setDark(uiThemeIsDark())
    const observer = new MutationObserver(update)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    const media = globalThis.matchMedia?.('(prefers-color-scheme: dark)')
    media?.addEventListener('change', update)
    update()
    return () => {
      observer.disconnect()
      media?.removeEventListener('change', update)
    }
  }, [])
  return dark
}
