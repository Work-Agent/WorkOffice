/**
 * Translation shards from upstream may predate or extend the fork's key set
 * (AI keys removed, fork-only keys added). Keep every key we render and fall
 * back to English where the shard has no translation, so a missing key is
 * never a runtime hole or a type error.
 */
export function withFallback<T extends Record<string, string>>(
  shard: Record<string, string>,
  base: T,
): T {
  const out = {} as Record<string, string>
  for (const key of Object.keys(base)) out[key] = shard[key] ?? base[key]
  return out as T
}
