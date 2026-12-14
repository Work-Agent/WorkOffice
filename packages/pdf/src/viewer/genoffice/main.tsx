// ─── GenOffice PDF renderer 入口（?viewer=genoffice） ────────────────
//
// 与上游 renderer/main.tsx 的差别只在“谁来提供宿主”：
//   - 上游：Electron preload 的 window.pdfApi
//   - 这里：src/viewer/genoffice/host.ts 把 __pdfBoot 投影成同一接口
//
// UI 组件本身来自 build/pdf/src/renderer（vendor + src/editor 覆盖），
// 这里不手写查看器，只负责挂载和主题/语言注入。

import { createRoot } from 'react-dom/client'
import App from '@pdf-renderer/App'
import { LocaleProvider } from '@pdf-renderer/i18n/locale'
import { currentSettings } from '../../shared/settings-store'
import { installPdfHost } from './host'

import '@genoffice/ui/tokens.css'
import '@genoffice/ui/screentip.css'
import '@genoffice/ui/color-picker.css'
import '@genoffice/ui/dropdown.css'
import '@genoffice/ui/ribbon-collapse.css'
import '@genoffice/ui/markdown.css'
import '@pdf-renderer/styles.css'
import './genoffice.css'

function fail(message: string): void {
  const root = document.getElementById('root')
  if (!root) return
  root.innerHTML = `<div style="padding:24px;color:#b91c1c;white-space:pre-wrap">${message}</div>`
}

export function startViewer(): void {
  const boot = window.__pdfBoot
  if (!boot) {
    fail('PDF 启动数据缺失：请从 WorkStudio 打开文档')
    return
  }
  installPdfHost(boot)
  // WorkStudio 不接 GenOffice AI 面板：默认关闭，后续 fork App 时再删入口。
  localStorage.setItem('genoffice-pdf-show-ai', '0')

  const locale = currentSettings().locale
  const initial = locale === 'en' ? 'en' : 'zh'
  document.documentElement.lang = initial === 'zh' ? 'zh-CN' : 'en'
  document.documentElement.dir = 'ltr'
  document.documentElement.dataset.theme =
    document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'

  document.querySelector<HTMLElement>('.ws-boot')?.remove()
  const root = document.getElementById('root')
  if (!root) {
    fail('缺少 #root')
    return
  }
  createRoot(root).render(
    <LocaleProvider initial={initial}>
      <App />
    </LocaleProvider>,
  )
}
