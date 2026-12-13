#!/usr/bin/env node
// 从上游 GenOffice 取 i18n 文案，插入本插件的语言包（按语言逐个取值，不手抄）。
//
//   node scripts/port-i18n-keys.mjs --group ribbon --keys ribbonSymbol,ribbonSymSubset
//   node scripts/port-i18n-keys.mjs --group ribbon --keys-file keys.txt --upstream D:/DevProgram/genoffice
//
// 为什么需要它：本插件的语言包是 fork（每个语言文件用 `satisfies Record<keyof typeof zh, string>`
// 锁住键集），新增入口必须同步 21 个必须齐全的语言；上游同功能已有译文，
// 按「能 git 的不要 fork」直接从上游 apps/slides 的语言包取值，而不是自己写 21 遍。
//
// 只插入缺失的键（已有键不动）；注释行只在文件里没有时加一次。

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
const upstreamRoot = resolve(argOf('upstream', 'D:/DevProgram/genoffice'))
const keys = (
  argOf('keys', '') ||
  (argOf('keys-file') ? readFileSync(argOf('keys-file'), 'utf8').split(/[\s,]+/).join(',') : '')
)
  .split(',')
  .map((key) => key.trim())
  .filter(Boolean)

if (keys.length === 0) {
  console.error('用法：--group ribbon --keys ribbonSymbol,ribbonSymSubset [--upstream <dir>]')
  process.exit(1)
}

const upstreamDir = join(upstreamRoot, 'apps/slides/src/renderer/i18n', group)
const localDir = join(root, 'src/editor/i18n', group)
/** 由 sync-upstream 物化的语言包（只读）：不能加键，否则 `--check` 报漂移；运行时回落 en */
const MATERIALIZED = new Set(['hu', 'tr'])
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

/** 在对象结尾的 `}` / `} satisfies …` 之前插入 */
function appendBlock(text, block) {
  const tail = /\n\}(\s*satisfies[\s\S]*?)?\s*$/.exec(text)
  if (!tail) return null
  return `${text.slice(0, tail.index)}\n${block}${text.slice(tail.index)}`
}

const comment = `  // ${group}：符号对话框 / 图片工具（校正、重新着色）——文案取上游 apps/slides 同键`
let inserted = 0
let skipped = 0

for (const file of readdirSync(localDir).filter((name) => name.endsWith('.ts'))) {
  const lang = file.slice(0, -3)
  if (MATERIALIZED.has(lang)) {
    skipped += 1
    continue
  }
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
  if (!localText.includes(comment)) blocks.unshift(comment)
  const next = appendBlock(localText, blocks.join('\n'))
  if (!next) {
    console.error(`[${group}/${lang}] 找不到语言包对象的结尾，未写入`)
    process.exitCode = 1
    continue
  }
  writeFileSync(localFile, next)
  inserted += 1
  console.log(`[${group}/${lang}] +${blocks.length - (blocks.length - missing.length)} 键`)
}

console.log(`${group}：写入 ${inserted} 个语言包，跳过 ${skipped} 个`)
