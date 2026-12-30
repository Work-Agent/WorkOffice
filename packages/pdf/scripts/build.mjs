#!/usr/bin/env node
// PDF 插件构建：
//   1. esbuild src/engine/{index,text}.ts → dist/engine.js + dist/text.js
//      （code splitting；text.js 由 worker_threads 动态加载）
//   2. 复制 pdfjs 的 fake worker → dist/pdf.worker.mjs
//   3. 从 definePlugin 生成 commands.json / api.json / api.d.ts
//   4. esbuild 纯函数 → dist/shared/*.mjs（node --test 用）
//   5. vite build → dist/page/**
//   6. 复制 pdfjs cmaps / standard_fonts / wasm / iccs → dist/page/assets/pdfjs
//
// 参数：
//   --engine-only  只构建 engine + text + worker + 静态描述
//   --page-only    只构建页面（仍复制静态资源）
//   --assets-only  只复制静态资源到 src/page/assets（vite dev 用）
//   --shared-only  只构建 dist/shared（测试用）

import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { writeBuildInfo as writeBuildInfoFile } from '../../../scripts/build-info.mjs'
import { ocrAssets, ocrNotices, pdfiumAssets, textEditAssets } from './ocr-assets.mjs'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(pkgRoot, '../..')
const vendor = join(repoRoot, 'vendor/genoffice')
const require = createRequire(import.meta.url)

/**
 * GenOffice 源码解析（与 vite / tsconfig 同一份映射）：
 *   @pdf/<path>      → vendor/genoffice/apps/pdf/src/<path>
 *   @genoffice/<pkg> → vendor/genoffice/packages/<pkg>/src/index.ts
 *
 * PDF 只复用纯函数（搜索索引 / 段落聚类 / 标题大纲），不 import 上游
 * renderer 的 App / AI 面板，也不复制文件。
 */
function genofficeSource() {
  return {
    name: 'genoffice-source',
    setup(build) {
      build.onResolve({ filter: /^@pdf\// }, (args) => {
        const base = join(vendor, 'apps/pdf/src', args.path.slice('@pdf/'.length))
        for (const candidate of [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx'), base]) {
          try {
            if (statSync(candidate).isFile()) return { path: candidate }
          } catch {
            /* try next */
          }
        }
        return null
      })
      build.onResolve({ filter: /\/wasm-path$/ }, (args) => {
        if (!/apps[\\/]pdf[\\/]src[\\/]main/.test(args.importer)) return null
        return { path: join(pkgRoot, 'src/engine/wasm-path.ts') }
      })
      build.onResolve({ filter: /^electron$/ }, (args) => {
        if (!/apps[\\/]pdf[\\/]src[\\/]main/.test(args.importer)) return null
        return { path: join(pkgRoot, 'src/engine/electron-shim.ts') }
      })
      build.onResolve({ filter: /^@genoffice\// }, (args) => {
        const rest = args.path.slice('@genoffice/'.length)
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
          try {
            if (statSync(candidate).isFile()) return { path: candidate }
          } catch {
            /* try next */
          }
        }
        return null
      })
    },
  }
}
const args = process.argv.slice(2)
const has = (flag) => args.includes(flag)
const engineOnly = has('--engine-only')
const pageOnly = has('--page-only')
const assetsOnly = has('--assets-only')
const sharedOnly = has('--shared-only')

function resolvePdfjsDist() {
  const candidates = [
    join(repoRoot, 'node_modules/pdfjs-dist'),
    join(pkgRoot, 'node_modules/pdfjs-dist'),
  ]
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'package.json'))) return candidate
  }
  throw new Error('找不到 pdfjs-dist：请先运行 pnpm install')
}

function copyDir(from, to) {
  if (!existsSync(from)) return
  mkdirSync(dirname(to), { recursive: true })
  cpSync(from, to, {
    recursive: true,
    // 运行时不需要 sourcemap，zip 体积也小一半。
    filter: (file) => !file.endsWith('.map'),
  })
}

function copyPdfjsAssets(targetPage) {
  const dist = resolvePdfjsDist()
  const out = join(targetPage, 'assets', 'pdfjs')
  rmSync(out, { recursive: true, force: true })
  for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
    copyDir(join(dist, dir), join(out, dir))
  }
  console.log(`copied pdfjs assets → ${out}`)
}

function copyPageAssets(targetPage) {
  copyPdfjsAssets(targetPage)
  copyOcrAssets(targetPage)
}

function copyOcrAssets(targetPage) {
  const out = join(targetPage, 'assets', 'ocr')
  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  for (const [pkg, input, output] of ocrAssets) {
    const root = dirname(require.resolve(`${pkg}/package.json`))
    cpSync(join(root, input), join(out, output))
  }
  for (const [input, output] of ocrNotices) {
    cpSync(join(pkgRoot, 'scripts', input), join(out, output))
  }
  // The viewer loads this glue as a classic worker script. Node loads the same file as CommonJS.
  writeFileSync(join(out, 'package.json'), '{"type":"commonjs"}\n')
}

function copyPdfiumAssets() {
  const root = dirname(dirname(require.resolve('@embedpdf/pdfium/pdfium.wasm')))
  const out = join(pkgRoot, 'dist/ocr')
  mkdirSync(out, { recursive: true })
  for (const [input, output] of pdfiumAssets) cpSync(join(root, input), join(out, output))
  // 文字编辑的字体子集化（CJK / 新字形）用 hb-subset.wasm；随引擎产物分发。
  try {
    const hbRoot = dirname(require.resolve('harfbuzzjs/package.json'))
    for (const [pkgName, input, output] of textEditAssets) {
      if (pkgName !== 'harfbuzzjs') continue
      cpSync(join(hbRoot, input), join(out, output))
    }
  } catch {
    console.warn('pdf: harfbuzzjs 未安装，CJK 文本编辑将只能复用原字体已有字形')
  }
}

function copyPdfjsWorker() {
  const dist = resolvePdfjsDist()
  mkdirSync(join(pkgRoot, 'dist'), { recursive: true })
  cpSync(join(dist, 'legacy/build/pdf.worker.mjs'), join(pkgRoot, 'dist/pdf.worker.mjs'))
  console.log('copied pdf.worker.mjs → dist/pdf.worker.mjs')
}

async function buildEngine() {
  mkdirSync(join(pkgRoot, 'dist'), { recursive: true })
  await build({
    entryPoints: {
      engine: join(pkgRoot, 'src/engine/index.ts'),
      text: join(pkgRoot, 'src/engine/text.ts'),
    },
    outdir: join(pkgRoot, 'dist'),
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    entryNames: '[name]',
    chunkNames: 'chunks/[name]-[hash]',
    sourcemap: false,
    logLevel: 'info',
    legalComments: 'none',
    plugins: [genofficeSource()],
  })
  copyPdfjsWorker()
  if (engineOnly) copyOcrAssets(join(pkgRoot, 'dist/page'))
  copyPdfiumAssets()
  console.log('built dist/engine.js + dist/text.js')
  const generator = await import(
    `${pathToFileURL(join(pkgRoot, 'scripts/gen-commands.mjs')).href}?v=${Date.now()}`
  )
  await generator.generate?.()
}

/** 测试与诊断入口：dist/shared/** 不进安装包（pack.mjs 会跳过）。 */
async function buildShared() {
  const entries = {
    'pdf-meta': 'src/shared/pdf-meta.ts',
    chunk: 'src/shared/chunk.ts',
    print: 'src/shared/print.ts',
    'render-policy': 'src/shared/render-policy.ts',
    layout: 'src/shared/layout/index.ts',
    'text-fold': 'src/shared/text-fold.ts',
    geometry: 'src/viewer/geometry.ts',
    search: 'src/viewer/search.ts',
    'ocr-text': 'src/shared/ocr-text.ts',
    'ocr-contract': 'src/shared/ocr-contract.ts',
    'ocr-policy': 'src/shared/ocr-policy.ts',
    'ocr-text-rules': 'src/shared/ocr-text-rules.ts',
    'ocr-dpi': 'src/shared/ocr-dpi.ts',
    'find-entry': 'src/shared/find-entry.ts',
    'page-cache': 'src/viewer/page-cache.ts',
    spread: 'src/viewer/spread.ts',
    'heading-outline': 'src/viewer/heading-outline.ts',
    'unread-chars': 'src/shared/unread-chars.ts',
    radicals: 'src/shared/radicals.ts',
    'key-nav': 'src/viewer/keyNav.ts',
    'view-state': 'src/viewer/view-state.ts',
    'page-entry': 'src/shared/layout/page-entry.ts',
    'rule-geom': 'src/shared/rule-geom.ts',
    'layout-tables': 'src/shared/layout/tables.ts',
    annotations: 'src/shared/edit/annotations.ts',
    attachments: 'src/shared/edit/attachments.ts',
    compare: 'src/shared/edit/compare.ts',
    'saved-annotations': 'src/shared/edit/saved-annotations.ts',
    'ocr-bake': 'src/shared/edit/ocr-bake.ts',
    'edit-state': 'src/shared/edit/edit-state.ts',
    'color-presets': 'src/shared/edit/color-presets.ts',
    stamps: 'src/shared/edit/stamps.ts',
    'text-wrap': 'src/shared/edit/text-wrap.ts',
    measure: 'src/shared/edit/measure.ts',
    'redact-patterns': 'src/shared/edit/redact-patterns.ts',
    'form-detect': 'src/shared/edit/form-detect.ts',
    'static-form-fill': 'src/shared/edit/static-form-fill.ts',
    'page-ops': 'src/shared/edit/page-ops.ts',
    'page-layout': 'src/shared/edit/page-layout.ts',
    'edit-apply': 'src/shared/edit/edit-apply.ts',
    'image-bake': 'src/shared/edit/image-bake.ts',
    bates: 'src/shared/edit/bates.ts',
    metadata: 'src/shared/edit/metadata.ts',
    'save-map': 'src/viewer/genoffice/save-map.ts',
  }
  const outdir = join(pkgRoot, 'dist/shared')
  mkdirSync(outdir, { recursive: true })
  await build({
    entryPoints: Object.fromEntries(
      Object.entries(entries).map(([name, file]) => [name, join(pkgRoot, file)]),
    ),
    outdir,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    // 编辑层复用 pdf-lib（页面 / engine / 测试同一份实现）；测试从
    // 仓库 node_modules 解析，不打进 dist/shared。
    external: ['pdf-lib'],
    logLevel: 'warning',
    plugins: [genofficeSource()],
    entryNames: '[name]',
    outExtension: { '.js': '.mjs' },
  })
}

function syncRenderer() {
  execFileSync(process.execPath, [join(pkgRoot, 'scripts/sync-renderer.mjs')], {
    cwd: pkgRoot,
    stdio: 'inherit',
  })
}

function buildPage() {
  syncRenderer()
  execFileSync('pnpm', ['exec', 'vite', 'build'], {
    cwd: pkgRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
}

/**
 * 产物指纹。只在全量构建写：`--engine-only` / `--shared-only` 是测试入口，
 * 跑测试不该改写“这份 dist 是哪份源码”的答案。
 *
 * PDF 现在通过 src/shared/vendor.ts 复用 GenOffice PDF 的纯函数，
 * 指纹同时记录本仓库 commit 与 vendor commit。
 */
function writeBuildInfo() {
  const info = writeBuildInfoFile({ pkgRoot, repoRoot, vendorUsed: true })
  console.log(
    `build info: ${info.version} ${info.repoCommit.slice(0, 8)}${info.dirty ? '+dirty' : ''} dist ${info.distHash.slice(0, 12)}`,
  )
}

function assertDist() {
  const required = [
    'dist/engine.js',
    'dist/text.js',
    'dist/pdf.worker.mjs',
    'dist/page/index.html',
    'dist/page/assets/pdfjs/cmaps',
    'dist/page/assets/pdfjs/standard_fonts',
    'dist/page/assets/pdfjs/wasm',
    'dist/page/assets/pdfjs/iccs',
    ...ocrAssets.map(([, , name]) => `dist/page/assets/ocr/${name}`),
    ...ocrNotices.map(([, name]) => `dist/page/assets/ocr/${name}`),
    'dist/page/assets/ocr/package.json',
    ...pdfiumAssets.map(([, name]) => `dist/ocr/${name}`),
    'commands.json',
  ]
  for (const file of required) {
    if (!existsSync(join(pkgRoot, file))) throw new Error(`构建产物缺失：${file}`)
  }
  // 旧 URA 注册面不应再出现。
  if (existsSync(join(pkgRoot, 'dist/ura.js'))) {
    throw new Error('产物不应该包含 dist/ura.js（PDF 已迁到 SDK 契约）')
  }
  if (existsSync(join(pkgRoot, 'dist/pdf.worker.min.mjs'))) {
    throw new Error('产物不应该包含 dist/pdf.worker.min.mjs')
  }
}

async function main() {
  if (assetsOnly) {
    copyPageAssets(join(pkgRoot, 'src/page'))
    return
  }
  if (sharedOnly) {
    await buildShared()
    return
  }
  // 全量构建先清 dist：避免旧的 engine chunk / page 资产混进安装包。
  if (!engineOnly && !pageOnly) {
    rmSync(join(pkgRoot, 'dist'), { recursive: true, force: true })
  }
  if (!pageOnly) await buildEngine()
  if (engineOnly) return
  if (!pageOnly) await buildShared()
  buildPage()
  copyPageAssets(join(pkgRoot, 'dist/page'))
  writeBuildInfo()
  assertDist()
  console.log('pdf build complete')
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
