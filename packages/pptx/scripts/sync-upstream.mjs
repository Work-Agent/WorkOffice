#!/usr/bin/env node
// Materialize the files we mirror from GenOffice instead of forking them.
//
// Policy: 能 git 的不要 fork —— 上游已有的实现直接从 vendor/genoffice 取，
// 本地只保留适配层（page/host.ts、shared/ipc.ts、菜单/i18n 接线）。
// 这个脚本让“取上游”可重复、可校验（--check 在 CI/verify 里报漂移）。
//
//   node scripts/sync-upstream.mjs          # 写入
//   node scripts/sync-upstream.mjs --check  # 只校验，不一致退出 1
//
// transform 只做必要的机械剥离（上游 i18n 的 `satisfies Record<keyof typeof zh>`
// 依赖上游完整键集，我们 fork 的键集不同，保留会编译失败）。

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const vendor = resolve(root, '../../vendor/genoffice')

/** @type {Array<{ from: string, to: string, transform?: (text: string) => string }>} */
const files = [
  // 打印整页拼装（4/9 讲义、打印顺序）与打印对话框共用
  // print-html 不再镜像：它现在是 fork（自带打印顺序「横向/纵向」，上游没有），见 DEFERRED_DRIFT 上方注释
  // 共享会话：部分更新按 partPath 合并（宿主广播端仍待接）
  { from: 'apps/slides/src/shared/slide-update.ts', to: 'src/shared/slide-update.ts' },

  // 画布字距：Konva 的 fontKerning 修正
  { from: 'apps/slides/src/renderer/canvas-kerning.ts', to: 'src/editor/canvas-kerning.ts' },

  // 墨迹：铅笔笔型 + 笔收藏夹数据
  { from: 'apps/slides/src/renderer/ink.ts', to: 'src/editor/ink.ts' },
  { from: 'apps/slides/src/renderer/InkOverlay.tsx', to: 'src/editor/InkOverlay.tsx' },
  { from: 'apps/slides/src/renderer/ink-presets.ts', to: 'src/editor/ink-presets.ts' },
  { from: 'apps/slides/src/renderer/components/DrawTab.tsx', to: 'src/editor/components/DrawTab.tsx' },
  { from: 'apps/slides/src/renderer/components/icons.tsx', to: 'src/editor/components/icons.tsx' },

  // 视频导出
  { from: 'apps/slides/src/renderer/video-export/encoder.ts', to: 'src/editor/video-export/encoder.ts' },
  { from: 'apps/slides/src/renderer/video-export/export-video.ts', to: 'src/editor/video-export/export-video.ts' },
  { from: 'apps/slides/src/renderer/video-export/frames.tsx', to: 'src/editor/video-export/frames.tsx' },
  { from: 'apps/slides/src/renderer/video-export/timeline.ts', to: 'src/editor/video-export/timeline.ts' },
  { from: 'apps/slides/src/renderer/video-export/transitions.ts', to: 'src/editor/video-export/transitions.ts' },
  {
    from: 'apps/slides/src/renderer/components/ExportVideoDialog.tsx',
    to: 'src/editor/components/ExportVideoDialog.tsx',
    transform: dialogA11y,
  },
  // 视频导出依赖的共享渲染组件（上游为导出补了 stageRef / progress）
  { from: 'apps/slides/src/renderer/components/AnimatedSlide.tsx', to: 'src/editor/components/AnimatedSlide.tsx' },
  { from: 'apps/slides/src/renderer/components/MorphStage.tsx', to: 'src/editor/components/MorphStage.tsx' },

  // 尺寸对话框（纯逻辑 + 对话框）
  { from: 'apps/slides/src/renderer/slide-size.ts', to: 'src/editor/slide-size.ts' },
  { from: 'apps/slides/src/renderer/components/SlideSizeDialog.tsx', to: 'src/editor/components/SlideSizeDialog.tsx' },

]

/**
 * 语言包**不在这里镜像**：我们的 shard 有自己的键集（插件自有入口 + 去掉 AI 键），
 * 与上游逐字节对齐没有意义。键集由两个工具管：
 *   - `node scripts/check-i18n.mjs`：21 个语言必须与 zh 键集一致（CI 闸门）
 *   - `node scripts/port-i18n-keys.mjs --group <shard> --keys a,b`：新增入口时
 *     按语言从上游取译文（不手抄 21 遍）
 */

/**
 * 已知、已排期的漂移：这些文件上游在 pin 之后改过，而我们的页面层还停在 pin
 * （动画 / 墨迹 / 打印三条链要连着自己的 fork 一起改，属 pptx 批次）。
 * `--check` 只提示、不失败；清掉一条就从这里删一条。
 */
const DEFERRED_DRIFT = [
  // print-html.ts 不在这个列表里：它现在是 **fork**（我们保留了自有的打印顺序
  // 「横向/纵向」，上游没有这个选项），所以不参与镜像校验。
  'src/editor/ink.ts',
  'src/editor/InkOverlay.tsx',
  'src/editor/components/DrawTab.tsx',
  'src/editor/components/icons.tsx',
  'src/editor/video-export/export-video.ts',
  'src/editor/video-export/frames.tsx',
  'src/editor/video-export/timeline.ts',
  'src/editor/video-export/transitions.ts',
  'src/editor/components/AnimatedSlide.tsx',
  'src/editor/components/MorphStage.tsx',
  'src/editor/slide-size.ts',
]

/** 对话框无障碍：走宿主的 useModalDialog（role/aria-modal/标题关联 + 焦点归还） */
function dialogA11y(text) {
  return text
    .replace(
      "import { useEscOverlay } from '../esc-overlay'",
      "import { useModalDialog } from './modal-dialog'",
    )
    .replace(
      '  useEscOverlay(true)\n  const { t } = useI18n()',
      [
        '  const { titleId, dialogProps } = useModalDialog(() => {',
        '    if (progress == null) onClose()',
        '    else abortRef.current?.abort()',
        '  })',
        '  const { t } = useI18n()',
      ].join('\n'),
    )
    .replace(
      '      <div className="modal export-video-dialog" onClick={(e) => e.stopPropagation()}>\n        <h2>{t(\'appExportVideoTitle\')}</h2>',
      '      <div className="modal export-video-dialog" {...dialogProps} onClick={(e) => e.stopPropagation()}>\n        <h2 id={titleId}>{t(\'appExportVideoTitle\')}</h2>',
    )
}

function stripZhSatisfies(text) {
  return text
    .replace(/^import type \{ zh \} from '\.\/zh'\n\n/m, '')
    .replace(/\} satisfies Record<keyof typeof zh, string>\s*$/, '}\n')
}

const check = process.argv.includes('--check')
let drift = 0
let written = 0
const deferred = []

/** Windows checkout 常见 CRLF；上游 `git show` 是 LF，比较前统一换行。 */
function normalizeNewlines(text) {
  return text.replace(/\r\n?/g, '\n')
}

for (const file of files) {
  const upstream = normalizeNewlines(
    execFileSync('git', ['-C', vendor, 'show', `HEAD:${file.from}`], { encoding: 'utf8' }),
  )
  const expected = file.transform ? file.transform(upstream) : upstream
  const target = join(root, file.to)
  const current = existsSync(target) ? normalizeNewlines(readFileSync(target, 'utf8')) : null
  if (current === expected) continue
  if (check) {
    if (DEFERRED_DRIFT.includes(file.to)) {
      deferred.push(file.to)
      continue
    }
    drift++
    console.log(`drift: ${file.to}`)
    continue
  }
  writeFileSync(target, expected)
  written++
  console.log(`synced: ${file.to}`)
}

if (check) {
  if (deferred.length > 0) {
    console.log(`\n已排期（pptx 批次，见文件头 DEFERRED_DRIFT）：`)
    for (const file of deferred) console.log(`  defer: ${file}`)
  }
  if (drift > 0) {
    console.error(`\n${drift} file(s) differ from vendor/genoffice; run: node scripts/sync-upstream.mjs`)
    process.exit(1)
  }
  console.log('upstream sync ok')
} else {
  console.log(`\n${written} file(s) written`)
}
