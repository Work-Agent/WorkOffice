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
