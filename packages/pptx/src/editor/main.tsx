// ─── GenOffice Slides 页面挂载 ─────────────────────────────────────────
//
// 只负责：语言 / 主题 / 字体 / React 挂载。
// 打开（load）、保存、助手请求都在 src/page/main.ts 里接线，
// 这样 editor 目录不出现任何宿主 I/O。

import './shims/buffer-global'

import React from 'react'
import { createRoot } from 'react-dom/client'
import { htmlDir, htmlLang, type Lang } from '@genoffice/i18n'
import { installScreenTips } from '@genoffice/ui'
import { App } from './App'
import { LocaleProvider, setModuleLang } from './i18n/locale'
import { langFromSettings } from './lang'
import { initSettings } from '../shared/settings-store'

import '@genoffice/ui/tokens.css'
import '@genoffice/ui/screentip.css'
import '@genoffice/ui/color-picker.css'
import '@genoffice/ui/dropdown.css'
import '@genoffice/ui/ribbon-collapse.css'
import '@genoffice/ui/markdown.css'
import './styles.css'

// Carlito 是 Calibri 的度量替代。打开时就开始拉字体：否则 canvas 先用 fallback 画一遍，
// 等 'loadingdone' 再整页重绘。Regular/Bold 覆盖绝大多数正文；斜体仍按需加载。
import carlitoBoldUrl from '../../../../vendor/genoffice/packages/ui/src/fonts/Carlito-Bold.ttf?url'
import carlitoRegularUrl from '../../../../vendor/genoffice/packages/ui/src/fonts/Carlito-Regular.ttf?url'

function preloadFont(href: string): void {
  const link = document.createElement('link')
  link.rel = 'preload'
  link.as = 'font'
  link.crossOrigin = 'anonymous'
  link.href = href
  document.head.append(link)
}
// 模块一求值就预载（page/main.ts 在启动时 import 本 chunk），与读文件/解析并行。
preloadFont(carlitoRegularUrl)
preloadFont(carlitoBoldUrl)

export async function mountEditor(): Promise<void> {
  const root = document.getElementById('root')
  if (!root) throw new Error('Missing application root.')

  const boot = window.__pptxProBoot
  // 插件设置（含语言）先到位：LocaleProvider 与 Ribbon 都按它初始化。
  await initSettings()
  const lang: Lang = langFromSettings()
  setModuleLang(lang)
  document.documentElement.lang = htmlLang(lang)
  document.documentElement.dir = htmlDir(lang)

  installScreenTips()

  createRoot(root).render(
    <React.StrictMode>
      <LocaleProvider initial={lang}>
        <App />
      </LocaleProvider>
    </React.StrictMode>,
  )

  if (!boot) console.warn('[pptx] boot 数据缺失：页面没有经过 pptx.load')
}
