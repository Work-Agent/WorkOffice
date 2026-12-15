/**
 * pptx 宿主面审计：上游 renderer 用到的 `window.slidesApi` 成员，我们 `page/host.ts` 实现了多少。
 *
 * 为什么需要它：pptx 跟 pin 的瓶颈不在页面组件，而在**页面桥**——上游 renderer 指望
 * 主进程提供的一批能力，我们是用 `src/page/host.ts` 在页面里实现同一套签名。
 * 每升一次 pin，先看这张表就知道要补多少、补哪些。
 *
 *   node scripts/audit-host-surface.mjs            # 分组表格
 *   node scripts/audit-host-surface.mjs --json     # 机读
 *
 * 分组口径：
 *   page  页面侧必须实现（画布/模型/事务/历史/导出渲染…）——这是真工作量
 *   host  需要宿主能力（文件选择器、字体目录、最近文件、导出目录…）→ 工单
 *   shell 宿主事件/状态（on* / isDirty / 语言…）→ 页面桥已有或工单
 *   ai    AI 相关（本项目不做，页面无 AI 入口）
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repo = resolve(root, '../..')
const vendorRenderer = join(repo, 'vendor/genoffice/apps/slides/src/renderer')

const walk = (dir, out = []) => {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(path)
  }
  return out
}

const AI =
  /^(ai|Ai|onAi|onGsk|aiGsk|openAiModelSettings|openSkillsSettings|skillsList|skillText|localPageDraft|generateImage|imageSearch|webSearch|analyzeMedia|aiSnapshotRestore|getAiSettings|setAiSettings|setAiPanelPrefs)/

const HOST_ONLY =
  /^(pick|openPptx|openActionFile|openLinkedDeck|openObject|saveAs|moveFile|renameFile|getRecentFiles|consumePendingOpen|consumeHeadlessExport|headlessExportDone|fontCatalog|fontDownload|fontInstallLocal|privateFont|exportImages|importOutline|save$|savePicture|reportCloseSaveResult|reportCommandState)/

const SHELL = /^(on[A-Z]|isDirty|setAutoSavePref|getLanguage|setSpellLanguages|setReadOnly|getReadOnly|onReadOnly)/

const used = new Set()
for (const file of walk(vendorRenderer)) {
  const text = readFileSync(file, 'utf8')
  for (const match of text.matchAll(/(?:window\.)?slidesApi\??\.(\w+)/g)) used.add(match[1])
}

const hostText = readFileSync(join(root, 'src/page/host.ts'), 'utf8')
// 真实现（直接挂到 api，或写在 `const api: any = { … }` 字面量里）与兜底桩（先挂到 stubs，
// 块尾 fill 只补空位）分开统计：
// 桩不许盖掉真实现 —— 盖掉过一次：newBlank/openPptx/save/undo 变成拒绝桩，页面卡在「正在打开…」。
const assigned = new Set([...hostText.matchAll(/^\s*api\.(\w+)\s*=/gm)].map((match) => match[1]))
const literalText = hostText.slice(hostText.indexOf('const api: any = {'))
const literalEnd = literalText.search(/\r?\n {2}\}\r?\n/)
const literal = new Set(
  [...literalText.slice(0, literalEnd).matchAll(/^ {4}([A-Za-z_$][\w$]*)\s*[:,]/gm)].map(
    (match) => match[1],
  ),
)
const real = new Set([...assigned, ...literal])
const stubbed = new Set([...hostText.matchAll(/^\s*stubs\.(\w+)\s*=/gm)].map((match) => match[1]))
const provided = new Set([...real, ...stubbed])
/** 有真实现却又写了桩（只应出现在有意用 op 实现升级的几个成员上）。 */
const shadowed = [...stubbed].filter((name) => real.has(name)).sort()
const pureStubs = [...stubbed].filter((name) => !real.has(name))

const missing = [...used].filter((name) => !provided.has(name)).sort()
const groups = { page: [], host: [], shell: [], ai: [] }
for (const name of missing) {
  if (AI.test(name)) groups.ai.push(name)
  else if (HOST_ONLY.test(name)) groups.host.push(name)
  else if (SHELL.test(name)) groups.shell.push(name)
  else groups.page.push(name)
}

if (process.argv.includes('--json')) {
  console.log(
    JSON.stringify(
      {
        used: used.size,
        provided: provided.size,
        real: real.size,
        stubbed: stubbed.size,
        pureStubs: pureStubs.length,
        shadowed,
        missing: missing.length,
        groups,
      },
      null,
      2,
    ),
  )
} else {
  console.log(
    `上游 renderer 用到 slidesApi ${used.size} 个成员；我们的 page/host.ts 实现 ${provided.size}；缺 ${missing.length}`,
  )
  console.log(
    `  真实现 ${real.size} · 兜底桩 ${pureStubs.length}` +
      (shadowed.length
        ? ` · 桩被真实现覆盖 ${shadowed.length}（${shadowed.slice(0, 8).join(' ')}${shadowed.length > 8 ? ' …' : ''}）`
        : ''),
  )
  if (pureStubs.length) console.log(`  剩余兜底桩：${pureStubs.sort().join(' ')}`)
  console.log(
    `  页面侧要补 ${groups.page.length} · 宿主能力 ${groups.host.length} · 宿主事件 ${groups.shell.length} · AI（不做）${groups.ai.length}`,
  )
  for (const name of ['page', 'host', 'shell']) {
    if (groups[name].length === 0) continue
    console.log(`\n${name}（${groups[name].length}）：`)
    console.log(`  ${groups[name].join(' ')}`)
  }
}
