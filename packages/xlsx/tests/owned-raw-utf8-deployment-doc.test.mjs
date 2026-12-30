// P2: deployment guide/documentation & config examples verification (no production code).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = join(root, '..', '..')
const guidePath = join(repoRoot, 'docs/xlsx/xlsx-owned-raw-utf8-deployment-guide.md')
const indexText = readFileSync(join(repoRoot, 'docs/xlsx/README.md'), 'utf8')
const skillText = readFileSync(join(root, 'skills/xlsx/references/large-data.md'), 'utf8')
const guide = readFileSync(guidePath, 'utf8')

function jsonBlocks(text) {
  const blocks = []
  const re = /```json\r?\n([\s\S]*?)\r?\n```/g
  let match
  while ((match = re.exec(text)) !== null) blocks.push(match[1])
  return blocks
}

test('P2 部署文档：包含配置键/默认值/风险约束与回滚策略，并被索引引用', () => {
  assert.ok(indexText.includes('xlsx-owned-raw-utf8-deployment-guide.md'))
  for (const token of [
    'analysisRelationStorageMode',
    'analysisOwnedRawMaxBytesPerRelation',
    'analysisOwnedRawCacheMaxBytes',
    "materialized",
    'owned-raw-utf8',
    '256 MiB',
    '512 MiB',
    '507.369 MiB',
    '253.685 MiB',
    '2.315 MiB',
    '4.631 MiB',
    '251.369 MiB',
    '2× `ownedRawBytes`',
    '1820.27 MB',
    '1854.94 MB',
    '+5.7%',
    'relation.owned-raw-fallback:budget',
    'relation.owned-raw-fallback:l2-cache-hit',
  ]) {
    assert.ok(guide.includes(token), `部署文档缺少关键内容：${token}`)
  }
  assert.ok(guide.includes('对于 1M×20 strings，默认 256MiB per-Relation 预算会触发 materialized fallback'))
  assert.ok(guide.includes('不建议仅为了获得 Owned 的性能收益而提高预算'))
  assert.ok(guide.includes('重启生效'))
  assert.ok(guide.includes('无需清理 L2/L3'))
  assert.ok(guide.includes('不实现 L2 Owned reconstruction'))
  assert.ok(guide.includes('不给出统一的 1M 推荐预算数字'))
  assert.ok(skillText.includes('fallback 不是峰值内存保护'))
})

test('P2 配置示例：JSON 示例可解析且预算字段为正安全整数，默认示例为 materialized', () => {
  const blocks = jsonBlocks(guide)
  assert.ok(blocks.length >= 2, `至少应有两个 JSON 配置示例，实际 ${blocks.length}`)
  const parsed = blocks.map((block) => JSON.parse(block))
  const defaultExample = parsed.find(
    (example) =>
      example.analysisRelationStorageMode === 'materialized' &&
      example.analysisOwnedRawMaxBytesPerRelation === 256 * 1024 * 1024 &&
      example.analysisOwnedRawCacheMaxBytes === 512 * 1024 * 1024,
  )
  assert.ok(defaultExample, '缺少默认 materialized 配置示例')
  const ownedExample = parsed.find(
    (example) => example.analysisRelationStorageMode === 'owned-raw-utf8',
  )
  assert.ok(ownedExample, '缺少 owned-raw-utf8 配置示例')
  for (const example of parsed) {
    assert.ok(
      example.analysisRelationStorageMode === 'materialized' ||
        example.analysisRelationStorageMode === 'owned-raw-utf8',
    )
    for (const key of [
      'analysisOwnedRawMaxBytesPerRelation',
      'analysisOwnedRawCacheMaxBytes',
    ]) {
      assert.ok(
        Number.isSafeInteger(example[key]) && example[key] > 0,
        `${key} 必须是正安全整数：${example[key]}`,
      )
    }
    assert.ok(
      example.analysisOwnedRawCacheMaxBytes >= example.analysisOwnedRawMaxBytesPerRelation,
      '配置示例中 cache budget 应不小于 per-relation budget',
    )
  }
  // 模板块为 text 而非 JSON，避免被误当作可解析配置。
  assert.ok(guide.includes('```text'))
})
