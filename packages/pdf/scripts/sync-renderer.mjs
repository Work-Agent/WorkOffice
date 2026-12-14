#!/usr/bin/env node
// 物化 GenOffice PDF renderer：vendor 全量 + src/editor 覆盖。
//
//   node scripts/sync-renderer.mjs
//   node scripts/sync-renderer.mjs --check
//
// 与 xlsx 的 sync-renderer 同一策略：renderer 内部全是相对 import，
// 只覆盖单个文件无法让未 fork 的 ./App 找到同目录模块，所以这里生成一棵完整树。
// src/editor/<path> 覆盖 build/pdf/src/renderer/<path>。

import { cpSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(root, '../..')
const manifest = JSON.parse(readFileSync(join(root, 'editor.manifest.json'), 'utf8'))
const vendor = resolve(repoRoot, 'vendor/genoffice', manifest.vendorSource ?? 'apps/pdf/src')
const buildRoot = join(root, 'build/pdf/src')
const dest = join(buildRoot, 'renderer')
const forkRoot = join(root, 'src/editor')

const check = process.argv.includes('--check')

if (!existsSync(vendor)) {
  console.error(`缺少 vendor 源码：${vendor}\n先运行 pnpm setup 拉取 GenOffice。`)
  process.exit(1)
}

function failDrift(message) {
  if (check) {
    console.error(message)
    console.error('run: node scripts/sync-renderer.mjs')
    process.exit(1)
  }
}

if (check) {
  // 只校验 overlay 文件与 vendor 树都在；完整逐字节 diff 由 editor-diff 预留。
  for (const file of manifest.forked ?? []) {
    if (!existsSync(join(forkRoot, file))) failDrift(`fork 文件缺失：src/editor/${file}`)
    if (!existsSync(join(vendor, 'renderer', file))) failDrift(`上游文件缺失：${file}`)
  }
  if (!existsSync(dest)) failDrift(`renderer 尚未物化：${dest}`)
  console.log(`renderer fork ok（${(manifest.forked ?? []).length} 个覆盖文件）`)
  process.exit(0)
}

rmSync(join(root, 'build/pdf'), { recursive: true, force: true })
cpSync(vendor, buildRoot, { recursive: true })
if (existsSync(forkRoot)) cpSync(forkRoot, dest, { recursive: true })
for (const rel of manifest.removed ?? []) rmSync(join(dest, rel), { recursive: true, force: true })
console.log(`renderer → ${dest}（fork ${(manifest.forked ?? []).length} 个文件）`)
