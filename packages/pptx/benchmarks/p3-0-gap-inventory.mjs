// ─── P3-0：参数化版式需求缺口盘点（可复现证据） ────────────────────────
//
// 用「现有 25 版式」尽力表达 4 类典型场景（组织架构 / 流程步骤 / 方案比较 /
// 路线图），记录：
//   1. 现有版式容量上限导致的内容静默丢弃（items.slice 截断）；
//   2. 几何审计发现（溢出/重叠/越界）；
//   3. 语义表达能力缺口（层级/连接/多列矩阵/阶段分组）；
//   4. 低层 elements 逃生通道的估计工作量（需手写元素数）。
//
// 输出：benchmarks/.report/p3-0-gap-inventory.json（gitignore）
//       对应评审报告：docs/pptx-style-p3-0-inventory.md
// 用法：node benchmarks/p3-0-gap-inventory.mjs

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createHarness, loadEngine, vendorOps } from '../tests/harness.mjs'

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const engine = await loadEngine()
const { openPptx, buildRenderSlide, EMU_PER_PX_96, auditSlideFindings } = await vendorOps()
const outDir = new URL('./.report/', import.meta.url)
await mkdir(outDir, { recursive: true })

// ─── 场景样本（典型真实内容形状） ──────────────────────────────────────

const ORG_NODES = [
  { name: 'CEO', role: 'Chief Executive' },
  { name: 'VP Sales', role: '销售副总裁' },
  { name: 'VP Product', role: '产品副总裁' },
  { name: 'VP Ops', role: '运营副总裁' },
  { name: 'Sales A', role: '大客户销售' },
  { name: 'Sales B', role: '渠道销售' },
  { name: 'PM', role: '产品经理' },
  { name: 'Ops Lead', role: '交付负责人' },
  { name: 'Support', role: '客户成功' },
]

const PROCESS_STEPS = [
  { value: 'D1', title: '需求受理', note: '收集业务需求并登记' },
  { value: 'D3', title: '方案评审', note: '跨部门评审与风险确认' },
  { value: 'D5', title: '资源排期', note: '确认人力与预算' },
  { value: 'D10', title: '开发实施', note: '迭代开发与联调' },
  { value: 'D15', title: '验收上线', note: 'UAT 验收与上线' },
  { value: 'D30', title: '复盘归档', note: '指标复盘与文档归档' },
]

const PRICING = {
  plans: [
    { title: '基础版', note: '适合小团队起步' },
    { title: '专业版', note: '适合成长型企业' },
    { title: '旗舰版', note: '适合大型组织' },
  ],
  featureRows: [
    { label: '成员席位', values: ['5', '50', '不限'] },
    { label: '单文件页数', values: ['20', '100', '500'] },
    { label: '品牌模板', values: ['×', '✓', '✓'] },
    { label: '审批流', values: ['×', '✓', '✓'] },
    { label: '专属支持', values: ['工单', '7×12', '7×24'] },
  ],
}

const ROADMAP = {
  phases: [
    { name: 'Q1 启动', period: '2026 Q1', items: ['需求调研', '架构设计', '试点团队'] },
    { name: 'Q2 试点', period: '2026 Q2', items: ['核心功能', 'A/B 验证', '反馈收集'] },
    { name: 'Q3 推广', period: '2026 Q3', items: ['全量上线', '培训体系', '指标看板'] },
  ],
}

const attempts = [
  // 1) org_chart
  {
    scenario: 'org_chart',
    attempt: 'three_column_cards（9 节点平铺）',
    capabilityGap: '无层级/父子关系，无连接线；9 个节点被版式截断为 4 个',
    lowLevelEstimate: { elements: 26, reason: '9 卡片 + 9 姓名/角色文本 + 8 条连接线（手算坐标）' },
    page: {
      layout: 'three_column_cards',
      type: 'content',
      title: '组织架构（9 节点 3 层）',
      items: ORG_NODES.map((n) => ({ title: n.name, note: n.role })),
    },
    expected: ORG_NODES.flatMap((n) => [n.name]),
  },
  {
    scenario: 'org_chart',
    attempt: 'team_grid（9 节点平铺）',
    capabilityGap: '只支持 ≤4 人平铺卡片；层级与汇报关系丢失',
    page: {
      layout: 'team_grid',
      type: 'content',
      title: '组织架构（9 节点 3 层）',
      items: ORG_NODES.map((n) => ({ title: n.name, note: n.role })),
    },
    expected: ORG_NODES.map((n) => n.name),
  },
  {
    scenario: 'org_chart',
    attempt: 'data_table（9 行姓名/角色/备注）',
    capabilityGap: '可塞下 9 行（≤8 行上限外还需截断 1 行），但只有平面表格、无层级/父子/连接线语义',
    page: {
      layout: 'data_table',
      type: 'content',
      title: '组织架构（9 节点 3 层）',
      body: ['姓名', '角色', '备注'],
      items: ORG_NODES.map((n) => ({ title: n.name, value: n.role, note: '' })),
    },
    expected: ORG_NODES.map((n) => n.name),
  },
  // 2) process_steps
  {
    scenario: 'process_steps',
    attempt: 'timeline_horizontal（6 步）',
    capabilityGap: '只支持 3–5 步（第 6 步被静默截断）；无阶段分组/步骤语义',
    page: {
      layout: 'timeline_horizontal',
      type: 'content',
      title: '实施流程（6 步）',
      items: PROCESS_STEPS,
    },
    expected: PROCESS_STEPS.map((s) => s.title),
  },
  {
    scenario: 'process_steps',
    attempt: 'agenda（6 步编号列表）',
    capabilityGap: '可列 6 步，但只是编号列表：无流程箭头/阶段感，步骤价值与说明拥挤',
    page: {
      layout: 'agenda',
      type: 'content',
      title: '实施流程（6 步）',
      items: PROCESS_STEPS.map((s) => ({ title: s.title, value: s.value, note: s.note })),
    },
    expected: PROCESS_STEPS.map((s) => s.title),
  },
  // 3) pricing_table
  {
    scenario: 'pricing_table',
    attempt: 'two_column_comparison（3 方案）',
    capabilityGap: '只支持 2 项（第 3 个方案被静默截断）；无多行特性矩阵',
    page: {
      layout: 'two_column_comparison',
      type: 'content',
      title: '方案对比（3 方案 × 5 特性）',
      items: PRICING.plans.slice(0, 3).map((p) => ({ title: p.title, value: '', note: p.note })),
    },
    expected: PRICING.plans.map((p) => p.title),
  },
  {
    scenario: 'pricing_table',
    attempt: 'three_column_cards（3 方案，特性塞进 note）',
    capabilityGap: '能把 3 个方案放进去，但 5 行特性只能拼成一段长文本：矩阵行列对齐与逐项对比丢失',
    page: {
      layout: 'three_column_cards',
      type: 'content',
      title: '方案对比（3 方案 × 5 特性）',
      items: PRICING.plans.map((p, i) => ({
        title: p.title,
        value: '',
        note: PRICING.featureRows.map((r) => `${r.label}: ${r.values[i]}`).join('\n'),
      })),
    },
    expected: PRICING.plans.map((p) => p.title).concat(['成员席位', '成员席位'.slice(0, 2)]),
  },
  {
    scenario: 'pricing_table',
    attempt: 'data_table（固定 3 列）',
    capabilityGap: '固定 项目/数值/说明 三列，无法表达「特性行 × 3 方案列」的四列矩阵；行数上限 8',
    lowLevelEstimate: { elements: 33, reason: '表头 1 行 + 5 特性行 × 4 列单元格 ≈ 24 文本 + 行列底色/分隔线 ≈ 9' },
    page: {
      layout: 'data_table',
      type: 'content',
      title: '方案对比（3 方案 × 5 特性）',
      body: ['特性', '基础版', '专业版'],
      items: PRICING.featureRows.map((r) => ({ title: r.label, value: r.values[0], note: r.values[1] })),
    },
    expected: PRICING.featureRows.map((r) => r.label),
  },
  // 4) roadmap
  {
    scenario: 'roadmap',
    attempt: 'timeline_horizontal（9 项）',
    capabilityGap: '只支持 5 个节点（后 4 项被静默截断）；无阶段分组/每阶段多交付物',
    page: {
      layout: 'timeline_horizontal',
      type: 'content',
      title: '项目路线图（3 阶段 × 3 项）',
      items: ROADMAP.phases.flatMap((p) => p.items.map((item) => ({ title: item, value: p.period, note: p.name }))),
    },
    expected: ROADMAP.phases.flatMap((p) => p.items),
  },
  {
    scenario: 'roadmap',
    attempt: 'three_column_cards（3 阶段，交付物塞进 note）',
    capabilityGap: '阶段可放 3 列，但每阶段 3 个交付物拼成多行 note；无时间轴/里程碑节点/阶段推进关系',
    page: {
      layout: 'three_column_cards',
      type: 'content',
      title: '项目路线图（3 阶段 × 3 项）',
      items: ROADMAP.phases.map((p) => ({ title: p.name, value: p.period ?? '', note: p.items.join('\n') })),
    },
    expected: ROADMAP.phases.flatMap((p) => [p.name, ...p.items]),
  },
]

// ─── 运行：create → open → 文本/审计 ──────────────────────────────────

function collectText(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, out)
    return out
  }
  if (!value || typeof value !== 'object') return out
  for (const [key, child] of Object.entries(value)) {
    if (key === 'text' && typeof child === 'string' && child.trim()) out.push(child.trim())
    else if (key !== 'anchor') collectText(child, out)
  }
  return out
}

const results = []
for (const [index, attempt] of attempts.entries()) {
  const harness = createHarness(engine, seed)
  const ref = `file:///p3-0/${index}.pptx`
  try {
    await harness.run('create', {
      ref,
      pages: JSON.stringify([attempt.page]),
      style: 'corporate-light',
    })
    const bytes = harness.files.get(ref)
    const opened = await openPptx(bytes)
    const slide = opened.deck.slides[0]
    const renderedTexts = collectText(slide.elements)
    const haystack = renderedTexts.join('\n')
    const expected = attempt.expected.filter((t) => typeof t === 'string' && t.trim())
    const missing = expected.filter((t) => !haystack.includes(t))
    const fitWidthPx = opened.deck.size.cx / EMU_PER_PX_96
    const rendered = buildRenderSlide(slide, opened.deck.size, { fitWidthPx, slideNo: 1 })
    const findings = auditSlideFindings(rendered, (id) => id).map((f) => ({
      code: f.code,
      level: f.level,
      message: f.message,
    }))
    results.push({
      scenario: attempt.scenario,
      attempt: attempt.attempt,
      capabilityGap: attempt.capabilityGap,
      ...(attempt.lowLevelEstimate ? { lowLevelEstimate: attempt.lowLevelEstimate } : {}),
      inputItems: Array.isArray(attempt.page.items) ? attempt.page.items.length : null,
      elementCount: slide.elements.length,
      expectedTextCount: expected.length,
      missingTexts: missing,
      missingCount: missing.length,
      auditFindings: findings,
    })
  } catch (error) {
    results.push({
      scenario: attempt.scenario,
      attempt: attempt.attempt,
      capabilityGap: attempt.capabilityGap,
      createError: String(error?.message ?? error),
    })
  } finally {
    harness.stop()
  }
}

// ─── 汇总 ─────────────────────────────────────────────────────────────

const scenarios = ['org_chart', 'process_steps', 'pricing_table', 'roadmap']
const summary = scenarios.map((scenario) => {
  const rows = results.filter((row) => row.scenario === scenario)
  const worstMissing = Math.max(0, ...rows.map((row) => row.missingCount ?? 0))
  const auditCount = rows.reduce((sum, row) => sum + (row.auditFindings?.length ?? 0), 0)
  return {
    scenario,
    attempts: rows.length,
    worstMissingTexts: worstMissing,
    totalAuditFindings: auditCount,
    gaps: rows.map((row) => ({
      attempt: row.attempt,
      missingCount: row.missingCount,
      auditCount: row.auditFindings?.length ?? 0,
      capabilityGap: row.capabilityGap,
    })),
  }
})

const payload = { generatedBy: 'benchmarks/p3-0-gap-inventory.mjs', scenarios: summary, attempts: results }
await writeFile(new URL('p3-0-gap-inventory.json', outDir), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
console.log(JSON.stringify(summary, null, 2))
console.log('P3-0 gap inventory → packages/pptx/benchmarks/.report/p3-0-gap-inventory.json')
