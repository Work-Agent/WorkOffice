const A1 = /^[A-Z]{1,3}[1-9]\d{0,6}(?::[A-Z]{1,3}[1-9]\d{0,6})?$/i

export function cellLocator(sheet: string, range: string): string {
  return 'xlsx:cell:' + encodeURIComponent(sheet) + '!' + range
}

export function cellTarget(locator: string): { sheet: string; range: string } | null {
  const parts = /^xlsx:cell:(.+)!([^!]+)$/.exec(locator)
  if (!parts || !A1.test(parts[2]!)) return null
  try {
    return { sheet: decodeURIComponent(parts[1]!), range: parts[2]!.toUpperCase() }
  } catch {
    return null
  }
}
