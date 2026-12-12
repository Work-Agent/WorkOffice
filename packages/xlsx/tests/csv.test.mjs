// 共享 CSV 编码：这里钉住“写出去的字节长什么样”。
//
// 分工先写清楚，免得以后有人在这里加规范化：
//   序列化（引号 / CRLF / 显示值）在 src/editor/csv-export.ts，
//   解析（BOM / 编码 / 分隔符嗅探）在 gateway 的 decodeCsvBuffer + parseCsv，
//   本模块只负责“文本 → 落盘字节”，唯一的规定是 UTF-8 + BOM。
//
// 页面侧没有可直接 import 的构建产物（与 page-channel.test.mjs 同法：现打一份）。

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'
import { build } from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = await mkdtemp(join(tmpdir(), 'xlsx-csv-'))
const outfile = join(outDir, 'csv.mjs')
await build({
  entryPoints: [join(root, 'src/shared/csv.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile,
  logLevel: 'error',
})
const { DEFAULT_CSV_DIALECT, CSV_BOM, csvField, csvFromRows, csvTextTooLong, detectNewline, encodeCsvBytes } =
  await import(pathToFileURL(outfile).href)

after(async () => {
  await rm(outDir, { recursive: true, force: true })
})

// TextDecoder 默认会把 BOM 吃掉（ignoreBOM: false），那样「有 BOM」和
// 「正文以 BOM 开头」两种状态解出来是同一个字符串。断言 BOM 就用 ignoreBOM。
const decode = (bytes) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)

test('UTF-8 + BOM：Excel 靠 BOM 认出 UTF-8', () => {
  const bytes = encodeCsvBytes('a,b\r\n1,2\r\n')
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf])
  assert.equal(decode(bytes), CSV_BOM + 'a,b\r\n1,2\r\n')
})

test('行尾与引号原样透传，不做规范化', () => {
  const text = '名称,备注\r\n"甲,乙","他说""好"""\r\n'
  assert.equal(decode(encodeCsvBytes(text)).slice(1), text)
})

test('不补结尾换行：序列化方已经写过的那一行不能被编码方重复', () => {
  const text = 'a,b'
  assert.equal(decode(encodeCsvBytes(text)).slice(1), 'a,b')
})

test('多字节字符按 UTF-8 编码', () => {
  const bytes = encodeCsvBytes('列\r\n值\r\n')
  // “列” = E5 88 97
  assert.deepEqual([...bytes.slice(3, 6)], [0xe5, 0x88, 0x97])
  // 字节数按 UTF-8 算，不按字符数：3(BOM) + “列”3 + CRLF 2 + “值”3 + CRLF 2 = 13。
  // 导出上限用的是字符数（MAX_CSV_EXPORT_CHARS），别把两者混为一谈。
  assert.equal(bytes.byteLength, 13)
})

test('空文本只剩 BOM，不是空文件', () => {
  const bytes = encodeCsvBytes('')
  assert.equal(bytes.byteLength, 3)
  assert.equal(decode(bytes), CSV_BOM)
})

test('同一文本永远得到同一份字节（保存回执按字节算哈希）', () => {
  const once = encodeCsvBytes('a,b\r\n')
  const twice = encodeCsvBytes('a,b\r\n')
  assert.deepEqual([...once], [...twice])
})

test('字符上限按字符判断（约束的是 IPC 体积，不是编码后的字节）', () => {
  assert.equal(csvTextTooLong('a'.repeat(10), 10), false)
  assert.equal(csvTextTooLong('a'.repeat(11), 10), true)
})

// ─── 方言：分隔符 / 行尾 / 引号 ───────────────────────────────────────
// 这三样决定了“保存回去的文件，对方的系统还能不能读”。

test('字段引号：含分隔符、引号或换行时整体加引号', () => {
  assert.equal(csvField('a,b', ','), '"a,b"')
  assert.equal(csvField('a;b', ','), 'a;b')
  assert.equal(csvField('a;b', ';'), '"a;b"')
  assert.equal(csvField('a\tb', '\t'), '"a\tb"')
  // 引号成对转义：每个 " 变 ""，再整段包引号
  assert.equal(csvField('他说"好"', ','), '"他说""好"""')
})

test('字段内换行统一成 \\n，CRLF 只属于行分隔', () => {
  assert.equal(csvField('甲\r\n乙', ','), '"甲\n乙"')
  assert.equal(csvField('甲\r乙', ','), '"甲\n乙"')
})

test('csvFromRows 按方言拼：分隔符与行尾都跟着源文件', () => {
  const rows = [
    ['a', 'b'],
    ['1', '2'],
  ]
  assert.equal(
    csvFromRows(rows, { delimiter: ',', newline: '\r\n', bom: true, encoding: 'utf-8' }),
    'a,b\r\n1,2\r\n',
  )
  assert.equal(
    csvFromRows(rows, { delimiter: ';', newline: '\n', bom: false, encoding: 'utf-8' }),
    'a;b\n1;2\n',
  )
  assert.equal(
    csvFromRows([['x;y', 'z']], { delimiter: ';', newline: '\r\n', bom: false, encoding: 'utf-8' }),
    '"x;y";z\r\n',
  )
})

test('detectNewline 取第一个出现的换行', () => {
  assert.equal(detectNewline('a,b\r\nc,d\r\n'), '\r\n')
  assert.equal(detectNewline('a,b\nc,d\n'), '\n')
  assert.equal(detectNewline('a,b\rc,d\r'), '\r')
  // 没有换行（单行 CSV）：回落默认值
  assert.equal(detectNewline('a,b'), '\r\n')
  assert.equal(detectNewline('a,b', '\n'), '\n')
  // CRLF 里的 \r 不能被当成单独的 \r
  assert.equal(detectNewline('"多\r\n行",x'), '\r\n')
})

test('bom:false 时不写 BOM（源没有 BOM 就别给它加）', () => {
  const bytes = encodeCsvBytes('a,b\r\n', { bom: false })
  assert.notDeepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf])
  assert.equal(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes), 'a,b\r\n')
})

test('UTF-16 LE / BE：按源编码写回（BOM 字节随方言）', () => {
  const le = encodeCsvBytes('a,b\r\n列\r\n', { encoding: 'utf-16le' })
  assert.deepEqual([...le.slice(0, 2)], [0xff, 0xfe])
  assert.equal(new TextDecoder('utf-16le').decode(le.slice(2)), 'a,b\r\n列\r\n')

  const be = encodeCsvBytes('a\r\n', { encoding: 'utf-16be' })
  assert.deepEqual([...be.slice(0, 2)], [0xfe, 0xff])
  assert.deepEqual([...be.slice(2)], [0x00, 0x61, 0x00, 0x0d, 0x00, 0x0a])

  const noBom = encodeCsvBytes('x', { encoding: 'utf-16le', bom: false })
  assert.equal(noBom.byteLength, 2)
  assert.deepEqual([...noBom], [0x78, 0x00])
})

test('公式注入防护：= + @ 加前导单引号，负数/普通文本不动', () => {
  assert.equal(csvField('=1+1', ',', true), "'=1+1")
  assert.equal(csvField('+1', ',', true), "'+1")
  assert.equal(csvField('@SUM(A1)', ',', true), "'@SUM(A1)")
  assert.equal(csvField('=1,2', ',', true), '"\'=1,2"')
  assert.equal(csvField('-5', ',', true), '-5')
  assert.equal(csvField('-1,234.00', ',', true), '"-1,234.00"')
  assert.equal(csvField('=1+1', ',', false), '=1+1')
  assert.equal(
    csvFromRows([['=1+1', 'b'], ['-5', 'c']], DEFAULT_CSV_DIALECT, { sanitizeFormulas: true }),
    "'=1+1,b\r\n-5,c\r\n",
  )
})
