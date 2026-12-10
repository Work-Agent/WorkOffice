export function slideTarget(locator: string): number | null {
  const match = /#s:(\d+)$/.exec(locator)
  const index = Number(match?.[1])
  return Number.isSafeInteger(index) && index >= 0 ? index : null
}
