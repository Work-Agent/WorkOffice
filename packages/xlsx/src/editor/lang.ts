/** 插件设置里的语言选择 → 编辑器 `Lang`。`auto` 跟随系统语言。 */

import { normalizeLang, type Lang } from '@genoffice/i18n'
import { currentSettings } from '@xlsx/shared/settings-store'

export function langFromSettings(): Lang {
  const choice = currentSettings().locale
  if (choice !== 'auto') return choice as Lang
  // 归一化交给 SDK：它处理 zh-Hant/zh-TW、`in`(印尼旧码)、`iw`(希伯来旧码)
  // 这些 navigator 里还会出现的写法。没有 navigator 时沿用中文默认。
  const nav = (globalThis.navigator?.language ?? '').trim()
  if (nav === '') return 'zh'
  return normalizeLang(nav)
}
