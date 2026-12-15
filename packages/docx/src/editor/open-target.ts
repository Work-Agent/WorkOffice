/**
 * 页面打开的是哪份文档：页面 URL 上的 `ref` 才是本页的身份。
 *
 * 宿主的 `consumePendingOpenDocx()` 是「待打开」队列（Finder/启动传参、以及宿主建的新标签），
 * 两个新文档同时启动时，这一格可能把**另一个文档**的打开结果交到这个页面手里。
 * 页面若照单全收，就会出现：标签标题是「新建文档2.docx」，加载、编辑、保存的却都是文档1——
 * 一次写入两份文档都变、而按 ref 读回来又是旧内容（自检看着“没改”）。
 *
 * 这里只做一件事：把宿主交来的 pending 与页面 ref 比一比，对不上就不加载它。
 */

/** 页面 ref 指向的本机路径：`file:` URL 解出路径，裸路径原样（非本地 ref 返回 null） */
export function localPathOfRef(ref: string): string | null {
  const raw = ref.trim()
  if (!raw) return null
  if (raw.startsWith('file:')) {
    try {
      const url = new URL(raw)
      // file:///C:/a/b.docx → /C:/a/b.docx（Windows 去掉打头斜杠）；POSIX 保持原样
      const path = decodeURIComponent(url.pathname)
      return /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path
    } catch {
      return null
    }
  }
  if (/^[A-Za-z]:[\\/]/.test(raw)) return raw
  if (/^[A-Za-z][A-Za-z0-9+.-]+:/.test(raw)) return null
  return raw
}

/** 比较用的归一化：统一斜杠、去尾斜杠、去掉 file: URL / Windows 盘符前的打头斜杠、忽略大小写 */
export function normalizeLocalPath(path: string): string {
  // file: URL 先解回本机路径：`file:///C:/a.docx` 的 pathname 是 `/C:/a.docx`，
  // 只删 `file://` 会留下 `/c:/a.docx`，与 `C:/a.docx` 比不了。
  const local = localPathOfRef(path) ?? path
  const decoded = decodeURIComponent(local.trim())
  return decoded
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .replace(/^\/(?=[A-Za-z]:\/)/, '')
    .toLowerCase()
}

/**
 * 宿主交来的 pending 打开结果是不是本页 ref 指的那份文档。
 * 任一边拿不到本地路径（非本地 ref、空路径）时无从比较，按「是」处理以免挡住正常打开。
 */
export function pendingMatchesRef(pendingPath: string | null | undefined, ref: string | null): boolean {
  if (!pendingPath || !ref) return true
  const refPath = localPathOfRef(ref)
  if (!refPath) return true
  return normalizeLocalPath(pendingPath) === normalizeLocalPath(refPath)
}
