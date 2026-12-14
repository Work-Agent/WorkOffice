#!/usr/bin/env node
/**
 * docx 语言包 shard 同步：按「上游原文 + 插件自有键 + 有意保留的本地措辞」整份重生成。
 *
 * 为什么不逐键插（`port-i18n-keys.mjs` 的用途）：一次补几十上百个键时逐键插入
 * 容易写坏文件（插到 `} satisfies` 之后就是语法错误），而且没法把上游改过的**值**
 * 一起带过来；非中英语言还会因为 shard 不齐而只能靠 en 回落。整份重生成没有这些
 * 问题，代价只是把我们自己的译文覆盖成上游的（插件自有键与 OVERRIDES 里的键原样保留）。
 *
 *   node packages/docx/scripts/sync-i18n-shards.mjs            # 重写 46 个语言包
 *   node packages/docx/scripts/sync-i18n-shards.mjs --check    # 只报差异，不写
 *   node packages/docx/scripts/sync-i18n-shards.mjs --upstream <dir>
 *
 * 口径：
 *   pluginKeys = keys(本地 i18n/<shard>/zh.ts) − keys(上游 i18n/<shard>/zh.ts) − keys(common-ribbon)
 *   每个语言的输出 = 上游原文 + 该语言的 pluginKeys 值（本地没有就取 en，再没有取 zh）
 *
 * 上游 ribbon 分片靠 `...ribbonCommonZh`（`@genoffice/i18n`）带进 73 个共用键；
 * 我们原先把这些键摊平在 zh.ts 里，重生成后跟着上游用 spread，不再算插件自有键。
 */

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

// 默认上游 = 仓库里的 vendor/genoffice；别指向某个人的本地工作副本，
// 否则换台机器 / CI 上找不到上游就静默跳过全部 shard，--check 变成永真。
const upstreamRoot = resolve(argOf('upstream', join(repo, 'vendor/genoffice')))
const check = args.includes('--check')

const forkDir = join(root, 'src/editor/i18n')
const upDir = join(upstreamRoot, 'apps/docs/src/renderer/i18n')
const commonRibbonFile = join(upstreamRoot, 'packages/i18n/src/common-ribbon.ts')

/** 分片 → 上游公共词表（只有 ribbon 有；键以 ribbonXxx 命名，跨 docs/slides 共用） */
const SHARDS = [
  { shard: 'app', common: false },
  { shard: 'ribbon', common: true },
]

/** 本地措辞要保留的键：上游改了词，或者我们的入口语义跟上游不同。 */
const OVERRIDES = {
  app: [],
  ribbon: [
    // 本地「比较」是审阅侧栏的段落级 diff；上游那个入口是「合并成修订文档」
    'ribbonCompareTip',
    // 本地水印对话框只做文字水印
    'ribbonWatermarkCustom',
  ],
}

/** common-ribbon.ts 里每个语言的导出名后缀 */
const COMMON_SUFFIX = {
  zh: 'Zh',
  en: 'En',
  ja: 'Ja',
  ko: 'Ko',
  fr: 'Fr',
  de: 'De',
  es: 'Es',
  th: 'Th',
  id: 'Id',
  ru: 'Ru',
  ar: 'Ar',
  pt: 'Pt',
  it: 'It',
  pl: 'Pl',
  cs: 'Cs',
  nl: 'Nl',
  ms: 'Ms',
  he: 'He',
  hi: 'Hi',
  'zh-TW': 'zhTW',
  vi: 'Vi',
  tr: 'Tr',
  hu: 'Hu',
}

if (!existsSync(upDir)) {
  console.error(`✘ 找不到上游 i18n 目录：${upDir}`)
  console.error('  先 node scripts/setup-genoffice.mjs 拉好 vendor/genoffice，或用 --upstream <dir> 指定工作副本')
  process.exit(1)
}

const lf = (text) => text.replace(/\r\n/g, '\n')
const keysOf = (text) => [...lf(text).matchAll(/^ {2}([A-Za-z][A-Za-z0-9_]*):/gm)].map((match) => match[1])

/** 取一个键的整段（值可跨行），到下一个同级键 / 注释行 / 对象结尾为止 */
function blockOf(text, key) {
  const lines = lf(text).split('\n')
  const start = lines.findIndex((line) => line.startsWith(`  ${key}:`))
  if (start < 0) return null
  const out = [lines[start]]
  for (let i = start + 1; i < lines.length; i += 1) {
    // 注释行（如 `  // 排序对话框——文案取上游…`）不能跟着上一段一起搬走
    if (/^ {2}[A-Za-z]/.test(lines[i]) || /^ {2}\/\//.test(lines[i]) || lines[i].startsWith('}')) break
    if (!lines[i].trim()) continue
    out.push(lines[i])
  }
  const joined = out.join('\n')
  return /,\s*$/.test(joined) ? joined : `${joined},`
}

/** common-ribbon.ts 里某个语言的键集（只用来算「上游已有」，值仍来自分片里的 spread） */
function commonKeysOf(text, lang) {
  const suffix = COMMON_SUFFIX[lang]
  if (!suffix) return new Set()
  const block = new RegExp(`export const ribbonCommon${suffix} = \\{([\\s\\S]*?)\\n\\}`).exec(lf(text))
  return block ? new Set(keysOf(block[1])) : new Set()
}

const readOrNull = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null)

let written = 0
let drifted = 0
const summary = []

for (const { shard, common } of SHARDS) {
  const upShard = join(upDir, shard)
  const ourShard = join(forkDir, shard)
  if (!existsSync(upShard) || !existsSync(ourShard)) {
    console.error(`✘ 缺少分片目录：${upShard} 或 ${ourShard}`)
    process.exit(1)
  }

  const upstreamZh = readFileSync(join(upShard, 'zh.ts'), 'utf8')
  const ourZh = readOrNull(join(ourShard, 'zh.ts'))
  if (ourZh === null) {
    console.error(`✘ 本地缺少 i18n/${shard}/zh.ts（插件自有键只能从它认）`)
    process.exit(1)
  }
  const commonText = common && existsSync(commonRibbonFile) ? readFileSync(commonRibbonFile, 'utf8') : ''
  const upstreamKeys = new Set(keysOf(upstreamZh))
  const commonZhKeys = common ? commonKeysOf(commonText, 'zh') : new Set()
  const ourZhKeys = keysOf(ourZh)
  const pluginKeys = ourZhKeys
    .filter((key) => !upstreamKeys.has(key) && !commonZhKeys.has(key))
    .sort()
  const overrides = (OVERRIDES[shard] ?? []).filter((key) => upstreamKeys.has(key))

  // 插件自有键 / 覆盖键的取值：本语言 → en → zh
  const fallbackText = {
    en: readOrNull(join(ourShard, 'en.ts')) ?? ourZh,
    zh: ourZh,
  }
  const valueSource = (lang) => readOrNull(join(ourShard, `${lang}.ts`))

  for (const name of readdirSync(upShard).filter((file) => file.endsWith('.ts')).sort()) {
    const lang = name.slice(0, -3)
    const upstream = lf(readFileSync(join(upShard, name), 'utf8'))
    const local = valueSource(lang)
    const lines = upstream.split('\n')
    const close = lines.findIndex((line) => line.startsWith('}'))
    if (close < 0) {
      console.error(`⚠ ${shard}/${name} 上游找不到对象结尾，跳过`)
      process.exitCode = 1
      continue
    }

    // 覆盖键：把上游那一段换成我们自己的（本地没有就保持上游）
    for (const key of overrides) {
      const localBlock = local ? blockOf(local, key) : null
      if (!localBlock) continue
      const at = lines.findIndex((line) => line.startsWith(`  ${key}:`))
      if (at < 0) continue
      const upBlock = blockOf(lines.join('\n'), key)
      const upLines = upBlock.split('\n').length
      lines.splice(at, upLines, ...localBlock.split('\n'))
    }

    const pluginBlocks = pluginKeys
      .map((key) => {
        const block =
          (local ? blockOf(local, key) : null) ??
          blockOf(fallbackText.en, key) ??
          blockOf(fallbackText.zh, key)
        if (!block) console.error(`⚠ ${shard}/${name} 找不到插件自有键的值：${key}`)
        return block
      })
      .filter(Boolean)
    if (pluginBlocks.length !== pluginKeys.length) process.exitCode = 1

    if (pluginBlocks.length > 0) {
      // 对象结尾在覆盖替换后可能位移，重新定位
      const end = lines.findIndex((line) => line.startsWith('}'))
      lines.splice(end, 0, '  // ── WorkStudio 插件自有文案（上游没有这些键）──', ...pluginBlocks)
    }

    const next = `${lines.join('\n').replace(/\n*$/, '')}\n`
    const path = join(ourShard, name)
    const current = readOrNull(path)
    if (current !== null && lf(current) === next) continue
    if (check) {
      drifted += 1
      console.log(`drift: i18n/${shard}/${name}`)
      continue
    }
    writeFileSync(path, next)
    written += 1
  }

  const onlyUpstream = [...upstreamKeys].filter((key) => !ourZhKeys.includes(key) && !commonZhKeys.has(key))
  summary.push({
    shard,
    upstream: upstreamKeys.size + commonZhKeys.size,
    shardKeys: upstreamKeys.size,
    commonKeys: commonZhKeys.size,
    plugin: pluginKeys.length,
    filled: onlyUpstream.length,
  })
}

for (const row of summary) {
  const detail = row.commonKeys > 0 ? `（分片 ${row.shardKeys} + common-ribbon ${row.commonKeys}）` : ''
  console.log(
    `${row.shard}: 上游 ${row.upstream}${detail} · 插件自有 ${row.plugin} · 本次补齐 ${row.filled} 键 → 覆盖 ${row.upstream}/${row.upstream}`,
  )
}

if (check) {
  if (drifted > 0) {
    console.error(`\n${drifted} 个语言包与上游不一致；跑 node packages/docx/scripts/sync-i18n-shards.mjs 同步`)
    process.exit(1)
  }
  console.log('i18n shards 已与上游一致')
} else {
  console.log(`重写 ${written} 个语言包`)
}
