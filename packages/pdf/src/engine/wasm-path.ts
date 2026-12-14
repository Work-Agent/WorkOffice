// GenOffice main 的 wasm 路径在 Electron 里走 node_modules / Resources；
// 插件引擎是自包含 bundle，wasm 由 scripts/build.mjs 复制到 dist/ocr。
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

function resolveWasm(file: string): string {
  const here = dirname(fileURLToPath(import.meta.url))
  for (const candidate of [
    join(here, 'ocr', file),
    join(here, '..', 'ocr', file),
    join(process.cwd(), 'dist', 'ocr', file),
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return join(here, '..', 'ocr', file)
}

export function pdfiumWasmPath(): string {
  return resolveWasm('pdfium.wasm')
}

export function hbSubsetWasmPath(): string {
  return resolveWasm('hb-subset.wasm')
}
