/** 文件大小的人类可读形式（sidecar / 页脚共用）。 */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '?'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${unit === 0 ? value : value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

export function markdownTable(text: string): string {
  const rows = text.split('\n').map((row) => row.split('\t'))
  const columns = rows[0]?.length ?? 0
  if (columns < 2) return text
  const line = (row: string[]) =>
    '| ' + row.map((cell) => cell.replace(/\\/g, '\\\\').replace(/\|/g, '\\|')).join(' | ') + ' |'
  return [line(rows[0]!), line(Array<string>(columns).fill('---')), ...rows.slice(1).map(line)].join('\n')
}
