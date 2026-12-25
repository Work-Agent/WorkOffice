// ─── 大 CSV 排序并另存副本（xlsx.page op sortSave）────────────────────
//
// 验证 M1a：插件内「排序并另存副本」——引擎流式外部归并排序，原 CSV 不变，
// 不经过 Univer；表头/引号/字段内换行/BOM/CRLF/编码保留；多键、TSV、校验、
// 大文件（~9MB）与取消/UTF-16 单元行为。

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { workstudio } = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const page = workstudio.commands['xlsx.page']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-csv-sort-save-'))
const changed = []
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: {
    resolveSave: (token) => {
      if (!token.startsWith('save:')) throw new Error('bad save token')
      return join(tempDir, `out-${token.slice('save:'.length)}`)
    },
  },
})

after(async () => {
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

const call = (ref, op, input = {}, token) =>
  page.run(
    { ref, pageId: 'page-sort-save', ...(token ? { token } : {}), op, input: JSON.stringify(input) },
    { changed: (target, type) => changed.push({ target, type }) },
  )

async function attach(ref) {
  const result = await call(ref, 'attach', { pageId: 'page-sort-save' })
  return result.token
}

test('sortSave：数值降序另存，保留表头/BOM/CRLF/引号/字段内换行，源文件不变', async () => {
  const path = join(tempDir, 'orders.csv')
  const output = join(tempDir, 'out-orders.sorted.csv')
  const rows = [
    '订单号,客户,金额,备注',
    'A001,"张三,北京",99.5,"第一行\n第二行"',
    'A002,李四,1200,普通',
    'A003,王五,20,含""引号""',
    'A004,赵六,99.5,稳定序',
    'A005,钱七,3,负数测试',
  ]
  await writeFile(path, `\uFEFF${rows.join('\r\n')}\r\n`, 'utf8')
  const ref = pathToFileURL(path).href
  const beforeBytes = await readFile(path)
  const token = await attach(ref)
  changed.length = 0

  const receipt = await call(
    ref,
    'sortSave',
    {
      keys: [{ column: 2, order: 'd' }],
      hasHeader: true,
      saveToken: 'save:orders.sorted.csv',
    },
    token,
  )
  assert.equal(receipt.rows, 5)
  assert.equal(receipt.name, 'out-orders.sorted.csv')
  assert.equal(receipt.size, (await readFile(output)).byteLength)
  assert.equal(receipt.hash, createHash('sha256').update(await readFile(output)).digest('hex'))
  assert.deepEqual(receipt.keys, [{ column: 2, order: 'desc', numeric: true }])
  assert.equal(changed.length, 1)
  assert.equal(changed[0].type, 'content')

  // 源文件未被改动
  assert.deepEqual(await readFile(path), beforeBytes)

  const text = await readFile(output, 'utf8')
  assert.ok(text.startsWith('\uFEFF'), '保留源 BOM')
  const lines = text.slice(1).split('\r\n').filter((line) => line !== '')
  assert.equal(lines.length, 6)
  assert.equal(lines[0], '订单号,客户,金额,备注')
  assert.match(lines[1], /^A002,/)
  assert.match(lines[2], /^A001,/)
  assert.ok(lines[2].includes('第一行\n第二行'), '字段内换行/引号原样保留')
  assert.match(lines[3], /^A004,/, '同值稳定序')
  assert.match(lines[4], /^A003,/)
  assert.ok(lines[4].includes('含""引号""'))
  assert.match(lines[5], /^A005,/)
})

test('sortSave：多键 + TSV 方言（客户升序 → 金额降序）', async () => {
  const path = join(tempDir, 'multi.tsv')
  const output = join(tempDir, 'out-multi.sorted.tsv')
  await writeFile(
    path,
    ['客户\t金额\t备注', 'B\t10\tx', 'A\t5\ty', 'A\t50\tz', 'B\t20\tw'].join('\n') + '\n',
    'utf8',
  )
  const ref = pathToFileURL(path).href
  const token = await attach(ref)
  const receipt = await call(
    ref,
    'sortSave',
    {
      keys: [
        { column: 0, order: 'asc' },
        { column: 1, order: 'desc' },
      ],
      hasHeader: true,
      saveToken: 'save:multi.sorted.tsv',
    },
    token,
  )
  assert.equal(receipt.rows, 4)
  assert.equal(receipt.delimiter, '\t')
  const lines = (await readFile(output, 'utf8')).trim().split('\n')
  assert.deepEqual(lines, ['客户\t金额\t备注', 'A\t50\tz', 'A\t5\ty', 'B\t20\tw', 'B\t10\tx'])
})

test('sortSave：参数/权限/源类型/编码校验', async () => {
  const path = join(tempDir, 'out-same.csv')
  await writeFile(path, 'a,b\n2,x\n1,y\n', 'utf8')
  const ref = pathToFileURL(path).href
  const token = await attach(ref)

  await assert.rejects(
    () => call(ref, 'sortSave', { keys: [{ column: 0, order: 'asc' }], saveToken: 'save:x.csv' }),
    /页面未登记租约|令牌|token|lease/i,
  )
  await assert.rejects(
    () => call(ref, 'sortSave', { keys: [{ column: 0, order: 'asc' }] }, token),
    /缺少 save: token/,
  )
  await assert.rejects(
    () =>
      call(
        ref,
        'sortSave',
        { keys: [{ column: 0, order: 'asc' }], saveToken: 'save:x.xlsx' },
        token,
      ),
    /必须是 \.csv \/ \.tsv/,
  )
  await assert.rejects(
    () =>
      call(
        ref,
        'sortSave',
        { keys: [{ column: 0, order: 'asc' }], saveToken: 'save:same.csv' },
        token,
      ),
    /不能覆盖源文件/,
  )
  await assert.rejects(
    () =>
      call(
        ref,
        'sortSave',
        { keys: [{ column: 99, order: 'asc' }], saveToken: 'save:a.csv' },
        token,
      ),
    /超出表头列数/,
  )

  // 非 CSV 源（xlsx）：明确 unsupported
  const xlsxPath = join(tempDir, 'book.xlsx')
  await writeFile(xlsxPath, await readFile(join(root, 'assets/seed.xlsx')))
  const xlsxRef = pathToFileURL(xlsxPath).href
  const xlsxToken = await attach(xlsxRef)
  await assert.rejects(
    () =>
      call(
        xlsxRef,
        'sortSave',
        { keys: [{ column: 0, order: 'asc' }], saveToken: 'save:out.csv' },
        xlsxToken,
      ),
    /仅支持 CSV\/TSV/,
  )

  // 非 UTF-8/UTF-16 编码（GBK 字节）：明确拒绝，不乱码排序
  const gbkPath = join(tempDir, 'gbk.csv')
  await writeFile(gbkPath, Buffer.from([0xb6, 0xa9, 0x2c, 0x31, 0x0a, 0xcc, 0xa8, 0x2c, 0x32, 0x0a]))
  const gbkRef = pathToFileURL(gbkPath).href
  const gbkToken = await attach(gbkRef)
  await assert.rejects(
    () =>
      call(
        gbkRef,
        'sortSave',
        { keys: [{ column: 1, order: 'asc' }], saveToken: 'save:gbk.sorted.csv' },
        gbkToken,
      ),
    /不是 UTF-8\/UTF-16 编码/,
  )
})

test('sortSave：~9MB 大 CSV（2 万行分块多 run）排序正确且耗时在预算内', async () => {
  const path = join(tempDir, 'big.csv')
  const output = join(tempDir, 'out-big.sorted.csv')
  const pad = '订单明细-'.repeat(12)
  const lines = ['订单号,客户,金额,备注']
  for (let r = 1; r <= 45_000; r += 1) {
    lines.push(`ORD${String(r).padStart(8, '0')},客户${r % 500},${(r * 7919) % 1000003},${pad}${r}`)
  }
  await writeFile(path, `${lines.join('\n')}\n`, 'utf8')
  const bytes = await readFile(path)
  assert.ok(bytes.byteLength > 8 * 1024 * 1024, `夹具应 >8MB（实际 ${bytes.byteLength}）`)
  const ref = pathToFileURL(path).href
  const token = await attach(ref)

  const receipt = await call(
    ref,
    'sortSave',
    {
      keys: [{ column: 2, order: 'desc' }],
      hasHeader: true,
      chunkRows: 2000,
      saveToken: 'save:big.sorted.csv',
    },
    token,
  )
  assert.equal(receipt.rows, 45_000)
  assert.ok(receipt.runs >= 10)
  assert.ok(receipt.elapsedMs < 60_000, `排序耗时过长：${receipt.elapsedMs}ms`)
  assert.equal(receipt.keys[0].numeric, true)

  const out = (await readFile(output, 'utf8')).trim().split('\n')
  assert.equal(out.length, 45_001)
  assert.equal(out[0], '订单号,客户,金额,备注')
  let previous = Infinity
  for (const line of out.slice(1)) {
    const value = Number(line.split(',')[2])
    assert.ok(value <= previous, `金额未按降序：${previous} < ${value}`)
    previous = value
  }
})

test('sortCsvToFile：UTF-16LE 保留编码/BOM，AbortSignal 可取消', async () => {
  const { build } = await import('esbuild')
  const built = await build({
    entryPoints: [join(root, 'src/engine/csv-sort.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
  })
  const code = built.outputFiles?.[0]?.text
  const { sortCsvToFile } = await import(
    `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
  )

  const input = join(tempDir, 'u16.csv')
  const output = join(tempDir, 'u16.sorted.csv')
  const text = '\uFEFF金额,备注\r\n20,b\r\n3,a\r\n10,c\r\n'
  await writeFile(input, Buffer.from(text, 'utf16le'))
  const result = await sortCsvToFile({
    inputPath: input,
    outputPath: output,
    keys: [{ column: 0, order: 'asc' }],
    hasHeader: true,
    chunkRows: 2,
    workDir: tempDir,
  })
  assert.equal(result.encoding, 'utf-16le')
  assert.equal(result.rows, 3)
  const outBytes = await readFile(output)
  assert.equal(outBytes[0], 0xff)
  assert.equal(outBytes[1], 0xfe)
  const outText = new TextDecoder('utf-16le').decode(outBytes)
  const lines = outText.trim().split('\r\n')
  assert.deepEqual(lines, ['金额,备注', '3,a', '10,c', '20,b'])

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () =>
      sortCsvToFile({
        inputPath: input,
        outputPath: join(tempDir, 'cancelled.csv'),
        keys: [{ column: 0, order: 'asc' }],
        hasHeader: true,
        signal: controller.signal,
      }),
    /取消|command\.cancelled/,
  )
})
