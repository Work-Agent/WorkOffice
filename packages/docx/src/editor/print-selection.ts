/**
 * Print only the current editor selection.
 *
 * The pagination preview is the normal print source; a selection is not a
 * page range, so this builds a temporary print-only block from the DOM
 * fragment under the native selection, keeps the document's styles (the block
 * stays in the same document), and prints through the existing host bridge.
 * The app is hidden only inside `@media print`, so nothing on screen changes.
 */
export function hasSelectionForPrint(selection: { empty: boolean }): boolean {
  return !selection.empty
}

export async function printSelection(
  print: () => Promise<{ ok: boolean; error?: string }>,
): Promise<{ ok: boolean; error?: string }> {
  const native = window.getSelection()
  if (!native || native.rangeCount === 0 || native.isCollapsed) {
    return { ok: false, error: 'no-selection' }
  }
  const range = native.getRangeAt(0)
  const fragment = range.cloneContents()
  const host = document.createElement('div')
  host.className = 'ws-print-selection app doc-page'
  const block = document.createElement('div')
  block.className = 'ws-print-selection-block'
  block.append(fragment)
  host.append(block)

  const style = document.createElement('style')
  style.dataset.wsPrintSelection = ''
  style.textContent = `
@media print {
  body > :not(.ws-print-selection):not(style):not(link) { display: none !important; }
  .ws-print-selection {
    display: block !important;
    position: static !important;
    width: auto !important;
    min-height: 0 !important;
    margin: 0 !important;
    padding: 0 !important;
    background: #fff !important;
    box-shadow: none !important;
    color: #000 !important;
  }
  .ws-print-selection-block { white-space: pre-wrap; overflow-wrap: anywhere; }
  .ws-print-selection .doc-fmt-mark,
  .ws-print-selection .doc-sectbreak-label,
  .ws-print-selection [contenteditable='false'] { display: none !important; }
}
`
  document.head.append(style)
  document.body.append(host)
  try {
    const result = await print()
    return result
  } finally {
    host.remove()
    style.remove()
  }
}
