import assert from 'node:assert/strict'
import test from 'node:test'
import { workstudio } from '../dist/engine.js'

const run = workstudio.commands['search.query'].run
const root = 'file:///workoffice-search-test'
const file = (name, modifiedAt = 1) => ({
  name, ref: root + '/' + name, type: 'file', modifiedAt, size: 1,
})
const projection = (locator, text) => ({ locator, segments: [{ locator, text }] })

test('indexes past the first directory page, ranks exact results and refreshes changed files only', async () => {
  let entries = [
    ...Array.from({ length: 501 }, (_, i) => file(String(i).padStart(3, '0') + '.txt')),
    file('A.docx'), file('B.xlsx'), file('C.pdf'),
  ]
  const docs = new Map([
    ['A.docx', projection('docx:block:9', '主设备型号 ＱＬ－８２０')],
    ['B.xlsx', projection('xlsx:cell:Quote!B2', '备用编号 QL820')],
    ['C.pdf', {
      locator: 'pdf:doc', textlessPages: 2,
      segments: [{ locator: 'pdf:page:2', text: 'QL-820', positions: [{ start: 0, end: 6, x: 12, y: 20, w: 30, h: 9 }] }],
    }],
  ])
  const read = new Map()
  const ctx = {
    log: { warn: assert.fail },
    access: {
      async ls(_ref, { scope, limit }) {
        const after = scope.slice('content-index:'.length)
        return entries.filter(({ name }) => name > after).slice(0, limit)
      },
      async read(ref) {
        const name = ref.split('/').at(-1)
        read.set(name, (read.get(name) ?? 0) + 1)
        return [docs.get(name) ?? projection(ref + '#L1', 'Other entry')]
      },
    },
  }
  const search = (query, revision) => run({ ref: root, query, revision }, ctx)
  const first = await search('QL-820', '0')
  assert.deepEqual(first.hits.map((hit) => hit.locator), ['docx:block:9', 'pdf:page:2@12,20,42,29'])
  assert.deepEqual(first.hits.map((hit) => hit.position), ['正文块 9', 'PDF 第 2 页'])
  assert.equal(first.coverage.indexed, 504)
  assert.equal(first.coverage.textlessPages, 2)
  const alternate = await search('QL820', '0')
  assert.deepEqual(alternate.hits.map(({ name }) => name), ['B.xlsx'])
  assert.equal(alternate.hits[0].position, '工作表「Quote」B2')
  assert.equal(read.get('A.docx'), 1)

  entries = entries.filter(({ name }) => name !== 'C.pdf')
    .map((entry) => entry.name === 'A.docx' ? file(entry.name, 2) : entry)
  docs.set('A.docx', projection('docx:block:3', '设备编号 ZX-780'))
  assert.equal((await search('QL-820', '1')).hits.length, 0)
  assert.equal((await search('ZX-780', '1')).hits[0].locator, 'docx:block:3')
  assert.equal(read.get('A.docx'), 2)
  assert.equal(read.get('B.xlsx'), 1)
})
