#!/usr/bin/env node
// i18n 键集校验：以 zh 为基准，检查每个语言包的键集合。
//
//   node scripts/check-i18n.mjs
//
// - app / ribbon / panes 三组分别校验；
// - hu / tr 来自上游翻译 + withFallback，允许键集不同（缺失键运行时回退 en）；
// - 其余语言必须与 zh 完全一致（多键/少键都报错）。

import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const groups = ['app', 'ribbon', 'panes']
/** 由 withFallback 合并的上游语言包：键集允许与 zh 不同 */
const FALLBACK_LANGS = new Set(['hu', 'tr'])

const keySet = (file) => {
  const text = readFileSync(file, 'utf8')
  return new Set([...text.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((m) => m[1]))
}

let failures = 0
for (const group of groups) {
  const dir = join(root, 'src/editor/i18n', group)
  const languages = readdirSync(dir)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => name.slice(0, -3))
  const zh = keySet(join(dir, 'zh.ts'))

  for (const lang of languages) {
    if (FALLBACK_LANGS.has(lang)) continue
    const keys = keySet(join(dir, `${lang}.ts`))
    const missing = [...zh].filter((key) => !keys.has(key))
    const extra = [...keys].filter((key) => !zh.has(key))
    if (missing.length || extra.length) {
      failures++
      console.error(`[${group}/${lang}] missing ${missing.length}: ${missing.slice(0, 8).join(', ')}`)
      if (extra.length) console.error(`[${group}/${lang}] extra ${extra.length}: ${extra.slice(0, 8).join(', ')}`)
    }
  }
}

if (failures > 0) {
  console.error(`\n${failures} language file(s) out of sync with zh`)
  process.exit(1)
}
console.log('i18n keys ok')
