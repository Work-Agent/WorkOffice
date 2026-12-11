#!/usr/bin/env node
// 上游漂移审计：列出「上游有、我们还没跟」的代码行（排除 AI / 宿主适配噪声）。
//
//   node scripts/audit-upstream-drift.mjs            # 写 docs/pptx-upstream-drift.md
//   node scripts/audit-upstream-drift.mjs --stdout   # 只打印
//
// 输出不是结论，是待分诊清单：每条要么移植（进 docs/pptx-plugin-side-backlog.md），
// 要么在 docs/pptx-upstream-drift.md 标注「有意不跟」并补一行原因。

import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  'App.tsx': '宿主（共享会话/AI 入口）；其余已对齐',
  'styles.css': '部分：最近色/笔槽已移植；余为紧凑 Ribbon 样式，待分诊',
  'components/Ribbon.tsx': 'AI 入口 + 最近色会话（会话已移植）',
  'image-loader.ts': '不做（宿主用 data URL，无懒加载 metafile）',
  'file-actions.ts': '视频导出已移植；余为 AI 命名（宿主）',
  'components/RibbonHomeTab.tsx': 'AI 入口 + 字体滚动窗口（已移植）',
  'recent-colors.ts': '已移植（RecentColorSession）',
  'components/ContextMenu.tsx': '已移植（子菜单定位/滚动）',
  'components/FindReplaceDialog.tsx': '宿主（共享会话 SlideUpdate）',
  'konva-adapter.ts': '已移植（JPEG 容差 16、华文系字体）',
  'components/AudienceView.tsx': '宿主（共享会话）',
  'zoom-actions.ts': '宿主（共享会话）',
  'slide-actions.ts': '宿主（共享会话）',
  'components/ribbon-shared.tsx': '视频/JPG 已移植；余为 AI 命名（宿主）',
  'index.html': '不做（无 harfbuzz；CSP 由宿主负责）',
  'keyboard-actions.ts': 'AI（Ctrl+K Ask）不做',
  'components/CutoutDialog.tsx': '已移植（useModalDialog 无障碍）。',
  'placeholder-nav.ts': '宿主（共享会话）',
  'components/ExportVideoDialog.tsx': '已移植（无障碍 transform）',
  'components/PrintDialog.tsx': '已移植（4/9、顺序、宿主能力探测）',
  'components/SlideShowView.tsx': '部分：全屏走宿主；自动第二屏见 host plan',
  'export-render.tsx': '已移植（PNG/JPG）',
  'clipboard-actions.ts': '宿主（共享会话）',
  'show-actions.ts': '宿主（共享会话）',
  'style-actions.ts': '宿主（共享会话）',
  'action-context.ts': 'AI（AskPopover）不做',
  'app-constants.ts': '已对齐',
  'components/context-tabs.ts': '已移植（picture+ole → shape）',
  'components/gallery-previews.tsx': '不做（上游用 monorepo 相对路径，我们用包导出）',
  'export-svg.ts': '已移植（SVG letterSpacing）',
  'insert-presets.ts': '不做（上游用 monorepo 相对路径，我们用包导出）',
  'text-warp.ts': '已移植（编辑态 fontKerning）',
}

const git = (args) => execFileSync('git', ['-C', vendor, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

const upstreamFiles = git(['ls-tree', '-r', '--name-only', 'HEAD', upstreamRoot])
  .trim()
  .split('\n')
  .map((p) => p.replace(`${upstreamRoot}/`, ''))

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
  '> 只列「上游新增、本地没有」的代码行，已排除 AI / 宿主适配噪声。',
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
  `共 ${rows.length} 个文件、${rows.reduce((n, r) => n + r.count, 0)} 行待分诊。`,
]

const output = lines.join('\n') + '\n'
if (process.argv.includes('--stdout')) {
  process.stdout.write(output)
} else {
  const target = resolve(root, '../../docs/pptx-upstream-drift.md')
  writeFileSync(target, output)
  console.log(`wrote ${target} (${rows.length} files)`)
}
