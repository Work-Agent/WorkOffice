#!/usr/bin/env node
// ─── P3-B 视觉回归统一门禁（npm run gate:style） ───────────────────────
//
// 自动模式（默认）：
//   1. L1–L3：风格/覆盖/模板/提取 + 预设样板 + 全 25 版式覆盖矩阵自动测试；
//   2. Golden skeleton：benchmarks/visual.mjs 对比基准骨架（结构，不是像素）。
//
// 完整评审模式（--with-render）：
//   自动模式 + L4 样板渲染（benchmarks/style-samples.mjs → .render/style/ PNG）；
//   L4 只生成人工/Agent 抽检素材，不把人工判断伪装成自动通过。
//
// 用法：
//   node benchmarks/style-regression.mjs                # 自动门禁
//   node benchmarks/style-regression.mjs --with-render  # 自动门禁 + L4 样张
//   npm run gate:style
//   npm run gate:style:full
//
// 说明：npm test 仍跑纯自动化测试，不包含 L4 渲染。

import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const withRender = process.argv.includes('--with-render')

// L1–L3 覆盖：预设/版式/字体/背景/图表/合并/provenance/模板提取/StyleTemplate/Notes + 全 25 版式矩阵
const STYLE_TESTS = [
  'tests/styles.test.mjs',
  'tests/preset-samples.test.mjs',
  'tests/preset-coverage.test.mjs',
  'tests/org-chart.test.mjs',
  'tests/roadmap.test.mjs',
  'tests/layout-capacity.test.mjs',
  'tests/style-sample-manifest.test.mjs',
  'tests/typography.test.mjs',
  'tests/typography-integration.test.mjs',
  'tests/deck-plan.test.mjs',
  'tests/typography-layout.test.mjs',
  'tests/p0-real-case.test.mjs',
  'tests/p1-deepening.test.mjs',
  'tests/pptx-quality-benchmark.test.mjs',
  'tests/skill-contract.test.mjs',
  'tests/layout-params.test.mjs',
  'tests/art-direction.test.mjs',
  'tests/style-guide.test.mjs',
  'tests/style-override.test.mjs',
  'tests/style-adapters.test.mjs',
  'tests/style-extract.test.mjs',
  'tests/style-templates.test.mjs',
  'tests/style-notes.test.mjs',
]

const steps = [
  {
    name: 'L1–L3 风格与版式覆盖测试',
    cmd: process.execPath,
    args: ['--test', ...STYLE_TESTS.map((file) => join(root, file))],
  },
  {
    name: 'Golden skeleton 对比（benchmarks/visual.mjs）',
    cmd: process.execPath,
    args: [join(root, 'benchmarks/visual.mjs')],
  },
]
if (withRender) {
  steps.push({
    name: 'L4 样板渲染（生成人工/Agent 抽检素材，不参与自动判定）',
    cmd: process.execPath,
    args: [join(root, 'benchmarks/style-samples.mjs')],
  })
}

const failed = []
for (const [index, step] of steps.entries()) {
  console.log(`\n[${index + 1}/${steps.length}] ${step.name}`)
  const result = spawnSync(step.cmd, step.args, {
    cwd: root,
    stdio: 'inherit',
    env: process.env,
  })
  if (result.status !== 0) {
    failed.push(step.name)
    break
  }
}

if (failed.length > 0) {
  console.error(`\nstyle gate FAILED: ${failed.join(' / ')}`)
  process.exit(1)
}

if (withRender) {
  console.log(
    '\nstyle gate ok · 自动门禁（L1–L3 + golden）通过；L4 样张已生成 → benchmarks/.render/style/（需人工/Agent 视觉抽检，不参与自动通过判定）',
  )
} else {
  console.log('\nstyle gate ok · 自动门禁（L1–L3 + golden）通过（加 --with-render 生成 L4 样张）')
}
