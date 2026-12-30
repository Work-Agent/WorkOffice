/**
 * 装载前自检：
 *   1. 清单（id / claims / pages.content / exports['./workstudio']）
 *   2. commands.json ↔ dist/engine.js 的动态命令一一对齐
 *   3. 单文件范围守卫（目录 / 非 file:// / 错误扩展名）
 *   4. 页面通道的只读 op 与租约令牌；
 *   5. CSV 导出（BOM / 目标扩展名 / 租约）
 *   6. CSV 会话（物化基线 / 方言 / 保存文本 / 可表示性 / 新建）
 *   7. i18n 键集一致（21 种语言 ≡ zh）；脱敏部件往返（写/读/null 保持/损坏不降级）
 *   8. 源码里不得再出现旧 URA 面（window.extension / ura.page / agent-request）
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const manifest = pkg.workstudio ?? {}

const checks = []
function check(name, run) {
  checks.push({ name, run })
}

check('清单字段', () => {
  assert.equal(manifest.id, 'xlsx')
  assert.ok(manifest.label, '缺少 label')
  assert.ok(manifest.pages?.content, '缺少 pages.content')
  assert.ok(existsSync(join(root, manifest.pages.content)), `页面不存在：${manifest.pages.content}`)
  assert.ok(manifest.pages.settings, '缺少 pages.settings')
  assert.ok(
    existsSync(join(root, manifest.pages.settings)),
    `设置页不存在：${manifest.pages.settings}`,
  )
  const entry = pkg.exports?.['./workstudio']
  assert.ok(entry, "缺少 exports['./workstudio']")
  assert.ok(existsSync(join(root, entry)), `入口不存在：${entry}`)
  assert.ok(existsSync(join(root, 'commands.json')), '缺少 commands.json')
  assert.deepEqual(
    manifest.claims?.map((claim) => claim.extensions).flat().sort(),
    ['csv', 'ods', 'ots', 'tsv', 'xls', 'xlsb', 'xlsm', 'xlsx', 'xltx'],
    'claims 必须是 xlsx/xlsm/xltx/xls/xlsb/ods/ots + csv/tsv',
  )
  // csv 单独一条、优先级更低：将来出现专用 CSV 插件时不该被我们抢走。
  const csvClaim = manifest.claims?.find((claim) => claim.extensions?.includes('csv'))
  assert.ok(csvClaim && csvClaim.priority < 100, 'csv 应使用独立 claim 且 priority < 100')
})

const module = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const plugin = module.workstudio
assert.ok(plugin, 'dist/engine.js 未导出 workstudio')

// 引擎命令依赖插件作用域（wasm 会话落在 scope.tempDir）；按宿主顺序先激活。
const { mkdtemp, rm } = await import('node:fs/promises')
const { tmpdir } = await import('node:os')
const scopeDir = await mkdtemp(join(tmpdir(), 'xlsx-verify-'))
plugin.lifecycle?.activate?.({
  pluginId: 'xlsx',
  tempDir: scopeDir,
  dataDir: scopeDir,
  // `save:` token → 绝对路径（宿主在这里做的也是同一件事）。
  // verify 要两个目标：CSV 导出的 `.csv`，以及被拒绝的 `.xlsx` 名字。
  files: {
    resolveSave: (token) =>
      join(scopeDir, token === 'save:csv' ? 'out.csv' : 'unused.xlsx'),
  },
})

check('命令对齐', () => {
  const declared = JSON.parse(readFileSync(join(root, 'commands.json'), 'utf8')).commands
  const dynamic = Object.keys(plugin.commands).sort()
  assert.deepEqual(declared.map((item) => item.name).sort(), dynamic)
  for (const item of declared) {
    assert.deepEqual(
      Object.keys(item.args ?? {}).sort(),
      Object.keys(plugin.commands[item.name].args ?? {}).sort(),
      `${item.name} 的 args 与静态描述不一致`,
    )
    // 连参数描述（尤其是 enum）一起比：宿主在进引擎前就按 commands.json 校验，
    // 枚举漏登记不会在这里失败，而会变成运行时的「参数非法：op」
    // （加密工作簿的 unlock 就是这么打不开的）。
    assert.deepEqual(
      item.args ?? {},
      plugin.commands[item.name].args ?? {},
      `${item.name} 的 args 描述与运行时不一致（含 enum）`,
    )
    assert.ok(item.name.startsWith(`${manifest.id}.`), `命令前缀错误：${item.name}`)
  }
})

check('宿主参数校验兼容', () => {
  // 宿主按 `typeof` 校验声明过的参数：结构化/二进制载荷一律不能声明，
  // 否则页面传对象（或 Uint8Array）会得到「参数类型非法」。
  const declared = new Map(
    JSON.parse(readFileSync(join(root, 'commands.json'), 'utf8')).commands.map((entry) => [
      entry.name,
      entry.args ?? {},
    ]),
  )
  for (const [name, key] of [
    ['xlsx.page', 'input'],
    ['xlsx.apply', 'commands'],
    ['xlsx.create', 'sheets'],
    ['xlsx.create', 'rows'],
    ['xlsx.create', 'csv'],
  ]) {
    assert.ok(!(key in (declared.get(name) ?? {})), `${name} 不应声明 ${key}`)
  }
  for (const entry of declared.values())
    for (const [key, spec] of Object.entries(entry))
      assert.ok(spec && typeof spec === 'object', `参数描述无效：${key}`)
})

check('单文件守卫', async () => {
  const adapter = plugin.resources.xlsx
  assert.deepEqual(await adapter.ls('file:///w'), [])
  assert.deepEqual(await adapter.find('file:///w', 'x'), [])
  await assert.rejects(() => adapter.read('https://example.com/a.xlsx'), /file:|\/\/|单个文件/)
  await assert.rejects(() => adapter.read(pathToFileURL(root).href), /单个文件|扩展名|不存在/)
  await assert.rejects(() => adapter.read(pathToFileURL(join(root, 'package.json')).href), /扩展名|单个文件|只支持/)
})

check('页面通道只读 op', async () => {
  const page = plugin.commands['xlsx.page']
  assert.ok(page, '缺少 xlsx.page')
  assert.equal(page.expose?.agent, false)
  const ref = pathToFileURL(join(root, 'assets/seed.xlsx')).href
  const call = (op, input = {}) =>
    page.run({ ref, pageId: 'verify', op, input: JSON.stringify(input) }, {})

  const status = await call('status')
  assert.ok(status.size > 0)
  assert.match(status.hash, /^[0-9a-f]{64}$/)

  const meta = await call('meta')
  assert.ok(meta.sheets.length >= 1)
  const sheetId = meta.sheets[0].id

  if (meta.source === 'wasm') {
    const range = await call('range', {
      sheetId,
      range: { startRow: 0, endRow: 2, startColumn: 0, endColumn: 2 },
    })
    assert.equal(range.rows.length, 3)
    assert.ok(Array.isArray(range.cells))

    // 流式大表的公式重算靠这两个 op：公式索引（闭包分析）+ IronCalc 侧车。
    const formulas = await call('formulas', { sheetId })
    assert.equal(formulas.indexingComplete, true)
    assert.ok(Array.isArray(formulas.cells))
    const recalculated = await call('recalc', {
      edits: [],
      reads: [{ sheetId, range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 } }],
    })
    assert.ok(Array.isArray(recalculated.cells))
  } else {
    await assert.rejects(() => call('range', { sheetId, range: 'A1:C3' }), /wasm|unsupported/)
    await assert.rejects(() => call('formulas', { sheetId }), /wasm|unsupported/)
    await assert.rejects(() => call('recalc', { edits: [], reads: [] }), /wasm|unsupported/)
  }

  const attached = await call('attach', { pageId: 'verify' })
  assert.match(attached.token, /^[0-9a-f-]{36}$/)
  const again = await page
    .run({ ref, pageId: 'other', op: 'attach', input: '{}' }, {})
    .then(() => null, (error) => error)
  assert.ok(again, '第二个 pageId 未带 takeover 时应被拒')

  await assert.rejects(
    () => page.run({ ref, pageId: 'verify', op: 'report', input: JSON.stringify({ token: 'bad' }) }, {}),
    /令牌|denied|token/i,
  )
  await call('report', { token: attached.token, docRev: 1 })
  await call('detach', { token: attached.token })
})

check('CSV 导出', async () => {
  const page = plugin.commands['xlsx.page']
  const ref = pathToFileURL(join(root, 'assets/seed.xlsx')).href
  const { readFile, writeFile: write } = await import('node:fs/promises')
  const { fileURLToPath } = await import('node:url')
  const attached = await page.run({ ref, pageId: 'csv', op: 'attach', input: '{}' }, {})

  // 假宿主：`fs.write` 真落盘，这样后面的 stat / 回读校验走的是真实路径解析。
  const written = []
  const ctx = {
    fs: {
      read: async () => new Uint8Array(),
      write: async (target, bytes) => {
        written.push({ target, bytes })
        await write(fileURLToPath(target), bytes)
      },
    },
  }
  const exportCsv = (input) =>
    page.run(
      {
        ref,
        pageId: 'csv',
        token: attached.token,
        op: 'exportCsv',
        input: JSON.stringify({ saveToken: 'save:csv', ...input }),
      },
      ctx,
    )

  const text = '名称,数量\r\n"甲,乙",2\r\n'
  const receipt = await exportCsv({ content: text })
  assert.equal(written.length, 1, '一次导出只写一次盘')
  assert.equal(receipt.name, 'out.csv')
  assert.equal(receipt.chars, text.length)
  const bytes = new Uint8Array(await readFile(join(scopeDir, 'out.csv')))
  assert.equal(receipt.size, bytes.byteLength)
  // 必须带 BOM，且正文逐字节原样（不重排引号、不改行尾）。
  // 注意 TextDecoder 默认会**吃掉** BOM，所以这里用 ignoreBOM 保留它，
  // 否则「有 BOM」与「正文不含 BOM」两件事会被解成同一个字串。
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], 'CSV 缺少 UTF-8 BOM')
  assert.equal(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes).slice(1), text)

  // 目标扩展名可以不是 .csv（用户选 .txt 也该能导），但不能是工作簿：
  // 把 CSV 文本写进 .xlsx 名字等于造一个打不开的文件。
  await assert.rejects(
    () => exportCsv({ content: 'a\r\n', saveToken: 'save:other' }),
    /不能写到 \.xlsx/,
  )
  // 缺 content / 缺 save: token / 令牌不对：一律拒绝
  await assert.rejects(() => exportCsv({}), /content/)
  await assert.rejects(
    () =>
      page.run(
        {
          ref,
          pageId: 'csv',
          token: attached.token,
          op: 'exportCsv',
          input: JSON.stringify({ content: 'a' }),
        },
        ctx,
      ),
    /save: token/,
  )
  await assert.rejects(
    () =>
      page.run(
        {
          ref,
          pageId: 'csv',
          token: 'bad',
          op: 'exportCsv',
          input: JSON.stringify({ saveToken: 'save:csv', content: 'a' }),
        },
        ctx,
      ),
    /令牌|denied|token/i,
  )
  await page.run({ ref, pageId: 'csv', op: 'detach', input: JSON.stringify({ token: attached.token }) }, {})
})

check('CSV 会话', async () => {
  const page = plugin.commands['xlsx.page']
  const read = plugin.commands['xlsx.read']
  const apply = plugin.commands['xlsx.apply']
  const create = plugin.commands['xlsx.create']
  const { readFile, writeFile: write, rm: remove } = await import('node:fs/promises')
  const { fileURLToPath } = await import('node:url')
  const csvPath = join(scopeDir, 'data.csv')
  const ref = pathToFileURL(csvPath).href
  const source = '名称,数量\r\n"甲,乙",2\r\n'
  // 无 BOM、逗号、CRLF：方言要能被原样认出来并写回去。
  await write(csvPath, source, 'utf8')

  const call = (op, input = {}, ctx) => page.run({ ref, pageId: 'csv', op, input: JSON.stringify(input) }, ctx)
  const ctx = {
    fs: {
      read: async () => new Uint8Array(),
      write: async (target, bytes) => write(fileURLToPath(target), bytes),
    },
  }

  // `.tsv`：方言由扩展名给定 —— 内容里出现逗号也不能把列切成逗号。
  const tsvPath = join(scopeDir, 'data.tsv')
  const tsvRef = pathToFileURL(tsvPath).href
  await write(tsvPath, '名称\t数量,合计\r\n甲\t2,3\r\n', 'utf8')
  const tsvCall = (op, input = {}) =>
    page.run({ ref: tsvRef, pageId: 'tsv', op, input: JSON.stringify(input) }, ctx)
  const tsvMeta = await tsvCall('meta')
  assert.equal(tsvMeta.format, 'csv', '.tsv 走同一条分隔符文本通路')
  assert.equal(tsvMeta.csvDialect.delimiter, '\t', '.tsv 必须用制表符，不许被嗅探成逗号')
  assert.equal(tsvMeta.sheets.length, 1)

  const status = await call('status')
  assert.equal(status.format, 'csv')
  assert.equal(status.size, Buffer.byteLength(source), 'status.size 是磁盘 CSV 体积')
  const diskHash = status.hash

  const meta = await call('meta')
  assert.equal(meta.format, 'csv')
  assert.equal(meta.source, 'ts', 'CSV 必须强制 TS 底座：流式会话永远到不了 preloadComplete')
  assert.deepEqual(meta.csvDialect, { delimiter: ',', newline: '\r\n', bom: false, encoding: 'utf-8' })
  assert.equal(meta.emptyCsv, false)
  assert.equal(meta.sheets.length, 1, 'CSV 只有一张表')
  assert.equal(meta.sheets[0].name, 'data', '表名取文件名去扩展名')
  assert.ok(meta.baselineSize > status.size, '物化基线应比 CSV 源大')

  const opened = await call('open')
  assert.equal(opened.size, meta.baselineSize, 'open.size 是基线体积（chunk 的 EOF 用它）')
  assert.equal(opened.hash, diskHash, 'open.hash 仍是磁盘 CSV 哈希')

  // chunk 切的是基线（一个 ZIP）
  const first = await call('chunk', { hash: diskHash, offset: 0, length: 1024 })
  assert.deepEqual([...first.bytes.slice(0, 2)], [0x50, 0x4b], '基线应是 ZIP（PK）')
  assert.equal(first.size, meta.baselineSize)

  // 读通路：xlsx.read 对 CSV 可用（agent 面）
  const range = await read.run({ ref, what: 'range', sheet: 'data', range: 'A1:B2' }, {})
  assert.match(range.text, /名称/)
  assert.match(range.text, /甲,乙/)
  const ctxRead = await read.run({ ref, what: 'context' }, {})
  assert.match(ctxRead.text, /data/)

  // 写通路（无页面）：值类 op 可用，产物是 CSV 文本
  const attached = await call('attach', { pageId: 'csv' })
  const saved = await call(
    'save',
    { token: attached.token, csvText: '名称,数量\r\n乙,3\r\n', baseHash: diskHash },
    ctx,
  )
  assert.equal(saved.format, 'csv')
  assert.notEqual(saved.hash, diskHash)
  assert.equal(await readFile(csvPath, 'utf8'), '名称,数量\r\n乙,3\r\n', '方言 bom:false 时不写 BOM')
  // CAS：旧 baseHash 必须 stale
  await assert.rejects(
    () => call('save', { token: attached.token, csvText: 'x\r\n', baseHash: diskHash }, ctx),
    /stale|已变化/,
  )

  // 放下页面租约：下面要走“无页面 apply”这条路（有租约时引擎会把命令排队给页面，
  // 而 CAS 比的是租约里的哈希，不是磁盘的新哈希）。
  await call('detach', { token: attached.token })

  // 无页面 apply：值类 op 落到 CSV，不可表示 op 整批拒绝
  const after = await call('status')
  const applied = await apply.run(
    { ref, baseHash: after.hash, commands: [{ op: 'set_cell', sheet: 'data', address: 'B2', value: 9 }] },
    ctx,
  )
  assert.ok(applied.receipt?.hash)
  assert.match(await readFile(csvPath, 'utf8'), /9/)
  await assert.rejects(
    () =>
      apply.run(
        {
          ref,
          commands: [
            { op: 'format_range', sheet: 'data', range: 'A1', format: { bold: true } },
          ],
        },
        ctx,
      ),
    /command\.unsupported|无法写进 CSV/,
  )

  // create 建 CSV：单表可写，多表拒绝
  const newRef = pathToFileURL(join(scopeDir, 'new.csv')).href
  const made = await create.run(
    { ref: newRef, rows: [['a', 'b'], [1, 2]] },
    ctx,
  )
  assert.ok(made.hash)
  const madeText = await readFile(join(scopeDir, 'new.csv'), 'utf8')
  assert.equal(madeText, '\uFEFFa,b\r\n1,2\r\n', '新建 CSV 带 BOM（Excel 认编码）')
  await assert.rejects(
    () =>
      create.run(
        { ref: pathToFileURL(join(scopeDir, 'multi.csv')).href, sheets: [{ name: 'a' }, { name: 'b' }] },
        ctx,
      ),
    /只有一张表/,
  )

  // 扩展名守卫仍然拦非表格文件
  await assert.rejects(
    () => page.run({ ref: pathToFileURL(join(root, 'package.json')).href, pageId: 'csv', op: 'status' }, {}),
    /只支持/,
  )
  await remove(join(scopeDir, 'new.csv')).catch(() => undefined)
})

check('wasm 产物', () => {
  // 引擎的 worker 入口（wasm.ts 把同步 WASI 调用放这个线程，不在主进程阻塞）：
  // 缺了它会静默退回进程内同步执行（大文件卡主进程），打包前必须存在。
  assert.ok(
    existsSync(join(root, 'dist/wasm-worker.mjs')),
    '缺少 dist/wasm-worker.mjs：先 node scripts/build.mjs（wasm.ts 的工作线程入口）',
  )
  const wasm = join(root, 'dist/xlsx-engine.wasm')
  if (!existsSync(wasm)) {
    assert.ok(
      process.env['XLSX_REQUIRE_WASM'] !== '1',
      '缺少 dist/xlsx-engine.wasm：XLSX_REQUIRE_WASM=1 时必须先 node scripts/fetch-wasm.mjs',
    )
    console.log('  · 跳过：dist/xlsx-engine.wasm 未构建（node scripts/fetch-wasm.mjs）')
    return
  }
  const manifest = JSON.parse(readFileSync(join(root, 'dist/xlsx-engine.json'), 'utf8'))
  const bytes = readFileSync(wasm)
  assert.equal(manifest.size, bytes.byteLength)
  assert.match(manifest.sha256, /^[0-9a-f]{64}$/)
  assert.equal(
    manifest.sha256,
    createHash('sha256').update(bytes).digest('hex'),
    'wasm 与 dist/xlsx-engine.json 的 sha256 不一致（node scripts/fetch-wasm.mjs --refresh）',
  )
  // 固定版本：产物必须就是 wasm.lock.json 里那一份，避免别人换了个 wasm 混进包。
  // 例外：本次是自己编的（source=built），字节随编译器浮动，只校验自洽性。
  const lockPath = join(root, 'wasm.lock.json')
  if (existsSync(lockPath) && manifest.source?.type !== 'built') {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
    if (lock.sha256) assert.equal(manifest.sha256, lock.sha256, 'wasm 与 wasm.lock.json 的固定 sha256 不一致')
    if (lock.size) assert.equal(manifest.size, lock.size, 'wasm 与 wasm.lock.json 的固定体积不一致')
  }
  for (const name of ['memory', '_initialize', 'call', 'wasi_alloc', 'wasi_free'])
    assert.ok(manifest.exports.includes(name), `缺少导出：${name}`)
})

check('渐进式技能', () => {
  const dirs = manifest.skills ?? []
  assert.deepEqual(dirs, ['skills/xlsx'])
  const names = new Set()
  for (const dir of dirs) {
    const file = join(root, dir, 'SKILL.md')
    assert.ok(existsSync(file), `缺少 ${dir}/SKILL.md`)
    const text = readFileSync(file, 'utf8')
    const name = text.match(/^---[\s\S]*?^name:\s*["']?([^\n"']+)/m)?.[1]?.trim()
    const desc = text.match(/^---[\s\S]*?^description:\s*(.+)$/m)?.[1]?.trim() ?? ''
    assert.ok(name, `${dir}/SKILL.md 缺 name`)
    assert.ok(desc && desc.length <= 200, `${dir}/SKILL.md description 缺失或超过 200 字符`)
    assert.equal(names.has(name), false, `技能重名：${name}`)
    names.add(name)
    assert.match(text, /^## 提问建议\s*$/m, `${dir}/SKILL.md 缺少「提问建议」节`)
    assert.equal(/^disable-model-invocation:\s*true\s*$/m.test(text), false, 'xlsx 主技能应可被模型匹配')
  }
  const mainPath = join(root, 'skills/xlsx/SKILL.md')
  const main = readFileSync(mainPath, 'utf8')
  assert.ok(main.split(/\r?\n/).length - 1 <= 120, '主技能超过 120 行')
  for (const token of ['xlsx.analyze', 'xlsx.read', 'xlsx.inspect', 'xlsx.query', 'xlsx.diagnose', 'xlsx.guide', 'xlsx.create', 'xlsx.apply', 'needsDiagnose', 'unrelatedWarnings'])
    assert.ok(main.includes(token), `主技能缺少命令/规则 ${token}`)
  const refs = Object.fromEntries(
    ['read-write', 'analysis', 'analysis-advanced', 'large-data', 'recovery'].map((name) => [
      name,
      readFileSync(join(root, 'skills/xlsx/references', `${name}.md`), 'utf8'),
    ]),
  )
  for (const name of Object.keys(refs))
    assert.ok(main.includes(`references/${name}.md`), `主技能未路由 references/${name}.md`)
  for (const token of ['xlsx.read', 'xlsx.locate', 'layout', 'format', 'find', 'range', 'xlsx.guide', 'xlsx.create', 'xlsx.apply', 'dryRun', 'structureEpoch'])
    assert.ok(refs['read-write'].includes(token), `read-write.md 缺少 ${token}`)
  for (const token of ['xlsx.analyze', 'xlsx.inspect', 'xlsx.query', 'xlsx.diagnose', 'schema', 'profile', 'aggregate', 'unitUnknown', 'overrides', 'nextCursor', 'needsDiagnose', 'unrelatedWarnings', 'affectedWarnings', 'coverage', 'lineage', 'live-edits-not-included', '20,000'])
    assert.ok(refs['analysis'].includes(token), `analysis.md 缺少 ${token}`)
  for (const token of ['joins', 'pivot', 'having', 'caseWhen', 'bucket', 'matrix', 'melted', 'key-value', 'repeated-cards', 'analysis.invalid-pivot', 'sources[].ref', '跨文件', 'xlsx.query', 'GROUPING SETS', 'queries'])
    assert.ok(refs['analysis-advanced'].includes(token), `analysis-advanced.md 缺少 ${token}`)
  for (const token of ['25,000,000', '1,048,576', 'maxRows', 'where', 'cursor', '20,000', 'exact', 'analysisCacheMaxBytes', 'command.too-large', 'xlsx.query', 'GROUPING SETS', 'fallback 不是峰值内存保护'])
    assert.ok(refs['large-data'].includes(token), `large-data.md 缺少 ${token}`)
  for (const token of ['command.stale', 'command.timeout', 'command.too-large', 'live-edits-not-included', 'engine.duckdb-crashed', 'analysis.invalid-sql', 'analysis.query-failed', 'analysis.query-requires-flat-source', 'analysis.batch-too-many-queries', 'analysis.batch-budget-exceeded'])
    assert.ok(refs['recovery'].includes(token), `recovery.md 缺少 ${token}`)
})

check('第三方许可与声明', () => {
  for (const file of [
    'NOTICE',
    'LICENSE',
    'third-party/duckdb-wasm-LICENSE.txt',
    'third-party/apache-arrow-LICENSE.txt',
    'third-party/apache-arrow-NOTICE.txt',
    'third-party/genoffice-NOTICE.txt',
    'third-party/rust-crates.txt',
  ]) {
    assert.ok(existsSync(join(root, file)), `缺少 ${file}`)
  }
  const notice = readFileSync(join(root, 'NOTICE'), 'utf8')
  for (const token of ['DuckDB-Wasm', 'Apache Arrow', 'xlsx-engine WASM'])
    assert.ok(notice.includes(token), `NOTICE 缺少声明：${token}`)
  assert.match(readFileSync(join(root, 'LICENSE'), 'utf8'), /Apache License\s+Version 2\.0/)
  assert.match(
    readFileSync(join(root, 'third-party/duckdb-wasm-LICENSE.txt'), 'utf8'),
    /Permission is hereby granted, free of charge/,
  )
  assert.match(
    readFileSync(join(root, 'third-party/apache-arrow-LICENSE.txt'), 'utf8'),
    /Apache License\s+Version 2\.0/,
  )
  assert.match(
    readFileSync(join(root, 'third-party/apache-arrow-NOTICE.txt'), 'utf8'),
    /Apache Arrow/,
  )
})

check('duckdb 资产', () => {
  const dir = join(root, 'dist/duckdb')
  const manifestPath = join(dir, 'manifest.json')
  assert.ok(
    existsSync(manifestPath),
    '缺少 dist/duckdb/manifest.json：先 node scripts/build.mjs（或 build:engine）',
  )
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const expectedVersion = pkg.dependencies?.['@duckdb/duckdb-wasm']
  assert.ok(manifest.version, 'duckdb manifest 缺 version')
  if (expectedVersion) assert.equal(manifest.version, expectedVersion.replace(/^[^0-9]*/, ''))
  for (const name of ['duckdb-node.cjs', 'duckdb-node-mvp.worker.cjs', 'duckdb-mvp.wasm']) {
    assert.ok(manifest.files?.[name], `duckdb manifest 缺 ${name}`)
    const filePath = join(dir, name)
    assert.ok(existsSync(filePath), `缺少 dist/duckdb/${name}`)
    const bytes = readFileSync(filePath)
    assert.equal(manifest.files[name].size, bytes.byteLength, `${name} 体积与 manifest 不一致`)
    assert.equal(
      manifest.files[name].sha256,
      createHash('sha256').update(bytes).digest('hex'),
      `${name} sha256 与 manifest 不一致`,
    )
    if (name.endsWith('.cjs')) {
      assert.equal(
        /require\(["']apache-arrow["']\)/.test(bytes.toString('utf8')),
        false,
        `${name} 仍把 apache-arrow 当运行时外部依赖（安装包无 node_modules 会 MODULE_NOT_FOUND）`,
      )
    }
  }
})

check('i18n 键集一致', () => {
  // 21 种语言的 key 集必须与 zh 完全一致（zh 定义键集，其余语言补齐译文）。
  // `defineStrings` 只在类型层约束，而 `src/editor` 不在 tsc 主路径里 —— 这条
  // check 是加键时唯一的兜底。
  const dir = join(root, 'src/editor/i18n')
  // shard 只 fork「我们改过的那几个键」；整份与上游一致的 shard 已经回落 vendor，
  // 所以缺目录时读物化视图（build/sheets/src/renderer/i18n）。
  const materialized = join(root, 'build/sheets/src/renderer/i18n')
  const keysOf = (file) =>
    new Set([...readFileSync(file, 'utf8').matchAll(/^ {2}([A-Za-z][A-Za-z0-9_]*):/gm)].map((m) => m[1]))
  for (const shard of ['app', 'dialogs']) {
    const shardDir = existsSync(join(dir, shard)) ? join(dir, shard) : join(materialized, shard)
    const zhPath = join(shardDir, 'zh.ts')
    assert.ok(existsSync(zhPath), `缺少 ${shard}/zh.ts（fork 与物化视图都没有）`)
    const zh = keysOf(zhPath)
    assert.ok(zh.size > 0, `${shard}/zh.ts 没有解析到键`)
    const missing = []
    for (const name of readdirSync(shardDir)) {
      if (!name.endsWith('.ts') || name === 'zh.ts') continue
      const keys = keysOf(join(shardDir, name))
      const absent = [...zh].filter((key) => !keys.has(key))
      const extra = [...keys].filter((key) => !zh.has(key))
      if (absent.length || extra.length) {
        missing.push(
          `${shard}/${name}: 缺 ${absent.length}${absent.length ? `（${absent.slice(0, 4).join(', ')}…）` : ''}` +
            `${extra.length ? ` 多 ${extra.length}（${extra.slice(0, 4).join(', ')}…）` : ''}`,
        )
      }
    }
    assert.equal(missing.length, 0, `i18n 键集不一致：\n  ${missing.join('\n  ')}`)
  }
})

check('脱敏往返', async () => {
  const page = plugin.commands['xlsx.page']
  const { copyFile, readFile } = await import('node:fs/promises')
  const { fileURLToPath } = await import('node:url')
  const bookPath = join(scopeDir, 'redact.xlsx')
  await copyFile(join(root, 'assets/seed.xlsx'), bookPath)
  const ref = pathToFileURL(bookPath).href
  const call = (op, input = {}, token) =>
    page.run(
      { ref, pageId: 'redact', ...(token ? { token } : {}), op, input: JSON.stringify(input) },
      { fs: { read: async () => new Uint8Array(), write: async (t, b) => { const { writeFile } = await import('node:fs/promises'); await writeFile(fileURLToPath(t), b) } } },
    )

  // 打开时没有部件：absent（不是"空集合"，但它等价于"确实没有标记"）
  assert.equal((await call('redactions')).status, 'absent')

  const attached = await call('attach', { pageId: 'redact' })
  const mark = {
    sheetName: 'Sheet1',
    marks: [
      { startRow: 1, endRow: 2, startColumn: 1, endColumn: 2, label: 'salary' },
    ],
  }
  const request = { mode: 'save', edits: [], structuralOps: [], redactionStates: [mark] }
  const receipt = await call('save', { request, baseHash: (await call('status')).hash }, attached.token)
  assert.match(receipt.hash, /^[0-9a-f]{64}$/, '保存应回新哈希')

  // 读回：部件写进去了，内容与请求一致
  const read = await call('redactions')
  assert.equal(read.status, 'ok')
  assert.equal(read.source, 'part')
  assert.deepEqual(read.states, [mark])

  // `null` = "不知道" → 保存不得动部件（fail closed 的那一半）
  await call('save', { request: { mode: 'save', edits: [], redactionStates: null }, baseHash: (await call('status')).hash }, attached.token)
  const after = await call('redactions')
  assert.equal(after.status, 'ok')
  assert.deepEqual(after.states, [mark], 'null 保存不能抹掉文件里的标记')

  // 部件损坏 → unreadable（绝不降级成"没有标记"）
  const { readFile: rf, writeFile } = await import('node:fs/promises')
  const { unzipSync, zipSync } = await import('fflate')
  const entries = unzipSync(new Uint8Array(await rf(bookPath)))
  entries['xl/gxRedactions.json'] = new TextEncoder().encode('{ not json')
  await writeFile(bookPath, zipSync(entries))
  const broken = await call('redactions')
  assert.equal(broken.status, 'unreadable')
  assert.ok(broken.error && broken.error.length > 0, 'unreadable 必须带原因')
})

check('无旧 URA 面', () => {
  const files = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (/\.(ts|tsx|js|mjs)$/.test(name)) files.push(path)
    }
  }
  walk(join(root, 'src'))
  const forbidden = [
    ['window.extension', /window\.extension/],
    ['ura.page', /ura\.page/],
    ['agent-request', /agent-request/],
    ['registerCodec', /registerCodec/],
  ]
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    for (const [name, pattern] of forbidden) {
      assert.ok(!pattern.test(text), `${file.replace(root, '.')} 仍含 ${name}`)
    }
  }
})

let failed = 0
for (const { name, run } of checks) {
  try {
    await run()
    console.log(`✓ ${name}`)
  } catch (error) {
    failed += 1
    console.error(`✗ ${name}\n  ${error instanceof Error ? error.message : String(error)}`)
  }
}
await rm(scopeDir, { recursive: true, force: true }).catch(() => undefined)
if (failed > 0) {
  console.error(`\n${failed} 项未通过`)
  process.exitCode = 1
} else {
  console.log('\n全部通过')
}
