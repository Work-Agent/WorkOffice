import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// PDF 查看器不依赖 GenOffice 源码：页面只用 pdfjs-dist + React。
// CMaps / standard_fonts / wasm 由 scripts/build.mjs 复制到
// src/page/pdfjs（dev）与 dist/page/pdfjs（build）。
export default defineConfig({
  root: 'src/page',
  base: './',
  plugins: [react()],
  esbuild: { jsx: 'automatic' },
  optimizeDeps: { esbuildOptions: { jsx: 'automatic' } },
  build: {
    outDir: '../../dist/page',
    emptyOutDir: true,
    target: 'chrome140',
    assetsInlineLimit: 0,
    rollupOptions: {
      // 内容页 + 设置页；设置页产物是 dist/page/settings/index.html，
      // 清单 workstudio.pages.settings 指它，脚本仍落在共用的 assets/。
      input: {
        content: resolve(__dirname, 'src/page/index.html'),
        settings: resolve(__dirname, 'src/page/settings/index.html'),
      },
    },
  },
})
