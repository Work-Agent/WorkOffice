import { createRoot } from 'react-dom/client'
import { App } from './App'
import './styles.css'

/**
 * 挂载查看器。
 *
 * 入口 `page/main.ts` 在 boot 一开始就 `import('../viewer/main')`，让这份
 * 725KB 的 chunk 与 IPC 读文件并行下载/解析；`__pdfBoot` 就绪后再调用这里，
 * 避免 App 在 boot 数据之前渲染。
 */
export function startViewer(): void {
  const container = document.getElementById('root')
  if (!container) throw new Error('页面缺少 #root 容器')
  createRoot(container).render(<App />)
}
