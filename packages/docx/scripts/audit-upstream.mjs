#!/usr/bin/env node
// docx 与 pin 的距离：把 vendor 的 docs 渲染层和本地 fork 逐个文件比一遍。
//
//   node scripts/audit-upstream.mjs          # 人类可读报告
//   node scripts/audit-upstream.mjs --json   # 机器可读（给文档/看板用）
//
// 映射：vendor `apps/docs/src/renderer/<rel>` ↔ `packages/docx/src/editor/<rel>`
// 分类：
//   same    内容一致（按行尾归一后比较）
//   differs 两边都有但不同（fork 或落后）
//   only-up 上游有、本地没有（潜在缺口：物化候选）
//   only-us 本地有、上游没有（我们自己的东西，或上游已删）
//
// 注意：`only-up` 不都是缺口——上游有而我们故意不要的（AI、Zotero 等）要人工判断。

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const vendorRenderer = resolve(root, '../../vendor/genoffice/apps/docs/src/renderer')
const ours = resolve(root, 'src/editor')

const EXT = /\.(ts|tsx)$/

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (EXT.test(name)) out.push(p)
  }
  return out
}

const rel = (base, file) => relative(base, file).split(sep).join('/')

const vendorFiles = new Map(walk(vendorRenderer).map((f) => [rel(vendorRenderer, f), f]))
const ourFiles = new Map(walk(ours).map((f) => [rel(ours, f), f]))

const same = []
const differs = []
const onlyUp = []
const onlyUs = []

for (const [r, f] of vendorFiles) {
  if (!ourFiles.has(r)) {
    onlyUp.push(r)
    continue
  }
  const a = readFileSync(f, 'utf8').replace(/\r\n/g, '\n')
  const b = readFileSync(ourFiles.get(r), 'utf8').replace(/\r\n/g, '\n')
  if (a === b) same.push(r)
  else differs.push(r)
}
for (const r of ourFiles.keys()) if (!vendorFiles.has(r)) onlyUs.push(r)

const report = { same, differs, onlyUp, onlyUs }

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2))
} else {
  const total = vendorFiles.size
  console.log(`上游 apps/docs 渲染层 ${total} 个文件；本地 fork ${ourFiles.size} 个`)
  console.log(`  一致     ${same.length}`)
  console.log(`  有差异   ${differs.length}`)
  console.log(`  仅上游有 ${onlyUp.length}`)
  console.log(`  仅本地有 ${onlyUs.length}`)
  console.log('\n按目录（仅上游有 / 有差异）:')
  const dirs = new Map()
  const add = (r, key) => {
    const dir = r.includes('/') ? r.slice(0, r.lastIndexOf('/')) : '(root)'
    const cur = dirs.get(dir) ?? { up: 0, diff: 0 }
    cur[key] += 1
    dirs.set(dir, cur)
  }
  for (const r of onlyUp) add(r, 'up')
  for (const r of differs) add(r, 'diff')
  const rows = [...dirs].sort((a, b) => b[1].up + b[1].diff - (a[1].up + a[1].diff))
  for (const [dir, c] of rows) {
    console.log(`  ${dir.padEnd(28)} 仅上游 ${String(c.up).padStart(3)} · 有差异 ${String(c.diff).padStart(3)}`)
  }
  if (process.argv.includes('--list')) {
    for (const [title, list] of [
      ['仅上游有', onlyUp],
      ['有差异', differs],
      ['仅本地有', onlyUs],
    ]) {
      console.log(`\n${title}:`)
      for (const r of list.sort()) console.log(`  ${r}`)
    }
  }
}
