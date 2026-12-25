/**
 * 构建：
 *   dist/engine.js           definePlugin（Node ESM，SDK 与网关打进 bundle）
 *   dist/page/**             vite 页面（?ref= 启动）
 *   dist/seed.xlsx           空白工作簿模板（新建用）
 *   commands.json / api.*    workstudio-plugin 从 definePlugin 抽取
 */

import { existsSync } from 'node:fs'
import { mkdir, copyFile, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { buildPlugin } from '@work-studio/sdk/build'
import { esbuildGenoffice } from './genoffice-resolve.mjs'
import { writeBuildInfo } from '../../../scripts/build-info.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const engineOnly = argv.includes('--engine-only')
const pageOnly = argv.includes('--page-only')

/**
 * wasm 引擎就位，见 scripts/ensure-wasm.mjs：
 *   默认 XLSX_ENGINE_WASM=auto —— 先拿 wasm.lock.json 固定的产物（缓存 / 下载），
 *   拿不到再用 Rust 源码编译（编译器版本见 wasm.lock.json 的 compile.rustc）。
 *   XLSX_ENGINE_WASM=off / --no-wasm 跳过；XLSX_REQUIRE_WASM=1 拿不到就失败。
 */
async function ensureWasm() {
  if (argv.includes('--no-wasm')) return
  const { spawnSync } = await import('node:child_process')
  const args = [join(root, 'scripts/ensure-wasm.mjs')]
  if (process.env['XLSX_REQUIRE_WASM'] === '1') args.push('--require')
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' })
  if (result.status !== 0) throw new Error('wasm 引擎缺失（node scripts/ensure-wasm.mjs 重试）')
}

async function buildEngine() {
  await mkdir(join(root, 'dist'), { recursive: true })
  await ensureWasm()
  await build({
    entryPoints: [join(root, 'src/engine/index.ts')],
    outfile: join(root, 'dist/engine.js'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    external: ['node:*'],
    // 有些 CommonJS 依赖（officecrypto-tool → crypto-js）会在运行时 require('crypto')；
    // ESM 输出里没有 require，注入一个 createRequire 让它们走 Node 原生模块。
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
    plugins: [esbuildGenoffice()],
    logLevel: 'info',
  })
  await copyFile(join(root, 'assets/seed.xlsx'), join(root, 'dist/seed.xlsx'))
  // wasm 引擎的工作线程入口：`wasm.ts` 把同步 WASI 调用放进这个线程，
  // 不在 Electron 主进程里阻塞事件循环（大文件 open/read_range 能卡几十秒）。
  await build({
    entryPoints: [join(root, 'src/engine/wasm-worker.ts')],
    outfile: join(root, 'dist/wasm-worker.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    external: ['node:*'],
    logLevel: 'info',
  })
  await copyDuckDbAssets()
}

/**
 * Phase 2 分析引擎资产：DuckDB-Wasm（独立 worker 协议脚本 + MVP wasm）。
 * 写到 dist/duckdb/ 并生成 manifest.json，verify.mjs 校验 hash；插件 zip 自包含。
 */
async function copyDuckDbAssets() {
  const require = createRequire(import.meta.url)
  const nodeScript = require.resolve('@duckdb/duckdb-wasm/dist/duckdb-node.cjs')
  const distDir = dirname(nodeScript)
  const pkgPath = join(distDir, '..', 'package.json')
  const version = JSON.parse(await readFile(pkgPath, 'utf8')).version
  const sources = {
    'duckdb-node.cjs': nodeScript,
    'duckdb-node-mvp.worker.cjs': require.resolve(
      '@duckdb/duckdb-wasm/dist/duckdb-node-mvp.worker.cjs',
    ),
    'duckdb-mvp.wasm': require.resolve('@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm'),
  }
  const outDir = join(root, 'dist/duckdb')
  await mkdir(outDir, { recursive: true })
  const files = {}
  // DuckDB-Wasm 的 Node 入口/worker 脚本把 `apache-arrow` 当运行时外部依赖；
  // 插件安装包只带 dist/（没有 node_modules），必须在这里把 Apache Arrow 一起
  // 打进两个 CJS 产物，才能做到 zip 自包含（否则打包后首次分析报 MODULE_NOT_FOUND）。
  await build({
    entryPoints: [sources['duckdb-node.cjs']],
    outfile: join(outDir, 'duckdb-node.cjs'),
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node22',
    logLevel: 'silent',
  })
  await build({
    entryPoints: [sources['duckdb-node-mvp.worker.cjs']],
    outfile: join(outDir, 'duckdb-node-mvp.worker.cjs'),
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node22',
    // ws 的可选原生加速模块：缺失时会走 JS 回退，不允许因此导致打包失败。
    external: ['bufferutil', 'utf-8-validate'],
    logLevel: 'silent',
  })
  await copyFile(sources['duckdb-mvp.wasm'], join(outDir, 'duckdb-mvp.wasm'))
  for (const name of [
    'duckdb-node.cjs',
    'duckdb-node-mvp.worker.cjs',
    'duckdb-mvp.wasm',
  ]) {
    const bytes = await readFile(join(outDir, name))
    files[name] = {
      size: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }
  }
  await writeFile(
    join(outDir, 'manifest.json'),
    `${JSON.stringify({ version, files }, null, 2)}\n`,
  )
}

async function buildPage() {
  const vite = await import('vite')
  await vite.build({ configFile: join(root, 'vite.config.ts') })
}

if (!pageOnly) await buildEngine()
if (!engineOnly) await buildPage()

if (!pageOnly) {
  const result = await buildPlugin(root)
  console.log(`commands: ${result.commands.length}`)
  for (const file of result.files) console.log(`wrote ${file.replace(root, '.')}`)
}

if (!pageOnly && !engineOnly) {
  writeBuildInfo({ pkgRoot: root, repoRoot: resolve(root, '../..'), vendorUsed: true })
}

if (argv.includes('--clean')) await rm(join(root, 'dist/page'), { recursive: true, force: true })
