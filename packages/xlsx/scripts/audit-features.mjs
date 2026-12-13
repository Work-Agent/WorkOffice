/**
 * xlsx 功能面审计：pin 之后进树的能力，**是不是真的接到了页面入口**。
 *
 * 为什么需要它：`editor-diff` 只保证「fork 清单与上游一致」，物化树里多出 33 个
 * 文件也不代表它们被 App 用到。这份脚本从页面入口（`src/page/main.ts`）走一遍
 * ESM 引用图，逐项回答三件事：
 *
 *   1. 模块在不在（物化树 / vendor 里有没有）
 *   2. 从入口可不可达（= 有没有被接线，而不是躺在树里的死代码）
 *   3. 需要的宿主 API 有没有实现（`workstudio-host.ts` 里的 `window.desktopApi` 面）
 *
 *   node scripts/audit-features.mjs            # 表格
 *   node scripts/audit-features.mjs --json     # 机读
 *   node scripts/audit-features.mjs --strict   # 未接线 / 宿主缺实现也算失败（R3 收口后开）
 *   node scripts/audit-features.mjs --write    # 写回 docs/xlsx-feature-status.md
 */

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repo = resolve(root, '../..')
const vendor = join(repo, 'vendor/genoffice')
const buildRenderer = join(root, 'build/sheets/src/renderer')
const buildShared = join(root, 'build/sheets/src/shared')
const ownSrc = join(root, 'src')

const argv = process.argv.slice(2)
const asJson = argv.includes('--json')
const strict = argv.includes('--strict')
const write = argv.includes('--write')

/** pin 之后上游新增、要逐项验收的能力 */
const FEATURES = [
  {
    name: '页面布局视图',
    modules: ['PageLayoutView.tsx', 'page-layout-view.ts', 'use-page-layout.ts'],
    wiring: ['pageLayoutView'],
    hostDeps: [],
    i18n: ['appPageLayoutView', 'appPageLayoutViewTitle'],
  },
  {
    name: '拆分窗口 + 冻结窗格增强',
    modules: ['sheet-split.ts', 'pinned-panes.ts'],
    wiring: ['splitActive'],
    hostDeps: [],
    i18n: ['appSplit'],
  },
  {
    name: 'Excel 观感（滚动条 / 表头 / 选区描边 / 网格线精度）',
    modules: [
      'virtual-scrollbar.ts',
      'scrollbar-track.ts',
      'vertical-thumb-scroll.ts',
      'header-echo.ts',
      'selection-border.ts',
      'gridline-precision.ts',
    ],
    wiring: ['installGridlinePrecision', 'installExcelSelectionBorder', 'installDeferredVerticalThumb'],
    hostDeps: [],
    i18n: [],
  },
  {
    name: '公式栏 + 函数输入预览',
    modules: ['formula-bar-surface.ts', 'function-formula-preview.ts'],
    wiring: ['installFormulaBarSurface'],
    hostDeps: [],
    i18n: [],
  },
  {
    name: 'GROUPBY / PIVOTBY 聚合',
    modules: ['excel-365-aggregators.ts'],
    wiring: ['installExcel365Aggregators'],
    hostDeps: [],
    i18n: [],
  },
  {
    name: '数字分隔符 / 前导符号公式',
    modules: ['number-separators.ts', 'leading-sign-formula.ts', 'leading-sign-formula-runtime.ts'],
    wiring: ['setNumberSeparators'],
    hostDeps: [],
    i18n: [],
  },
  {
    name: '大筛选面板',
    modules: ['LargeFilterPanel.tsx', 'large-filter.ts', 'i18n/large-filter.ts'],
    wiring: ['readLargeFilterPage'],
    hostDeps: ['filterWorkbookRows'],
    i18n: [],
  },
  {
    name: '图表字段读取（列 / 系列）',
    modules: ['chart-column-read.ts', 'chart-series-fields.ts'],
    wiring: ['readNamedChartColumns', 'readSeriesRef'],
    hostDeps: [],
    i18n: [],
  },
  {
    name: '删除整字（字素簇）',
    modules: ['delete-grapheme.ts'],
    wiring: ['installGraphemeDelete'],
    hostDeps: [],
    i18n: [],
  },
  {
    name: '右键菜单二级 / 状态保持',
    modules: ['context-submenu-switch.ts', 'context-reset.ts'],
    wiring: ['contextSubmenu'],
    hostDeps: [],
    i18n: [],
  },
  {
    name: '表格筛选往返 / 查询刷新 / 双面打印',
    modules: ['filter-range-outline.ts', 'filtered-copy.ts', 'PrintDialog.tsx'],
    wiring: ['filterStates', 'refreshWorkbookConnection', 'duplex'],
    hostDeps: ['refreshWorkbookConnection', 'printWorkbook'],
    i18n: ['dlgPrintDuplex'],
  },
  {
    name: '单元格模式 / 画布尺寸 / 滚动跟随',
    modules: ['cell-mode.ts', 'canvas-resize.ts', 'editor-scroll-follow.ts'],
    wiring: ['cellMode'],
    hostDeps: [],
    i18n: ['appModeReady', 'appModeEnter', 'appModeEdit'],
  },
]

// ── ESM 引用图 ───────────────────────────────────────────────────────────────

const EXTENSIONS = ['', '.ts', '.tsx', '.css', '.json', '/index.ts', '/index.tsx']
const resolveFile = (base) => {
  for (const ext of EXTENSIONS) {
    const candidate = `${base}${ext}`
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

const resolveSpecifier = (specifier, fromFile) => {
  if (specifier.startsWith('.')) return resolveFile(resolve(dirname(fromFile), specifier))
  if (specifier.startsWith('@sheets/')) {
    const rest = specifier.slice('@sheets/'.length)
    return resolveFile(join(buildRenderer, rest)) ?? resolveFile(join(buildShared, rest))
  }
  if (specifier.startsWith('@xlsx/')) return resolveFile(join(ownSrc, specifier.slice('@xlsx/'.length)))
  if (specifier.startsWith('@genoffice/')) {
    const rest = specifier.slice('@genoffice/'.length)
    const slash = rest.indexOf('/')
    const pkg = slash < 0 ? rest : rest.slice(0, slash)
    const sub = slash < 0 ? '' : rest.slice(slash + 1)
    return resolveFile(join(vendor, 'packages', pkg, 'src', sub))
  }
  return null
}

const SPECIFIER =
  /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]/gm
const specifiersOf = (file) => {
  const text = readFileSync(file, 'utf8')
  const out = new Set()
  for (const match of text.matchAll(SPECIFIER)) {
    const specifier = match[1] ?? match[2]
    if (specifier) out.add(specifier)
  }
  return out
}

const entry = join(ownSrc, 'page/main.ts')
const reachable = new Map() // file -> importer (first seen)
const queue = [entry]
reachable.set(entry, null)
while (queue.length > 0) {
  const file = queue.shift()
  if (!/\.(ts|tsx)$/.test(file)) continue
  for (const specifier of specifiersOf(file)) {
    const target = resolveSpecifier(specifier, file)
    if (target === null || reachable.has(target)) continue
    reachable.set(target, file)
    queue.push(target)
  }
}

const rel = (file) => relative(repo, file).replaceAll('\\', '/')
const reachableList = [...reachable.keys()]

/** 模块在树里存在吗（物化树 / 我们的 fork） */
const moduleExists = (module) => {
  if (module.startsWith('i18n/')) {
    return existsSync(join(buildRenderer, module)) || existsSync(join(ownSrc, 'editor', module))
  }
  return (
    existsSync(join(buildRenderer, module)) || existsSync(join(ownSrc, 'editor', module))
  )
}

/** 从入口能不能走到这个模块（按文件名匹配被导入的模块） */
const moduleReachable = (module) => {
  const suffix = `/${module}`
  return reachableList.filter((file) => rel(file).endsWith(suffix))
}

/** 接线符号出现在哪些可达文件里 */
const symbolFiles = (symbol) => {
  const hits = []
  for (const file of reachableList) {
    if (!/\.(ts|tsx)$/.test(file)) continue
    if (readFileSync(file, 'utf8').includes(symbol)) hits.push(file)
  }
  return hits
}

const hostText = readFileSync(join(ownSrc, 'editor/workstudio-host.ts'), 'utf8')
const hostProvides = (name) => new RegExp(`(?:^|\\s)${name}:`).test(hostText)
/** 有实现但明确「页面桥不支持」：方法体里带「暂未实现」的显式拒绝 */
const hostUnsupported = (name) =>
  new RegExp(`\\s${name}: async \\(\\) => \\{[\\s\\S]{0,600}?暂未实现`).test(hostText)

const zhStrings = (() => {
  // app 与 dialogs 两个 shard 都查：文案键分散在两边
  const candidates = ['app', 'dialogs'].flatMap((shard) => [
    join(buildRenderer, 'i18n', shard, 'zh.ts'),
    join(ownSrc, 'editor/i18n', shard, 'zh.ts'),
  ])
  const text = candidates.filter(existsSync).map((file) => readFileSync(file, 'utf8')).join('\n')
  return new Set([...text.matchAll(/^ {2}([A-Za-z][A-Za-z0-9_]*):/gm)].map((match) => match[1]))
})()

const rows = FEATURES.map((feature) => {
  const moduleStates = feature.modules.map((module) => {
    const exists = moduleExists(module)
    const reach = moduleReachable(module)
    return { module, exists, reachable: reach.length > 0, importers: reach.map(rel) }
  })
  const wiring = feature.wiring.map((symbol) => ({ symbol, files: symbolFiles(symbol).map(rel) }))
  const host = feature.hostDeps.map((name) => ({
    name,
    implemented: hostProvides(name),
    unsupported: hostProvides(name) && hostUnsupported(name),
  }))
  const missingI18n = feature.i18n.filter((key) => !zhStrings.has(key))

  const missingModules = moduleStates.filter((state) => !state.exists)
  const unwiredModules = moduleStates.filter((state) => state.exists && !state.reachable)
  const wired = wiring.filter((item) => item.files.length > 0)
  const hostGaps = host.filter((item) => !item.implemented)
  const hostDegraded = host.filter((item) => item.unsupported)

  const status =
    missingModules.length > 0
      ? 'missing'
      : unwiredModules.length > 0 || wired.length === 0
        ? 'unwired'
        : hostGaps.length > 0
          ? 'wired+hostgap'
          : hostDegraded.length > 0
            ? 'wired+degraded'
            : 'ok'

  return {
    name: feature.name,
    status,
    modules: moduleStates,
    wiring,
    host,
    missingI18n,
  }
})

const STATUS_LABEL = {
  ok: '✓ 已接线',
  'wired+hostgap': '◐ 已接线（缺宿主 API）',
  'wired+degraded': '◐ 已接线（页面桥显式降级）',
  unwired: '○ 未接线',
  missing: '✗ 缺模块',
}

if (asJson) {
  console.log(JSON.stringify(rows, null, 2))
} else {
  console.log('xlsx 功能面审计（入口 = src/page/main.ts，可达文件 ' + reachableList.length + ' 个）\n')
  for (const row of rows) {
    console.log(`${STATUS_LABEL[row.status]}  ${row.name}`)
    for (const module of row.modules) {
      if (!module.exists) console.log(`    ✗ 模块不存在：${module.module}`)
      else if (!module.reachable) console.log(`    ○ 树里有但接不到：${module.module}`)
      else console.log(`    ✓ ${module.module} ← ${module.importers[0]}`)
    }
    for (const item of row.wiring) {
      if (item.files.length === 0) console.log(`    ○ 接线符号没出现：${item.symbol}`)
      else console.log(`    ✓ ${item.symbol} @ ${item.files[0]}`)
    }
    for (const item of row.host) {
      if (!item.implemented) console.log(`    ! 宿主未实现：${item.name}`)
      else if (item.unsupported) console.log(`    ◐ 宿主显式降级：${item.name}（页面桥抛明确错误）`)
    }
    if (row.missingI18n.length > 0) console.log(`    ! 缺文案：${row.missingI18n.join(', ')}`)
  }
  const tally = rows.reduce((acc, row) => ({ ...acc, [row.status]: (acc[row.status] ?? 0) + 1 }), {})
  console.log(
    `\n合计：ok ${tally.ok ?? 0} · 降级 ${tally['wired+degraded'] ?? 0} · 缺宿主 ${tally['wired+hostgap'] ?? 0} · 未接线 ${tally.unwired ?? 0} · 缺模块 ${tally.missing ?? 0}`,
  )
}

if (write) {
  const lines = [
    '# xlsx 功能面状态（自动生成）',
    '',
    '> 由 `node packages/xlsx/scripts/audit-features.mjs --write` 生成。',
    '> 判定：模块在树里 + 从页面入口可达（= 接线了）+ 宿主 API 到位。',
    '',
    '| 功能 | 状态 | 缺失项 |',
    '| --- | --- | --- |',
    ...rows.map((row) => {
      const gaps = [
        ...row.modules.filter((m) => !m.exists).map((m) => `缺模块 ${m.module}`),
        ...row.modules.filter((m) => m.exists && !m.reachable).map((m) => `未接线 ${m.module}`),
        ...(row.wiring.length > 0 && row.wiring.every((w) => w.files.length === 0)
          ? [`接线符号未见：${row.wiring.map((w) => w.symbol).join(', ')}`]
          : []),
        ...row.host.filter((h) => !h.implemented).map((h) => `宿主 ${h.name}`),
        ...row.host.filter((h) => h.unsupported).map((h) => `宿主 ${h.name}（降级）`),
        ...(row.missingI18n.length > 0 ? [`文案 ${row.missingI18n.join(', ')}`] : []),
      ]
      return `| ${row.name} | ${STATUS_LABEL[row.status]} | ${gaps.join('；') || '—'} |`
    }),
    '',
  ]
  const target = join(repo, 'docs/xlsx-feature-status.md')
  writeFileSync(target, lines.join('\n'))
  console.log(`\n写回 ${rel(target)}`)
}

const hardFail = rows.some((row) => row.status === 'missing')
const softFail = rows.some((row) => row.status !== 'ok')
if (hardFail || (strict && softFail)) process.exitCode = 1
