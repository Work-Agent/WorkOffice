import { existsSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const vendor = resolve(__dirname, '../../vendor/genoffice')

/** 与 scripts/build.mjs 同一份 GenOffice 源码映射：@pdf/* / @genoffice/*。 */
function genofficeSource(): Plugin {
  return {
    name: 'genoffice-source',
    enforce: 'pre',
    resolveId(source) {
      if (source.startsWith('@pdf/')) {
        const base = join(vendor, 'apps/pdf/src', source.slice('@pdf/'.length))
        for (const candidate of [
          `${base}.ts`,
          `${base}.tsx`,
          join(base, 'index.ts'),
          join(base, 'index.tsx'),
          base,
        ]) {
          if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
        }
        return null
      }
      if (!source.startsWith('@genoffice/')) return null
      const rest = source.slice('@genoffice/'.length)
      const slash = rest.indexOf('/')
      const pkg = slash < 0 ? rest : rest.slice(0, slash)
      const sub = slash < 0 ? '' : rest.slice(slash + 1)
      const base = join(vendor, 'packages', pkg, 'src', sub)
      for (const candidate of [
        `${base}.ts`,
        `${base}.tsx`,
        join(base, 'index.ts'),
        join(base, 'index.tsx'),
        base,
      ]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
      }
      return null
    },
  }
}

// PDF 查看器只复用 GenOffice 的纯函数（搜索 / 段落 / 大纲），不加载上游 App。
// CMaps / standard_fonts / wasm 由 scripts/build.mjs 复制到
// src/page/pdfjs（dev）与 dist/page/pdfjs（build）。
export default defineConfig({
  root: 'src/page',
  base: './',
  resolve: {
    alias: [
      {
        find: /^@pdf-renderer$/,
        replacement: join(__dirname, 'build/pdf/src/renderer'),
      },
      {
        find: /^@pdf-renderer\//,
        replacement: `${join(__dirname, 'build/pdf/src/renderer')}/`,
      },
    ],
  },
  plugins: [genofficeSource(), react()],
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
