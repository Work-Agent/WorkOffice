export interface SearchSegment {
  locator: string
  text: string
}

export interface SearchProjectionOptions {
  limit?: number
  offset?: number
  searchIndex?: boolean
}

export function searchProjection(segments: Iterable<SearchSegment>) {
  const kept: SearchSegment[] = []
  let chars = 0
  for (const segment of segments) {
    if (!segment.text.trim()) continue
    if (chars + segment.text.length > 8_000_000 || kept.length >= 250_000) {
      return { segments: kept, partial: true }
    }
    kept.push(segment)
    chars += segment.text.length
  }
  return { segments: kept, partial: false }
}
