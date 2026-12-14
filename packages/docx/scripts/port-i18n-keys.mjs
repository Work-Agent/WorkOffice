#!/usr/bin/env node
// 从上游 GenOffice 取 i18n 文案，插入 docx 插件的语言包（按语言逐个取值，不手抄）。
//
//   node scripts/port-i18n-keys.mjs --group ribbon --keys ribbonPropertiesTitle,ribbonPropSubject
//   node scripts/port-i18n-keys.mjs --group app --keys-file .tmp/keys.txt --upstream <dir>
//
// 为什么需要它：本插件的语言包是 fork（`i18n/{app,ribbon}/zh.ts` 定义键集，其余 22 个语言
// 按同键取值），新增入口必须同步 23 个文件。上游 apps/docs 同功能已有译文，按「能 git 的
// 不要 fork」直接从上游语言包取值，而不是自己写 23 遍。
//
// 只插入缺失的键（已有键不动）；注释行只在文件里没有时加一次。
//
// 整批跟上上游（几十上百个键、或要把上游改过的值一起带过来）不要用它，
// 跑 `node packages/docx/scripts/sync-i18n-shards.mjs` 整份重生成（`--check` 已挂进 verify）。

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const argOf = (name, fallback = null) => {
  const at = args.indexOf(`--${name}`)
  return at >= 0 ? (args[at + 1] ?? fallback) : fallback
}

const group = argOf('group', 'ribbon')
// 默认上游 = 仓库里的 vendor/genoffice（和 pptx 一致，别指向某个人的本地副本）
const upstreamRoot = resolve(argOf('upstream', resolve(root, '../../vendor/genoffice')))
const keys = (
  argOf('keys', '') ||
  (argOf('keys-file') ? readFileSync(argOf('keys-file'), 'utf8').split(/[\s,]+/).join(',') : '')
)
  .split(',')
  .map((key) => key.trim())
  .filter(Boolean)

if (keys.length === 0) {
  console.error('用法：--group ribbon --keys ribbonPropertiesTitle,ribbonPropSubject [--upstream <dir>]')
  process.exit(1)
}

const upstreamDir = join(upstreamRoot, 'apps/docs/src/renderer/i18n', group)
const localDir = join(root, 'src/editor/i18n', group)
if (!existsSync(upstreamDir)) {
  console.error(`上游语言包不存在：${upstreamDir}`)
  process.exit(1)
}

/** 一个属性块的原文（键行到下一个属性行之前，容忍多行值） */
function blockOf(text, key) {
  const head = new RegExp(`^  ${key}:`, 'm').exec(text)
  if (!head) return null
  const rest = text.slice(head.index + 1)
  const next = /^ {2}[A-Za-z0-9_]+:/m.exec(rest.slice(1))
  const end = next ? head.index + 1 + next.index + 1 : text.length
  return text.slice(head.index, end).replace(/\s+$/, '')
}

/** 在对象结尾的 `}` / `} satisfies …` 之前插入（前一条属性补逗号） */
function appendBlock(text, block) {
  const tail = /\n\}(\s*satisfies[\s\S]*?)?\s*$/.exec(text)
  if (!tail) return null
  const head = text.slice(0, tail.index).replace(/\s+$/, '')
  const withComma = head.endsWith(',') ? head : `${head},`
  return `${withComma}\n${block}${text.slice(tail.index)}`
}

const comment = argOf('comment', null)
let inserted = 0
let skipped = 0

for (const file of readdirSync(localDir).filter((name) => name.endsWith('.ts'))) {
  const lang = file.slice(0, -3)
  const upstreamFile = join(upstreamDir, file)
  const localFile = join(localDir, file)
  if (!existsSync(upstreamFile)) {
    console.warn(`[${group}/${lang}] 上游没有这个语言包，跳过`)
    skipped += 1
    continue
  }
  const upstreamText = readFileSync(upstreamFile, 'utf8')
  let localText = readFileSync(localFile, 'utf8')
  const missing = keys.filter((key) => !new RegExp(`^  ${key}:`, 'm').test(localText))
  if (missing.length === 0) {
    skipped += 1
    continue
  }
  const blocks = []
  const absent = []
  for (const key of missing) {
    const block = blockOf(upstreamText, key)
    if (block) blocks.push(block)
    else absent.push(key)
  }
  if (absent.length) {
    console.error(`[${group}/${lang}] 上游缺少键：${absent.join(', ')}`)
    process.exitCode = 1
    continue
  }
  if (comment && !localText.includes(comment)) blocks.unshift(`  // ${comment}`)
  const next = appendBlock(localText, blocks.join('\n'))
  if (!next) {
    console.error(`[${group}/${lang}] 找不到语言包对象的结尾，未写入`)
    process.exitCode = 1
    continue
  }
  writeFileSync(localFile, next)
  inserted += 1
  console.log(`[${group}/${lang}] +${missing.length} 键`)
}

console.log(`${group}：写入 ${inserted} 个语言包，跳过 ${skipped} 个`)
