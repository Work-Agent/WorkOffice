/**
 * Video file assembly for the in-page export fallback.
 *
 * The upstream encoder writes chunks with byte offsets (out-of-order writes are
 * legal). With no host file-stream API we buffer them here and hand the finished
 * file to a download; both the offset math and the name fallback are pure so they
 * can be tested without DOM/WebCodecs.
 */

export interface VideoChunk {
  position: number
  data: Uint8Array
}

/** File name from the export path; empty/odd paths fall back to `slides.mp4`. */
export function videoFileName(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? ''
  return name || 'slides.mp4'
}

/** Concatenate position-addressed chunks into one buffer (later chunks win on overlap). */
export function assembleVideo(chunks: readonly VideoChunk[]): Uint8Array<ArrayBuffer> {
  let size = 0
  for (const chunk of chunks) size = Math.max(size, chunk.position + chunk.data.byteLength)
  const bytes = new Uint8Array(size)
  for (const chunk of chunks) bytes.set(chunk.data, chunk.position)
  return bytes
}
