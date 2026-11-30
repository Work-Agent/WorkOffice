/** Persisted "check spelling as you type" toggle (Review → Spelling).
 * Drives the native Chromium checker's red squiggle on the document body and
 * the header/footer edit surfaces; on by default, matching Word.
 *
 * 插件设置页也能改这一项：页面把设置写进 localStorage 后派发
 * `aidocs:spellcheck`，编辑器订阅后即时生效。 */
export const SPELLCHECK_KEY = 'aidocs.spellcheck'
export const SPELLCHECK_EVENT = 'aidocs:spellcheck'

export function spellcheckEnabled(): boolean {
  return localStorage.getItem(SPELLCHECK_KEY) !== '0'
}

export function setSpellcheckEnabled(on: boolean): void {
  try {
    localStorage.setItem(SPELLCHECK_KEY, on ? '1' : '0')
  } catch {
    /* storage unavailable: the choice just doesn't persist */
  }
  globalThis.dispatchEvent?.(new Event(SPELLCHECK_EVENT))
}

export function subscribeSpellcheck(listener: () => void): () => void {
  window.addEventListener(SPELLCHECK_EVENT, listener)
  window.addEventListener('storage', listener)
  return () => {
    window.removeEventListener(SPELLCHECK_EVENT, listener)
    window.removeEventListener('storage', listener)
  }
}
