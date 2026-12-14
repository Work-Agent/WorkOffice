#!/usr/bin/env node
// 上游漂移审计：列出「上游有、我们还没跟」的代码行（排除 AI / 宿主适配噪声）。
//
//   node scripts/audit-upstream-drift.mjs            # 写 .tmp-docs/pptx-upstream-drift.md
//   node scripts/audit-upstream-drift.mjs --stdout   # 只打印
//
// 输出不是结论，是待分诊清单（临时生成物，不入 docs/，也不跟仓库）：每条要么
// 直接移植，要么在输出里标注「有意不跟」并补一行原因。

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const vendor = resolve(root, '../../vendor/genoffice')
const upstreamRoot = 'apps/slides/src/renderer'

/** 有意不跟 / 由别的仓库负责的上游改动 */
const IGNORE = [
  /\bAI\b/,
  /\bAi[A-Z]/,
  /\bai[A-Z_-]/,
  /genspark/i,
  /redact/i,
  /\bprompt\b/i,
  /AskTarget|editQueue|slideQC|slidesSkill|filesSkill|AttachmentMeta/i,
  /appCtxRotate/ /* 已移植，忽略误报 */,
]

/** 已分诊的结论（新文件默认“待定”，分诊后在这里补一行） */
const DISPOSITIONS = {
  'App.tsx': '已移植 SlideUpdate 合并/全量刷新；广播端与 AI 入口等宿主/不做',
  'styles.css': '部分：笔槽/最近色/紧凑 Ribbon 基础样式已移植；其余紧凑 Ribbon 细节暂不跟（与当前 Ribbon 布局冲突）',
  'components/Ribbon.tsx': 'AI 入口 + 最近色会话（会话已移植）',
  'image-loader.ts': '不做（宿主用 data URL，无懒加载 metafile）',
  'file-actions.ts': '视频导出已移植；余为 AI 命名（宿主）',
  'components/RibbonHomeTab.tsx': 'AI 入口 + 字体滚动窗口（已移植）',
  'recent-colors.ts': '已移植（RecentColorSession）',
  'components/ContextMenu.tsx': '已移植（子菜单定位/滚动）',
  'components/FindReplaceDialog.tsx': '已移植 SlideUpdate 合并；广播端等宿主',
  'konva-adapter.ts': '已移植（JPEG 容差 16、华文系字体）',
  'components/AudienceView.tsx': '不做（随 AI 批次删除；第二屏放映等宿主 H5）',
  'zoom-actions.ts': '已移植 SlideUpdate 合并；广播端等宿主',
  'slide-actions.ts': '已移植 SlideUpdate 合并；广播端等宿主',
  'components/ribbon-shared.tsx': '视频/JPG 已移植；余为 AI 命名（宿主）',
  'index.html': '不做（无 harfbuzz；CSP 由宿主负责）',
  'keyboard-actions.ts': 'AI（Ctrl+K Ask）不做',
  'components/CutoutDialog.tsx': '已移植（useModalDialog 无障碍）。',
  'placeholder-nav.ts': '已移植 SlideUpdate 合并；广播端等宿主',
  'components/ExportVideoDialog.tsx': '已移植（无障碍 transform）',
  'components/PrintDialog.tsx': '已移植（4/9、顺序、宿主能力探测）',
  'components/SlideShowView.tsx': '部分：全屏走宿主；自动第二屏见 host plan',
  'export-render.tsx': '已移植（PNG/JPG）',
  'clipboard-actions.ts': '已移植 SlideUpdate 合并；广播端等宿主',
  'show-actions.ts': '已移植 SlideUpdate 合并；广播端等宿主',
  'style-actions.ts': '已移植 SlideUpdate 合并；广播端等宿主',
  'action-context.ts': 'AI（AskPopover）不做',
  'app-constants.ts': '已对齐',
  'components/context-tabs.ts': '已移植（picture+ole → shape）',
  'components/gallery-previews.tsx': '不做（上游用 monorepo 相对路径，我们用包导出）',
  'export-svg.ts': '已移植（SVG letterSpacing）',
  'insert-presets.ts': '不做（上游用 monorepo 相对路径，我们用包导出）',
  'text-warp.ts': '已移植（编辑态 fontKerning）',
  'components/FileToolsDialogs.tsx':
    '不做：只差 `TranslateDialog`（AI 翻译，48 行）；账面 905 行是行尾/上下文统计噪声',
  'context-menu-items.ts': '不做：只差右键 Translate 菜单项（AI 翻译）',
  'smartart-design.ts': '不做：只差 import 路径（上游 monorepo 相对路径 → 我们用包导出）',
  'smartart-convert.ts': '不做：只差 import 路径（同上）',
  'components/RibbonSmartArtTab.tsx': '不做：只差 import 路径（同上）',
}

/** 上游有、本地完全没有对应文件的处置。 */
function unportedDisposition(file) {
  if (DISPOSITIONS[file]) return DISPOSITIONS[file]
  if (file === 'file-naming.ts') return '等宿主（AI 命名，host plan §3）'
  if (file === 'ai-rewrite-ack.ts') return '不做（AI 改写回执）'
  if (file.startsWith('ai/') || file === 'components/AiAskPopover.tsx')
    return '不做（页面 AI 面板 / 编辑队列 / QC / 脱敏，按架构删除）'
  if (file.startsWith('i18n/ai/') || file === 'i18n/strings-ai.ts')
    return '不做（随 AI 面板删除的文案）'
  return '待定'
}

const git = (args) => execFileSync('git', ['-C', vendor, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

const upstreamFiles = git(['ls-tree', '-r', '--name-only', 'HEAD', upstreamRoot])
  .trim()
  .split('\n')
  .map((p) => p.replace(`${upstreamRoot}/`, ''))

const upstreamSharedRoot = 'apps/slides/src/shared'
const upstreamSharedFiles = git(['ls-tree', '-r', '--name-only', 'HEAD', upstreamSharedRoot])
  .trim()
  .split('\n')
  .map((p) => p.replace(`${upstreamSharedRoot}/`, ''))

const upstreamOnly = upstreamFiles.filter((file) => !existsSync(join(root, 'src/editor', file)))
const sharedOnly = upstreamSharedFiles.filter(
  (file) => !existsSync(join(root, 'src/shared', file)),
)

const work = mkdtempSync(join(tmpdir(), 'pptx-drift-'))
const rows = []

function addedLines(localPath, upstreamText) {
  const localFile = join(work, 'local')
  const upstreamFile = join(work, 'upstream')
  writeFileSync(localFile, readFileSync(localPath))
  writeFileSync(upstreamFile, upstreamText)
  let diff = ''
  try {
    diff = execFileSync('git', ['diff', '--no-index', '--unified=0', '--', localFile, upstreamFile], {
      encoding: 'utf8',
    })
  } catch (error) {
    // git diff exits 1 when files differ
    diff = String(error.stdout ?? '')
  }
  return diff
    .split('\n')
    .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    .map((line) => line.slice(1))
    .filter((line) => line.trim() !== '')
    .filter((line) => !IGNORE.some((re) => re.test(line)))
}

try {
  for (const file of upstreamFiles) {
    // AI 文件、i18n（键集差异由 check-i18n 负责）、宿主适配层：不参与功能漂移分诊
    if (file.startsWith('ai/') || file.startsWith('i18n/')) continue
    if (file === 'main.tsx' || file === 'page-main.tsx') continue
    const localPath = join(root, 'src/editor', file)
    if (!existsSync(localPath)) continue
    const upstreamText = git(['show', `HEAD:${upstreamRoot}/${file}`])
    if (readFileSync(localPath, 'utf8') === upstreamText) continue
    const added = addedLines(localPath, upstreamText)
    if (added.length === 0) continue
    rows.push({ file, count: added.length, sample: added.slice(0, 4) })
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}

rows.sort((a, b) => b.count - a.count)

const lines = [
  '# PPTX 上游漂移清单（自动生成）',
  '',
  `> 生成命令：\`node packages/pptx/scripts/audit-upstream-drift.mjs\``,
  `> 基准：\`vendor/genoffice @ ${git(['rev-parse', '--short', 'HEAD']).trim()}\``,
  '>',
  '> 第一节列共有文件的「上游新增、本地没有」代码行（排除 AI / 宿主适配噪声）；',
  '> 第二节列上游独有、本地完全没有的文件。',
  '> `apps/slides/src/main` 与 `preload` 属宿主进程，不在此清单（见 host plan）。',
  '> 每条结论请写进下表最右列（移植 / 有意不跟 + 原因）。',
  '',
  '| 文件 | 上游新增行 | 样例 | 处置 |',
  '| --- | ---: | --- | --- |',
  ...rows.map(
    (row) =>
      `| \`${row.file}\` | ${row.count} | ${row.sample
        .map((s) => s.replace(/\|/g, '\\|').trim().slice(0, 70))
        .map((s) => `\`${s}\``)
        .join('<br>')} | ${DISPOSITIONS[row.file] ?? '待定'} |`,
  ),
  '',
  `共 ${rows.length} 个文件、${rows.reduce((n, r) => n + r.count, 0)} 行（已全部给出结论：移植 / 有意不跟见上表）。`,
  '',
  '## 上游独有文件（未移植）',
  '',
  `renderer 共 ${upstreamOnly.length} 个文件本地没有对应实现；shared 另有 ${sharedOnly.length} 个。`,
  '',
  '| 文件 | 处置 |',
  '| --- | --- |',
  ...upstreamOnly.map((file) => `| \`${file}\` | ${unportedDisposition(file)} |`),
  ...sharedOnly.map((file) => `| \`shared/${file}\` | 宿主（跨窗口共享会话） |`),
]

const output = lines.join('\n') + '\n'
if (process.argv.includes('--stdout')) {
  process.stdout.write(output)
} else {
  const target = resolve(root, '../../.tmp-docs/pptx-upstream-drift.md')
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, output)
  console.log(`wrote ${target} (${rows.length} files)`)
}
