// FU-03 补充：真实崩溃恢复、磁盘写失败、密码不落 manifest、per-page 超时、
// 跨进程并发写缓存。
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { PDFDocument } from 'pdf-lib'
import {
  buildOcrIdentity,
  canonicalJson,
  normalizeLanguages,
  normalizePageGeometry,
  sha256Hex,
} from '../dist/shared/ocr-contract.mjs'

const root = new URL('..', import.meta.url)
const enginePath = new URL('../dist/engine.js', import.meta.url).href
const engine = await import(new URL(`../dist/engine.js?reliability=${Date.now()}`, import.meta.url))

function contextFor() {
  return {
    fs: {
      read: async (ref) => new Uint8Array(await readFile(new URL(ref))),
      write: async () => undefined,
    },
    access: {},
    settings: { get: () => undefined, watch: () => () => undefined },
    credentials: {},
    changed: () => undefined,
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  }
}

function activate(dataDir) {
  engine.workstudio.lifecycle?.activate?.({
    pluginId: 'pdf',
    dataDir,
    tempDir: dataDir,
    settings: { get: (_k, fallback) => fallback, set: () => undefined, watch: () => () => undefined },
    secrets: { availability: () => ({ available: false }), get: async () => null, set: async () => undefined },
    credentials: {},
    events: { emit: () => undefined },
    files: {
      resolveInput: () => {
        throw new Error('not used')
      },
      resolveSave: () => {
        throw new Error('not used')
      },
    },
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  })
}

async function makeBlankPdf(path, pages) {
  const doc = await PDFDocument.create()
  for (let i = 0; i < pages; i++) doc.addPage([300, 300])
  await writeFile(path, await doc.save())
  return pathToFileURL(path).href
}

async function waitFor(predicate, timeoutMs = 15000, label = 'condition') {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`waitFor timeout: ${label}`)
}

async function installFakeOcr(dir, tag, { delayMs = 0, marker = null, markerAfterDelay = false } = {}) {
  const script = join(dir, `${tag}-fake.mjs`)
  const markerLine = marker
    ? `appendFileSync(${JSON.stringify(marker)}, String(request.page) + '\\n')`
    : ''
  await writeFile(
    script,
    `import { appendFileSync } from 'node:fs'
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', () => {
  const request = JSON.parse(input)
  const done = () => {
    ${markerAfterDelay ? markerLine : ''}
    process.stdout.write(JSON.stringify({
      engine: 'fake-reliability',
      version: 'reliability-1',
      paperShare: 0.9,
      lines: [
        { text: 'Reliability page ' + request.page, confidence: 0.95, box: [0.1, 0.8, 0.5, 0.05] },
        { text: '第二行文本', confidence: 0.91, box: [0.1, 0.7, 0.4, 0.05] },
      ],
    }))
  }
  ${!markerAfterDelay ? markerLine : ''}
  ${delayMs > 0 ? `setTimeout(done, ${delayMs})` : 'done()'}
})
`,
  )
  return JSON.stringify([process.execPath, script])
}

function spawnChild(scriptPath, env) {
  return new Promise((resolveChild, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', reject)
    child.on('exit', (code, signal) => resolveChild({ code, signal, stdout, stderr, child }))
    // For crash test the caller can access `child` via returned promise only after exit;
    // expose a handle immediately instead when needed.
    if (env.__returnChild) {
      // unused
    }
  })
}

function writeChildScript(dir, name, body) {
  const path = join(dir, name)
  return writeFile(path, body).then(() => path)
}

test('real process crash mid-job: new process resumes from store without re-OCR of committed pages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-reliability-crash-'))
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  const previousChunk = process.env.WORKSTUDIO_PDF_OCR_JOB_CHUNK_SIZE
  try {
    const marker = join(dir, 'invoked.log')
    process.env.WORKSTUDIO_PDF_OCR_CMD = await installFakeOcr(dir, 'crash', {
      delayMs: 600,
      marker,
      markerAfterDelay: true,
    })
    const ref = await makeBlankPdf(join(dir, 'scan3.pdf'), 3)
    const childScript = await writeChildScript(
      dir,
      'start-job.mjs',
      `import { readFile } from 'node:fs/promises'
const engine = await import(${JSON.stringify(enginePath)})
const dataDir = process.env.QA_DATA_DIR
engine.workstudio.lifecycle?.activate?.({
  pluginId: 'pdf', dataDir, tempDir: dataDir,
  settings: { get: (_k, f) => f, set: () => undefined, watch: () => () => undefined },
  secrets: { availability: () => ({ available: false }), get: async () => null, set: async () => undefined },
  credentials: {}, events: { emit: () => undefined },
  files: { resolveInput: () => { throw new Error('no') }, resolveSave: () => { throw new Error('no') } },
  log: { info: () => undefined, warn: () => undefined, error: () => undefined },
})
const response = await engine.workstudio.commands['pdf.ocrJob'].run(
  { action: 'start', ref: process.env.QA_REF, maxPages: 3, wait: false },
  { fs: { read: async (r) => new Uint8Array(await readFile(new URL(r))), write: async () => undefined }, access: {}, settings: { get: () => undefined, watch: () => () => undefined }, credentials: {}, changed: () => undefined, log: { info: () => undefined, warn: () => undefined, error: () => undefined } },
)
console.log('JOB=' + response.job.jobId)
setInterval(() => {}, 1000)
`,
    )
    const child = spawn(process.execPath, [childScript], {
      env: {
        ...process.env,
        QA_DATA_DIR: dir,
        QA_REF: ref,
        WORKSTUDIO_PDF_OCR_JOB_CHUNK_SIZE: '2',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let childOut = ''
    let childErr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => (childOut += chunk))
    child.stderr.on('data', (chunk) => (childErr += chunk))
    // Wait for first chunk (2 pages) committed to manifest
    const manifestDir = join(dir, 'ocr-jobs')
    let jobId
    try {
      jobId = await waitFor(async () => {
        const names = await readdir(manifestDir).catch(() => [])
        for (const name of names) {
          if (!name.endsWith('.json')) continue
          try {
            const manifest = JSON.parse(await readFile(join(manifestDir, name), 'utf8'))
            if (manifest.pagesDone.length >= 2) return manifest.jobId
          } catch {
            /* manifest atomic rename in progress */
          }
        }
        return null
      }, 15000, 'first chunk committed')
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; child out=${childOut.slice(-500)} err=${childErr.slice(-800)} names=${(await readdir(manifestDir).catch(() => [])).join(',')}`,
      )
    }
    // Kill the original process abruptly
    child.kill()
    await new Promise((resolveExit) => child.once('exit', resolveExit))
    const beforeResume = (await readFile(marker, 'utf8')).trim().split(/\r?\n/).filter(Boolean)
    assert.ok(beforeResume.length >= 2 && beforeResume.length < 3, `unexpected pre-crash pages: ${beforeResume.join(',')}`)

    const resumeScript = await writeChildScript(
      dir,
      'resume-job.mjs',
      `import { readFile } from 'node:fs/promises'
const engine = await import(${JSON.stringify(enginePath)})
const dataDir = process.env.QA_DATA_DIR
engine.workstudio.lifecycle?.activate?.({
  pluginId: 'pdf', dataDir, tempDir: dataDir,
  settings: { get: (_k, f) => f, set: () => undefined, watch: () => () => undefined },
  secrets: { availability: () => ({ available: false }), get: async () => null, set: async () => undefined },
  credentials: {}, events: { emit: () => undefined },
  files: { resolveInput: () => { throw new Error('no') }, resolveSave: () => { throw new Error('no') } },
  log: { info: () => undefined, warn: () => undefined, error: () => undefined },
})
const response = await engine.workstudio.commands['pdf.ocrJob'].run(
  { action: 'resume', jobId: process.env.QA_JOB_ID, wait: true },
  { fs: { read: async (r) => new Uint8Array(await readFile(new URL(r))), write: async () => undefined }, access: {}, settings: { get: () => undefined, watch: () => () => undefined }, credentials: {}, changed: () => undefined, log: { info: () => undefined, warn: () => undefined, error: () => undefined } },
)
console.log(JSON.stringify(response.job))
`,
    )
    const resumed = await spawnChild(resumeScript, {
      QA_DATA_DIR: dir,
      QA_JOB_ID: jobId,
      WORKSTUDIO_PDF_OCR_JOB_CHUNK_SIZE: '2',
    })
    assert.equal(resumed.code, 0, resumed.stderr)
    const finalJob = JSON.parse(resumed.stdout.trim().split(/\r?\n/).pop())
    assert.equal(finalJob.status, 'completed')
    assert.deepEqual(finalJob.pagesDone, [1, 2, 3])
    const after = (await readFile(marker, 'utf8')).trim().split(/\r?\n/).filter(Boolean)
    assert.deepEqual(after.slice().sort(), ['1', '2', '3'], 'each page should be OCRed exactly once across crash + resume')
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    if (previousChunk === undefined) delete process.env.WORKSTUDIO_PDF_OCR_JOB_CHUNK_SIZE
    else process.env.WORKSTUDIO_PDF_OCR_JOB_CHUNK_SIZE = previousChunk
    await rm(dir, { recursive: true, force: true })
  }
})

test('disk write failure: manifest completes, no password in manifest, resume repairs after storage recovers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-reliability-disk-'))
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  try {
    activate(dir)
    process.env.WORKSTUDIO_PDF_OCR_CMD = await installFakeOcr(dir, 'disk')
    const ref = await makeBlankPdf(join(dir, 'scan2.pdf'), 2)
    // Block disk cache shards path with a regular file → L2 writes fail, L1 still works
    await mkdir(join(dir, 'ocr-cache'), { recursive: true })
    await writeFile(join(dir, 'ocr-cache', 'shards'), 'blocked')
    const ctx = contextFor()
    const started = await engine.workstudio.commands['pdf.ocrJob'].run(
      {
        action: 'start',
        ref,
        maxPages: 2,
        password: 'top-secret-password',
        wait: true,
      },
      ctx,
    )
    assert.equal(started.job.status, 'completed')
    const manifestText = await readFile(join(dir, 'ocr-jobs', `${started.job.jobId}.json`), 'utf8')
    assert.equal(manifestText.includes('top-secret-password'), false)
    assert.equal(/"password"\s*:/.test(manifestText), false)
    let stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx)
    assert.equal(stats.disk.entries, 0)
    assert.ok(stats.memory.entries >= 2)

    // Storage recovers; drop L1; resume must verify Store coverage and re-OCR missing pages to L2
    await rm(join(dir, 'ocr-cache', 'shards'), { force: true })
    await engine.workstudio.commands['pdf.ocrCacheClear'].run({ scope: 'memory' }, ctx)
    const resumed = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'resume', jobId: started.job.jobId, wait: true, password: 'top-secret-password' },
      ctx,
    )
    assert.equal(resumed.job.status, 'completed')
    stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx)
    assert.equal(stats.disk.entries, 2)
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('perPageTimeoutMs bounds a stuck OCR call and records timeout failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-reliability-timeout-'))
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  try {
    activate(dir)
    process.env.WORKSTUDIO_PDF_OCR_CMD = await installFakeOcr(dir, 'timeout', { delayMs: 5000 })
    const ref = await makeBlankPdf(join(dir, 'slow.pdf'), 1)
    const startedAt = Date.now()
    const result = await engine.workstudio.commands['pdf.ocrJob'].run(
      {
        action: 'start',
        ref,
        maxPages: 1,
        perPageTimeoutMs: 120,
        maxRuntimeMs: 5000,
        wait: true,
      },
      contextFor(),
    )
    const elapsed = Date.now() - startedAt
    assert.equal(result.job.status, 'failed')
    assert.ok(result.job.pagesFailed.length === 1)
    assert.match(result.job.pagesFailed[0].error, /timeout|超时/i)
    assert.ok(elapsed < 2500, `timeout should fire quickly (vs 5000ms engine delay), took ${elapsed}ms`)
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('cross-process cache writes serialize shard index updates (no lost entries)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-reliability-mp-'))
  try {
    const fixture = new URL('./fixtures/ocr-acceptance.pdf', import.meta.url)
    const bytes = new Uint8Array(await readFile(fixture))
    const doc = await PDFDocument.load(bytes)
    const page = doc.getPage(0)
    const crop = page.getCropBox()
    const info = {
      widthPt: crop.width,
      heightPt: crop.height,
      rotate: 0,
      cropBox: [crop.x, crop.y, crop.x + crop.width, crop.y + crop.height],
      userUnit: 1,
    }
    const languages = normalizeLanguages(['chi_sim', 'eng'])
    const results = Array.from({ length: 6 }, (_, pageIndex) => {
      const identity = buildOcrIdentity({
        documentFingerprint: sha256Hex(bytes),
        pageIndex,
        page: info,
        languages,
      })
      return {
        schemaVersion: 1,
        identity,
        page: normalizePageGeometry(info),
        status: 'completed',
        source: 'ocr',
        engine: {
          id: 'tesseract.js',
          backend: 'tesseract.js',
          version: '6.0.1',
          languages,
          configHash: sha256Hex(canonicalJson({ backend: 'tesseract.js', languages })),
        },
        render: { preprocess: 'mp-test' },
        pageConfidence: { value: 0.9, source: 'engine' },
        quality: { status: 'accepted', warnings: [], metrics: { charCount: 16 } },
        lines: [{ text: `MP PAGE ${pageIndex}`, bbox: [10, 700, 200, 720] }],
        warnings: [],
        createdAt: Date.now(),
      }
    })
    const fileA = join(dir, 'a.json')
    const fileB = join(dir, 'b.json')
    await writeFile(fileA, JSON.stringify(results.slice(0, 3)))
    await writeFile(fileB, JSON.stringify(results.slice(3)))
    const childScript = await writeChildScript(
      dir,
      'put-cache.mjs',
      `import { readFile } from 'node:fs/promises'
const engine = await import(${JSON.stringify(enginePath)})
const dataDir = process.env.QA_DATA_DIR
engine.workstudio.lifecycle?.activate?.({
  pluginId: 'pdf', dataDir, tempDir: dataDir,
  settings: { get: (_k, f) => f, set: () => undefined, watch: () => () => undefined },
  secrets: { availability: () => ({ available: false }), get: async () => null, set: async () => undefined },
  credentials: {}, events: { emit: () => undefined },
  files: { resolveInput: () => { throw new Error('no') }, resolveSave: () => { throw new Error('no') } },
  log: { info: () => undefined, warn: () => undefined, error: () => undefined },
})
const results = JSON.parse(await readFile(process.env.QA_RESULTS_FILE, 'utf8'))
const ctx = { fs: { read: async (r) => new Uint8Array(await readFile(new URL(r))), write: async () => undefined }, access: {}, settings: { get: () => undefined, watch: () => () => undefined }, credentials: {}, changed: () => undefined, log: { info: () => undefined, warn: () => undefined, error: () => undefined } }
for (const result of results) {
  const put = await engine.workstudio.commands['pdf.ocrCachePut'].run({ ref: process.env.QA_REF, result: JSON.stringify(result) }, ctx)
  if (put.stored !== 'l1+l2') throw new Error('put failed: ' + JSON.stringify(put))
}
`,
    )
    const [a, b] = await Promise.all([
      spawnChild(childScript, {
        QA_DATA_DIR: dir,
        QA_REF: fixture.href,
        QA_RESULTS_FILE: fileA,
      }),
      spawnChild(childScript, {
        QA_DATA_DIR: dir,
        QA_REF: fixture.href,
        QA_RESULTS_FILE: fileB,
      }),
    ])
    assert.equal(a.code, 0, a.stderr)
    assert.equal(b.code, 0, b.stderr)
    activate(dir)
    const stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, contextFor())
    assert.equal(stats.disk.entries, 6, 'all cross-process cache writes must be indexed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('maxMemoryBytes fails a job once observed JS heap growth exceeds the budget', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-reliability-mem-'))
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  try {
    activate(dir)
    process.env.WORKSTUDIO_PDF_OCR_CMD = await installFakeOcr(dir, 'mem', {})
    const ref = await makeBlankPdf(join(dir, 'scan.pdf'), 3)
    const ctx = contextFor()
    const started = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'start', ref, maxPages: 3, maxMemoryBytes: 1, wait: true },
      ctx,
    )
    assert.equal(started.job.status, 'failed')
    assert.equal(started.job.error, 'memory-budget-exceeded')
    assert.ok((started.job.usage?.memoryBytes ?? 0) > 1)
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('cross-process job resume serializes via lock file and does not duplicate OCR', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-reliability-resume-mp-'))
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  try {
    const marker = join(dir, 'resume-mp.log')
    process.env.WORKSTUDIO_PDF_OCR_CMD = await installFakeOcr(dir, 'resume-mp', {
      delayMs: 80,
      marker,
    })
    const ref = await makeBlankPdf(join(dir, 'scan.pdf'), 3)
    activate(dir)
    const started = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'start', ref, maxPages: 3, wait: true },
      contextFor(),
    )
    assert.equal(started.job.status, 'completed')
    await engine.workstudio.commands['pdf.ocrCacheClear'].run({ scope: 'all' }, contextFor())
    const manifestPath = join(dir, 'ocr-jobs', `${started.job.jobId}.json`)
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    manifest.status = 'paused'
    manifest.pagesDone = []
    manifest.pagesFailed = []
    manifest.pagesPending = [1, 2, 3]
    await writeFile(manifestPath, JSON.stringify(manifest))
    await rm(marker, { force: true })

    const childScript = await writeChildScript(
      dir,
      'resume-mp.mjs',
      `import { readFile } from 'node:fs/promises'
const engine = await import(${JSON.stringify(enginePath)})
const dataDir = process.env.QA_DATA_DIR
engine.workstudio.lifecycle?.activate?.({
  pluginId: 'pdf', dataDir, tempDir: dataDir,
  settings: { get: (_k, f) => f, set: () => undefined, watch: () => () => undefined },
  secrets: { availability: () => ({ available: false }), get: async () => null, set: async () => undefined },
  credentials: {}, events: { emit: () => undefined },
  files: { resolveInput: () => { throw new Error('no') }, resolveSave: () => { throw new Error('no') } },
  log: { info: () => undefined, warn: () => undefined, error: () => undefined },
})
const response = await engine.workstudio.commands['pdf.ocrJob'].run(
  { action: 'resume', jobId: process.env.QA_JOB_ID, wait: true },
  { fs: { read: async (r) => new Uint8Array(await readFile(new URL(r))), write: async () => undefined }, access: {}, settings: { get: () => undefined, watch: () => () => undefined }, credentials: {}, changed: () => undefined, log: { info: () => undefined, warn: () => undefined, error: () => undefined } },
)
console.log(JSON.stringify(response.job))
`,
    )
    const [first, second] = await Promise.all([
      spawnChild(childScript, { QA_DATA_DIR: dir, QA_JOB_ID: started.job.jobId }),
      spawnChild(childScript, { QA_DATA_DIR: dir, QA_JOB_ID: started.job.jobId }),
    ])
    assert.equal(first.code, 0, first.stderr)
    assert.equal(second.code, 0, second.stderr)
    const jobA = JSON.parse(first.stdout.trim().split(/\r?\n/).pop())
    const jobB = JSON.parse(second.stdout.trim().split(/\r?\n/).pop())
    assert.equal(jobA.status, 'completed')
    assert.equal(jobB.status, 'completed')
    const invoked = (await readFile(marker, 'utf8')).trim().split(/\r?\n/).filter(Boolean)
    assert.deepEqual(invoked.slice().sort(), ['1', '2', '3'], 'each page must be OCRed once across processes')
    assert.equal(existsSync(join(dir, 'ocr-jobs', `.${started.job.jobId}.resume.lock`)), false)
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('manifest write failure: start rejects cleanly and a later start succeeds after storage recovers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-reliability-manifest-'))
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  try {
    activate(dir)
    process.env.WORKSTUDIO_PDF_OCR_CMD = await installFakeOcr(dir, 'manifest')
    const ref = await makeBlankPdf(join(dir, 'scan.pdf'), 2)
    // 用同名文件占住 ocr-jobs 目录 → manifest mkdir/写入失败（模拟存储不可写）
    await writeFile(join(dir, 'ocr-jobs'), 'blocked')
    await assert.rejects(
      engine.workstudio.commands['pdf.ocrJob'].run(
        { action: 'start', ref, maxPages: 2, wait: true },
        contextFor(),
      ),
      /ocr-jobs|EEXIST|ENOTDIR|file already exists|not a directory/i,
    )
    // 存储恢复后再次 start 正常完成
    await rm(join(dir, 'ocr-jobs'), { force: true })
    const started = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'start', ref, maxPages: 2, wait: true },
      contextFor(),
    )
    assert.equal(started.job.status, 'completed')
    assert.equal(started.job.pagesDone.length, 2)
    const list = await engine.workstudio.commands['pdf.ocrJob'].run({ action: 'list' }, contextFor())
    assert.equal(list.jobs.length, 1)
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('Windows ACL permission failure on cache shards: graceful L1-only run, repair after ACL restore', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows ACL fault injection')
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-reliability-acl-'))
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  const shardsDir = join(dir, 'ocr-cache', 'shards')
  const icacls = (args) => spawnSync('icacls', args, { encoding: 'utf8', windowsHide: true })
  try {
    await mkdir(shardsDir, { recursive: true })
    const denied = icacls([shardsDir, '/deny', '*S-1-1-0:(OI)(CI)(W)'])
    if (denied.status !== 0) {
      t.skip(`icacls deny unavailable: ${denied.stderr || denied.stdout}`)
      return
    }
    activate(dir)
    process.env.WORKSTUDIO_PDF_OCR_CMD = await installFakeOcr(dir, 'acl')
    const ref = await makeBlankPdf(join(dir, 'scan.pdf'), 2)
    const ctx = contextFor()
    const started = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'start', ref, maxPages: 2, wait: true },
      ctx,
    )
    assert.equal(started.job.status, 'completed')
    let stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx)
    assert.equal(stats.disk.entries, 0)
    assert.ok(stats.memory.entries >= 2)

    const restored = icacls([shardsDir, '/remove:d', '*S-1-1-0'])
    assert.equal(restored.status, 0, restored.stderr || restored.stdout)
    await engine.workstudio.commands['pdf.ocrCacheClear'].run({ scope: 'memory' }, ctx)
    const resumed = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'resume', jobId: started.job.jobId, wait: true },
      ctx,
    )
    assert.equal(resumed.job.status, 'completed')
    stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx)
    assert.equal(stats.disk.entries, 2)

    // manifest directory ACL deny → start rejects; restore → succeeds
    const jobsDir = join(dir, 'ocr-jobs')
    const deniedJobs = icacls([jobsDir, '/deny', '*S-1-1-0:(OI)(CI)(W)'])
    assert.equal(deniedJobs.status, 0, deniedJobs.stderr || deniedJobs.stdout)
    await assert.rejects(
      engine.workstudio.commands['pdf.ocrJob'].run(
        { action: 'start', ref, maxPages: 1, wait: true },
        ctx,
      ),
      /EACCES|EPERM|permission|拒绝访问|operation not permitted/i,
    )
    icacls([jobsDir, '/remove:d', '*S-1-1-0'])
    const afterJobs = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'start', ref, maxPages: 1, wait: true },
      ctx,
    )
    assert.equal(afterJobs.job.status, 'completed')
  } finally {
    icacls([shardsDir, '/remove:d', '*S-1-1-0'])
    icacls([join(dir, 'ocr-jobs'), '/remove:d', '*S-1-1-0'])
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})
