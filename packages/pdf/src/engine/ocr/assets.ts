import { existsSync } from 'node:fs'
import { OCR_LANGUAGES } from '../../shared/ocr-text'

export const OFFLINE_OCR = 'tesseract-wasm'

export function offlineOcrAssets(dist: URL) {
  const models = new URL('page/assets/ocr/', dist)
  return {
    pdfium: new URL('ocr/pdfium.wasm', dist),
    core: new URL('tesseract-core-lstm.wasm.js', models),
    languages: OCR_LANGUAGES.map((lang) => ({ lang, path: new URL(`${lang}.traineddata.gz`, models) })),
  }
}

export function hasOfflineOcr(dist: URL): boolean {
  const { pdfium, core, languages } = offlineOcrAssets(dist)
  return existsSync(pdfium) && existsSync(core) && languages.every(({ path }) => existsSync(path))
}
