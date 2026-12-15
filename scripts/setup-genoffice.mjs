#!/usr/bin/env node
// 初始化官方 GenOffice 子模块，只取页面层需要的源码。
//
//   git submodule update --init --depth 1 --filter=blob:none
//   node scripts/setup-genoffice.mjs
//
// 默认只取 packages/*（引擎 + UI 基础包）；docs 页面层已 fork 到
// packages/docx/src/editor。apps/* 里需要三份源码：xlsx 的 Rust 引擎
// （编成 wasm，不是原生 sidecar）、apps/docs/src/renderer 的 i18n 与字体，
// 以及 apps/pdf 的纯函数（搜索 / 段落聚类，pdf 按 submodule 索引中转）。
// 新增能力时再往 SPARSE_PATHS 里加。

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const vendor = join(root, 'vendor/genoffice')

const SPARSE_PATHS = [
  'packages/agent-core',
  'packages/ai-provider',
  'packages/compound-file',
  'packages/doc2docx',
  'packages/docx-engine',
  'packages/electron-utils',
  // file-parse：共享附件解析（非转换）；顺便带入 legacy-sample.ppt 测试夹具。
  'packages/file-parse',
  'packages/font-metrics',
  // 文件转换引擎：.doc/.odt/.hwp → .docx、.ppt/.odp → .pptx、PDF → OOXML、HTML → .docx
  'packages/html2docx',
  'packages/hwp2docx',
  'packages/i18n',
  'packages/odf2ooxml',
  'packages/pdf2docx',
  'packages/pipelines',
  'packages/ppt2pptx',
  'packages/pptx-engine',
  'packages/pptx-ops',
  'packages/pptx-render',
  'packages/project-store',
  'packages/ui',
  'packages/xlsx-gateway',
  'packages/zip-gate',
  // docx 的 i18n / 字体复用来源，同时供 scripts/audit-genoffice-fork.mjs
  // 对齐上游；不取 apps/docs 的 Electron main 与页面入口。
  'apps/docs',
  // pptx 的同步源：sync-upstream.mjs 与 audit-upstream-drift.mjs 直接读
  // apps/slides/src/renderer 与 src/shared。
  'apps/slides',
  // wasm 引擎源码（xlsx 插件编译 wasm32-wasip1 reactor）。不做原生
  // sidecar，只要源码。
  'apps/sheets/native/xlsx-engine',
  // xlsx 插件的页面层：vendor 全量 + 构建期物化（src/editor 只放改过的文件），
  // renderer 的 `../shared/*` 类型也必须一起取，否则物化视图缺文件。
  'apps/sheets/src/renderer',
  'apps/sheets/src/shared',
  // pdf 插件的纯函数复用来源：搜索索引 / 段落聚类 / 标题大纲。
  // 只取源码；Electron main / preload / AI 面板不参与构建。
  'apps/pdf',
]

if (!existsSync(join(vendor, 'package.json'))) {
  execFileSync(
    'git',
    [
      'submodule',
      'update',
      '--init',
      '--depth',
      '1',
      '--filter=blob:none',
      'vendor/genoffice',
    ],
    { cwd: root, stdio: 'inherit' },
  )
}

// vendor 不是 git 工作区（例如整包复制进来的离线副本）时跳过稀疏设置，
// 只提示一句 —— 直接抛 execFileSync 的堆栈对使用者没有信息量。
if (!existsSync(join(vendor, '.git'))) {
  console.log(
    `GenOffice vendor 不是 git 工作区，跳过 sparse-checkout：${vendor}\n` +
      '  需要 wasm 引擎源码时请手动放入 vendor/genoffice/apps/sheets/native/xlsx-engine',
  )
  process.exit(0)
}

execFileSync('git', ['sparse-checkout', 'init', '--cone'], {
  cwd: vendor,
  stdio: 'inherit',
})
execFileSync('git', ['sparse-checkout', 'set', ...SPARSE_PATHS], {
  cwd: vendor,
  stdio: 'inherit',
})
console.log(`GenOffice vendor ready: ${SPARSE_PATHS.length} packages`)
