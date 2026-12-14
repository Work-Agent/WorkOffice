// Only these browser OCR assets are copied into the viewer bundle.
export const ocrAssets = [
  ['tesseract.js', 'dist/worker.min.js', 'worker.min.js'],
  ['tesseract.js', 'dist/worker.min.js.LICENSE.txt', 'worker.min.js.LICENSE.txt'],
  ['tesseract.js', 'LICENSE.md', 'tesseract-js-LICENSE.md'],
  ['tesseract.js-core', 'tesseract-core-lstm.wasm.js', 'tesseract-core-lstm.wasm.js'],
  ['tesseract.js-core', 'LICENSE', 'tesseract-core-LICENSE.txt'],
  ['@tesseract.js-data/chi_sim', '4.0.0_best_int/chi_sim.traineddata.gz', 'chi_sim.traineddata.gz'],
  ['@tesseract.js-data/eng', '4.0.0_best_int/eng.traineddata.gz', 'eng.traineddata.gz'],
]

export const ocrNotices = [
  ['ocr-NOTICE.txt', 'NOTICE.txt'],
  ['ocr-core-third-party.txt', 'core-third-party.txt'],
]

export const pdfiumAssets = [
  ['dist/pdfium.wasm', 'pdfium.wasm'],
  ['LICENSE', 'embedpdf-LICENSE.txt'],
  ['LICENSE.pdfium', 'pdfium-LICENSE.txt'],
]

// Text-edit font subsetting (CJK / new glyphs) runs in the engine.
export const textEditAssets = [
  ['harfbuzzjs', 'hb-subset.wasm', 'hb-subset.wasm'],
  ['harfbuzzjs', 'LICENSE', 'harfbuzz-LICENSE.txt'],
]
