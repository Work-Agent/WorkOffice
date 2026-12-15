// 非 DOCX 导入：ODF .odt/.ott 与韩文 HWP .hwp/.hwpx → .docx 副本。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import JSZip from 'jszip'

const { workstudio } = await import('../dist/engine.js')
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = join(root, '.test-legacy-import')

const scope = { pluginId: 'docx', events: { emit: () => {} }, log: console }
const ctx = {
  fs: {
    read: async (target) => new Uint8Array(await readFile(fileURLToPath(target))),
    write: async (target, bytes) => {
      await mkdir(dirname(fileURLToPath(target)), { recursive: true })
      await writeFile(fileURLToPath(target), bytes)
    },
  },
  changed: () => {},
  log: console,
}

const ODF_NS =
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"'

async function odtBytes(text) {
  const zip = new JSZip()
  zip.file(
    'content.xml',
    `<office:document-content ${ODF_NS}><office:body><office:text><text:p>${text}</text:p></office:text></office:body></office:document-content>`,
  )
  return zip.generateAsync({ type: 'uint8array' })
}

const HWP_NS =
  'xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph" ' +
  'xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section" ' +
  'xmlns:hh="http://www.hancom.co.kr/hwpml/2011/head" ' +
  'xmlns:hc="http://www.hancom.co.kr/hwpml/2011/core"'

async function hwpxBytes(text) {
  const header =
    `<?xml version="1.0" encoding="UTF-8"?><hh:head ${HWP_NS}><hh:refList>` +
    '<hh:fontfaces itemCnt="1"><hh:fontface lang="HANGUL" fontCnt="1">' +
    '<hh:font id="0" face="Arial" type="TTF"/></hh:fontface></hh:fontfaces>' +
    '<hh:charProperties itemCnt="1"><hh:charPr id="0" height="1000" textColor="#000000">' +
    '<hh:fontRef hangul="0" latin="0"/></hh:charPr></hh:charProperties>' +
    '<hh:paraProperties itemCnt="1"><hh:paraPr id="0"><hh:align horizontal="LEFT"/></hh:paraPr></hh:paraProperties>' +
    '</hh:refList></hh:head>'
  const section =
    `<?xml version="1.0" encoding="UTF-8"?><hs:sec ${HWP_NS}>` +
    `<hp:p paraPrIDRef="0"><hp:run charPrIDRef="0"><hp:t>${text}</hp:t></hp:run></hp:p></hs:sec>`
  const zip = new JSZip()
  zip.file('mimetype', 'application/hwp+zip', { compression: 'STORE' })
  zip.file('Contents/header.xml', header)
  zip.file('Contents/section0.xml', section)
  zip.file(
    'Contents/content.hpf',
    '<?xml version="1.0"?><opf:package xmlns:opf="http://www.idpf.org/2007/opf/"><opf:manifest>' +
      '<opf:item id="header" href="Contents/header.xml" media-type="application/xml"/>' +
      '<opf:item id="section0" href="Contents/section0.xml" media-type="application/xml"/>' +
      '</opf:manifest><opf:spine><opf:itemref idref="header" linear="yes"/>' +
      '<opf:itemref idref="section0" linear="yes"/></opf:spine></opf:package>',
  )
  return zip.generateAsync({ type: 'uint8array' })
}

async function documentXml(docx) {
  return (await JSZip.loadAsync(docx)).file('word/document.xml').async('string')
}

test('ODT .odt：load 转换到 .docx 副本，原文件不动，save 落副本', async () => {
  await mkdir(dir, { recursive: true })
  const source = join(dir, 'sample.odt')
  const copy = join(dir, 'sample.docx')
  await writeFile(source, await odtBytes('ODT hello'))
  await rm(copy, { force: true })
  await workstudio.lifecycle.activate(scope)
  const ref = pathToFileURL(source).href

  const readFirst = await workstudio.commands['docx.read'].run({ ref, what: 'context' }, ctx)
  assert.match(readFirst, /ODT hello/)
  assert.equal(await stat(copy).catch(() => null), null, '只读不应写出副本')

  const loaded = await workstudio.commands['docx.load'].run({ ref }, ctx)
  assert.equal(loaded.format, 'odt')
  assert.equal(loaded.name, 'sample.docx')
  assert.equal(loaded.sourceName, 'sample.odt')
  assert.equal(loaded.importRef, pathToFileURL(copy).href)
  assert.match(await documentXml(loaded.bytes), /ODT hello/)
  assert.ok((await stat(copy)).size > 0)

  const original = await readFile(source)
  await workstudio.commands['docx.attach'].run({ ref, pageId: 'odt' }, ctx)
  const saved = await workstudio.commands['docx.save'].run(
    { ref, pageId: 'odt', bytes: loaded.bytes, baseHash: loaded.hash, type: 'page' },
    ctx,
  )
  assert.equal(saved.savedRef, loaded.importRef)
  assert.deepEqual(await readFile(source), original, '原始 .odt 必须保持不变')

  await workstudio.lifecycle.deactivate(scope)
  await rm(dir, { recursive: true, force: true })
})

test('HWP .hwpx：load 转换到 .docx 副本并可读取内容', async () => {
  await mkdir(dir, { recursive: true })
  const source = join(dir, 'sample.hwpx')
  const copy = join(dir, 'sample.docx')
  await writeFile(source, await hwpxBytes('HWPX hello'))
  await rm(copy, { force: true })
  await workstudio.lifecycle.activate(scope)
  const ref = pathToFileURL(source).href

  const loaded = await workstudio.commands['docx.load'].run({ ref }, ctx)
  assert.equal(loaded.format, 'hwp')
  assert.equal(loaded.name, 'sample.docx')
  assert.equal(loaded.sourceName, 'sample.hwpx')
  assert.match(await documentXml(loaded.bytes), /HWPX hello/)
  assert.ok((await stat(copy)).size > 0)

  const read = await workstudio.commands['docx.read'].run({ ref, what: 'context' }, ctx)
  assert.match(read, /HWPX hello/)

  await workstudio.lifecycle.deactivate(scope)
  await rm(dir, { recursive: true, force: true })
})

test('create：拒绝新建 .odt / .hwp', async () => {
  await mkdir(dir, { recursive: true })
  await workstudio.lifecycle.activate(scope)
  for (const name of ['new.odt', 'new.hwp']) {
    await assert.rejects(
      () =>
        workstudio.commands['docx.create'].run(
          { ref: pathToFileURL(join(dir, name)).href },
          ctx,
        ),
      /command\.invalid/,
    )
  }
  await workstudio.lifecycle.deactivate(scope)
  await rm(dir, { recursive: true, force: true })
})
