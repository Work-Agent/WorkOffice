#!/usr/bin/env node
// 真实会话技能路由分析：解析 WorkStudio 导出的 session JSONL，
// 统计每轮读取了哪些 SKILL.md、调用了哪些 xlsx 命令、是否误用 range 抽样、
// 是否触发分析命令与错误/降级。
//
// 用法：
//   node scripts/analyze-skill-routing.mjs <session.jsonl> [more.jsonl] [--out report.json] [--verbose]

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const argv = process.argv.slice(2)
const verbose = argv.includes('--verbose')
let outPath = ''
const inputs = []
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i]
  if (arg === '--out') {
    outPath = argv[i + 1] ?? ''
    i += 1
  } else if (arg.startsWith('--out=')) {
    outPath = arg.slice('--out='.length)
  } else if (!arg.startsWith('--')) {
    inputs.push(arg)
  }
}
if (inputs.length === 0) {
  console.error('用法：node scripts/analyze-skill-routing.mjs <session.jsonl> [more.jsonl] [--out report.json] [--verbose]')
  process.exit(1)
}

const SKILL_RE = /\/skills\/([a-zA-Z0-9._-]+)\/SKILL\.md(?:[?#].*)?$/i
const ERROR_CODE_RE = /\b(?:command|analysis|engine|export|xrb1|relation|lease)\.[a-z][a-z0-9-]*(?::[a-z0-9-]+)?/g
const ANALYSIS_INTENT_RE =
  /(分析|统计|汇总|分组|排名|最高|最低|占比|趋势|透视|客诉|客单价|中位数|平均|求和|总额|总量|profile|aggregate|pivot|sum\b|group\s*by|join\b)/i

function safeText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.type === 'text' ? String(part.text ?? '') : ''))
      .join('\n')
  }
  if (content && typeof content === 'object') return JSON.stringify(content)
  return ''
}

function parseFlags(args) {
  const flags = {}
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (!arg.startsWith('--')) continue
    const eq = arg.indexOf('=')
    if (eq > 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1)
      continue
    }
    const key = arg.slice(2)
    const value = args[i + 1]
    if (value !== undefined && !value.startsWith('--')) {
      flags[key] = value
      i += 1
    } else {
      flags[key] = true
    }
  }
  return flags
}

function analyzeSession(path) {
  const lines = readFileSync(path, 'utf8').split(/\r?\n/).filter((line) => line.trim())
  const turns = []
  let current = null
  let lastAssistantText = ''
  const pendingCalls = new Map()
  let lineIndex = 0

  const ensureTurn = (prompt) => {
    if (!current) {
      current = {
        index: turns.length + 1,
        userPrompt: '',
        skillsRead: [],
        commands: [],
        errors: [],
        fallbacks: [],
        resultText: '',
      }
      turns.push(current)
    }
    if (prompt) {
      current.userPrompt = current.userPrompt ? `${current.userPrompt}\n${prompt}` : prompt
    }
    return current
  }

  for (const line of lines) {
    lineIndex += 1
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type === 'compaction') {
      // 压缩摘要不是新用户消息；继续沿用当前 turn（如果摘要里有新语义由后续消息体现）
      continue
    }
    if (event.type !== 'message') continue
    const message = event.message ?? {}
    const role = message.role
    if (role === 'user') {
      const text = safeText(message.content).trim()
      if (!text) continue
      // 新用户消息开启新 turn
      current = {
        index: turns.length + 1,
        userPrompt: text,
        skillsRead: [],
        commands: [],
        errors: [],
        fallbacks: [],
        resultText: '',
      }
      turns.push(current)
      lastAssistantText = ''
      continue
    }
    if (role === 'assistant') {
      const textParts = []
      const content = Array.isArray(message.content) ? message.content : []
      for (const part of content) {
        if (!part || typeof part !== 'object') continue
        if (part.type === 'text' && typeof part.text === 'string') {
          textParts.push(part.text)
          continue
        }
        if (part.type !== 'toolCall' && part.type !== 'tool_use') continue
        const name = String(part.name ?? '')
        const args = part.arguments ?? part.input ?? {}
        const callId = String(part.id ?? '')
        pendingCalls.set(callId, { name, args })
        const turn = ensureTurn('')
        if (name === 'read' && typeof args?.ref === 'string') {
          let ref = args.ref
          try {
            ref = decodeURIComponent(ref)
          } catch {
            /* keep original */
          }
          const match = SKILL_RE.exec(ref)
          if (match && !turn.skillsRead.includes(match[1])) turn.skillsRead.push(match[1])
        }
        if (name === 'bash') {
          const argvList = Array.isArray(args?.argv) ? args.argv.map(String) : []
          if (argvList[0] === 'ws' && /^xlsx\/xlsx$/.test(argvList[1] ?? '')) {
            const action = argvList[2] ?? ''
            const rest = argvList.slice(3)
            // 跳过 ref（除非以 -- 开头）
            const flagStart = rest.findIndex((item) => item.startsWith('--'))
            const flags = parseFlags(flagStart >= 0 ? rest.slice(flagStart) : [])
            turn.commands.push({
              action,
              what: typeof flags.what === 'string' ? flags.what : undefined,
              flags,
              argv: argvList,
            })
          }
        }
      }
      if (textParts.length > 0) {
        lastAssistantText = textParts.join('\n').trim()
        const turn = ensureTurn('')
        if (lastAssistantText) turn.resultText = lastAssistantText.slice(0, 1000)
      }
      continue
    }
    if (role === 'toolResult') {
      const text = safeText(message.content)
      const turn = ensureTurn('')
      for (const match of text.matchAll(ERROR_CODE_RE)) {
        if (!turn.errors.includes(match[0])) turn.errors.push(match[0])
      }
      if (/live-edits-not-included|live=disk-fallback|live["']?\s*:\s*["']disk-fallback/i.test(text)) {
        if (!turn.fallbacks.includes('live-edits-not-included')) turn.fallbacks.push('live-edits-not-included')
      }
      if (/truncated["']?\s*:\s*true|complete["']?\s*:\s*false|（部分范围）|已截断/.test(text)) {
        if (!turn.fallbacks.includes('truncated')) turn.fallbacks.push('truncated')
      }
      const call = pendingCalls.get(String(message.toolCallId ?? ''))
      if (call?.name === 'read' && /SKILL\.md/i.test(String(call.args?.ref ?? ''))) {
        // 记录 skill 读取结果；成功读取后 skill 才真正进入上下文
        // （上面已经按 call 记录了；此处保留以便未来记录 load 结果）
      }
    }
  }

  const analyzed = turns.map((turn) => {
    const analysisCommands = turn.commands.filter(
      (cmd) =>
        cmd.action === 'analyze' ||
        (cmd.action === 'read' && ['schema', 'profile', 'aggregate'].includes(cmd.what ?? '')),
    )
    const rangeCommands = turn.commands.filter(
      (cmd) => cmd.action === 'read' && (cmd.what === 'range' || cmd.what === 'find' || cmd.what === 'grep'),
    )
    const analysisIntent = ANALYSIS_INTENT_RE.test(turn.userPrompt)
    const rangeSamplingMisuse =
      analysisIntent && analysisCommands.length === 0 && rangeCommands.length > 0
    const analyzeActionUsed = turn.commands.some((cmd) => cmd.action === 'analyze')
    const legacyReadAnalysisUsed = turn.commands.some(
      (cmd) =>
        cmd.action === 'read' && ['schema', 'profile', 'aggregate'].includes(cmd.what ?? ''),
    )
    return {
      index: turn.index,
      userPrompt: turn.userPrompt,
      skillsRead: turn.skillsRead,
      commands: turn.commands.map((cmd) => ({
        action: cmd.action,
        what: cmd.what,
      })),
      analysisCommands: analysisCommands.length,
      analyzeActionUsed,
      legacyReadAnalysisUsed,
      rangeOrFindCommands: rangeCommands.length,
      analysisIntent,
      rangeSamplingMisuse,
      errors: turn.errors,
      fallbacks: turn.fallbacks,
      resultPreview: turn.resultText.slice(0, 200),
    }
  })
  return { path, analyzed }
}

const reports = inputs.map((input) => analyzeSession(resolve(input)))
const allTurns = reports.flatMap((report) => report.analyzed)
const skillCounts = {}
for (const turn of allTurns) {
  for (const skill of turn.skillsRead) skillCounts[skill] = (skillCounts[skill] ?? 0) + 1
}
const errorCounts = {}
for (const turn of allTurns) {
  for (const code of turn.errors) errorCounts[code] = (errorCounts[code] ?? 0) + 1
}
const analysisIntentTurns = allTurns.filter((turn) => turn.analysisIntent)
const summary = {
  sessions: reports.length,
  turns: allTurns.length,
  turnsWithSkillRead: allTurns.filter((turn) => turn.skillsRead.length > 0).length,
  avgSkillsPerTurn:
    allTurns.length > 0
      ? allTurns.reduce((sum, turn) => sum + turn.skillsRead.length, 0) / allTurns.length
      : 0,
  skillReads: skillCounts,
  turnsWithAnalyzeAction: allTurns.filter((turn) => turn.analyzeActionUsed).length,
  turnsWithLegacyReadAnalysis: allTurns.filter((turn) => turn.legacyReadAnalysisUsed).length,
  analysisIntentTurns: analysisIntentTurns.length,
  analysisIntentWithAnalyze:
    analysisIntentTurns.filter((turn) => turn.analyzeActionUsed || turn.legacyReadAnalysisUsed).length,
  analysisCommandHitRate:
    analysisIntentTurns.length > 0
      ? analysisIntentTurns.filter(
          (turn) => turn.analyzeActionUsed || turn.legacyReadAnalysisUsed,
        ).length / analysisIntentTurns.length
      : null,
  rangeSamplingMisuseTurns: allTurns.filter((turn) => turn.rangeSamplingMisuse).length,
  turnsWithErrors: allTurns.filter((turn) => turn.errors.length > 0).length,
  errorCodes: errorCounts,
  fallbackTurns: allTurns.filter((turn) => turn.fallbacks.length > 0).length,
}
const report = {
  generatedAt: new Date().toISOString(),
  inputs: inputs.map((input) => resolve(input)),
  summary,
  sessions: reports,
}
if (outPath) {
  const resolved = resolve(outPath)
  mkdirSync(dirname(resolved), { recursive: true })
  writeFileSync(resolved, `${JSON.stringify(report, null, 2)}\n`)
}
console.log(
  `sessions=${summary.sessions} turns=${summary.turns} skillReadTurns=${summary.turnsWithSkillRead} avgSkills=${summary.avgSkillsPerTurn.toFixed(2)}`,
)
console.log(`skillReads=${JSON.stringify(summary.skillReads)}`)
console.log(
  `analysisIntent=${summary.analysisIntentTurns} analysisCommandTurns=${summary.analysisIntentWithAnalyze} ` +
    `hitRate=${summary.analysisCommandHitRate === null ? 'n/a' : `${(summary.analysisCommandHitRate * 100).toFixed(1)}%`} ` +
    `rangeSamplingMisuse=${summary.rangeSamplingMisuseTurns} errors=${summary.turnsWithErrors} fallbacks=${summary.fallbackTurns}`,
)
if (Object.keys(errorCounts).length > 0) console.log(`errors=${JSON.stringify(errorCounts)}`)
if (verbose) {
  for (const session of reports) {
    console.log(`\n== ${session.path} ==`)
    for (const turn of session.analyzed) {
      console.log(
        `turn ${turn.index}: intent=${turn.analysisIntent} skills=${JSON.stringify(turn.skillsRead)} ` +
          `commands=${JSON.stringify(turn.commands)} analyze=${turn.analyzeActionUsed} legacy=${turn.legacyReadAnalysisUsed} ` +
          `range=${turn.rangeOrFindCommands} misuse=${turn.rangeSamplingMisuse} errors=${JSON.stringify(turn.errors)}`,
      )
      if (turn.userPrompt) console.log(`  prompt: ${turn.userPrompt.replace(/\s+/g, ' ').slice(0, 160)}`)
    }
  }
}
if (outPath) console.log(`report: ${outPath}`)
