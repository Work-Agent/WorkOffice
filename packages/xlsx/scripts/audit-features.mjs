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
 *   node scripts/audit-features.mjs --write    # 写回 docs/xlsx/xlsx-feature-status.md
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

/** 真机手测验收结果（人工/脚本在真实宿主里跑出来的，写得能复查） */
const MANUAL_CHECKS = [
  ['视图 ▸ 页面布局视图', '✓', '小表（可全量载入）：`.page-layout-view` + iframe 页内容渲染（3286 字节版面），切回普通视图卸载；超全量预算的工作簿提示「过大无法完整载入内存，因此无法打印或导出为 PDF」'],
  ['视图 ▸ 拆分窗口', '✓', '按钮按下态 `is-current`/`aria-pressed` 开→关切换'],
  ['Excel 观感：选区描边 / 表头回显 / 虚拟滚动条', '✓', '选区上/下描边 2 设备像素（DPR 1.25，即 2 CSS px）；换选区表头带 3434 像素重绘；3 行小表竖向 thumb 占轨道 83%（未启用虚拟滚动条时 ~1%）'],
  ['公式栏 + 函数输入预览', '✓', '公式 ▸ 插入函数 对话框列出全部函数（含参数签名）；单元格内预览路径无报错'],
  ['GROUPBY / PIVOTBY', '✓', '`=GROUPBY(A2:A6,B2:B6,SUM)` → 甲 19 / 乙 8；`=PIVOTBY(A2:A6,E2:E6,B2:B6,SUM)` → 列头 x/y、甲x 17、甲y 2、乙y 8'],
  ['数字分隔符 / 前导符号公式', '✓', '插件语言 de（逗号小数）：输入 `15,68` → 数值 15.68（显示 15,68）；输入 `+20*20` 存为公式 `=+20*20` = 400'],
  ['大筛选面板（大数据量）', '◐ 已接线（宿主阻塞）', '文件自带 autoFilter 且超全量载入预算：点筛选箭头弹层 `role=alert` 显示「大筛选面板需要宿主索引整张表，页面桥暂未实现该宿主 API」，不崩'],
  ['图表字段读取（列 / 系列）', '✓', '插入柱形图 → 点选出现「图表设计」上下文选项卡 → 选择数据对话框读出 系列名「数量」、数值 `\'数据\'!$B$2:$B$6`、分类 `\'数据\'!$A$2:$A$6`'],
  ['删除整字（字素簇）', '✓', '`a👨‍👩‍👧` 中 Backspace 一次删掉整个 ZWJ 字素簇 → `a`'],
  ['右键菜单二级 / 状态保持', '✓', '右键弹出菜单（canvas 菜单，像素 diff），悬停「数字格式」二级子菜单 0.8s→1.4s 保持展开'],
  ['表格筛选往返 / 查询刷新 / 双面打印', '◐ 已接线（宿主阻塞）', '数据 ▸ 刷新查询（有连接时）与查询对话框的刷新按钮都提示「刷新查询需要宿主联网取数…」；全部刷新（透视表）提示「工作簿中没有透视表」不崩；双面打印随打印链路阻塞'],
  ['单元格模式 / 画布尺寸 / 滚动跟随', '✓', '状态栏 就绪→输入→就绪→编辑（F2）；窗口 resize 画布 953×632→1072×737；编辑中滚轮 200px 编辑器 DOM 跟随（y 48→-152）'],
  ['合并工作簿（本地实现）', '✓', '数据 ▸ 合并工作簿 选 2 个文件 → 导入「来源一」+ 同名去重「数据 (2)」；单元格与合并区（A1:B1）随导入'],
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
    '## 真机手测验收（2026-12-15）',
    '',
    '> Electron 宿主 + 当前构建的插件页（安装到临时数据根），脚本驱动真实 UI',
    '> （带真实工作簿/合并/查询连接/大表 autoFilter 等夹具），共 26 项断言全过；',
    '> 标「阻塞」的项等宿主能力，页面侧均给出显式降级提示（不崩、不静默）。',
    '',
    '| 验收项 | 结果 | 证据 |',
    '| --- | --- | --- |',
    ...MANUAL_CHECKS.map(([item, verdict, evidence]) => `| ${item} | ${verdict} | ${evidence} |`),
    '',
    '### 阻塞项（等宿主，不改插件能做的已做完）',
    '',
    '| 项 | 现状 |',
    '| --- | --- |',
    '| `filterWorkbookRows`（大筛选面板分页） | 页面桥显式抛原因；弹层 `role=alert` 显示“需要宿主索引整张表” |',
    '| `refreshWorkbookConnection`（查询刷新 / 全部刷新） | 页面桥显式抛原因；状态栏显示“需要宿主联网取数”，查询对话框同 |',
    '| `printWorkbook` / `listPrinters` / `exportPdf` / `duplex` | 页面桥 `暂不支持`；打印/导出 PDF 不可用，页面布局仅限可全量载入的工作簿（过大时提示“过大无法完整载入内存…”） |',
    '',
  ]
  const target = join(repo, 'docs/xlsx/xlsx-feature-status.md')
  writeFileSync(target, lines.join('\n'))
  console.log(`\n写回 ${rel(target)}`)
}

const hardFail = rows.some((row) => row.status === 'missing')
const softFail = rows.some((row) => row.status !== 'ok')
if (hardFail || (strict && softFail)) process.exitCode = 1
