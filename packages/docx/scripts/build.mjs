#!/usr/bin/env node
// docx 构建：esbuild 引擎 → workstudio-plugin 等价的 commands.json → vite 页面。
import { statSync } from 'node:fs'
import { build } from 'esbuild'
import { copyFile, mkdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { writeBuildInfo } from '../../../scripts/build-info.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const vendor = resolve(root, '../../vendor/genoffice')
const argv = process.argv.slice(2)
const engineOnly = argv.includes('--engine-only')
const pageOnly = argv.includes('--page-only')

/**
 * GenOffice 源码映射：`@genoffice/<pkg>[/<sub>]` → vendor 的 TypeScript 源码。
 *
 * 引擎只多引 `@genoffice/doc2docx`（旧版 .doc 导入）及其依赖
 * `@genoffice/compound-file`；页面构建仍走 vite.config.ts 里的同一套映射。
 */
function genofficeSource() {
  return {
    name: 'genoffice-source',
    setup(build) {
      build.onResolve({ filter: /^@genoffice\// }, (args) => {
        const rest = args.path.slice('@genoffice/'.length)
        const slash = rest.indexOf('/')
        const pkg = slash < 0 ? rest : rest.slice(0, slash)
        const sub = slash < 0 ? '' : rest.slice(slash + 1)
        const base = join(vendor, 'packages', pkg, 'src', sub)
        for (const candidate of [
          base,
          `${base}.ts`,
          `${base}.tsx`,
          join(base, 'index.ts'),
          join(base, 'index.tsx'),
        ]) {
          try {
            if (statSync(candidate).isFile()) return { path: candidate }
          } catch {
            // 继续试下一个后缀
          }
        }
        return null
      })
    },
  }
}

const NODE = {
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: false,
  logLevel: 'info',
  legalComments: 'none',
  plugins: [genofficeSource()],
}

async function buildEngine() {
  await mkdir(join(root, 'dist'), { recursive: true })
  await build({
    ...NODE,
    entryPoints: [join(root, 'src/engine/index.ts')],
    outfile: join(root, 'dist/engine.js'),
  })
  await copyFile(join(root, 'assets/seed.docx'), join(root, 'dist/seed.docx'))
  // HWP 二进制（.hwp）经 @rhwp/core 的 wasm 转换：运行时 hwp2docx 用
  // createRequire(import.meta.url).resolve('@rhwp/core/rhwp_bg.wasm') 找它，
  // 插件 zip 不带 node_modules，所以把 wasm + package.json 放进 dist 下随包分发。
  try {
    const rhwpRoot = dirname(require.resolve('@rhwp/core/package.json'))
    const outDir = join(root, 'dist/node_modules/@rhwp/core')
    await mkdir(outDir, { recursive: true })
    await copyFile(join(rhwpRoot, 'rhwp_bg.wasm'), join(outDir, 'rhwp_bg.wasm'))
    await copyFile(join(rhwpRoot, 'package.json'), join(outDir, 'package.json'))
  } catch {
    console.warn('docx: @rhwp/core 未安装，.hwp 二进制导入不可用（.hwpx 不受影响）')
  }
  console.log('built dist/engine.js + seed.docx')
  const generator = await import(pathToFileURL(join(root, 'scripts/gen-commands.mjs')).href)
  void generator
}

async function buildPage() {
  const vite = await import('vite')
  await vite.build({ configFile: join(root, 'vite.config.ts') })
  console.log('built dist/page')
}

if (pageOnly) {
  await buildPage()
} else if (engineOnly) {
  await buildEngine()
} else {
  await rm(join(root, 'dist'), { recursive: true, force: true })
  await buildEngine()
  await buildPage()
  writeBuildInfo({ pkgRoot: root, repoRoot: resolve(root, '../..'), vendorUsed: true })
}
