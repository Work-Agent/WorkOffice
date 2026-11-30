/** 插件设置里的语言选择 → 编辑器 `Lang`。`auto` 按系统语言取第一种支持的。 */

import type { Lang } from '@genoffice/i18n'
import { currentSettings } from '@xlsx/shared/settings-store'

const SUPPORTED: readonly Lang[] = ['zh', 'en', 'ja', 'ko', 'fr', 'de', 'es']

export function langFromSettings(): Lang {
  const choice = currentSettings().locale
  if (choice !== 'auto') return choice as Lang
  const nav = (globalThis.navigator?.language ?? '').toLowerCase()
  for (const lang of SUPPORTED) if (nav.startsWith(lang)) return lang
  return 'zh'
}
