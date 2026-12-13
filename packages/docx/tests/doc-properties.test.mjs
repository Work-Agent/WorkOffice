// 文档属性：摘要 / 自定义字段 ↔ PropertyChanges（纯逻辑）
//
// 引擎 pin 已经有 `DocumentProperties` / `PropertyChanges` 与 `saveDocx({ properties })`，
// 本地只做对话框字段的换算。这里锁住：
//   - 摘要页只写改动的字段，清空 = 删除（null），未改动 = null；
//   - 自定义页按值推断类型（文本 / 数字 / 日期 / 是或否），删除的行写 null；
//   - 两次应用合并成一份待写改动（后一次覆盖同键）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bundleEntry } from './editor-harness.mjs'

const {
  SUMMARY_FIELDS,
  summaryValues,
  summaryChanges,
  customEntries,
  customKindOfType,
  customValueFits,
  customPropertyValue,
  customChanges,
  mergePropertyChanges,
} = await bundleEntry('src/editor/doc-properties.ts', 'doc-properties')

const saved = {
  core: { title: '旧标题', creator: '张三' },
  app: { company: '单位 A' },
  custom: { 版本: '3', 评审: 'true', 日期: '2024-05-06T00:00:00Z' },
  customTypes: { 版本: 'i4', 评审: 'bool', 日期: 'filetime' },
}

test('摘要页字段按 Word 的顺序，含 core 与 app 两部分', () => {
  assert.deepEqual(
    SUMMARY_FIELDS.map((f) => `${f.part}.${f.key}`),
    [
      'core.title',
      'core.subject',
      'core.creator',
      'app.manager',
      'app.company',
      'core.category',
      'core.keywords',
      'core.description',
    ],
  )
})

test('摘要值：已保存的取文件，未写盘的编辑优先', () => {
  const values = summaryValues(saved, { core: { title: '新标题' } })
  assert.equal(values['core.title'], '新标题')
  assert.equal(values['core.creator'], '张三')
  assert.equal(values['app.company'], '单位 A')
  assert.equal(values['core.subject'], '')
})

test('摘要差异：只写改动，清空写 null，没改动返回 null', () => {
  const before = summaryValues(saved, null)
  assert.equal(summaryChanges(before, { ...before }), null)
  const after = { ...before, 'core.title': ' 新标题 ', 'app.company': '' }
  assert.deepEqual(summaryChanges(before, after), {
    core: { title: '新标题' },
    app: { company: null },
  })
})

test('自定义类型：vt 类型归到对话框的四种', () => {
  assert.equal(customKindOfType('i4'), 'number')
  assert.equal(customKindOfType('r8'), 'number')
  assert.equal(customKindOfType('bool'), 'bool')
  assert.equal(customKindOfType('filetime'), 'date')
  assert.equal(customKindOfType('lpwstr'), 'text')
  assert.equal(customKindOfType(undefined), 'text')
})

test('自定义值校验：数字 / 日期 / 是或否', () => {
  assert.equal(customValueFits('number', '3.5'), true)
  assert.equal(customValueFits('number', 'x'), false)
  assert.equal(customValueFits('date', '2024-02-29'), true)
  assert.equal(customValueFits('date', '2024-02-30'), false)
  assert.equal(customValueFits('bool', 'true'), true)
  assert.equal(customValueFits('bool', 'yes'), false)
  assert.equal(customValueFits('text', '  '), false)
})

test('自定义值换算：布尔与数字转真类型，日期补时刻', () => {
  assert.equal(customPropertyValue('bool', 'true'), true)
  assert.equal(customPropertyValue('number', '42'), 42)
  assert.equal(customPropertyValue('date', '2024-05-06'), '2024-05-06T00:00:00Z')
  assert.equal(customPropertyValue('text', ' abc '), 'abc')
})

test('自定义项：已保存的顺序 + 待写改动，日期只显示到天', () => {
  const entries = customEntries(saved, { custom: { 新增: 'v', 评审: null } })
  assert.deepEqual(entries, [
    { name: '版本', kind: 'number', value: '3' },
    { name: '日期', kind: 'date', value: '2024-05-06' },
    { name: '新增', kind: 'text', value: 'v' },
  ])
})

test('自定义差异：删除写 null，类型/值改动写新值', () => {
  const before = customEntries(saved, null)
  assert.equal(customChanges(before, before), null)
  const after = before
    .filter((entry) => entry.name !== '评审')
    .map((entry) => (entry.name === '版本' ? { ...entry, value: '4' } : entry))
  assert.deepEqual(customChanges(before, after), { custom: { 评审: null, 版本: 4 } })
})

test('两次应用合并：同键后一次覆盖，缺的部分保留', () => {
  const merged = mergePropertyChanges(
    { core: { title: 'A' }, custom: { x: '1' } },
    { app: { company: 'B' }, custom: { x: '2' } },
  )
  assert.deepEqual(merged, {
    core: { title: 'A' },
    app: { company: 'B' },
    custom: { x: '2' },
  })
  assert.equal(mergePropertyChanges(null, null), null)
  assert.deepEqual(mergePropertyChanges(null, { core: { title: 'A' } }), { core: { title: 'A' } })
})
