#!/usr/bin/env node
// 三方对比：本地 fork ↔ 我们 pin 的上游基线 ↔ 上游最新
//
//   node scripts/audit-genoffice-drift3.mjs --app docs --head D:/DevProgram/genoffice
//   node scripts/audit-genoffice-drift3.mjs --app slides --head D:/DevProgram/genoffice --write
//
// 为什么需要三方：只看“本地 vs 上游最新”分不清两件事——
//   上游改了我们没改（**可以直接取**） / 双方都改过（**需要合并**）。
//
// 判定（逐文件，CRLF 归一化后比较内容）：
//   L = 本地 fork，B = pin 基线（vendor/genoffice），H = 上游最新
//   L==B, H!=B  → take       上游新增/改动，我们没碰：可直接取
//   L!=B, H==B  → keep       我们改过、上游没动：保留本地 patch
//   L!=B, H!=B  → conflict   双方都改：要逐文件合并
//   L==B, H==B  → same       未动
//   only H      → missing    上游新文件（= 未实现的功能）
//   only L      → orphan     本地独有（上游删了或我们新增）

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name)
  return i < 0 ? fallback : process.argv[i + 1]
}
const HEAD_DIR = resolve(arg('--head', 'D:/DevProgram/genoffice'))
const APP = arg('--app', 'docs')
const WRITE = process.argv.includes('--write')

const MAP = {
  docs: { local: 'packages/docx/src/editor', base: 'vendor/genoffice/apps/docs/src/renderer', head: 'apps/docs/src/renderer' },
  slides: { local: 'packages/pptx/src/editor', base: 'vendor/genoffice/apps/slides/src/renderer', head: 'apps/slides/src/renderer' },
  pdf: { local: 'packages/pdf/src', base: 'vendor/genoffice/apps/pdf/src', head: 'apps/pdf/src' },
}
const spec = MAP[APP]
if (!spec) {
  console.error(`--app 只支持 ${Object.keys(MAP).join(' / ')}`)
  process.exit(1)
}

const LOCAL = resolve(root, spec.local)
const BASE = resolve(root, spec.base)
const HEAD = resolve(HEAD_DIR, spec.head)
for (const [label, dir] of [['本地', LOCAL], ['基线', BASE], ['上游最新', HEAD]]) {
  if (!existsSync(dir)) {
    console.error(`缺少${label}: ${dir}`)
    process.exit(1)
  }
}

const walk = (dir, base = dir, out = []) => {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, base, out)
    else out.push(relative(base, p).replaceAll('\\', '/'))
  }
  return out
}
const read = (dir, f) => {
  try {
    return readFileSync(join(dir, f), 'utf8').replaceAll('\r\n', '\n')
  } catch {
    return null
  }
}

const localFiles = walk(LOCAL)
const baseFiles = new Set(walk(BASE))
const headFiles = new Set(walk(HEAD))
const all = new Set([...localFiles, ...baseFiles, ...headFiles])

const buckets = { take: [], keep: [], conflict: [], same: [], missing: [], orphan: [] }
for (const f of [...all].sort()) {
  const L = localFiles.includes(f) ? read(LOCAL, f) : null
  const B = baseFiles.has(f) ? read(BASE, f) : null
  const H = headFiles.has(f) ? read(HEAD, f) : null
  if (L && !B && !H) buckets.orphan.push(f)
  else if (!L && !B && H) buckets.missing.push(f)
  else if (L && !B && H) buckets.conflict.push(f)
  else if (!L && B && H) buckets.take.push(f)
  else if (!L && B && !H) buckets.orphan.push(f)
  else if (L && B && !H) buckets.orphan.push(f)
  else if (L === B && H !== B) buckets.take.push(f)
  else if (L !== B && H === B) buckets.keep.push(f)
  else if (L !== B && H !== B) buckets.conflict.push(f)
  else buckets.same.push(f)
}

const note = {
  take: '上游改了、我们没碰 → **可以直接取**',
  keep: '我们改过、上游没动 → 保留本地 patch',
  conflict: '双方都改 → **需要逐文件合并**',
  same: '三方一致 → 不用管',
  missing: '上游新增文件 → **未实现的功能**',
  orphan: '本地独有（上游删了 / 我们新增）',
}

const lines = []
const out = (s = '') => lines.push(s)
out(`# 三方对比 · ${APP}`)
out('')
out(`> 本地 \`${spec.local}\` · 基线 \`${spec.base}\`（vendor pin）· 上游最新 \`${spec.head}\``)
out(`> 生成：\`node scripts/audit-genoffice-drift3.mjs --app ${APP} --head <genoffice>\``)
out('')
out('| 桶 | 文件数 | 含义 |')
out('| --- | ---: | --- |')
for (const k of ['take', 'conflict', 'missing', 'keep', 'orphan', 'same'])
  out(`| \`${k}\` | ${buckets[k].length} | ${note[k]} |`)
out('')
for (const k of ['missing', 'take', 'conflict', 'orphan']) {
  if (!buckets[k].length) continue
  out(`## ${k}（${buckets[k].length}）`)
  out('')
  out(note[k])
  out('')
  const byDir = new Map()
  for (const f of buckets[k]) {
    const d = f.includes('/') ? f.split('/').slice(0, -1).join('/') : '(根)'
    byDir.set(d, (byDir.get(d) ?? 0) + 1)
  }
  out('| 目录 | 文件数 |')
  out('| --- | ---: |')
  for (const [d, n] of [...byDir].sort((a, b) => b[1] - a[1]).slice(0, 20)) out(`| \`${d}\` | ${n} |`)
  out('')
}

const text = lines.join('\n') + '\n'
process.stdout.write(text)
if (WRITE) {
  const target = resolve(root, `.tmp-docs/genoffice-drift3-${APP}.md`)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, text)
  console.error(`\nwrote ${relative(root, target)}`)
}
