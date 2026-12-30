import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

const pkgRoot = fileURLToPath(new URL('..', import.meta.url))
const skillDir = join(pkgRoot, 'skills', 'pptx')
const skillPath = join(skillDir, 'SKILL.md')
const skill = await readFile(skillPath, 'utf8')
const commands = JSON.parse(await readFile(join(pkgRoot, 'commands.json'), 'utf8')).commands ?? []
const commandNames = new Set(commands.map((c) => c.name))

function parseFrontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)
  assert.ok(match, 'SKILL.md 缺少 frontmatter')
  const data = {}
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx < 0) continue
    data[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
  }
  return data
}
function listValue(raw) {
  const m = String(raw ?? '').match(/^\[(.*)\]$/)
  if (!m) return []
  return m[1]
    .split(',')
    .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean)
}
function sectionOf(text, title, nextTitle) {
  const start = text.indexOf(`## ${title}`)
  assert.ok(start >= 0, `缺少章节 ## ${title}`)
  const end = nextTitle ? text.indexOf(`## ${nextTitle}`, start + 1) : -1
  return text.slice(start, end > start ? end : undefined)
}

test('SKILL 契约：frontmatter 字段/命名/能力地址与触发说明', () => {
  const fm = parseFrontmatter(skill)
  assert.equal(fm.name, 'pptx')
  assert.ok(fm.description && [...fm.description].length <= 200)
  assert.match(fm.description, /使用/)
  assert.match(fm.description, /不用/)
  assert.match(fm.version, /^\d+\.\d+\.\d+$/)
  const tags = listValue(fm.tags)
  assert.ok(tags.length >= 2 && tags.length <= 4, `tags 数量 ${tags.length}`)
  const capabilities = listValue(fm.capabilities)
  assert.ok(capabilities.length > 0)
  for (const cap of capabilities) {
    assert.match(cap, /^pptx\.[A-Za-z]+$/, `capability 应为 pptx.<action>：${cap}`)
    assert.ok(commandNames.has(cap), `capability 不存在于命令清单：${cap}`)
  }
  for (const required of [
    '27 种',
    'org_chart',
    'params',
    'team_grid',
    'three_column_cards',
    'roadmap',
    'params.phases',
    'timeline_horizontal',
    '### 判断规则',
    '### 必须确认',
    '### 默认值',
    '### 不要问',
  ])
    assert.ok(skill.includes(required), `SKILL 缺少 ${required}`)
})

test('SKILL 契约：行数 ≤120、固定章节顺序、提问建议 ≤1800 字符且选项合法', async () => {
  const lines = skill.split(/\r?\n/)
  if (lines[lines.length - 1] === '') lines.pop()
  assert.ok(lines.length <= 120, `SKILL.md ${lines.length} 行，超过 120 行目标（硬上限 150）`)
  const headings = [...skill.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim())
  assert.deepEqual(headings, [
    '何时使用 / 何时不用',
    '工作流',
    '命令选择',
    '提问建议',
    '默认值',
    '异常与恢复',
    '边界与禁止',
    '参考资源',
  ])
  const ask = sectionOf(skill, '提问建议', '默认值')
  assert.ok(ask.length <= 1800, `提问建议 ${ask.length} 字符，超过 1800`)
  const requiredSection = sectionOf(ask, '必须确认', '默认值')
  const rows = requiredSection
    .split(/\r?\n/)
    .filter((line) => line.startsWith('|') && !line.includes('---') && !line.includes('何时问'))
  assert.ok(rows.length >= 2 && rows.length <= 4, `必须确认题数 ${rows.length} 应 ≤4`)
  for (const row of rows) {
    const cells = row.split('|').slice(1, -1).map((cell) => cell.trim())
    const optionsCell = cells[2] ?? ''
    const values = [...optionsCell.matchAll(/`([^`]+)`\s*→/g)].map((m) => m[1])
    assert.ok(values.length >= 2 && values.length <= 6, `选项数 ${values.length} 应在 2–6：${row}`)
    assert.equal(new Set(values).size, values.length, `option.value 应唯一：${row}`)
    for (const value of values) assert.match(value, /^[a-z][a-z0-9-]*$/, `value 应为稳定英文标识：${value}`)
  }
  const trigger = sectionOf(skill, '何时使用 / 何时不用', '工作流')
  assert.ok(trigger.includes('使用：') && trigger.includes('不使用：'))
  assert.ok(skill.includes('ws --help pptx'))
  assert.ok(!/window\.workStudio/.test(skill), 'SKILL 不应包含页面 JS 代码')
  assert.ok(!/\bpptx_[A-Za-z]+\(/.test(skill), 'SKILL 不应使用旧工具函数写法（统一 ws 命令地址）')
  assert.ok(!/\b[A-Za-z]:[\\/]/.test(skill), 'SKILL 不应写本机绝对路径')
  for (const match of skill.matchAll(/ws pptx\/pptx ([A-Za-z]+)/g)) {
    const action = match[1]
    assert.ok(commandNames.has(`pptx.${action}`), `命令地址不存在：pptx.${action}`)
  }
})

test('SKILL 契约：references/examples 存在、大小与示例长度合规，清单可解析', async () => {
  const refs = await readdir(join(skillDir, 'references'))
  const examples = await readdir(join(skillDir, 'examples'))
  assert.ok(refs.includes('design.md') && refs.includes('spec.md'))
  assert.ok(examples.length >= 3)
  for (const rel of [...refs.map((f) => `references/${f}`), ...examples.map((f) => `examples/${f}`)]) {
    assert.ok(skill.includes(rel), `参考资源未列出 ${rel}`)
    const file = join(skillDir, rel)
    const info = await stat(file)
    assert.ok(info.size <= 1024 * 1024, `${rel} 超过 1MB`)
  }
  assert.equal(refs.filter((f) => /\.md$/.test(f)).length, refs.length, 'references 应只放文档文件')
  for (const file of examples) {
    const lines = (await readFile(join(skillDir, 'examples', file), 'utf8')).trimEnd().split(/\r?\n/)
    assert.ok(lines.length >= 10 && lines.length <= 30, `examples/${file} ${lines.length} 行，应在 10–30 行`)
  }
  assert.ok(!(await stat(join(skillDir, 'design.md')).catch(() => null)), '旧根目录 design.md 应移入 references/')
  assert.ok(!(await stat(join(skillDir, 'spec.md')).catch(() => null)), '旧根目录 spec.md 应移入 references/')
})
