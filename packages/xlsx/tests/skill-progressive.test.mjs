// 渐进式技能：L1 只有一个模型匹配入口 xlsx，任务知识按需读取 references/。
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const expectedDirs = ['skills/xlsx']
const referenceFiles = [
  'skills/xlsx/references/read-write.md',
  'skills/xlsx/references/analysis.md',
  'skills/xlsx/references/analysis-advanced.md',
  'skills/xlsx/references/large-data.md',
  'skills/xlsx/references/recovery.md',
]
const exampleFiles = [
  'skills/xlsx/examples/read-workbook.md',
  'skills/xlsx/examples/analyze-workbook.md',
  'skills/xlsx/examples/transform-workbook.md',
]

function parseSkill(dir) {
  const file = join(root, dir, 'SKILL.md')
  assert.ok(existsSync(file), `缺少 ${dir}/SKILL.md`)
  const text = readFileSync(file, 'utf8')
  const name = text.match(/^---[\s\S]*?^name:\s*["']?([^\n"']+)/m)?.[1]?.trim()
  const description = text.match(/^---[\s\S]*?^description:\s*(.+)$/m)?.[1]?.trim() ?? ''
  const disabled = /^disable-model-invocation:\s*true\s*$/m.test(text)
  return { text, name, description, disabled }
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

test('渐进式技能：只有一个 xlsx 主技能目录且 SKILL.md 合法', () => {
  assert.deepEqual(pkg.workstudio?.skills, expectedDirs)
  const names = new Set()
  for (const dir of expectedDirs) {
    const skill = parseSkill(dir)
    assert.ok(skill.name, `${dir} 缺 name`)
    assert.ok(skill.description.length > 0 && skill.description.length <= 200, `${dir} description 无效`)
    assert.equal(names.has(skill.name), false, `技能重名：${skill.name}`)
    names.add(skill.name)
    assert.ok(askGuide(skill.text).length > 0, `${dir} 缺少非空「提问建议」节`)
    assert.ok(askGuide(skill.text).length <= 1800, `${dir} 提问建议超过 1800 字符`)
    assert.equal(skill.disabled, false, 'xlsx 主技能应可被模型匹配')
  }
  assert.deepEqual([...names], ['xlsx'])
})

test('渐进式技能：主技能精简且按任务路由 references/examples', () => {
  const main = parseSkill('skills/xlsx').text
  const lines = main.split(/\r?\n/).length - 1
  assert.ok(lines <= 120, `主技能超过 120 行：${lines}`)
  assert.ok(main.length < 16000, `主技能过长：${main.length}`)
  for (const token of [
    'xlsx.guide',
    'xlsx.read',
    'xlsx.inspect',
    'xlsx.query',
    'xlsx.diagnose',
    'xlsx.analyze',
    'xlsx.locate',
    'xlsx.create',
    'xlsx.apply',
    'affectedWarnings',
    'unrelatedWarnings',
    'needsDiagnose',
    'references/read-write.md',
    'references/analysis.md',
    'references/analysis-advanced.md',
    'references/large-data.md',
    'references/recovery.md',
    'examples/read-workbook.md',
    'examples/analyze-workbook.md',
    'examples/transform-workbook.md',
  ])
    assert.ok(main.includes(token), `主技能缺少 ${token}`)
})

test('渐进式技能：任务知识已迁移到 references，无知识丢失或超限文件', () => {
  for (const file of [...referenceFiles, ...exampleFiles]) {
    const path = join(root, file)
    assert.ok(existsSync(path), `缺少 ${file}`)
    assert.ok(statSync(path).size <= 1024 * 1024, `${file} 超过 1MB`)
  }
  for (const file of exampleFiles) {
    const lines = readFileSync(join(root, file), 'utf8').split(/\r?\n/).length - 1
    assert.ok(lines >= 10 && lines <= 30, `${file} 示例应为 10–30 行，实际 ${lines}`)
  }
  const refs = Object.fromEntries(
    referenceFiles.map((file) => [
      file.replace('skills/xlsx/references/', ''),
      readFileSync(join(root, file), 'utf8'),
    ]),
  )
  for (const token of [
    'xlsx.read',
    'xlsx.locate',
    'layout',
    'format',
    'find',
    'range',
    'xlsx.guide',
    'xlsx.create',
    'xlsx.apply',
    'dryRun',
    'structureEpoch',
    'sort_range',
    'format_range',
  ])
    assert.ok(refs['read-write.md'].includes(token), `read-write.md 缺少 ${token}`)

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
    assert.ok(refs['analysis.md'].includes(token), `analysis.md 缺少 ${token}`)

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
    'matrix',
    'analysis.invalid-pivot',
    'xlsx.query',
    'GROUPING SETS',
    'queries',
  ])
    assert.ok(refs['analysis-advanced.md'].includes(token), `analysis-advanced.md 缺少 ${token}`)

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
    'fallback 不是峰值内存保护',
  ])
    assert.ok(refs['large-data.md'].includes(token), `large-data.md 缺少 ${token}`)

  for (const token of [
    'command.stale',
    'command.timeout',
    'command.too-large',
    'live-edits-not-included',
    'engine.duckdb-crashed',
    'analysis.invalid-sql',
    'analysis.query-failed',
    'analysis.query-requires-flat-source',
    'analysis.batch-too-many-queries',
    'analysis.batch-budget-exceeded',
  ])
    assert.ok(refs['recovery.md'].includes(token), `recovery.md 缺少 ${token}`)
})
