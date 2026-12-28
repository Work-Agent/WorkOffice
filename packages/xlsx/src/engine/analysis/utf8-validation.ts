// B1.1: 无字符串分配的严格 UTF-8 校验（与 TextDecoder fatal 的接受/拒绝集合一致）。
//
// 关键语义：按“每个 cell 独立”校验，不能把多个 cell 拼接后只校验一次——
// 否则一个多字节字符跨越 cell 边界会被错误接受。此函数只扫描字节，不创建
// JS String，也不调用 TextDecoder。

export function isValidUtf8Span(bytes: Uint8Array, start: number, end: number): boolean {
  if (
    !(bytes instanceof Uint8Array) ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start ||
    end > bytes.byteLength
  )
    return false
  let i = start
  while (i < end) {
    const b0 = bytes[i]!
    if (b0 < 0x80) {
      i += 1
      continue
    }
    if (b0 < 0xc2) return false // continuation byte / overlong 2-byte 前导
    if (b0 <= 0xdf) {
      if (i + 1 >= end) return false
      const b1 = bytes[i + 1]!
      if ((b1 & 0xc0) !== 0x80) return false
      i += 2
      continue
    }
    if (b0 <= 0xef) {
      if (i + 2 >= end) return false
      const b1 = bytes[i + 1]!
      const b2 = bytes[i + 2]!
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return false
      if (b0 === 0xe0 && b1 < 0xa0) return false // overlong 3-byte
      if (b0 === 0xed && b1 >= 0xa0) return false // UTF-16 surrogate
      i += 3
      continue
    }
    if (b0 <= 0xf4) {
      if (i + 3 >= end) return false
      const b1 = bytes[i + 1]!
      const b2 = bytes[i + 2]!
      const b3 = bytes[i + 3]!
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80)
        return false
      if (b0 === 0xf0 && b1 < 0x90) return false // overlong 4-byte
      if (b0 === 0xf4 && b1 >= 0x90) return false // > U+10FFFF
      i += 4
      continue
    }
    return false // 0xF5..0xFF
  }
  return true
}
