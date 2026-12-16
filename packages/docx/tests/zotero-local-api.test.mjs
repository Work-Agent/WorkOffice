// Zotero 本地 API（引擎命令 docx.zotero）：可用性探测 / 搜索 / 文库 / 分页 / 引文数据
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'

const { workstudio } = await import('../dist/engine.js')
const scope = { pluginId: 'docx', events: { emit: () => {} }, log: console }
await workstudio.lifecycle.activate(scope)
const ctx = { fs: {}, changed: () => {}, log: console }
const run = (input) => workstudio.commands['docx.zotero'].run(input, ctx)

const realFetch = globalThis.fetch
const realEnv = process.env.GENOFFICE_ZOTERO
afterEach(() => {
  globalThis.fetch = realFetch
  if (realEnv === undefined) delete process.env.GENOFFICE_ZOTERO
  else process.env.GENOFFICE_ZOTERO = realEnv
})

test('available：环境变量固定答案', async () => {
  process.env.GENOFFICE_ZOTERO = '1'
  assert.equal(await run({ action: 'available' }), true)
  process.env.GENOFFICE_ZOTERO = '0'
  assert.equal(await run({ action: 'available' }), false)
})

test('search：只保留可引用条目，解析作者摘要 / 年份 / 标题', async () => {
  const urls = []
  globalThis.fetch = async (url) => {
    urls.push(String(url))
    return new Response(
      JSON.stringify([
        {
          key: 'ABCD2345',
          library: { id: 42 },
          meta: { creatorSummary: 'Smith and Lee', parsedDate: '2020-05-01' },
          data: { itemType: 'article-journal', title: 'A Title' },
        },
        { key: 'EFGH6789', data: { itemType: 'attachment', parentItem: 'ABCD2345' } },
        { key: 'WXYZ6789', data: { itemType: 'note' } },
      ]),
      { status: 200, headers: { 'Total-Results': '3' } },
    )
  }
  const result = await run({ action: 'search', query: '  A Title ' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.value, [
    {
      key: 'ABCD2345',
      libraryId: 42,
      title: 'A Title',
      creators: 'Smith and Lee',
      year: '2020',
      itemType: 'article-journal',
    },
  ])
  assert.match(urls[0], /\/items\/top\?q=A%20Title&qmode=titleCreatorYear/)
  assert.equal((await run({ action: 'search', query: '   ' })).value.length, 0)
})

test('collections 与 collectionItems：父集合 / 分页 total / 非法 key', async () => {
  globalThis.fetch = async (url) => {
    const target = new URL(String(url))
    if (target.pathname.endsWith('/collections')) {
      return new Response(
        JSON.stringify([
          { key: 'CLMN2345', data: { name: 'Child', parentCollection: 'RPPT2345' } },
          { key: 'RPPT2345', data: { name: 'Root', parentCollection: false } },
        ]),
        { status: 200, headers: { 'Total-Results': '2' } },
      )
    }
    return new Response(
      JSON.stringify([
        {
          key: 'ABCD2345',
          library: { id: 7 },
          meta: { creatorSummary: 'Smith', parsedDate: '2021' },
          data: { itemType: 'book', title: 'Book One' },
        },
      ]),
      { status: 200, headers: { 'Total-Results': '150' } },
    )
  }
  const cols = await run({ action: 'collections' })
  assert.equal(cols.ok, true)
  assert.deepEqual(cols.value, [
    { key: 'CLMN2345', name: 'Child', parent: 'RPPT2345' },
    { key: 'RPPT2345', name: 'Root', parent: null },
  ])
  const page = await run({
    action: 'collectionItems',
    collectionKey: 'RPPT2345',
    query: 'book',
    start: 100,
  })
  assert.equal(page.ok, true)
  assert.equal(page.value.total, 150)
  assert.equal(page.value.items[0].title, 'Book One')
  const bad = await run({ action: 'collectionItems', collectionKey: 'bad key' })
  assert.equal(bad.ok, false)
  assert.equal(bad.errorCode, 'bad-request')
})

test('citeData：CSL-JSON（对象或字符串）与格式化引文；缺失条目报错', async () => {
  let requested = ''
  globalThis.fetch = async (url) => {
    requested = String(url)
    return new Response(
      JSON.stringify([
        {
          key: 'ABCD2345',
          library: { id: 9 },
          csljson: '{"id":"ABCD2345","type":"book","title":"Parsed"}',
          citation: '<i>Parsed</i> (2020)',
        },
        {
          key: 'WXYZ6789',
          library: { id: 9 },
          csljson: { id: 'WXYZ6789', type: 'article-journal' },
          citation: '(Lee, 2021)',
        },
      ]),
      { status: 200 },
    )
  }
  const ok = await run({
    action: 'citeData',
    keys: JSON.stringify(['ABCD2345', 'WXYZ6789']),
    style: 'ieee',
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.value.length, 2)
  assert.equal(ok.value[0].itemData.title, 'Parsed')
  assert.equal(ok.value[1].citation, '(Lee, 2021)')
  assert.match(requested, /itemKey=ABCD2345,WXYZ6789/)
  assert.match(requested, /style=ieee/)
  const missing = await run({
    action: 'citeData',
    keys: JSON.stringify(['ABCD2345', 'ZZZZ2345']),
    style: 'apa',
  })
  assert.equal(missing.ok, false)
  assert.equal(missing.errorCode, 'bad-response')
  const none = await run({ action: 'citeData', keys: '[]', style: 'apa' })
  assert.equal(none.errorCode, 'bad-request')
})

test('错误分类：403/404 为 off，网络错误为 unreachable，未知动作为 invalid', async () => {
  globalThis.fetch = async () => new Response('', { status: 403 })
  const off = await run({ action: 'search', query: 'x' })
  assert.equal(off.ok, false)
  assert.equal(off.errorCode, 'off')
  globalThis.fetch = async () => {
    throw new TypeError('fetch failed')
  }
  const unreachable = await run({ action: 'search', query: 'x' })
  assert.equal(unreachable.ok, false)
  assert.equal(unreachable.errorCode, 'unreachable')
  await assert.rejects(() => run({ action: 'nope' }), /command\.invalid/)
})
