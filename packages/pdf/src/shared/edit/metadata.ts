// ─── 文档属性（标题 / 作者 / 主题 / 关键词 / 创建者） ────────────────

export interface DocMetadata {
  title?: string
  author?: string
  subject?: string
  keywords?: string[]
  creator?: string
  producer?: string
}

export interface MetadataFormState {
  title: string
  author: string
  subject: string
  keywords: string
  creator: string
}

export const MAX_METADATA_CHARS = 1024

export function splitKeywords(value: string): string[] {
  return value
    .split(/[,;，；\n]+/)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 64)
}

export function metadataOf(form: MetadataFormState): DocMetadata {
  const clip = (value: string): string | undefined => {
    const trimmed = value.trim()
    return trimmed ? trimmed.slice(0, MAX_METADATA_CHARS) : undefined
  }
  const keywords = splitKeywords(form.keywords)
  const out: DocMetadata = {}
  const title = clip(form.title)
  const author = clip(form.author)
  const subject = clip(form.subject)
  const creator = clip(form.creator)
  if (title) out.title = title
  if (author) out.author = author
  if (subject) out.subject = subject
  if (creator) out.creator = creator
  if (keywords.length > 0) out.keywords = keywords
  return out
}

export function metadataFormOf(
  meta: { title?: string | null; author?: string | null } = {},
): MetadataFormState {
  return {
    title: meta.title ?? '',
    author: meta.author ?? '',
    subject: '',
    keywords: '',
    creator: 'WorkStudio',
  }
}
