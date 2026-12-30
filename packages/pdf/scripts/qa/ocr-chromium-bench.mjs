#!/usr/bin/env node
// ─── QA-01：真实 Chromium 页面 OCR 性能验收 ─────────────────────────
//
// 用本机 Chrome / Edge headless 打开构建后的 PDF 插件页面，通过 mock 的
// window.workStudio 桥提供 PDF 字节与内存 OCR 缓存命令，跑真实页面代码：
//   - 自动 OCR 40 页（真实 PDF.js 渲染 + OcrWorkerSession + Tesseract.js）
//   - 手动强制 100 页连续识别（单 pass / 单 Worker）
//   - 缓存命中（第二次 pass 跳过渲染与 OCR）
//   - 中途 Stop（停止到 Worker terminate 的延迟）
//   - 单页异常后的 Session 重建
//   - Worker 初始化失败不逐页重试（noEngine）
//   - 低置信度页面结果标记
//
// 运行：
//   pnpm --filter @workstudio/plugin-pdf build
//   node packages/pdf/scripts/qa/ocr-chromium-bench.mjs --out <result.json>
//   ... --only auto40,manual100
//
// 依赖：本机 Chrome/Edge（或 CHROME_PATH）；Node 22（全局 WebSocket/fetch）。

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const repoRoot = resolve(root, '../..')
const onlyArg = process.argv.findIndex((arg) => arg === '--only')
const only =
  onlyArg >= 0 && process.argv[onlyArg + 1]
    ? new Set(process.argv[onlyArg + 1].split(',').map((item) => item.trim()).filter(Boolean))
    : null
const outArg = process.argv.findIndex((arg) => arg === '--out')
const outFile = outArg >= 0 ? process.argv[outArg + 1] : null

if (!existsSync(join(root, 'dist/page/index.html'))) {
  console.error('缺少 dist/page：请先运行 pnpm --filter @workstudio/plugin-pdf build')
  process.exit(1)
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  throw new Error('找不到 Chrome/Edge；可用 CHROME_PATH 指定')
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.pfb': 'application/octet-stream',
  '.bcmap': 'application/octet-stream',
  '.icc': 'application/octet-stream',
  '.gz': 'application/gzip',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
}

async function makePdfFixtures(dir) {
  const fixture = join(root, 'tests/fixtures/ocr-acceptance.pdf')
  const blurred = join(root, 'tests/fixtures/ocr-blurred-acceptance.pdf')
  const sourceBytes = await readFile(fixture)
  const source = await PDFDocument.load(sourceBytes)
  const files = {}

  async function writeVariant(name, pages, { nativeText = false } = {}) {
    const doc = await PDFDocument.create()
    const copied = await doc.copyPages(source, Array.from({ length: pages }, () => 0))
    for (const page of copied) doc.addPage(page)
    if (nativeText) {
      const font = await doc.embedFont(StandardFonts.Helvetica)
      for (const page of doc.getPages()) {
        page.drawText('Page native text marker', {
          x: 8,
          y: 8,
          size: 6,
          font,
          opacity: 0,
        })
      }
    }
    const bytes = await doc.save()
    const path = join(dir, name)
    await writeFile(path, bytes)
    files[name] = {
      url: `/files/${name}`,
      name,
      size: bytes.length,
      hash: createHash('sha256').update(bytes).digest('hex'),
    }
    return path
  }

  await writeVariant('scan8.pdf', 8)
  await writeVariant('scan40.pdf', 40)
  await writeVariant('scan40-force.pdf', 40, { nativeText: true })
  await writeVariant('scan100-force.pdf', 100, { nativeText: true })
  const blurredBytes = await readFile(blurred)
  const blurredPath = join(dir, 'blurred.pdf')
  await writeFile(blurredPath, blurredBytes)
  files['blurred.pdf'] = {
    url: '/files/blurred.pdf',
    name: 'blurred.pdf',
    size: blurredBytes.length,
    hash: createHash('sha256').update(blurredBytes).digest('hex'),
  }
  return files
}

function startServer(filesDir, files) {
  const pageRoot = join(root, 'dist/page')
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      let target
      if (url.pathname.startsWith('/files/')) {
        const name = decodeURIComponent(url.pathname.slice('/files/'.length))
        target = join(filesDir, name)
      } else {
        const rel = url.pathname === '/' ? '/page/index.html' : url.pathname
        if (!rel.startsWith('/page/')) {
          res.writeHead(404)
          res.end('not found')
          return
        }
        target = join(pageRoot, rel.slice('/page/'.length))
      }
      const data = await readFile(target)
      res.writeHead(200, {
        'content-type': MIME[extname(target).toLowerCase()] ?? 'application/octet-stream',
        'cache-control': 'no-store',
      })
      res.end(data)
    } catch {
      res.writeHead(404)
      res.end('not found')
    }
  })
  return new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolveListen({ server, port: address.port })
    })
  })
}

class Cdp {
  constructor(ws) {
    this.ws = ws
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Map()
    ws.addEventListener('message', (event) => {
      let message
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id)
        this.pending.delete(message.id)
        if (message.error) reject(new Error(message.error.message ?? 'CDP error'))
        else resolve(message.result)
      } else if (message.method) {
        for (const listener of this.listeners.get(message.method) ?? []) {
          listener(message.params, message.sessionId)
        }
      }
    })
  }

  on(method, listener) {
    const list = this.listeners.get(method) ?? []
    list.push(listener)
    this.listeners.set(method, list)
    return () => {
      const current = this.listeners.get(method) ?? []
      this.listeners.set(method, current.filter((item) => item !== listener))
    }
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++
    return new Promise((resolveSend, reject) => {
      this.pending.set(id, { resolve: resolveSend, reject })
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  }

  async evaluate(expression, { awaitPromise = true } = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    })
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text ??
          'evaluate failed',
      )
    }
    return result.result?.value
  }
}

class CdpSession {
  constructor(cdp, sessionId) {
    this.cdp = cdp
    this.sessionId = sessionId
  }

  on(method, listener) {
    return this.cdp.on(method, (params, sessionId) => {
      if (sessionId === this.sessionId) listener(params)
    })
  }

  send(method, params = {}) {
    return this.cdp.send(method, params, this.sessionId)
  }

  async evaluate(expression, options) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: options?.awaitPromise ?? true,
      returnByValue: true,
    })
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text ??
          'evaluate failed',
      )
    }
    return result.result?.value
  }
}

async function openWebSocket(url) {
  const ws = new WebSocket(url)
  await new Promise((resolveOpen, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP websocket open timeout')), 10000)
    ws.addEventListener('open', () => {
      clearTimeout(timer)
      resolveOpen()
    })
    ws.addEventListener('error', (event) => {
      clearTimeout(timer)
      reject(new Error(`CDP websocket error: ${String(event?.message ?? '')}`))
    })
  })
  return new Cdp(ws)
}

function mockBridgeScript({ file, ref, config }) {
  return `(() => {
  const config = ${JSON.stringify(config)};
  const file = ${JSON.stringify(file)};
  const ref = ${JSON.stringify(ref)};
  const qa = {
    config,
    workerConstructAttempts: 0,
    workerConstructs: 0,
    workerTerminates: 0,
    workerLoads: 0,
    workerRecognizes: 0,
    workerErrors: 0,
    canvasBlobs: 0,
    cacheGet: 0,
    cacheGetHits: 0,
    cacheGetMiss: 0,
    cachePut: 0,
    cacheClear: 0,
    cacheStore: new Map(),
    results: [],
    cachePutAt: [],
    canvasBlobAt: [],
    workers: [],
    events: [],
    failedOnce: false,
  };
  window.__qa = qa;
  qa.readyAt = performance.now();

  // ── Worker instrumentation ───────────────────────────────────────
  const NativeWorker = window.Worker;
  window.Worker = function QaWorker(url, options) {
    const isOcr = String(url).includes('/assets/ocr/');
    if (!isOcr) return new NativeWorker(url, options);
    qa.workerConstructAttempts += 1;
    if (config.failWorkerConstructor) {
      qa.events.push({ type: 'worker-construct-fail', at: performance.now() });
      throw new Error('QA: worker blocked');
    }
    const worker = new NativeWorker(url, options);
    const meta = {
      url: String(url),
      createdAt: performance.now(),
      actions: [],
      rec: [],
      terminated: false,
      terminatedAt: null,
      initMs: null,
    };
    qa.workers.push(meta);
    qa.workerConstructs += 1;
    const listenerMap = new Map();
    const origPost = worker.postMessage.bind(worker);
    worker.postMessage = function (message, transfer) {
      const at = performance.now();
      if (message && typeof message === 'object') {
        const action = message.action;
        if (action === 'load') qa.workerLoads += 1;
        if (action === 'recognize') qa.workerRecognizes += 1;
        meta.actions.push({ action, jobId: message.jobId, at });
        if (action === 'recognize') meta.rec.push({ jobId: message.jobId, start: at, end: null });
        if (config.failFirstRecognize && action === 'recognize' && !qa.failedOnce) {
          qa.failedOnce = true;
          qa.workerErrors += 1;
          qa.events.push({ type: 'inject-recognize-error', at });
          setTimeout(() => {
            try {
              worker.dispatchEvent(new Event('error'));
            } catch {}
          }, 20);
          return;
        }
      }
      return origPost(message, transfer);
    };
    const origTerminate = worker.terminate.bind(worker);
    worker.terminate = function () {
      if (!meta.terminated) {
        meta.terminated = true;
        meta.terminatedAt = performance.now();
        qa.workerTerminates += 1;
      }
      return origTerminate();
    };
    const origAdd = worker.addEventListener.bind(worker);
    const origRemove = worker.removeEventListener.bind(worker);
    worker.addEventListener = function (type, listener, options) {
      if (type === 'message' && typeof listener === 'function') {
        const wrapped = function (event) {
          const data = event.data;
          if (data && data.jobId) {
            if (data.status === 'resolve') {
              const at = performance.now();
              meta.actions.push({ resolve: data.jobId, at });
              if (data.jobId === 'initialize' && meta.initMs === null) {
                meta.initMs = at - meta.createdAt;
              }
              if (data.jobId === 'recognize') {
                const rec = meta.rec.find((item) => item.jobId === data.jobId && item.end === null);
                if (rec) rec.end = at;
              }
            }
          }
          return listener.call(this, event);
        };
        listenerMap.set(listener, wrapped);
        return origAdd(type, wrapped, options);
      }
      return origAdd(type, listener, options);
    };
    worker.removeEventListener = function (type, listener, options) {
      if (type === 'message' && listenerMap.has(listener)) {
        return origRemove(type, listenerMap.get(listener), options);
      }
      return origRemove(type, listener, options);
    };
    return worker;
  };
  window.Worker.prototype = NativeWorker.prototype;

  // ── Canvas raster instrumentation ───────────────────────────────
  const origToBlob = HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
    qa.canvasBlobs += 1;
    qa.canvasBlobAt.push(performance.now());
    return origToBlob.call(this, callback, type, quality);
  };

  // ── Mock WorkStudio bridge ───────────────────────────────────────
  const listeners = [];
  let cachedBytes = null;
  function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
      const out = {};
      for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
      return out;
    }
    return value;
  }
  async function getBytes() {
    if (cachedBytes) return cachedBytes;
    const response = await fetch(file.url);
    cachedBytes = new Uint8Array(await response.arrayBuffer());
    return cachedBytes;
  }
  const meta = {
    kind: 'pdf',
    name: file.name,
    ref,
    size: file.size,
    version: file.hash,
    pageCount: null,
    encrypted: false,
    title: null,
    author: null,
  };
  const bridge = {
    workspaceId: null,
    async command(domain, resource, action, input) {
      if (domain === 'pdf' && resource === 'pdf') {
        if (action === 'load') {
          const bytes = await getBytes();
          const inline = bytes.length <= 16 * 1024 * 1024;
          if (!inline) window.__qa.__bytes = bytes;
          return {
            ok: true,
            data: {
              ref,
              name: file.name,
              size: bytes.length,
              hash: file.hash,
              meta,
              inline,
              ...(inline ? { bytes } : {}),
            },
          };
        }
        if (action === 'chunk') {
          const bytes = await getBytes();
          const start = Number(input?.start) || 0;
          const length = Number(input?.length) || 0;
          const end = Math.min(bytes.length, start + length);
          return {
            ok: true,
            data: { ref, start, end, size: bytes.length, hash: file.hash, bytes: bytes.subarray(start, end) },
          };
        }
        if (action === 'ocrCacheGet') {
          qa.cacheGet += 1;
          const query = JSON.parse(input.query);
          const key = JSON.stringify(canonical(query.identity));
          const list = qa.cacheStore.get(key);
          if (list && list.length > 0) {
            qa.cacheGetHits += 1;
            const exact = list.find(
              (item) =>
                item.engine &&
                query.requested &&
                item.engine.id === query.requested.engine.id &&
                item.engine.version === query.requested.engine.version &&
                JSON.stringify(canonical(item.render)) === JSON.stringify(canonical(query.requested.render)),
            );
            const result = exact ?? list[0];
            return { ok: true, data: { hit: exact ? 'exact' : 'compatible', result: JSON.stringify(result) } };
          }
          qa.cacheGetMiss += 1;
          return { ok: true, data: { hit: 'miss' } };
        }
        if (action === 'ocrCachePut') {
          const result = JSON.parse(input.result);
          const key = JSON.stringify(canonical(result.identity));
          const list = qa.cacheStore.get(key) ?? [];
          list.push(result);
          qa.cacheStore.set(key, list);
          qa.cachePut += 1;
          qa.cachePutAt.push(performance.now());
          const needsReviewLines = (result.lines ?? []).filter((line) => line.needsReview || (line.words ?? []).some((word) => word.needsReview)).length;
          qa.results.push({
            pageIndex: result.identity?.pageIndex,
            status: result.status,
            source: result.source,
            quality: result.quality?.status ?? null,
            warnings: result.warnings ?? [],
            pageConfidence: result.pageConfidence ?? null,
            needsReviewLines,
            lineCount: (result.lines ?? []).length,
            engine: result.engine?.backend,
            engineVersion: result.engine?.version ?? null,
            render: result.render,
            text: (result.lines ?? []).map((line) => line.text).join('\\n').slice(0, 120),
          });
          return { ok: true, data: { stored: 'l1+l2', fingerprintMatch: true } };
        }
        if (action === 'ocrCacheClear') {
          qa.cacheClear += 1;
          if (!input?.documentFingerprint) qa.cacheStore.clear();
          return { ok: true, data: { memoryRemoved: 0, diskRemoved: 0 } };
        }
        if (action === 'ocrCacheStats') {
          return { ok: true, data: { memory: { entries: qa.cacheStore.size, bytes: 0, encrypted: 0 }, disk: { entries: qa.cacheStore.size, bytes: 0, shards: 1, indexRebuildable: true }, hits: { exact: 0, compatible: 0, miss: 0 } } };
        }
        return { ok: true, data: {} };
      }
      if (domain === 'pdf' && action === 'setViewTitle') return { ok: true, data: {} };
      if (action === 'title') return { ok: true, data: {} };
      return { ok: true, data: {} };
    },
    async subscribe(domain, resource) {
      if (domain === 'shell' && resource === 'appearance') return { theme: 'light' };
      if (domain === 'pdf' && resource === 'settings') {
        return {
          version: 1,
          locale: 'zh',
          ocr: { cache: { enabled: true, ttlDays: 30, maxBytes: 134217728 }, retainLowConfidence: false },
          view: {
            defaultZoom: 'fitPage',
            defaultSidebar: 'none',
            defaultSpread: 'single',
            nightMode: 'off',
            handPan: false,
            remember: false,
          },
        };
      }
      return {};
    },
    unsubscribe() {},
    onUpdate(listener) {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
  };
  window.workStudio = bridge;
})()`
}

async function launchChrome() {
  const chromePath = findChrome()
  const userDataDir = await mkdtemp(join(tmpdir(), 'ws-ocr-chrome-'))
  const port = await new Promise((resolvePort) => {
    const probe = createServer()
    probe.listen(0, '127.0.0.1', () => {
      const p = probe.address().port
      probe.close(() => resolvePort(p))
    })
  })
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-dev-shm-usage',
    '--enable-precise-memory-info',
    '--js-flags=--expose-gc',
    '--lang=zh-CN',
    '--window-size=1440,900',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ]
  const child = spawn(chromePath, args, { stdio: 'ignore' })
  const started = Date.now()
  while (Date.now() - started < 15000) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (response.ok) {
        const version = await response.json()
        const browserCdp = await openWebSocket(version.webSocketDebuggerUrl)
        return { child, port, userDataDir, version, chromePath, browserCdp }
      }
    } catch {
      /* retry */
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 120))
  }
  child.kill()
  throw new Error('Chrome 启动超时')
}

async function newTarget(browserCdp) {
  const created = await browserCdp.send('Target.createTarget', { url: 'about:blank' })
  const targetId = created.targetId
  const attached = await browserCdp.send('Target.attachToTarget', {
    targetId,
    flatten: true,
  })
  return { id: targetId, cdp: new CdpSession(browserCdp, attached.sessionId) }
}

async function closeTarget(browserCdp, id) {
  await browserCdp.send('Target.closeTarget', { targetId: id }).catch(() => undefined)
}

const sleep = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms))

async function waitForCdp(cdp, expression, timeoutMs, label) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await cdp.evaluate(expression)
      if (value) return value
    } catch {
      /* page may be navigating */
    }
    await sleep(100)
  }
  throw new Error(`等待超时：${label}`)
}

async function sampleMemory(cdp, state) {
  try {
    const value = await cdp.evaluate(
      `performance.memory ? performance.memory.usedJSHeapSize : 0`,
    )
    if (typeof value === 'number' && value > state.peakHeap) state.peakHeap = value
  } catch {
    /* ignore */
  }
}

async function waitForCondition(cdp, expression, timeoutMs, label, memoryState) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    await sampleMemory(cdp, memoryState)
    try {
      const value = await cdp.evaluate(expression)
      if (value) return value
    } catch {
      /* retry */
    }
    await sleep(120)
  }
  throw new Error(`等待超时（${label}）：${expression}`)
}

async function clickManualRecognize(cdp) {
  const started = Date.now()
  let last = null
  while (Date.now() - started < 30000) {
    const state = await cdp.evaluate(`(() => {
      const tabs = [...document.querySelectorAll('.ribbon-tab')];
      const tab = tabs.find((el) => /视图|View/i.test(el.textContent || ''));
      if (tab) tab.click();
      const buttons = [...document.querySelectorAll('button.rb-big')];
      const button = buttons.find((el) => /识别文字|Recognize text/i.test(el.textContent || ''));
      if (!button) return { clicked: false, stage: 'not-found', labels: buttons.map((b) => (b.textContent || '').trim()), toast: document.querySelector('.pdf-toast')?.textContent ?? null };
      if (button.disabled) return { clicked: false, stage: 'disabled', toast: document.querySelector('.pdf-toast')?.textContent ?? null, boot: document.querySelector('.ws-boot')?.textContent ?? null };
      button.click();
      return { clicked: true };
    })()`)
    last = state
    if (state.clicked) return state
    await sleep(200)
  }
  throw new Error(`无法点击识别文字按钮：${JSON.stringify(last)}`)
}

async function collectQa(cdp) {
  return cdp.evaluate(`(() => {
    const qa = window.__qa;
    const rec = [];
    for (const worker of qa.workers) {
      for (const item of worker.rec) {
        if (item.end !== null) rec.push(Math.max(0, item.end - item.start));
      }
    }
    const memory = performance.memory
      ? {
          usedJSHeapSize: performance.memory.usedJSHeapSize,
          totalJSHeapSize: performance.memory.totalJSHeapSize,
          jsHeapSizeLimit: performance.memory.jsHeapSizeLimit,
        }
      : null;
    return {
      workerConstructAttempts: qa.workerConstructAttempts,
      workerConstructs: qa.workerConstructs,
      workerTerminates: qa.workerTerminates,
      workerLoads: qa.workerLoads,
      workerRecognizes: qa.workerRecognizes,
      workerErrors: qa.workerErrors,
      canvasBlobs: qa.canvasBlobs,
      cacheGet: qa.cacheGet,
      cacheGetHits: qa.cacheGetHits,
      cacheGetMiss: qa.cacheGetMiss,
      cachePut: qa.cachePut,
      cachePutAt: qa.cachePutAt,
      canvasBlobAt: qa.canvasBlobAt,
      workers: qa.workers.map((w) => ({
        url: w.url,
        createdAt: w.createdAt,
        initMs: w.initMs,
        terminated: w.terminated,
        terminatedAt: w.terminatedAt,
        actionSummary: w.actions.reduce((acc, item) => {
          const key = item.action || ('resolve:' + item.jobId);
          acc[key] = (acc[key] || 0) + 1;
          return acc;
        }, {}),
        recCount: w.rec.filter((r) => r.end !== null).length,
      })),
      recognizeMs: rec,
      results: qa.results,
      events: qa.events,
      memory,
    };
  })()`)
}

function percentile(values, p) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]
}

async function runScenario({ port, browserCdp, files, name, fileKey, refName, config = {}, action, expectedPages }) {
  const target = await newTarget(browserCdp)
  const cdp = target.cdp
  const consoleErrors = []
  cdp.on('Runtime.exceptionThrown', (params) => {
    consoleErrors.push(params.exceptionDetails?.exception?.description ?? params.exceptionDetails?.text ?? 'exception')
  })
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')
  await cdp.send('Network.enable')
  if (config.blockWorker) {
    await cdp.send('Network.setBlockedURLs', { urls: ['*assets/ocr/worker.min.js*', '*assets/ocr/tesseract-core*'] })
  }
  const ref = `qa://${refName}`
  const file = files[fileKey]
  const script = mockBridgeScript({ file, ref, config })
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: script })
  const url = `http://127.0.0.1:${port}/page/index.html?ref=${encodeURIComponent(ref)}`
  const navigationAt = Date.now()
  await cdp.send('Page.navigate', { url })
  await waitForCdp(
    cdp,
    `Boolean(window.__qa && window.__pdfBoot && !document.querySelector('.ws-boot') && document.querySelector('.ribbon-tab'))`,
    20000,
    `${name} viewer ready`,
  )
  const readyMs = Date.now() - navigationAt
  const memoryState = { peakHeap: 0 }
  await sampleMemory(cdp, memoryState)
  const scenario = { name, readyMs, expectedPages, action }
  try {
    if (action === 'auto') {
      await waitForCondition(
        cdp,
        `window.__qa.cachePut >= ${expectedPages} || (window.__qa.workerTerminates >= 1 && window.__qa.cachePut >= ${Math.max(0, expectedPages - 1)})`,
        Math.max(30000, expectedPages * 5000),
        `${name} auto OCR`,
        memoryState,
      )
      await sleep(400)
    } else if (action === 'manual') {
      await sleep(200) // let auto pass decide (native text pages → nothing to do)
      const before = await cdp.evaluate(`({ cachePut: window.__qa.cachePut, workerConstructs: window.__qa.workerConstructs, canvasBlobs: window.__qa.canvasBlobs, cacheGetHits: window.__qa.cacheGetHits })`)
      const clickAt = Date.now()
      await clickManualRecognize(cdp)
      await waitForCondition(
        cdp,
        `window.__qa.cachePut >= ${expectedPages} || (window.__qa.workerTerminates >= 1 && window.__qa.cachePut >= ${expectedPages - 1})`,
        Math.max(30000, expectedPages * 5000),
        `${name} manual OCR`,
        memoryState,
      )
      await sleep(400)
      scenario.manualClickToDoneMs = Date.now() - clickAt
      scenario.beforeManual = before
    } else if (action === 'cache-hit') {
      await waitForCondition(
        cdp,
        `window.__qa.cachePut >= ${expectedPages}`,
        Math.max(30000, expectedPages * 5000),
        `${name} first pass`,
        memoryState,
      )
      await sleep(400)
      const before = await cdp.evaluate(`({ cachePut: window.__qa.cachePut, workerConstructs: window.__qa.workerConstructs, workerRecognizes: window.__qa.workerRecognizes, canvasBlobs: window.__qa.canvasBlobs, cacheGetHits: window.__qa.cacheGetHits, cacheGet: window.__qa.cacheGet })`)
      const clickAt = Date.now()
      await clickManualRecognize(cdp)
      await waitForCondition(
        cdp,
        `window.__qa.cacheGetHits >= ${expectedPages}`,
        Math.max(15000, expectedPages * 1000),
        `${name} cache hit pass`,
        memoryState,
      )
      await sleep(500)
      scenario.cacheHitMs = Date.now() - clickAt
      scenario.beforeCachePass = before
    } else if (action === 'stop') {
      await waitForCondition(
        cdp,
        `window.__qa.cachePut >= 3`,
        30000,
        `${name} stop trigger`,
        memoryState,
      )
      const stopAt = await cdp.evaluate(`(() => {
        const button = [...document.querySelectorAll('.pdf-toast button')].find((el) => /取消|Cancel|停止|Stop/i.test(el.textContent || ''));
        if (!button) return { clicked: false, toast: document.querySelector('.pdf-toast')?.textContent ?? null };
        const at = performance.now();
        button.click();
        return { clicked: true, at };
      })()`)
      if (!stopAt.clicked) throw new Error(`找不到 Cancel/Stop 按钮：${JSON.stringify(stopAt)}`)
      await waitForCondition(
        cdp,
        `window.__qa.workerTerminates >= 1`,
        5000,
        `${name} worker terminated`,
        memoryState,
      )
      await sleep(500)
      const data = await collectQa(cdp)
      const lastTerminate = Math.max(...data.workers.map((w) => w.terminatedAt ?? 0))
      scenario.stopClickAt = stopAt.at
      scenario.stopToTerminateMs = Math.max(0, lastTerminate - stopAt.at)
      scenario.cachePutAfterStop = data.cachePut
      scenario.cachePutBeforeAfter = data.cachePut
      await sleep(400)
      const after = await collectQa(cdp)
      scenario.cachePutStable = after.cachePut === data.cachePut
    } else if (action === 'auto-error') {
      await waitForCondition(
        cdp,
        `window.__qa.workerConstructs >= 2 && window.__qa.cachePut >= ${expectedPages - 1}`,
        Math.max(30000, expectedPages * 5000),
        `${name} error recovery`,
        memoryState,
      )
      await sleep(400)
    } else if (action === 'setup-fail') {
      await sleep(1800)
      const data = await collectQa(cdp)
      scenario.workerConstructAttempts = data.workerConstructAttempts
      scenario.cachePut = data.cachePut
    } else if (action === 'auto-low-confidence') {
      await waitForCondition(
        cdp,
        `window.__qa.cachePut >= ${expectedPages}`,
        Math.max(30000, expectedPages * 5000),
        `${name} low confidence OCR`,
        memoryState,
      )
      await sleep(400)
    } else {
      throw new Error(`未知 action：${action}`)
    }

    const data = await collectQa(cdp)
    const firstActionAt = data.canvasBlobAt[0] ?? data.cachePutAt[0] ?? null
    const lastCachePutAt = data.cachePutAt[data.cachePutAt.length - 1] ?? null
    const durations = data.recognizeMs ?? []
    const summary = {
      ...scenario,
      totals: {
        workerConstructAttempts: data.workerConstructAttempts,
        workerConstructs: data.workerConstructs,
        workerTerminates: data.workerTerminates,
        workerLoads: data.workerLoads,
        workerRecognizes: data.workerRecognizes,
        workerErrors: data.workerErrors,
        canvasBlobs: data.canvasBlobs,
        cacheGet: data.cacheGet,
        cacheGetHits: data.cacheGetHits,
        cacheGetMiss: data.cacheGetMiss,
        cachePut: data.cachePut,
      },
      timing: {
        workerInitMs: data.workers.map((w) => w.initMs).filter((n) => typeof n === 'number'),
        pageRenderMs: data.canvasBlobAt.length,
        recognizeMs: {
          count: durations.length,
          avg: durations.length ? Math.round((durations.reduce((a, b) => a + b, 0) / durations.length) * 10) / 10 : 0,
          p50: Math.round(percentile(durations, 50) * 10) / 10,
          p95: Math.round(percentile(durations, 95) * 10) / 10,
          min: durations.length ? Math.round(Math.min(...durations) * 10) / 10 : 0,
          max: durations.length ? Math.round(Math.max(...durations) * 10) / 10 : 0,
        },
        passSpanMs:
          firstActionAt !== null && lastCachePutAt !== null
            ? Math.round(lastCachePutAt - firstActionAt)
            : null,
      },
      memory: {
        peakUsedJSHeapMB: Math.round((memoryState.peakHeap / 1024 / 1024) * 10) / 10,
        finalUsedJSHeapMB: data.memory ? Math.round((data.memory.usedJSHeapSize / 1024 / 1024) * 10) / 10 : null,
        totalJSHeapMB: data.memory ? Math.round((data.memory.totalJSHeapSize / 1024 / 1024) * 10) / 10 : null,
      },
      results: data.results,
      workers: data.workers,
      events: data.events,
      consoleErrors,
    }
    if (action === 'stop') {
      summary.stopToTerminateMs = scenario.stopToTerminateMs
      summary.cachePutStable = scenario.cachePutStable
    }
    if (action === 'auto-low-confidence') {
      summary.lowConfidence = {
        totalResults: data.results.length,
        lowQuality: data.results.filter((r) => r.quality === 'low-confidence' || r.quality === 'needs-review').length,
        needsReviewPages: data.results.filter((r) => r.needsReviewLines > 0).length,
        needsReviewLines: data.results.reduce((sum, r) => sum + r.needsReviewLines, 0),
        sample: data.results.map((r) => ({
          pageIndex: r.pageIndex,
          quality: r.quality,
          pageConfidence: r.pageConfidence,
          needsReviewLines: r.needsReviewLines,
          warnings: r.warnings,
        })),
      }
    }
    return summary
  } finally {
    await closeTarget(browserCdp, target.id)
  }
}

async function main() {
  const chrome = await launchChrome()
  const tempDir = await mkdtemp(join(tmpdir(), 'ws-ocr-qa-'))
  try {
    const files = await makePdfFixtures(tempDir)
    const { server, port } = await startServer(tempDir, files)
    const scenarios = [
      {
        name: 'auto40',
        fileKey: 'scan40.pdf',
        refName: 'scan40.pdf',
        action: 'auto',
        expectedPages: 40,
      },
      {
        name: 'manual100',
        fileKey: 'scan100-force.pdf',
        refName: 'scan100-force.pdf',
        action: 'manual',
        expectedPages: 100,
      },
      {
        name: 'cacheHit40',
        fileKey: 'scan40.pdf',
        refName: 'scan40.pdf',
        action: 'cache-hit',
        expectedPages: 40,
      },
      {
        name: 'stop',
        fileKey: 'scan40.pdf',
        refName: 'scan40.pdf',
        action: 'stop',
        expectedPages: 40,
      },
      {
        name: 'errorRecovery',
        fileKey: 'scan8.pdf',
        refName: 'scan8.pdf',
        action: 'auto-error',
        expectedPages: 8,
        config: { failFirstRecognize: true },
      },
      {
        name: 'setupFail',
        fileKey: 'scan8.pdf',
        refName: 'scan8.pdf',
        action: 'setup-fail',
        expectedPages: 8,
        config: { failWorkerConstructor: true },
      },
      {
        name: 'lowConfidence',
        fileKey: 'blurred.pdf',
        refName: 'blurred.pdf',
        action: 'auto-low-confidence',
        expectedPages: 3,
      },
    ]
    const results = {}
    for (const scenario of scenarios) {
      if (only && !only.has(scenario.name)) continue
      process.stdout.write(`\n▶ ${scenario.name} ...\n`)
      const result = await runScenario({ port, browserCdp: chrome.browserCdp, ...scenario, files })
      results[scenario.name] = result
      console.log(
        JSON.stringify(
          {
            name: result.name,
            totals: result.totals,
            timing: result.timing,
            memory: result.memory,
            ...(result.stopToTerminateMs !== undefined
              ? { stopToTerminateMs: result.stopToTerminateMs, cachePutStable: result.cachePutStable }
              : {}),
            ...(result.lowConfidence ? { lowConfidence: result.lowConfidence } : {}),
          },
          null,
          2,
        ),
      )
    }
    const report = {
      generatedAt: new Date().toISOString(),
      chromePath: chrome.chromePath,
      chromeVersion: chrome.version.Browser ?? null,
      platform: process.platform,
      node: process.version,
      fixtures: Object.fromEntries(
        Object.entries(files).map(([name, file]) => [name, { size: file.size, hash: file.hash }]),
      ),
      scenarios: results,
    }
    if (outFile) {
      await mkdir(dirname(resolve(outFile)), { recursive: true })
      await writeFile(resolve(outFile), JSON.stringify(report, null, 2))
      console.log(`\n结果写入：${resolve(outFile)}`)
    }
    server.close()
  } finally {
    chrome.browserCdp.ws.close()
    chrome.child.kill()
    await rm(chrome.userDataDir, { recursive: true, force: true }).catch(() => undefined)
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

await main()
