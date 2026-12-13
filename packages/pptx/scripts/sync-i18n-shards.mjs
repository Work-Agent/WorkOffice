#!/usr/bin/env node
/**
 * 语言包 shard 同步：按「上游原文 + 插件自有键」整份重生成。
 *
 * 为什么不逐键插（`port-i18n-keys.mjs` 的用途）：一次补几十上百个键时逐键插入
 * 容易写坏文件（插到 `} satisfies` 之后就成语法错误），而且没法把上游改过的**值**
 * 一起带过来。整份重生成没有这些问题，代价只是把我们自己的译文覆盖成上游的
 * （插件自有键会原样保留）。
 *
 *   node scripts/sync-i18n-shards.mjs                     # 用 base=HEAD 算插件自有键
 *   node scripts/sync-i18n-shards.mjs --base 9cade80       # 指定「上一个跟 pin 的提交」
 *   node scripts/sync-i18n-shards.mjs --check              # 只报差异，不写
 *   node scripts/sync-i18n-shards.mjs --upstream <dir>     # 指定上游工作副本
 *
 * 口径：
 *   pluginKeys = keys(base 提交里的 i18n/<shard>/zh.ts) − keys(上游 zh.ts)
 * 每个语言的输出 = 上游原文（含 `} satisfies …`）+ 该语言的 pluginKeys 值（取自 base 提交）
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repo = resolve(root, '../..')
const args = process.argv.slice(2)
const argOf = (name, fallback = null) => {
  const at = args.indexOf(`--${name}`)
  return at >= 0 ? (args[at + 1] ?? fallback) : fallback
}

// 默认上游 = 仓库里的 vendor/genoffice（CI 里也有）；别用某个人的本地工作副本，
// 否则换台机器 / CI 上找不到上游就静默跳过全部 shard，--check 变成永真。
const upstreamRoot = resolve(argOf('upstream', join(repo, 'vendor/genoffice')))
const base = argOf('base', 'HEAD')
const check = args.includes('--check')

const SHARDS = ['app', 'panes', 'ribbon']
const forkDir = join(root, 'src/editor/i18n')
const upDir = join(upstreamRoot, 'apps/slides/src/renderer/i18n')

if (!existsSync(upDir)) {
  console.error(`✘ 找不到上游 i18n 目录：${upDir}`)
  console.error('  先 node scripts/setup-genoffice.mjs 拉好 vendor/genoffice，或用 --upstream <dir> 指定工作副本')
  process.exit(1)
}

const keysOf = (text) =>
  [...text.matchAll(/^ {2}([A-Za-z][A-Za-z0-9_]*):/gm)].map((match) => match[1])

/** 取一个键的整段（值可跨行），到下一个同级键 / 对象结尾为止 */
function blockOf(text, key) {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const start = lines.findIndex((line) => line.startsWith(`  ${key}:`))
  if (start < 0) return null
  const out = [lines[start]]
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^ {2}[A-Za-z]/.test(lines[i]) || lines[i].startsWith('}')) break
    out.push(lines[i])
  }
  const joined = out.join('\n')
  return /,\s*$/.test(joined) ? joined : `${joined},`
}

const baseFile = (path) => {
  try {
    return execFileSync('git', ['-C', repo, 'show', `${base}:${path}`], { encoding: 'utf8' })
  } catch {
    return null
  }
}

let written = 0
let drifted = 0
for (const shard of SHARDS) {
  const upShard = join(upDir, shard)
  if (!existsSync(upShard)) {
    console.error(`✘ 上游缺少 shard：${upShard}`)
    process.exit(1)
  }
  const upstreamZh = readFileSync(join(upShard, 'zh.ts'), 'utf8')
  const ourZh = baseFile(`packages/pptx/src/editor/i18n/${shard}/zh.ts`)
  if (ourZh === null) {
    console.error(`⚠ base=${base} 里没有 i18n/${shard}/zh.ts，跳过（插件自有键会丢）`)
    continue
  }
  const upKeys = new Set(keysOf(upstreamZh))
  const pluginKeys = keysOf(ourZh).filter((key) => !upKeys.has(key))

  for (const name of readdirSync(upShard)) {
    if (!name.endsWith('.ts')) continue
    const upstream = readFileSync(join(upShard, name), 'utf8')
    const ourPath = join(forkDir, shard, name)
    const ourLocale =
      baseFile(`packages/pptx/src/editor/i18n/${shard}/${name}`) ?? ourZh
    const added = pluginKeys.map((key) => blockOf(ourLocale, key) ?? blockOf(ourZh, key)).filter(Boolean)

    const lines = upstream.replace(/\r\n/g, '\n').split('\n')
    const close = lines.findIndex((line) => line.startsWith('}'))
    if (close < 0) {
      console.error(`⚠ ${shard}/${name} 找不到对象结尾，跳过`)
      continue
    }
    if (added.length > 0) {
      lines.splice(close, 0, '  // ── WorkStudio 插件自有文案（上游没有这些键）──', ...added)
    }
    const next = lines.join('\n')
    const current = existsSync(ourPath) ? readFileSync(ourPath, 'utf8').replace(/\r\n/g, '\n') : null
    if (current === next) continue
    if (check) {
      drifted += 1
      console.log(`drift: i18n/${shard}/${name}`)
      continue
    }
    writeFileSync(ourPath, next)
    written += 1
  }
  console.log(`${shard}: 插件自有键 ${pluginKeys.length}`)
}

if (check) {
  if (drifted > 0) {
    console.error(`\n${drifted} 个语言包与上游不一致；跑 node scripts/sync-i18n-shards.mjs 同步`)
    process.exit(1)
  }
  console.log('i18n shards 已与上游一致')
} else {
  console.log(`重写 ${written} 个语言包`)
}
