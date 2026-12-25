// ─── 大 CSV 外部归并排序脚本（sort-large-csv.mjs）──────────────────────
//
// 验证「可执行的」大表排序方案：分块排序 + 多路归并、内存有界；表头/引号/
// 字段内换行/BOM/CRLF 保留；数值与文本排序、升降序、稳定序。

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const scriptPath = join(root, 'scripts/sort-large-csv.mjs')
const { sortLargeCsv } = await import(pathToFileURL(scriptPath).href)

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-sort-csv-'))
after(async () => {
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

test('外部归并排序：数值降序 + 表头/引号/换行/BOM/CRLF 保留', async () => {
  const input = join(tempDir, 'orders.csv')
  const output = join(tempDir, 'orders.sorted.csv')
  const rows = [
    '订单号,客户,金额,备注',
    'A001,"张三,北京",99.5,"第一行\n第二行"',
    'A002,李四,1200,普通',
    'A003,王五,20,含""引号""',
    'A004,赵六,99.5,稳定序应排在 A001 之后',
    'A005,钱七,3,负数测试',
  ]
  await writeFile(input, `\uFEFF${rows.join('\r\n')}\r\n`, 'utf8')

  const result = await sortLargeCsv({
    input,
    output,
    columnName: '金额',
    numeric: true,
    desc: true,
    header: true,
    delimiter: '',
    chunkRows: 2, // 强制多 run + 归并
  })
  assert.equal(result.rows, 5)
  assert.ok(result.runs >= 3, `chunkRows=2 应产生多个 run，实际 ${result.runs}`)
  assert.equal(result.column, 2)

  const text = await readFile(output, 'utf8')
  assert.ok(text.startsWith('\uFEFF'), '保留源 BOM')
  const lines = text.slice(1).split('\r\n').filter((line) => line !== '')
  assert.equal(lines.length, 6)
  assert.equal(lines[0], '订单号,客户,金额,备注')
  // 数值降序：1200 → 99.5(A001) → 99.5(A004，稳定序) → 20 → 3
  assert.match(lines[1], /^A002,/)
  assert.match(lines[2], /^A001,/)
  assert.ok(lines[2].includes('第一行\n第二行'), '字段内换行与引号原样保留')
  assert.match(lines[3], /^A004,/)
  assert.match(lines[4], /^A003,/)
  assert.ok(lines[4].includes('含""引号""'), '转义引号原样保留')
  assert.match(lines[5], /^A005,/)
})

test('外部归并排序：文本升序 + --column 1-based（无表头）', async () => {
  const input = join(tempDir, 'plain.csv')
  const output = join(tempDir, 'plain.sorted.csv')
  await writeFile(input, 'b,2\na,3\nc,1\na,1\n', 'utf8')
  const result = await sortLargeCsv({
    input,
    output,
    columnName: '',
    columnIndex: '1',
    numeric: false,
    desc: false,
    header: false,
    delimiter: ',',
    chunkRows: 2,
  })
  assert.equal(result.rows, 4)
  const lines = (await readFile(output, 'utf8')).trim().split('\n')
  assert.deepEqual(lines, ['a,3', 'a,1', 'b,2', 'c,1'])
})

test('外部归并排序：2 万行分块（内存有界）结果正确', async () => {
  const input = join(tempDir, 'many.csv')
  const output = join(tempDir, 'many.sorted.csv')
  const lines = ['id,val']
  for (let i = 1; i <= 20_000; i += 1) lines.push(`${i},${(i * 7919) % 100003}`)
  await writeFile(input, `${lines.join('\n')}\n`, 'utf8')
  const result = await sortLargeCsv({
    input,
    output,
    columnName: 'val',
    numeric: true,
    desc: false,
    header: true,
    delimiter: '',
    chunkRows: 1500,
  })
  assert.equal(result.rows, 20_000)
  assert.ok(result.runs >= 13)
  const outLines = (await readFile(output, 'utf8')).trim().split('\n')
  assert.equal(outLines.length, 20_001)
  assert.equal(outLines[0], 'id,val')
  let previous = -Infinity
  for (const line of outLines.slice(1)) {
    const value = Number(line.split(',')[1])
    assert.ok(value >= previous, `未按 val 升序：${previous} > ${value}`)
    previous = value
  }
})
