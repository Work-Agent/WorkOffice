// Zotero 字处理集成（TCP 23116 协议）：引擎通过事件通道把 Document_* 请求
// 发给页面、收页面回执并写回 Zotero 连接。
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'

const { workstudio } = await import('../dist/engine.js')
let emit = () => {}
const scope = { pluginId: 'docx', events: { emit: (event, data) => emit(event, data) }, log: console }
await workstudio.lifecycle.activate(scope)
const ctx = { fs: {}, changed: () => {}, log: console }
const run = (input) => workstudio.commands['docx.zotero'].run(input, ctx)

const realPort = process.env.GENOFFICE_ZOTERO_PORT
afterEach(() => {
  emit = () => {}
  if (realPort === undefined) delete process.env.GENOFFICE_ZOTERO_PORT
  else process.env.GENOFFICE_ZOTERO_PORT = realPort
})

function encodeFrame(tx, payload) {
  const body = Buffer.from(payload, 'utf8')
  const head = Buffer.alloc(8)
  head.writeUInt32BE(tx >>> 0, 0)
  head.writeUInt32BE(body.length, 4)
  return Buffer.concat([head, body])
}

function decoder(onFrame) {
  let buffered = Buffer.alloc(0)
  return (chunk) => {
    buffered = Buffer.concat([buffered, chunk])
    while (buffered.length >= 8) {
      const tx = buffered.readUInt32BE(0)
      const len = buffered.readUInt32BE(4)
      if (buffered.length < 8 + len) return
      const payload = buffered.subarray(8, 8 + len).toString('utf8')
      buffered = buffered.subarray(8 + len)
      onFrame(tx, payload)
    }
  }
}

test('zoteroCommand：发命令 → 收 Document_* 请求 → 页面回执 → Document_complete', async () => {
  let serverSocket
  const seen = { command: null, replies: [] }
  const server = createServer((socket) => {
    serverSocket = socket
    const decode = decoder((tx, payload) => {
      if (tx === 0) {
        const hello = JSON.parse(payload)
        seen.command = hello
        socket.write(encodeFrame(7, JSON.stringify(['Document_getFields', [1, 'Field']])))
        return
      }
      seen.replies.push({ tx, value: JSON.parse(payload) })
      if (tx === 7) {
        socket.write(encodeFrame(8, JSON.stringify(['Document_complete', []])))
        socket.end()
      }
    })
    socket.on('data', decode)
    socket.write('')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  process.env.GENOFFICE_ZOTERO_PORT = String(port)

  const pageRequests = []
  emit = (event, data) => {
    if (event !== 'zotero') return
    pageRequests.push(data)
    void run({
      action: 'zoteroResponse',
      pageId: 'page-z',
      requestId: data.requestId,
      response: JSON.stringify({
        requestId: data.requestId,
        ok: true,
        result: [[1], ['ITEM CSL_CITATION {}']],
      }),
    })
  }

  try {
    const result = await run({ action: 'zoteroCommand', command: 'refresh', pageId: 'page-z' })
    assert.deepEqual(result, { ok: true })
    assert.equal(seen.command.command, 'refresh')
    assert.equal(seen.command.templateVersion, 1)
    assert.equal(pageRequests[0].pageId, 'page-z')
    assert.equal(pageRequests[0].command, 'Document_getFields')
    assert.deepEqual(pageRequests[0].args, [1, 'Field'])
    assert.equal(pageRequests[1].command, 'Document_complete')
    const reply7 = seen.replies.find((reply) => reply.tx === 7)
    assert.ok(reply7)
    assert.deepEqual(reply7.value, [[1], ['ITEM CSL_CITATION {}']])
  } finally {
    serverSocket?.destroy()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('zoteroCommand：不支持的命令 / 连接被拒 / 未知页面回执', async () => {
  const unsupported = await run({ action: 'zoteroCommand', command: 'bogus', pageId: 'p' })
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.errorCode, 'unsupported-command')

  const probe = createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const deadPort = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  process.env.GENOFFICE_ZOTERO_PORT = String(deadPort)
  const refused = await run({ action: 'zoteroCommand', command: 'refresh', pageId: 'p' })
  assert.equal(refused.ok, false)
  assert.equal(refused.errorCode, 'connection-refused')

  assert.equal(
    await run({
      action: 'zoteroResponse',
      pageId: 'p',
      requestId: 'missing',
      response: JSON.stringify({ requestId: 'missing', ok: true }),
    }),
    false,
  )
  assert.deepEqual(await run({ action: 'zoteroDetach', pageId: 'p' }), { ok: true })
})
