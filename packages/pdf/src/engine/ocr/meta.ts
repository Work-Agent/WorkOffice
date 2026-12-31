// ─── 引擎来源 / 渲染元数据（service 与 worker 共用） ────────────────
//
// configHash 只描述产生质量差异的配置（oem / psm / dpi / 预处理 / 语言），
// 不包含绝对路径或密码，保证跨请求 / 跨入口的 variantKey 稳定。

import {
  canonicalJson,
  normalizeLanguages,
  sha256Hex,
  type OcrBackend,
  type OcrEngineMeta,
  type OcrRenderMeta,
} from '../../shared/ocr-contract'

export interface OcrRenderOverrides {
  adaptiveDpi?: boolean
  preprocess?: 'none' | 'binarize' | string
}

let configuredRender: OcrRenderOverrides = {}

export function configureOcrRenderOptions(options: OcrRenderOverrides): void {
  configuredRender = { ...options }
}

export function currentOcrRenderOptions(): OcrRenderOverrides {
  return { ...configuredRender }
}

function offlineAdaptive(overrides?: OcrRenderOverrides): boolean {
  return (
    overrides?.adaptiveDpi === true ||
    configuredRender.adaptiveDpi === true ||
    process.env['WORKSTUDIO_PDF_OCR_ADAPTIVE_DPI'] === '1'
  )
}

function offlinePreprocess(overrides?: OcrRenderOverrides): string {
  if (offlineAdaptive(overrides)) return 'pdfium-gray-adaptive'
  const value = overrides?.preprocess ?? configuredRender.preprocess
  if (value === 'binarize') return 'gray-binarize'
  const env = process.env['WORKSTUDIO_PDF_OCR_PREPROCESS']?.trim()
  return env === 'binarize' ? 'gray-binarize' : 'pdfium-gray'
}

export function renderMetaFor(backend: OcrBackend, overrides?: OcrRenderOverrides): OcrRenderMeta {
  if (backend === 'tesseract.js') {
    return { maxEdge: 4096, maxPixels: 5_000_000, preprocess: 'renderer-2048' }
  }
  if (backend === 'tesseract-wasm') {
    return {
      scale: 2.5,
      maxPixels: 5_000_000,
      maxEdge: 4096,
      grayscale: true,
      preprocess: offlinePreprocess(overrides),
    }
  }
  if (backend === 'system-cli') {
    return { dpi: 216, preprocess: 'system-cli-tsv' }
  }
  return { preprocess: 'external-command' }
}

export function engineMetaFor(
  backend: OcrBackend,
  languagesInput: readonly string[],
  version?: string,
  overrides?: OcrRenderOverrides,
): { engine: OcrEngineMeta; render: OcrRenderMeta } {
  const languages = normalizeLanguages(languagesInput)
  const render = renderMetaFor(backend, overrides)
  let id: string = backend
  let configHash = ''
  if (backend === 'tesseract.js') {
    id = 'tesseract.js'
    configHash = sha256Hex(
      canonicalJson({ backend, oem: 1, lstm: true, cacheMethod: 'none', languages }),
    )
  } else if (backend === 'tesseract-wasm') {
    id = 'tesseract-wasm'
    configHash = sha256Hex(
      canonicalJson({
        backend,
        oem: 1,
        lstm: true,
        scale: 2.5,
        maxPixels: 5_000_000,
        maxEdge: 4096,
        grayscale: true,
        preprocess: render.preprocess ?? 'pdfium-gray',
        languages,
      }),
    )
  } else if (backend === 'system-cli') {
    id = 'system-cli'
    configHash = sha256Hex(
      canonicalJson({ backend, psm: 3, dpi: 216, languages }),
    )
  } else {
    const command = process.env['WORKSTUDIO_PDF_OCR_CMD'] ?? ''
    id = command.trim().startsWith('[')
      ? `external:${firstArgv(command)}`
      : `external:${command.trim().split(/\s+/)[0] ?? 'command'}`
    configHash = sha256Hex(
      canonicalJson({ backend, protocol: 1, command: command.trim(), languages }),
    )
  }
  const capabilities = {
    wordConfidence: backend === 'tesseract.js' || backend === 'tesseract-wasm',
    lineConfidence: true,
    pageConfidence: true,
    paperShare: backend === 'external',
    version: true,
    configurableDpi: false,
  }
  return {
    engine: {
      id,
      backend,
      ...(version ? { version } : {}),
      languages,
      configHash,
      capabilities,
    },
    render,
  }
}

function firstArgv(command: string): string {
  try {
    const parsed = JSON.parse(command) as unknown
    if (Array.isArray(parsed) && typeof parsed[0] === 'string') return parsed[0]
  } catch {
    /* fall through */
  }
  return 'command'
}

/** 与 engine/index.ts distRoot 注入解耦的默认路径（测试可注入）。 */
let distRootUrl: URL | null = null

export function setOcrDistRoot(url: URL): void {
  distRootUrl = url
}

export function ocrDistRoot(): URL {
  return distRootUrl ?? new URL('./', import.meta.url)
}
