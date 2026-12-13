// 页面里没有 node:zlib：用 fflate 的同名算法顶上（引擎的图内嵌工作簿读取要用）。
import {
  deflateSync as fflateDeflateSync,
  inflateSync as fflateInflateRawSync,
  unzlibSync,
} from 'fflate'

export function deflateSync(data: Uint8Array): Uint8Array {
  return fflateDeflateSync(data)
}

/** zlib 包装（带 78 xx 头）：与 node:zlib 的 inflateSync 同口径 */
export function inflateSync(data: Uint8Array): Uint8Array {
  return unzlibSync(data)
}

/** 裸 deflate：图表内嵌工作簿（zip 请求）走这条 */
export function inflateRawSync(data: Uint8Array): Uint8Array {
  return fflateInflateRawSync(data)
}
