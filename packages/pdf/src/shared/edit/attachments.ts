// ─── PDF 附件：读取 / 提取 / 添加 / 删除（pdf-lib） ──────────────────
//
// 附件是 PDF 的 /Names → /EmbeddedFiles 名字树（和可选的 /AF 关联文件数组）。
// pdf-lib 的 attach() 会往同一棵树里追加，但没有读/删 API；这里补上：
//   - 扁平化任意 NameTree（Names 或 Kids）后列出；
//   - 删除时同时清 /AF 与文件流对象，避免“删了但字节还在”；
//   - 同名添加视为替换。

import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFString,
  decodePDFRawStream,
} from 'pdf-lib'

export interface AttachmentMeta {
  name: string
  size: number
  description?: string
  mimeType?: string
}

export interface AttachmentAdd {
  name: string
  bytes: Uint8Array
  mimeType?: string
  description?: string
}

export interface AttachmentOps {
  add?: AttachmentAdd[]
  remove?: string[]
}

export interface AttachmentReport {
  added: number
  removed: number
  warnings: string[]
}

interface Entry {
  name: string
  key: PDFHexString | PDFString
  ref: PDFRef
  spec: PDFDict
}

const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024

function decodeName(value: unknown): string {
  if (value instanceof PDFHexString || value instanceof PDFString) return value.decodeText()
  return value === undefined ? '' : String(value)
}

function dictionaryOf(doc: PDFDocument, value: unknown): PDFDict | undefined {
  if (!value) return undefined
  return value instanceof PDFDict ? value : doc.context.lookup(value as never, PDFDict)
}

function walkNameTree(doc: PDFDocument, node: PDFDict, out: Entry[]): void {
  const names = node.has(PDFName.of('Names')) ? node.lookup(PDFName.of('Names'), PDFArray) : undefined
  if (names) {
    for (let index = 0; index + 1 < names.size(); index += 2) {
      const key = names.get(index)
      const ref = names.get(index + 1)
      if (!(key instanceof PDFHexString) && !(key instanceof PDFString)) continue
      const spec = dictionaryOf(doc, ref)
      if (!spec) continue
      out.push({
        name: decodeName(key) || `attachment-${index}`,
        key,
        ref: ref as Entry['ref'],
        spec,
      })
    }
  }
  const kids = node.has(PDFName.of('Kids')) ? node.lookup(PDFName.of('Kids'), PDFArray) : undefined
  if (kids) {
    for (let index = 0; index < kids.size(); index += 1) {
      const child = dictionaryOf(doc, kids.get(index))
      if (child) walkNameTree(doc, child, out)
    }
  }
}

/** 列出全部附件（不读取附件正文，只读名字树与文件流参数）。 */
export function readAttachmentsOf(doc: PDFDocument): AttachmentMeta[] {
  const names = doc.catalog.has(PDFName.of('Names'))
    ? doc.catalog.lookup(PDFName.of('Names'), PDFDict)
    : undefined
  const embedded =
    names?.has(PDFName.of('EmbeddedFiles'))
      ? names.lookup(PDFName.of('EmbeddedFiles'), PDFDict)
      : undefined
  if (!embedded) return []
  const entries: Entry[] = []
  walkNameTree(doc, embedded, entries)
  return entries.map((entry) => metaOf(doc, entry))
}

function metaOf(doc: PDFDocument, entry: Entry): AttachmentMeta {
  const spec = entry.spec
  const description = decodeName(spec.lookup(PDFName.of('Desc'))) || undefined
  const file = spec.lookup(PDFName.of('UF')) ?? spec.lookup(PDFName.of('F'))
  const name = decodeName(file) || entry.name
  const ef = spec.has(PDFName.of('EF')) ? spec.lookup(PDFName.of('EF'), PDFDict) : undefined
  const streamRef = ef?.get(PDFName.of('F')) ?? ef?.get(PDFName.of('UF'))
  let size = 0
  let mimeType: string | undefined
  if (streamRef) {
    const stream = doc.context.lookup(streamRef)
    if (stream instanceof PDFRawStream) {
      const params = stream.dict.has(PDFName.of('Params'))
        ? stream.dict.lookup(PDFName.of('Params'), PDFDict)
        : undefined
      const sizeValue = params?.lookup(PDFName.of('Size'))
      if (sizeValue instanceof PDFNumber) size = sizeValue.asNumber()
      else {
        try {
          size = decodePDFRawStream(stream).decode().byteLength
        } catch {
          size = stream.getContentsSize()
        }
      }
      const subtype = stream.dict.lookup(PDFName.of('Subtype'))
      if (subtype instanceof PDFName) mimeType = subtype.decodeText()
    }
  }
  return {
    name,
    size,
    ...(description ? { description } : {}),
    ...(mimeType ? { mimeType } : {}),
  }
}

export async function readAttachments(bytes: Uint8Array): Promise<AttachmentMeta[]> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })
  return readAttachmentsOf(doc)
}

/** 提取一个附件的原始字节；找不到或不是 EmbeddedFile 返回 null。 */
export async function extractAttachment(
  bytes: Uint8Array,
  name: string,
): Promise<Uint8Array | null> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })
  const names = doc.catalog.has(PDFName.of('Names'))
    ? doc.catalog.lookup(PDFName.of('Names'), PDFDict)
    : undefined
  const embedded =
    names?.has(PDFName.of('EmbeddedFiles'))
      ? names.lookup(PDFName.of('EmbeddedFiles'), PDFDict)
      : undefined
  if (!embedded) return null
  const entries: Entry[] = []
  walkNameTree(doc, embedded, entries)
  const entry = entries.find((item) => {
    const file = entryNameOf(item)
    return file === name || item.name === name
  })
  if (!entry) return null
  const ef = entry.spec.has(PDFName.of('EF'))
    ? entry.spec.lookup(PDFName.of('EF'), PDFDict)
    : undefined
  const streamRef = ef?.get(PDFName.of('F')) ?? ef?.get(PDFName.of('UF'))
  if (!streamRef) return null
  const stream = doc.context.lookup(streamRef)
  if (!(stream instanceof PDFRawStream)) return null
  try {
    return decodePDFRawStream(stream).decode()
  } catch {
    return stream.getContents()
  }
}

function entryNameOf(entry: Entry): string {
  const file = entry.spec.lookup(PDFName.of('UF')) ?? entry.spec.lookup(PDFName.of('F'))
  return decodeName(file) || entry.name
}

function flattenEmbeddedFiles(doc: PDFDocument, embedded: PDFDict, entries: Entry[]): void {
  const array = doc.context.obj([]) as PDFArray
  for (const entry of entries) {
    array.push(entry.key)
    array.push(entry.ref)
  }
  embedded.set(PDFName.of('Names'), array)
  embedded.delete(PDFName.of('Kids'))
}

function removeFromAssociatedFiles(doc: PDFDocument, refs: Set<string>): void {
  const af = doc.catalog.has(PDFName.of('AF'))
    ? doc.catalog.lookup(PDFName.of('AF'), PDFArray)
    : undefined
  if (!af) return
  for (let index = af.size() - 1; index >= 0; index -= 1) {
    const item = af.get(index)
    if (item && refs.has(item.toString())) af.remove(index)
  }
  if (af.size() === 0) doc.catalog.delete(PDFName.of('AF'))
}

function validateAdd(add: AttachmentAdd, report: AttachmentReport): boolean {
  if (!add.name.trim()) {
    report.warnings.push('attachment: empty name skipped')
    return false
  }
  if (add.bytes.byteLength === 0) {
    report.warnings.push(`${add.name}: empty file skipped`)
    return false
  }
  if (add.bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    report.warnings.push(
      `${add.name}: ${Math.round(add.bytes.byteLength / 1024 / 1024)} MB exceeds the 32 MB limit`,
    )
    return false
  }
  return true
}

/**
 * 应用附件增删。添加同名文件视为替换；删除会同时清 /AF 与文件流对象。
 * 返回的 report 只计数，不抛错（单个附件失败不影响整份 PDF 保存）。
 */
export async function applyAttachmentOps(
  doc: PDFDocument,
  ops: AttachmentOps,
): Promise<AttachmentReport> {
  const report: AttachmentReport = { added: 0, removed: 0, warnings: [] }
  const adds = (ops.add ?? []).filter((add) => validateAdd(add, report))
  const names = doc.catalog.has(PDFName.of('Names'))
    ? doc.catalog.lookup(PDFName.of('Names'), PDFDict)
    : undefined
  const embedded =
    names?.has(PDFName.of('EmbeddedFiles'))
      ? names.lookup(PDFName.of('EmbeddedFiles'), PDFDict)
      : undefined

  if (embedded) {
    const entries: Entry[] = []
    walkNameTree(doc, embedded, entries)
    const removeNames = new Set([...(ops.remove ?? []), ...adds.map((add) => add.name)])
    const kept: Entry[] = []
    const removedRefs = new Set<string>()
    for (const entry of entries) {
      const file = entryNameOf(entry)
      if (!removeNames.has(file) && !removeNames.has(entry.name)) {
        kept.push(entry)
        continue
      }
      removedRefs.add(entry.ref.toString())
      const ef = entry.spec.has(PDFName.of('EF'))
        ? entry.spec.lookup(PDFName.of('EF'), PDFDict)
        : undefined
      const streamRef = ef?.get(PDFName.of('F')) ?? ef?.get(PDFName.of('UF'))
      if (streamRef) {
        try {
          doc.context.delete(streamRef as PDFRef)
        } catch {
          /* 已经被别的结构引用时保留 */
        }
      }
      try {
        doc.context.delete(entry.ref)
      } catch {
        /* 同上 */
      }
      report.removed += 1
    }
    flattenEmbeddedFiles(doc, embedded, kept)
    removeFromAssociatedFiles(doc, removedRefs)
  }

  for (const add of adds) {
    try {
      await doc.attach(add.bytes, add.name, {
        ...(add.mimeType ? { mimeType: add.mimeType } : {}),
        ...(add.description ? { description: add.description } : {}),
      })
      report.added += 1
    } catch (error) {
      report.warnings.push(
        `${add.name}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return report
}

export { MAX_ATTACHMENT_BYTES }
