import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { strToU8, zipSync } from 'fflate'

const here = fileURLToPath(new URL('.', import.meta.url))
const vendor = fileURLToPath(new URL('../../../vendor/genoffice', import.meta.url))
const srcOf = (...parts) => join(here, '..', 'src', ...parts).replace(/\\/g, '/')

const outfile = join(tmpdir(), `pptx-outline-bundle-${process.pid}.mjs`)
await build({
  stdin: {
    contents: [
      "export { openPptx, savePptx, listSlideLayouts } from '@genoffice/pptx-engine'",
      "export { runTxn } from '@genoffice/pptx-ops'",
      `export { parseOutline, outlineKindFor, OUTLINE_EXTENSIONS } from '${srcOf('shared/outline-import')}'`,
      `export { docxOutlineText } from '${srcOf('shared/outline-docx')}'`,
      `export { insertOutlineSlides } from '${srcOf('shared/outline-slides')}'`,
    ].join('\n'),
    resolveDir: vendor,
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile,
  logLevel: 'error',
  plugins: [
    {
      name: 'raw-text',
      setup(build) {
        build.onResolve({ filter: /\?raw$/ }, (args) => ({
          path: resolve(dirname(args.importer), args.path.replace(/\?raw$/, '')),
          namespace: 'raw-text',
        }))
        build.onLoad({ filter: /.*/, namespace: 'raw-text' }, (args) => ({
          contents: readFileSync(args.path, 'utf8'),
          loader: 'text',
        }))
      },
    },
    {
      name: 'genoffice-source',
      setup(build) {
        build.onResolve({ filter: /^@genoffice\// }, (args) => {
          const rest = args.path.slice('@genoffice/'.length)
          const slash = rest.indexOf('/')
          const pkg = slash < 0 ? rest : rest.slice(0, slash)
          const sub = slash < 0 ? '' : rest.slice(slash + 1)
          const base = join(vendor, 'packages', pkg, 'src', sub)
          for (const candidate of [
            base,
            `${base}.ts`,
            `${base}.tsx`,
            join(base, 'index.ts'),
            join(base, 'index.tsx'),
          ]) {
            if (existsSync(candidate) && statSync(candidate).isFile()) return { path: candidate }
          }
          return null
        })
      },
    },
  ],
})
const mod = await import(pathToFileURL(outfile).href)

test('outline parser: tab text, markdown headings and RTF', () => {
  const tabs = mod.parseOutline('季度汇报\n\t收入增长\n\t\t华东\n\t成本下降\n下一步', 'tabs')
  assert.deepEqual(tabs, [
    { title: '季度汇报', bullets: [{ level: 0, text: '收入增长' }, { level: 1, text: '华东' }, { level: 0, text: '成本下降' }] },
    { title: '下一步', bullets: [] },
  ])
  const md = mod.parseOutline('# 第一章\n- 要点\n## 小节\n正文', 'markdown')
  // 只有 1 级标题开新页；更深的标题是正文层级
  assert.equal(md.length, 1)
  assert.equal(md[0].title, '第一章')
  assert.deepEqual(md[0].bullets, [
    { level: 0, text: '要点' },
    { level: 0, text: '小节' },
    { level: 1, text: '正文' },
  ])
  const rtf = mod.parseOutline('{\\rtf1\\ansi \\outlinelevel0 First\\par \\outlinelevel1 Bullet\\par}', 'rtf')
  assert.equal(rtf.length, 1)
  assert.equal(rtf[0].title, 'First')
  assert.deepEqual(rtf[0].bullets, [{ level: 0, text: 'Bullet' }])
  assert.ok(mod.OUTLINE_EXTENSIONS.includes('docx'))
})

test('docx outline: heading styles become levels, body stays text', () => {
  const doc = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一章</w:t></w:r></w:p>
<w:p><w:r><w:t>要点一 &amp; 要点二</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>小节</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第二章</w:t></w:r></w:p>
</w:body></w:document>`
  const styles = `<?xml version="1.0" encoding="UTF-8"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style>
</w:styles>`
  const bytes = zipSync({
    'word/document.xml': strToU8(doc),
    'word/styles.xml': strToU8(styles),
  })
  const text = mod.docxOutlineText(bytes)
  assert.match(text, /^# 第一章$/m)
  assert.match(text, /^## 小节$/m)
  assert.match(text, /要点一 & 要点二/)
  const outline = mod.parseOutline(text, 'markdown')
  assert.equal(outline.length, 2)
  assert.equal(outline[0].title, '第一章')
  assert.deepEqual(outline[0].bullets, [
    { level: 0, text: '要点一 & 要点二' },
    { level: 0, text: '小节' },
  ])
  assert.equal(outline[1].title, '第二章')
})

test('insertOutlineSlides adds one slide per outline entry and fills titles', async () => {
  const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
  const opened = await mod.openPptx(seed)
  const before = opened.deck.slides.length
  const outline = mod.parseOutline('季度汇报\n\t收入增长\n\t成本下降\n下一步\n\t扩招', 'tabs')
  const done = mod.insertOutlineSlides(opened, before, outline, (ops) =>
    mod.runTxn(opened, { ops }).applied,
  )
  assert.equal(done, 'ok')
  assert.equal(opened.deck.slides.length, before + 2)
  const bytes = await mod.savePptx(opened)
  const reopened = await mod.openPptx(bytes)
  const titles = reopened.deck.slides.map((slide) =>
    slide.elements
      .map((el) => JSON.stringify(el))
      .join(' '),
  )
  assert.match(titles[before], /季度汇报/)
  assert.match(titles[before + 1], /下一步/)
})
