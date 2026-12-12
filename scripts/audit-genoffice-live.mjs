#!/usr/bin/env node
// 对着**上游最新工作副本**（不是 vendor 的 pin 提交）做覆盖对比。
//
//   node scripts/audit-genoffice-live.mjs --upstream D:/DevProgram/genoffice
//   node scripts/audit-genoffice-live.mjs --upstream D:/DevProgram/genoffice --write
//
// 回答三个问题（全部由文件树算出，不看印象）：
//   1. 上游比我们 pin 的提交前进了多少？新增了哪些文件（= 新功能线索）？
//   2. 每个应用的能力文件，本地有没有同名实现（允许换目录）？
//   3. 本地有、上游已没有的文件（= 我们停在旧 API 的风险点）。
//
// 口径限制（写进报告）：
//   - 同名匹配只是"有没有对应实现"的下界：本地是重写而非逐文件 fork，
//     不同名但等价（如本地 Toolbar 对上游 control/ribbon）会被算成未覆盖。
//   - apps/*/src/main、preload 属 Electron 宿主进程，本仓没有对应层，一律算未覆盖。

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name)
  return i < 0 ? fallback : process.argv[i + 1]
}
const UP = resolve(arg('--upstream', 'D:/DevProgram/genoffice'))
const BASE = arg('--base', 'f6c2358c133d294f02827f9a57a5394c6ecdb941')
const WRITE = process.argv.includes('--write')
const OUT = resolve(root, '.tmp-docs/genoffice-live-gap.md')

if (!existsSync(join(UP, 'apps'))) {
  console.error(`不是 genoffice 工作副本：${UP}`)
  process.exit(1)
}

const git = (...args) => {
  try {
    return execFileSync('git', ['-C', UP, ...args], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}
const HEAD = git('rev-parse', 'HEAD') || '(未知)'
const headSubject = git('log', '-1', '--format=%ci %s', 'HEAD')
const commits = git('rev-list', '--count', `${BASE}..HEAD`) || '0'

const walk = (dir, base = dir, out = []) => {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, base, out)
    else if (/\.(ts|tsx|css)$/.test(name)) out.push(relative(base, p).replaceAll('\\', '/'))
  }
  return out
}

const localNames = (dir) => {
  const m = new Map()
  for (const f of walk(dir)) m.set(basename(f), f)
  return m
}

/** 一个应用 = 上游目录 + 本地目录 + 分组规则 */
const APPS = [
  {
    id: 'docx',
    up: 'apps/docs/src/renderer',
    local: 'packages/docx/src/editor',
    note: '页面层逐文件 fork（scripts/audit-genoffice-fork.mjs 是精确版）',
  },
  {
    id: 'pptx',
    up: 'apps/slides/src/renderer',
    local: 'packages/pptx/src/editor',
    note: '页面层整包 fork；shared 走 sync-upstream 物化',
  },
  {
    id: 'xlsx',
    up: 'apps/sheets/src/renderer',
    local: 'packages/xlsx/src/editor',
    note: '构建期物化整棵上游树 + 只 fork 改过的文件：同名匹配天然 100%，缺口要看"pin 之后上游新增"',
    materialized: true,
  },
  {
    id: 'pdf',
    up: 'apps/pdf/src',
    local: 'packages/pdf/src',
    note: '本地是重写的只读查看器（packages/pdf/scripts/audit-upstream-coverage.mjs 是分组版）',
  },
]

const groupOf = (file, app) => {
  const seg = file.split('/')
  if (file.startsWith('ai/') || /Ai/.test(seg.at(-1) ?? '')) return 'ai'
  if (seg[0] === 'main' || seg[0] === 'preload') return 'host'
  if (app === 'pdf') {
    if (seg[0] === 'renderer' && seg[1] === 'i18n') return 'i18n'
    if (seg[0] === 'shared') return 'shared'
    if (seg[0] === 'renderer') return 'renderer'
    return seg[0]
  }
  if (seg.length === 1) return '(根文件)'
  return seg[0] + '/'
}

const lines = []
const out = (s = '') => lines.push(s)

out('# GenOffice 上游实时缺口（对比最新工作副本）')
out('')
out('> 生成：`node scripts/audit-genoffice-live.mjs --upstream <genoffice 工作副本> --write`')
out('> 对比对象：**上游最新工作副本**，不是 `vendor/genoffice` 的 pin 提交。')
out('')
out(`| 项 | 值 |`)
out('| --- | --- |')
out(`| 上游 HEAD | \`${HEAD.slice(0, 12)}\` — ${headSubject} |`)
out(`| 本地 pin（vendor/genoffice） | \`${BASE.slice(0, 12)}\` |`)
out(`| pin 之后的提交数 | **${commits}** |`)
out('')

// ── 1. 新包 / 新格式 ────────────────────────────────────────────────
if (git('rev-parse', '--verify', BASE)) {
  const added = git('diff', '--diff-filter=A', '--name-only', `${BASE}..HEAD`, '--', 'packages', 'apps').split('\n').filter(Boolean)
  const byPkg = new Map()
  for (const f of added) {
    const key = f.startsWith('packages/') ? `packages/${f.split('/')[1]}` : f.split('/').slice(0, 2).join('/')
    byPkg.set(key, (byPkg.get(key) ?? 0) + 1)
  }
  out('## 1. pin 之后上游新增的文件（按包 / 应用）')
  out('')
  out('| 包 / 应用 | 新增文件数 |')
  out('| --- | ---: |')
  for (const [k, n] of [...byPkg].sort((a, b) => b[1] - a[1])) out(`| \`${k}\` | ${n} |`)
  out('')

  const newDirs = new Set()
  for (const f of added) {
    const m = /^packages\/([^/]+)\//.exec(f)
    if (m) newDirs.add(m[1])
  }
  const known = new Set(
    execFileSync('git', ['-C', UP, 'ls-tree', '--name-only', BASE, 'packages/'], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean),
  )
  const brandNew = [...newDirs].filter((d) => !known.has(d))
  if (brandNew.length) {
    out(`**新增的包（本地完全没有）**：${brandNew.map((d) => `\`packages/${d}\``).join(' · ')}`)
    out('')
  }
}

// ── 2. 逐应用覆盖 ───────────────────────────────────────────────────
out('## 2. 逐应用覆盖（同名匹配下界）')
out('')
out('| 应用 | 上游文件 | 本地同名已接 | 未覆盖 | 情况 |')
out('| --- | ---: | ---: | ---: | --- |')
const detail = []
for (const app of APPS) {
  const upFiles = walk(join(UP, app.up))
  const names = localNames(join(root, app.local))
  const missing = upFiles.filter((f) => !names.has(basename(f)))
  const localFiles = walk(join(root, app.local))
  const upNames = new Map()
  for (const f of upFiles) upNames.set(basename(f), f)
  const orphan = localFiles.filter((f) => !upNames.has(basename(f)))

  out(
    `| ${app.id} | ${upFiles.length} | ${upFiles.length - missing.length} | ${missing.length} | ${app.note} |`,
  )

  const groups = new Map()
  for (const f of missing) {
    const g = groupOf(f, app.id)
    groups.set(g, (groups.get(g) ?? 0) + 1)
  }
  detail.push({ app, upFiles, missing, groups, orphan })
}
out('')

for (const { app, upFiles, missing, groups, orphan } of detail) {
  out(`### ${app.id} · 未覆盖 ${missing.length}/${upFiles.length}`)
  out('')
  if (app.materialized) {
    out('> 本地物化整棵上游树，**同名缺口无意义**；真实缺口 = “pin 之后上游新增的文件还没物化进来”（见第 1 节）。')
    out('')
  }
  if (groups.size) {
    out('| 分组 | 未覆盖 |')
    out('| --- | ---: |')
    for (const [g, n] of [...groups].sort((a, b) => b[1] - a[1])) out(`| \`${g}\` | ${n} |`)
    out('')
    const top = [...groups].sort((a, b) => b[1] - a[1]).slice(0, 6)
    for (const [g] of top) {
      const list = missing.filter((f) => groupOf(f, app.id) === g)
      out(`**\`${g}\`**（${list.length}）：${list.slice(0, 14).map((f) => `\`${f.split('/').pop()}\``).join(' ')}${list.length > 14 ? ' …' : ''}`)
      out('')
    }
  } else {
    out('(无同名缺口)')
    out('')
  }
  if (orphan.length) {
    out(`**本地有、上游已无**（停在旧 API 的风险，${orphan.length}）：${orphan.slice(0, 12).map((f) => `\`${f}\``).join(' ')}${orphan.length > 12 ? ' …' : ''}`)
    out('')
  }
}

const text = lines.join('\n') + '\n'
process.stdout.write(text)
if (WRITE) {
  mkdirSync(dirname(OUT), { recursive: true })
  writeFileSync(OUT, text)
  console.error(`\nwrote ${relative(root, OUT)}`)
}
