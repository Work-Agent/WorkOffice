declare module '@pdf/main/text-edit' {
  export interface VendorTextEditSkipped {
    pageIndex: number
    oldText: string
    reason: string
  }

  export function applyTextEdits(
    bytes: Uint8Array,
    edits: unknown[],
  ): Promise<{ bytes: Uint8Array; skipped: VendorTextEditSkipped[] }>
}

declare module '@pdf/main/text-edit' {
  export function validateTextEdits(
    bytes: Uint8Array,
    edits: unknown[],
  ): Promise<unknown[]>
  export function applyTextInserts(
    bytes: Uint8Array,
    inserts: unknown[],
  ): Promise<{ bytes: Uint8Array; skipped: unknown[] }>
}

declare module '@pdf/main/image-edit' {
  export function applyImageEdits(
    bytes: Uint8Array,
    edits: unknown[],
  ): Promise<{ bytes: Uint8Array; skipped: unknown[] }>
  export function listPageImages(bytes: Uint8Array): Promise<unknown[]>
  export function renderImagePng(
    bytes: Uint8Array,
    pageIndex: number,
    rect: [number, number, number, number],
    scale?: number,
  ): Promise<string | null>
  export function renderPagePreviewPng(
    bytes: Uint8Array,
    request: Record<string, unknown>,
  ): Promise<{ png: string; textErased: boolean[] } | null>
}

declare module '@pdf/main/pdf-shrink' {
  export function shrinkDocument(
    doc: import('pdf-lib').PDFDocument,
    maxDimension?: number,
  ): { streamsRecompressed: number; imagesDownsampled: number }
}

declare module '@pdf/main/blank-pdf' {
  export function blankPdfBuffer(): Promise<Buffer>
}

declare module '@pdf/main/print-imposition' {
  export function imposePrintPdf(
    bytes: Uint8Array,
    pages: number[] | undefined,
    layout: Record<string, unknown>,
  ): Promise<Uint8Array>
}
