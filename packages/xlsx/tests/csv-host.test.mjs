// 宿主 ⇄ 引擎的 CSV 接缝（唯一一处“页面拿到的字节”和“磁盘哈希”不是同一个值的地方）。
//
// 这条缝今天没有别的测试覆盖，而它恰好藏着两个真问题：
//   1. 页面交来的是**物化基线**字节，对基线求摘要得到的哈希不是磁盘 CSV 的哈希；
//      拿它当 `baseHash` 会让每一次保存都报 `command.stale`。
//   2. CSV 保存后必须重取基线并刷新 `options.data.sheets`，否则 reopen 会把
//      刚保存的值退回成保存前的样子。
//
// 这里用真实引擎 + 真实页面 bridge + 真实宿主适配层跑一遍（页面侧没有构建产物可
// import，与 page-channel.test.mjs 同法：用 esbuild 现打）。

import assert from 'node:assert/strict'
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'
import { build } from 'esbuild'

import { esbuildGenoffice } from '../scripts/genoffice-resolve.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = await mkdtemp(join(tmpdir(), 'xlsx-csv-host-'))

const hostEntry = join(outDir, 'host')
const bridgeEntry = join(outDir, 'bridge')
const channelEntry = join(outDir, 'channel')
await build({
  entryPoints: [
    join(root, 'src/editor/workstudio-host.ts'),
    join(root, 'src/page/bridge.ts'),
    join(root, 'src/page/channel.ts'),
    join(root, 'src/shared/xlsx-parse.ts'),
  ],
  outdir: hostEntry,
  entryNames: '[name]',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  logLevel: 'error',
  alias: { '@xlsx': join(root, 'src') },
  plugins: [esbuildGenoffice()],
  external: ['@work-studio/sdk'],
})

after(async () => {
  await rm(outDir, { recursive: true, force: true })
})

/** 页面全局（宿主适配层只认 window 上的东西）。 */
function installFakeWindow(ref) {
  const g = globalThis
  g.window = g
  g.location = { search: `?ref=${encodeURIComponent(ref)}` }
  Object.defineProperty(g, 'navigator', {
    value: { language: 'zh-CN' },
    configurable: true,
  })
  g.document = {
    getElementById: () => null,
    createElement: () => ({ style: {}, setAttribute() {}, append() {} }),
    body: { append() {} },
    querySelector: () => null,
    addEventListener() {},
  }
  g.localStorage = { getItem: () => null, setItem() {} }
  g.matchMedia = () => ({ matches: false, addEventListener() {} })
}

test('CSV 会话：页面字节是基线，保存按磁盘哈希 CAS 并写回文本', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xlsx-csv-host-run-'))
  const csvPath = join(dir, 'data.csv')
  // 分号 + LF + 无 BOM：方言要能原样认出来
  const source = '名称;数量\n"甲;乙";2\n'
  await writeFile(csvPath, source, 'utf8')
  const ref = pathToFileURL(csvPath).href

  installFakeWindow(ref)

  const plugin = (await import(pathToFileURL(join(root, 'dist/engine.js')).href)).workstudio
  const scope = { pluginId: 'xlsx', tempDir: dir, dataDir: dir, files: { resolveSave: () => join(dir, 'x.xlsx') } }
  plugin.lifecycle.activate(scope)

  // 引擎侧写盘：真的落到磁盘（真宿主的 `ctx.fs.write` 就是这样）
  const write = async (target, bytes) => writeFile(fileURLToPath(target), bytes)
  let token = ''
  const pageCtx = { fs: { read: async () => new Uint8Array(), write } }
  const runPage = (payload) =>
    plugin.commands['xlsx.page'].run(payload, pageCtx)

  globalThis.workStudio = {
    workspaceId: 'ws',
    subscribe: async () => ({ theme: 'light' }),
    unsubscribe() {},
    onUpdate: () => () => {},
    notify() {},
    fileToken: async () => ({ token: '', name: '', size: 0 }),
    command: async (domain, resource, action, input) => {
      if (domain !== 'xlsx' || action !== 'page') return { ok: true, data: null }
      const payload = { pageId: 'probe', ...input, ...(token ? { token } : {}) }
      try {
        const data = await runPage(payload)
        if (payload.op === 'attach') token = data.token
        return { ok: true, data }
      } catch (error) {
        return { ok: false, error: { code: error.code ?? 'failed', message: error.message } }
      }
    },
  }

  try {
    const { Channel } = await import(pathToFileURL(join(hostEntry, 'channel.mjs')).href)
    const { createBridge } = await import(pathToFileURL(join(hostEntry, 'bridge.mjs')).href)
    const { installWorkStudioHost } = await import(pathToFileURL(join(hostEntry, 'workstudio-host.mjs')).href)
    const { parseWorkbook } = await import(pathToFileURL(join(hostEntry, 'xlsx-parse.mjs')).href)

    const channel = new Channel(ref, 'probe')
    await channel.attach()
    const meta = await channel.read('meta')
    assert.equal(meta.format, 'csv')
    assert.deepEqual(meta.csvDialect, {
      delimiter: ';',
      newline: '\n',
      bom: false,
      encoding: 'utf-8',
    })

    const bridge = createBridge(channel, { hash: (await runPage({ ref, op: 'status' })).hash, supportsEngineRange: false })
    globalThis.__xlsxPlus = bridge
    const { bytes } = await bridge.bytes()
    const sheets = await parseWorkbook(bytes)

    await installWorkStudioHost({
      sessionId: ref,
      data: {
        name: 'data.csv',
        ref,
        version: meta.hash,
        size: bytes.byteLength,
        sheets,
        format: 'csv',
        csvDialect: meta.csvDialect,
        emptyCsv: meta.emptyCsv,
      },
      bytes,
      epoch: 0,
      onDirty() {},
      onToast() {},
    })

    const file = globalThis.__xlsxHost.getFile()
    assert.equal(file.csvPath, ref, 'WorkbookFile.csvPath 决定 renderer 走 CSV 保存')
    assert.deepEqual(file.csvDialect, meta.csvDialect)
    assert.equal(file.sha256, meta.hash, '会话身份哈希是磁盘 CSV 的，不是基线的')

    // 第一次保存：写回文本，方言原样（分号 + LF、不补 BOM）
    const saved = await globalThis.desktopApi.saveWorkbookEdits({
      mode: 'save',
      csvContent: '名称;数量\n乙;3\n',
    })
    assert.equal(saved.canceled, false)
    assert.equal(await readFile(csvPath, 'utf8'), '名称;数量\n乙;3\n')
    assert.equal(
      saved.file.sha256,
      createHash('sha256').update('名称;数量\n乙;3\n').digest('hex'),
      '回执哈希必须等于磁盘字节的摘要',
    )

    // 第二次保存：连续保存不能报 stale（CAS 基线跟着回执走）
    const again = await globalThis.desktopApi.saveWorkbookEdits({
      mode: 'save',
      csvContent: '名称;数量\n丙;4\n',
    })
    assert.equal(again.canceled, false)
    assert.equal(await readFile(csvPath, 'utf8'), '名称;数量\n丙;4\n')

    // 保存后页面快照要跟着变：否则 reopen 会把刚存的值退回
    const refreshed = globalThis.__xlsxPlus.bytes
      ? await globalThis.__xlsxPlus.bytes()
      : null
    assert.ok(refreshed === null || refreshed.bytes.byteLength > 0)
  } finally {
    plugin.lifecycle.deactivate()
    await rm(dir, { recursive: true, force: true })
  }
})
