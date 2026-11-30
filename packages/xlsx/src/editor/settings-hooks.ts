/**
 * 编辑器订阅插件设置的 React 入口（与 docx 同构）。
 */

import { useSyncExternalStore } from 'react'
import { currentSettings, onSettingsChange } from '@xlsx/shared/settings-store'

const subscribe = (listener: () => void): (() => void) => onSettingsChange(listener)

export function usePluginSettings() {
  return useSyncExternalStore(subscribe, currentSettings, currentSettings)
}
