// ─── OCR 引擎解析 ──────────────────────────────────────────────────
// 顺序：显式外部命令 → 插件离线引擎 → 系统 tesseract + 光栅化器。
// 所有探测结果进程内缓存；测试 / 设置变更可 resetOcrCache()。

import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OcrAvailability, OcrBox, OcrEngine, OcrPageInput, OcrPageResult } from './types'
import { OFFLINE_OCR } from './assets'

const OCR_TIMEOUT_MS = 30_000
const MAX_OCR_OUTPUT = 16 * 1024 * 1024

interface CachedResolution {
  availability: OcrAvailability
  engine: OcrEngine | null
}

let cached: CachedResolution | null = null
let cachedKey = ''

export function resetOcrCache(): void {
  cached = null
  cachedKey = ''
}

function parseCommand(value: string): string[] | null {
  const text = value.trim()
  if (!text) return null
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text) as unknown
      return Array.isArray(parsed) && parsed.every((part) => typeof part === 'string')
        ? (parsed as string[])
        : null
    } catch {
      return null
    }
  }
  return text.split(/\s+/).filter(Boolean)
}

function commandExists(command: string): boolean {
  const result = spawnSync(command, ['--version'], {
    timeout: 1500,
    windowsHide: true,
    stdio: 'ignore',
  })
  return !(result.error && (result.error as NodeJS.ErrnoException).code === 'ENOENT')
}

const versionCache = new Map<string, string | undefined>()

function commandVersion(command: string): string | undefined {
  if (versionCache.has(command)) return versionCache.get(command)
  let version: string | undefined
  try {
    const result = spawnSync(command, ['--version'], {
      timeout: 1500,
      windowsHide: true,
      encoding: 'utf8',
    })
    const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim()
    version = text.split(/\r?\n/)[0]?.trim() || undefined
  } catch {
    version = undefined
  }
  versionCache.set(command, version)
  return version
}

function run(
  command: string,
  args: string[],
  options: { input?: string; timeoutMs?: number } = {},
): Promise<{ stdout: string; code: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(() => reject(new Error(`OCR 超时：${command}`)))
    }, options.timeoutMs ?? OCR_TIMEOUT_MS)
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.length > MAX_OCR_OUTPUT) {
        child.kill()
        finish(() => reject(new Error('OCR 输出超过 16 MB')))
      }
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk.slice(0, 4096)
    })
    child.once('error', (error) => finish(() => reject(error)))
    child.once('close', (code) => {
      finish(() => resolve({ stdout, code: code ?? 1 }))
      if ((code ?? 1) !== 0) {
        // stderr 只作为内部错误信息，不直接回给 agent
        void stderr
      }
    })
    if (options.input !== undefined) child.stdin?.end(options.input)
    else child.stdin?.end()
  })
}

function externalEngine(argv: string[]): OcrEngine {
  return {
    id: `external:${argv[0]}`,
    async recognize(input: OcrPageInput): Promise<OcrPageResult | null> {
      const payload = JSON.stringify(input)
      const { stdout, code } = await run(argv[0]!, argv.slice(1), { input: payload })
      if (code !== 0) throw new Error(`外部 OCR 命令退出：${code}`)
      const parsed = JSON.parse(stdout) as Partial<OcrPageResult>
      if (!Array.isArray(parsed.lines)) throw new Error('外部 OCR 输出缺少 lines')
      const extra = parsed as {
        version?: unknown
        modelVersion?: unknown
        render?: unknown
      }
      const render = sanitizeExternalRender(extra.render)
      return {
        engine: typeof parsed.engine === 'string' ? parsed.engine : `external:${argv[0]}`,
        ...(typeof extra.version === 'string' ? { version: extra.version } : {}),
        ...(typeof extra.modelVersion === 'string' ? { modelVersion: extra.modelVersion } : {}),
        ...(render ? { render } : {}),
        lines: parsed.lines.filter(isLine),
        ...(typeof parsed.paperShare === 'number' ? { paperShare: parsed.paperShare } : {}),
      }
    },
  }
}

function sanitizeExternalRender(value: unknown): OcrPageResult['render'] | undefined {
  if (!value || typeof value !== 'object') return undefined
  const input = value as Record<string, unknown>
  const render: NonNullable<OcrPageResult['render']> = {}
  const numbers = ['dpi', 'scale', 'maxEdge', 'maxPixels'] as const
  for (const key of numbers) {
    const n = input[key]
    if (typeof n === 'number' && Number.isFinite(n) && n >= 0) render[key] = n
  }
  for (const key of ['grayscale'] as const) {
    if (typeof input[key] === 'boolean') render[key] = input[key] as boolean
  }
  if (typeof input['preprocess'] === 'string' && input['preprocess'].trim()) {
    render.preprocess = input['preprocess'].trim().slice(0, 80)
  }
  return Object.keys(render).length > 0 ? render : undefined
}

function isLine(value: unknown): value is OcrBox {
  if (!value || typeof value !== 'object') return false
  const line = value as Partial<OcrBox>
  return (
    typeof line.text === 'string' &&
    Array.isArray(line.box) &&
    line.box.length === 4 &&
    line.box.every((n) => typeof n === 'number')
  )
}

function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return { width: view.getUint32(16), height: view.getUint32(20) }
}

async function rasterize(input: OcrPageInput): Promise<{ png: Uint8Array; width: number; height: number }> {
  const dir = await mkdtemp(join(tmpdir(), 'ws-pdf-ocr-'))
  try {
    const out = join(dir, 'page.png')
    const page = String(input.page)
    const password = input.password
    const attempts: Array<{ command: string; args: string[] }> = [
      {
        command: 'pdftoppm',
        args: [
          '-f',
          page,
          '-l',
          page,
          '-r',
          '216',
          '-png',
          '-singlefile',
          ...(password ? ['-upw', password] : []),
          input.pdfPath,
          join(dir, 'page'),
        ],
      },
      {
        command: 'mutool',
        args: [
          'draw',
          '-r',
          '216',
          '-o',
          out,
          ...(password ? ['-p', password] : []),
          input.pdfPath,
          page,
        ],
      },
      {
        command: 'gs',
        args: [
          '-q',
          '-dNOPAUSE',
          '-dBATCH',
          '-sDEVICE=png16m',
          '-r216',
          ...(password ? [`-sPDFPassword=${password}`] : []),
          `-dFirstPage=${page}`,
          `-dLastPage=${page}`,
          `-sOutputFile=${out}`,
          input.pdfPath,
        ],
      },
    ]
    let lastError: unknown = null
    for (const attempt of attempts) {
      try {
        const { code } = await run(attempt.command, attempt.args, { timeoutMs: 45_000 })
        if (code !== 0) continue
        const png = new Uint8Array(await readFile(out))
        const size = pngSize(png)
        if (size) return { png, ...size }
      } catch (error) {
        lastError = error
      }
    }
    throw new Error(
      `没有可用的 PDF 光栅化器（安装 poppler/pdftoppm、mutool 或 ghostscript）：${
        lastError instanceof Error ? lastError.message : 'all attempts failed'
      }`,
    )
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function tesseractLangs(input: OcrPageInput): string {
  const fromEnv = process.env['WORKSTUDIO_PDF_OCR_LANGS']?.trim()
  if (fromEnv) return fromEnv
  if (input.langs.length > 0) return input.langs.join('+')
  return 'eng'
}

interface TsvWord {
  line: string
  text: string
  confidence: number
  left: number
  top: number
  width: number
  height: number
}

function parseTesseractTsv(tsv: string): TsvWord[] {
  const words: TsvWord[] = []
  for (const row of tsv.split(/\r?\n/)) {
    const cols = row.split('\t')
    if (cols.length < 12 || cols[0] !== '5') continue
    const text = cols.slice(11).join('\t').trim()
    if (!text) continue
    const confidence = Number(cols[10])
    const left = Number(cols[6])
    const top = Number(cols[7])
    const width = Number(cols[8])
    const height = Number(cols[9])
    if (![left, top, width, height].every(Number.isFinite)) continue
    words.push({
      line: `${cols[2]}:${cols[3]}:${cols[4]}`,
      text,
      confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence / 100)) : 1,
      left,
      top,
      width,
      height,
    })
  }
  return words
}

function tesseractEngine(): OcrEngine {
  return {
    id: 'tesseract',
    async recognize(input: OcrPageInput): Promise<OcrPageResult | null> {
      const { png, width, height } = await rasterize(input)
      const dir = await mkdtemp(join(tmpdir(), 'ws-pdf-ocr-tsv-'))
      try {
        const image = join(dir, 'page.png')
        await writeFile(image, png)
        const langs = tesseractLangs(input)
        let result = await run(
          'tesseract',
          [image, 'stdout', '-l', langs, '--psm', '3', 'tsv'],
          { timeoutMs: OCR_TIMEOUT_MS },
        )
        if (result.code !== 0 && langs !== 'eng') {
          result = await run('tesseract', [image, 'stdout', '-l', 'eng', '--psm', '3', 'tsv'], {
            timeoutMs: OCR_TIMEOUT_MS,
          })
        }
        if (result.code !== 0) throw new Error(`tesseract 退出：${result.code}`)
        const words = parseTesseractTsv(result.stdout)
        const lines = new Map<string, TsvWord[]>()
        for (const word of words) {
          const group = lines.get(word.line) ?? []
          group.push(word)
          lines.set(word.line, group)
        }
        const out: OcrBox[] = []
        for (const group of lines.values()) {
          group.sort((a, b) => a.left - b.left)
          const text = group.map((word) => word.text).join(' ')
          const weight = group.reduce((sum, word) => sum + word.text.length, 0)
          const confidence =
            group.reduce((sum, word) => sum + word.confidence * word.text.length, 0) /
            Math.max(1, weight)
          const x1 = Math.min(...group.map((word) => word.left))
          const x2 = Math.max(...group.map((word) => word.left + word.width))
          const y1 = Math.min(...group.map((word) => word.top))
          const y2 = Math.max(...group.map((word) => word.top + word.height))
          out.push({
            text,
            confidence,
            // image top-left → PDF bottom-left, normalized
            box: [x1 / width, (height - y2) / height, (x2 - x1) / width, (y2 - y1) / height],
          })
        }
        // tesseract 只给词框，没有「纸张/照片」判定；不要用文字墨迹占比冒充
        // paperShare，否则稀疏正文页会被误判为 not-a-document。门控改用置信度 + 覆盖率。
        const version = commandVersion('tesseract')
        return { engine: 'tesseract', ...(version ? { version } : {}), lines: out }
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
    },
  }
}

export function resolveOcr(offline = false): CachedResolution {
  const command = process.env['WORKSTUDIO_PDF_OCR_CMD']
  const key = `${offline}:${command ?? ''}`
  if (cached && cachedKey === key) return cached
  cached = null
  cachedKey = key
  if (command) {
    const argv = parseCommand(command)
    if (argv && argv.length > 0) {
      cached = {
        availability: { available: true, engine: `external:${argv[0]}` },
        engine: externalEngine(argv),
      }
      return cached
    }
    cached = {
      availability: {
        available: false,
        engine: null,
        reason: 'WORKSTUDIO_PDF_OCR_CMD 不是合法的命令 / JSON argv 数组',
      },
      engine: null,
    }
    return cached
  }
  if (offline) {
    cached = { availability: { available: true, engine: OFFLINE_OCR }, engine: null }
    return cached
  }
  const hasTesseract = commandExists('tesseract')
  const hasRaster =
    commandExists('pdftoppm') || commandExists('mutool') || commandExists('gs')
  if (hasTesseract && hasRaster) {
    cached = { availability: { available: true, engine: 'tesseract' }, engine: tesseractEngine() }
    return cached
  }
  cached = {
    availability: {
      available: false,
      engine: null,
      reason: !hasTesseract
        ? '未找到系统 tesseract；安装后重试或设置 WORKSTUDIO_PDF_OCR_CMD'
        : '未找到 PDF 光栅化器（pdftoppm / mutool / gs）',
    },
    engine: null,
  }
  return cached
}

export function ocrAvailability(offline = false): OcrAvailability {
  return resolveOcr(offline).availability
}
