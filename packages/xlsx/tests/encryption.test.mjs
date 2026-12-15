// ─── 加密工作簿（CFB / MS-OFFCRYPTO）：解密打开（只读） ────────────────
//
// 加密 xlsx 不是 zip。这里锁住：
//   1. status 报 passwordRequired（而不是“不是有效 xlsx”）；
//   2. open 在未解密时抛 password-required；
//   3. unlock 错密码报错、对密码后 open/meta/chunk 都用解密后的字节；
//   4. 保存被明确拒绝（不能把明文写回加密文件）。

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import officeCrypto from 'officecrypto-tool'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { workstudio } = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const page = workstudio.commands['xlsx.page']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-encrypted-'))
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
})

after(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

const call = (ref, op, input = {}) =>
  page.run({ ref, pageId: 'page-enc', op, input: JSON.stringify(input) }, {})

const PASSWORD = 'open-sesame'

async function encryptedWorkbook(path) {
  const plain = await readFile(join(root, 'assets/seed.xlsx'))
  const packed = officeCrypto.encrypt(plain, { password: PASSWORD })
  await writeFile(path, packed)
  return { ref: pathToFileURL(path).href, plain }
}

test('加密工作簿：status 要密码，open 被拒，解锁后可读、保存被拒', async () => {
  const { ref, plain } = await encryptedWorkbook(join(tempDir, 'secret.xlsx'))

  const status = await call(ref, 'status')
  assert.equal(status.passwordRequired, true)
  await assert.rejects(() => call(ref, 'open'), /密码|password/)

  await assert.rejects(() => call(ref, 'unlock', { password: 'wrong' }), /密码/)

  const unlocked = await call(ref, 'unlock', { password: PASSWORD })
  assert.equal(unlocked.size, plain.byteLength)

  const opened = await call(ref, 'open')
  assert.equal(opened.size, plain.byteLength)
  const meta = await call(ref, 'meta')
  assert.ok(meta.sheets.length >= 1)

  // chunk 切的是解密后的 zip，拼回来与明文一致
  const parts = []
  let offset = 0
  for (;;) {
    const slice = await call(ref, 'chunk', { hash: opened.hash, offset, length: 512 * 1024 })
    parts.push(Buffer.from(slice.bytes))
    offset = slice.next
    if (slice.eof) break
  }
  assert.deepEqual(Buffer.concat(parts), Buffer.from(plain))

  // 保存必须被拒，且原文件仍是加密包（没被写成明文）
  const attached = await call(ref, 'attach', { pageId: 'page-enc' })
  await assert.rejects(
    () =>
      page.run(
        {
          ref,
          pageId: 'page-enc',
          op: 'save',
          token: attached.token,
          input: { baseHash: opened.hash, bytes: plain },
        },
        { fs: { read: async () => plain, write: async () => undefined }, changed: () => undefined },
      ),
    /只读|加密/,
  )
  const onDisk = await readFile(new URL(ref))
  assert.deepEqual([...onDisk.subarray(0, 4)], [0xd0, 0xcf, 0x11, 0xe0])
})

test('加密工作簿：commands.json / 宿主校验的 op 枚举必须接受 unlock（否则「参数非法：op」）', async () => {
  // 宿主在进引擎前按 commands.json 的 args.op.enum 校验：枚举漏了 unlock 时，
  // 页面点「打开」会在宿主层就被拒（参数非法：op），根本到不了引擎的解锁逻辑。
  const declared = JSON.parse(
    await readFile(join(root, 'commands.json'), 'utf8'),
  ).commands.find((item) => item.name === 'xlsx.page')
  const ops = declared.args.op.enum
  for (const op of [
    'unlock',
    'redactions',
    'pivotDefinition',
    'slicers',
    'externalLinks',
    'externalLinkUsage',
    'queries',
  ]) {
    assert.ok(ops.includes(op), `xlsx.page 的 op 枚举缺少 ${op}`)
  }
  // 运行时声明的枚举与静态清单一致
  assert.deepEqual(ops, workstudio.commands['xlsx.page'].args.op.enum)
})
