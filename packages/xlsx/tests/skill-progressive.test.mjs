// 渐进式技能：主技能只保留通用约定并按需路由到分析/高级/大表技能。
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const expectedDirs = [
  'skills/xlsx',
  'skills/xlsx-read',
  'skills/xlsx-write',
  'skills/xlsx-analysis',
  'skills/xlsx-analysis-advanced',
  'skills/xlsx-large-data',
  'skills/xlsx-recovery',
]

function parseSkill(dir) {
  const file = join(root, dir, 'SKILL.md')
  assert.ok(existsSync(file), `缺少 ${dir}/SKILL.md`)
  const text = readFileSync(file, 'utf8')
  const name = text.match(/^---[\s\S]*?^name:\s*["']?([^\n"']+)/m)?.[1]?.trim()
  const description = text.match(/^---[\s\S]*?^description:\s*(.+)$/m)?.[1]?.trim() ?? ''
  return { text, name, description }
}

function askGuide(text) {
  const start = text.search(/^## 提问建议\s*$/m)
  if (start < 0) return ''
  const after = text.slice(start).split(/\r?\n/).slice(1)
  const body = []
  for (const line of after) {
    if (/^#{1,2}\s/.test(line)) break
    body.push(line)
  }
  return body.join('\n').trim()
}

test('渐进式技能：7 个目录都是合法 SKILL.md，name 唯一且有提问建议', () => {
  assert.deepEqual(pkg.workstudio?.skills, expectedDirs)
  const names = new Set()
  const skills = new Map()
  for (const dir of expectedDirs) {
    const skill = parseSkill(dir)
    assert.ok(skill.name, `${dir} 缺 name`)
    assert.ok(skill.description.length > 0 && skill.description.length <= 1024, `${dir} description 无效`)
    assert.equal(names.has(skill.name), false, `技能重名：${skill.name}`)
    names.add(skill.name)
    assert.ok(askGuide(skill.text).length > 0, `${dir} 缺少非空「提问建议」节`)
    skills.set(skill.name, skill)
  }
  assert.deepEqual([...skills.keys()], [
    'xlsx',
    'xlsx-read',
    'xlsx-write',
    'xlsx-analysis',
    'xlsx-analysis-advanced',
    'xlsx-large-data',
    'xlsx-recovery',
  ])
})

test('渐进式技能：主技能路由到 6 个扩展技能，且各技能覆盖当前分析能力', () => {
  const main = parseSkill('skills/xlsx').text
  for (const name of [
    'xlsx-read',
    'xlsx-write',
    'xlsx-analysis',
    'xlsx-analysis-advanced',
    'xlsx-large-data',
    'xlsx-recovery',
  ])
    assert.ok(main.includes(name), `主技能未路由到 ${name}`)
  for (const token of ['xlsx.analyze', 'xlsx.inspect', 'xlsx.query', 'xlsx.diagnose', 'needsDiagnose', 'unrelatedWarnings'])
    assert.ok(main.includes(token), `主技能未声明 ${token}`)
  assert.match(main, /按需加载|渐进式/)
  // 主技能不再复制整段分析 spec 细节（避免上下文膨胀）。
  assert.ok(main.length < 16000, `主技能过长：${main.length}`)

  const read = parseSkill('skills/xlsx-read').text
  for (const token of ['xlsx.read', 'xlsx.locate', 'layout', 'format', 'find', 'range'])
    assert.ok(read.includes(token), `xlsx-read 缺少 ${token}`)

  const write = parseSkill('skills/xlsx-write').text
  for (const token of ['xlsx.guide', 'xlsx.create', 'xlsx.apply', 'dryRun', 'structureEpoch'])
    assert.ok(write.includes(token), `xlsx-write 缺少 ${token}`)

  const recovery = parseSkill('skills/xlsx-recovery').text
  for (const token of ['command.stale', 'command.timeout', 'command.too-large', 'live-edits-not-included'])
    assert.ok(recovery.includes(token), `xlsx-recovery 缺少 ${token}`)

  const analysis = parseSkill('skills/xlsx-analysis').text
  for (const token of [
    'xlsx.analyze',
    'xlsx.inspect',
    'xlsx.query',
    'xlsx.diagnose',
    'affectedWarnings',
    'unrelatedWarnings',
    'needsDiagnose',
    'schema',
    'profile',
    'aggregate',
    'unitUnknown',
    'overrides',
    'resetOverrides',
    'needsConfirmation',
    'nextCursor',
    'coverage',
    'lineage',
    'live-edits-not-included',
    '20,000',
  ])
    assert.ok(analysis.includes(token), `xlsx-analysis 缺少 ${token}`)

  const advanced = parseSkill('skills/xlsx-analysis-advanced').text
  for (const token of [
    'xlsx.analyze',
    'sources',
    'sources[].ref',
    '跨文件',
    'joins',
    'joins-require-flat-source',
    'bucket',
    'having',
    'caseWhen',
    'pivot',
    'maxColumns',
    'melted',
    'key-value',
    'repeated-cards',
    'analysis.invalid-pivot',
    'xlsx.query',
    'GROUPING SETS',
    'queries',
  ])
    assert.ok(advanced.includes(token), `xlsx-analysis-advanced 缺少 ${token}`)

  const large = parseSkill('skills/xlsx-large-data').text
  for (const token of [
    '25,000,000',
    '1,048,576',
    'maxRows',
    'where',
    'cursor',
    'command.stale',
    '20,000',
    'exact',
    'analysisCacheMaxBytes',
    'command.too-large',
    'xlsx.query',
    'GROUPING SETS',
  ])
    assert.ok(large.includes(token), `xlsx-large-data 缺少 ${token}`)
})
