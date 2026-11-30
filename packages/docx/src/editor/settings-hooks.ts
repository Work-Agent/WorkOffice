/**
 * 编辑器订阅插件设置的 React 入口。
 *
 * 设置存在宿主 `<pluginId>/settings`，页面启动时读一次并跟着发布，
 * 这里把 store 包成 `useSyncExternalStore`，编辑器的默认值与间隔随设置页即时生效。
 */

import { useSyncExternalStore } from 'react'
import { currentSettings, onSettingsChange } from '../shared/settings-store'

const subscribe = (listener: () => void): (() => void) => onSettingsChange(listener)

export function usePluginSettings() {
  return useSyncExternalStore(subscribe, currentSettings, currentSettings)
}
