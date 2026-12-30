#!/usr/bin/env node
// 离线技能路由评测：把 package skills 的 name/description 拼成 available_skills，
// 让模型只选择“处理该任务需要先读取哪些技能”，输出命中率/混淆明细。
//
// 用法：
//   node scripts/eval-skill-routing.mjs --repeats 3 --out .tmp/skill-routing/eval.json
//   node scripts/eval-skill-routing.mjs --only read-range-basic --dry-run
//
// runner:
//   pi      默认；调用本机 pi CLI（使用现有 PI_PROVIDER/PI_MODEL 或 --provider/--model）
//   openai  使用 OpenAI-compatible API（SKILL_EVAL_BASE_URL/API_KEY/MODEL 或 OPENAI_*）

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function resolvePiInvocation() {
  if (process.platform !== 'win32') return { command: 'pi', prefix: [] }
  const pathParts = (process.env.PATH ?? '').split(';').filter(Boolean)
  for (const dir of pathParts) {
    for (const name of ['pi.cmd', 'pi.exe', 'pi.bat']) {
      const candidate = join(dir, name)
      if (!existsSync(candidate)) continue
      if (name === 'pi.cmd') {
        const cli = join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js')
        if (existsSync(cli)) return { command: process.execPath, prefix: [cli] }
        const cliAlt = join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'cli.js')
        if (existsSync(cliAlt)) return { command: process.execPath, prefix: [cliAlt] }
      }
      return { command: candidate, prefix: [] }
    }
  }
  return { command: 'pi', prefix: [] }
}
const piInvocation = resolvePiInvocation()
const argv = process.argv.slice(2)
function arg(name, fallback) {
  const index = argv.indexOf(`--${name}`)
  return index >= 0 ? argv[index + 1] : fallback
}
const hasFlag = (name) => argv.includes(`--${name}`)

const runner = arg('runner', process.env.SKILL_EVAL_RUNNER ?? 'pi')
const casesPath = resolve(root, arg('cases', 'packages/xlsx/tests/fixtures/skill-routing-cases.json'))
const outPath = arg('out', '')
const repeats = Math.max(1, Number.parseInt(arg('repeats', '1'), 10) || 1)
const concurrency = Math.max(1, Number.parseInt(arg('concurrency', '4'), 10) || 4)
const provider = arg('provider', process.env.PI_PROVIDER ?? '')
const model = arg('model', process.env.PI_MODEL ?? '')
const onlyArg = arg('only', '')
const timeoutMs = Math.max(5000, Number.parseInt(arg('timeout-ms', '90000'), 10) || 90000)
const dryRun = hasFlag('dry-run')
const verbose = hasFlag('verbose')

const pkg = JSON.parse(readFileSync(join(root, 'packages/xlsx/package.json'), 'utf8'))
const skillDirs = pkg.workstudio?.skills ?? []
if (skillDirs.length === 0) throw new Error('package.json 缺少 workstudio.skills')

function parseSkill(dir) {
  const text = readFileSync(join(root, 'packages/xlsx', dir, 'SKILL.md'), 'utf8')
  const name = text.match(/^---[\s\S]*?^name:\s*["']?([^\n"']+)/m)?.[1]?.trim()
  const description = text.match(/^---[\s\S]*?^description:\s*(.+)$/m)?.[1]?.trim() ?? ''
  if (!name || !description) throw new Error(`${dir} 缺少 name/description`)
  const disabled = /^disable-model-invocation:\s*true\s*$/m.test(text)
  return { name, description, disabled }
}

// 与宿主一致：disable-model-invocation 的兼容别名不出现在技能匹配列表。
const skills = skillDirs.map(parseSkill).filter((skill) => !skill.disabled)
const knownNames = new Set(skills.map((skill) => skill.name))
const casesAll = JSON.parse(readFileSync(casesPath, 'utf8'))
const only = new Set(
  onlyArg
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean),
)
const cases = only.size > 0 ? casesAll.filter((item) => only.has(item.id)) : casesAll
if (cases.length === 0) throw new Error('没有匹配的路由用例')

const availableSkillsBlock = [
  '<available_skills>',
  ...skills.flatMap((skill) => [
    '  <skill>',
    `    <name>${skill.name}</name>`,
    `    <description>${skill.description}</description>`,
    '  </skill>',
  ]),
  '</available_skills>',
].join('\n')

const ROUTE_SYSTEM_PROMPT = [
  '你是 WorkStudio 助手的技能路由判定器。',
  '下面列出当前插件可用的所有技能（name + description）。请根据用户请求判断：在执行任务前，你应当先读取哪些技能的 SKILL.md。',
  '规则：',
  '- 只输出严格 JSON：{"skills":["技能名1","技能名2"]}，不要输出解释、markdown 或其它字段。',
  '- 按读取顺序排列；只选择当前可用的匹配技能，不猜测不存在的旧技能别名。',
  '- 不要假设不存在的命令；仅根据 description 路由。',
  '',
  availableSkillsBlock,
].join('\n')

function extractJson(text) {
  const trimmed = text.trim()
  const candidates = []
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) candidates.push(fence[1].trim())
  candidates.push(trimmed)
  const firstBrace = trimmed.indexOf('{')
  const firstBracket = trimmed.indexOf('[')
  const starts = [firstBrace, firstBracket].filter((value) => value >= 0).sort((a, b) => a - b)
  if (starts.length > 0) candidates.push(trimmed.slice(starts[0]))
  for (const candidate of candidates) {
    let start = candidate.search(/[\[{]/)
    if (start < 0) continue
    const open = candidate[start]
    const close = open === '{' ? '}' : ']'
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < candidate.length; i += 1) {
      const ch = candidate[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') {
        inString = true
        continue
      }
      if (ch === open) depth += 1
      else if (ch === close) {
        depth -= 1
        if (depth === 0) {
          const jsonText = candidate.slice(start, i + 1)
          try {
            return JSON.parse(jsonText)
          } catch {
            break
          }
        }
      }
    }
  }
  return null
}

function parseSelected(text) {
  const parsed = extractJson(text)
  let raw = []
  if (Array.isArray(parsed)) raw = parsed
  else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.skills)) raw = parsed.skills
  else if (parsed && typeof parsed === 'object' && typeof parsed.skill === 'string') raw = [parsed.skill]
  const selected = []
  const unknown = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const clean = item.trim().toLowerCase().replace(/^@/, '')
    if (!clean) continue
    if (knownNames.has(clean)) {
      if (!selected.includes(clean)) selected.push(clean)
    } else {
      unknown.push(clean)
    }
  }
  return { selected, unknown, rawText: text.trim() }
}

async function callPi(prompt) {
  const args = [
    '-p',
    '--no-session',
    '--no-tools',
    '--no-skills',
    '--no-context-files',
    '--no-extensions',
    '--no-mcp',
    '--system-prompt',
    ROUTE_SYSTEM_PROMPT,
  ]
  if (provider) args.push('--provider', provider)
  if (model) args.push('--model', model)
  args.push(prompt)
  const result = spawnSync(piInvocation.command, [...piInvocation.prefix, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env },
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`pi exited ${result.status}: ${String(result.stderr || result.stdout).slice(0, 500)}`)
  }
  return String(result.stdout || '').trim()
}

async function callOpenAi(prompt) {
  const baseUrl = (process.env.SKILL_EVAL_BASE_URL ?? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/$/, '')
  const key = process.env.SKILL_EVAL_API_KEY ?? process.env.OPENAI_API_KEY
  const apiModel = model || process.env.SKILL_EVAL_MODEL || 'gpt-4o-mini'
  if (!key) throw new Error('openai runner 需要 SKILL_EVAL_API_KEY 或 OPENAI_API_KEY')
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model: apiModel,
      temperature: 0,
      messages: [
        { role: 'system', content: ROUTE_SYSTEM_PROMPT },
        { role: 'user', content: prompt },
      ],
    }),
  })
  if (!response.ok) throw new Error(`API ${response.status}: ${(await response.text()).slice(0, 500)}`)
  const data = await response.json()
  return String(data?.choices?.[0]?.message?.content ?? '').trim()
}

async function runOne(testCase) {
  const prompt = [
    `用户请求：${testCase.prompt}`,
    '',
    '请判断执行任务前需要先读取哪些技能，只返回 JSON：{"skills":[...]}。',
  ].join('\n')
  if (dryRun) {
    return {
      caseId: testCase.id,
      selected: [],
      unknown: [],
      rawText: '(dry-run)',
      error: null,
    }
  }
  try {
    const text = runner === 'openai' ? await callOpenAi(prompt) : await callPi(prompt)
    const parsed = parseSelected(text)
    return {
      caseId: testCase.id,
      selected: parsed.selected,
      unknown: parsed.unknown,
      rawText: parsed.rawText,
      error: null,
    }
  } catch (error) {
    return {
      caseId: testCase.id,
      selected: [],
      unknown: [],
      rawText: '',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

const tasks = []
for (const testCase of cases) {
  for (let repeat = 0; repeat < repeats; repeat += 1) {
    tasks.push({ testCase, repeat })
  }
}

const runs = new Array(tasks.length)
let cursor = 0
async function worker() {
  for (;;) {
    const index = cursor
    cursor += 1
    if (index >= tasks.length) return
    const task = tasks[index]
    if (verbose) console.error(`[eval] ${task.testCase.id} #${task.repeat + 1}`)
    runs[index] = await runOne(task.testCase)
  }
}
await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()))

const byCase = new Map()
for (let i = 0; i < tasks.length; i += 1) {
  const { testCase, repeat } = tasks[i]
  const run = runs[i]
  const selected = run.selected
  const expected = testCase.expectedSkills ?? []
  const forbidden = testCase.forbiddenSkills ?? []
  const allowedExtra = new Set(['xlsx', ...expected, ...(testCase.allowedSkills ?? [])])
  const first = selected[0] ?? null
  const routeHit = expected.some((name) => selected.includes(name))
  const firstHit = first !== null && expected.includes(first)
  const forbiddenHit = forbidden.some((name) => selected.includes(name))
  const extraSkills = selected.filter((name) => !allowedExtra.has(name))
  const result = {
    caseId: testCase.id,
    group: testCase.group,
    repeat,
    prompt: testCase.prompt,
    expectedSkills: expected,
    forbiddenSkills: forbidden,
    selected,
    unknown: run.unknown,
    first,
    routeHit,
    firstHit,
    forbiddenHit,
    extraSkills,
    error: run.error,
    rawText: run.error ? run.rawText : undefined,
  }
  const list = byCase.get(testCase.id) ?? []
  list.push(result)
  byCase.set(testCase.id, list)
}

const allResults = [...byCase.values()].flat()
const total = allResults.length
const count = (predicate) => allResults.filter(predicate).length
const errors = allResults.filter((item) => item.error)
const summary = {
  totalRuns: total,
  routeHit: count((item) => item.routeHit),
  routeHitRate: total ? count((item) => item.routeHit) / total : 0,
  firstHit: count((item) => item.firstHit),
  firstHitRate: total ? count((item) => item.firstHit) / total : 0,
  forbiddenRuns: count((item) => item.forbiddenHit),
  errorRuns: errors.length,
  avgSelected: total ? allResults.reduce((sum, item) => sum + item.selected.length, 0) / total : 0,
  avgExtra: total ? allResults.reduce((sum, item) => sum + item.extraSkills.length, 0) / total : 0,
}
const expectedGroups = [...new Set(cases.map((item) => item.group))]
const byGroup = Object.fromEntries(
  expectedGroups.map((group) => {
    const list = allResults.filter((item) => item.group === group)
    const hit = list.filter((item) => item.routeHit).length
    const first = list.filter((item) => item.firstHit).length
    return [
      group,
      {
        runs: list.length,
        routeHit: hit,
        routeHitRate: list.length ? hit / list.length : 0,
        firstHit: first,
        firstHitRate: list.length ? first / list.length : 0,
      },
    ]
  }),
)
const mismatches = allResults
  .filter((item) => !item.routeHit || item.forbiddenHit || item.error)
  .map((item) => ({
    caseId: item.caseId,
    repeat: item.repeat,
    expectedSkills: item.expectedSkills,
    forbiddenSkills: item.forbiddenSkills,
    selected: item.selected,
    unknown: item.unknown,
    forbiddenHit: item.forbiddenHit,
    error: item.error,
    prompt: item.prompt,
  }))

const report = {
  generatedAt: new Date().toISOString(),
  runner,
  provider: provider || null,
  model: model || process.env.SKILL_EVAL_MODEL || null,
  casesPath,
  repeats,
  skills: skills.map((skill) => ({ name: skill.name, descriptionLength: skill.description.length })),
  summary,
  byGroup,
  mismatches,
  results: allResults,
}
if (outPath) {
  const resolved = resolve(root, outPath)
  mkdirSync(dirname(resolved), { recursive: true })
  writeFileSync(resolved, `${JSON.stringify(report, null, 2)}\n`)
}

if (dryRun) {
  console.log(ROUTE_SYSTEM_PROMPT)
  console.log('\n--- cases ---')
  for (const item of cases) console.log(`${item.id}: ${item.prompt}`)
  process.exit(0)
}

console.log(`runner=${runner} model=${report.model ?? '(default)'} repeats=${repeats} runs=${total}`)
console.log(
  `routeHit=${summary.routeHit}/${total} (${(summary.routeHitRate * 100).toFixed(1)}%)  ` +
    `firstHit=${summary.firstHit}/${total} (${(summary.firstHitRate * 100).toFixed(1)}%)  ` +
    `forbidden=${summary.forbiddenRuns}  errors=${summary.errorRuns}  avgSelected=${summary.avgSelected.toFixed(2)}  avgExtra=${summary.avgExtra.toFixed(2)}`,
)
console.log('\nby expected skill:')
for (const [group, stats] of Object.entries(byGroup)) {
  console.log(
    `  ${group.padEnd(28)} route ${stats.routeHit}/${stats.runs} (${(stats.routeHitRate * 100).toFixed(0)}%)  first ${stats.firstHit}/${stats.runs} (${(stats.firstHitRate * 100).toFixed(0)}%)`,
  )
}
if (mismatches.length > 0) {
  console.log(`\nmismatches (${mismatches.length}):`)
  for (const item of mismatches.slice(0, 20)) {
    console.log(
      `  - ${item.caseId}#${item.repeat + 1}: expected=${JSON.stringify(item.expectedSkills)} selected=${JSON.stringify(item.selected)}${item.forbiddenHit ? ' [FORBIDDEN]' : ''}${item.error ? ` error=${item.error}` : ''}`,
    )
  }
}
if (outPath) console.log(`\nreport: ${outPath}`)
if (summary.errorRuns === total && total > 0) process.exitCode = 1
