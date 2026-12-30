export interface PluginApi {
  commands: {
    "pdf.read": { input: Record<string, unknown>; output: unknown };
    "pdf.convert": { input: Record<string, unknown>; output: unknown };
    "pdf.load": { input: Record<string, unknown>; output: unknown };
    "pdf.chunk": { input: Record<string, unknown>; output: unknown };
    "pdf.saveCopy": { input: Record<string, unknown>; output: unknown };
    "pdf.editText": { input: Record<string, unknown>; output: unknown };
    "pdf.validateTextEdits": { input: Record<string, unknown>; output: unknown };
    "pdf.convertBytes": { input: Record<string, unknown>; output: unknown };
    "pdf.editImages": { input: Record<string, unknown>; output: unknown };
    "pdf.editTextInserts": { input: Record<string, unknown>; output: unknown };
    "pdf.listPageImages": { input: Record<string, unknown>; output: unknown };
    "pdf.pageImagePng": { input: Record<string, unknown>; output: unknown };
    "pdf.pagePreview": { input: Record<string, unknown>; output: unknown };
    "pdf.shrink": { input: Record<string, unknown>; output: unknown };
    "pdf.blank": { input: Record<string, unknown>; output: unknown };
    "pdf.imposePrint": { input: Record<string, unknown>; output: unknown };
    "pdf.apply": { input: Record<string, unknown>; output: unknown };
    "pdf.ocrCacheGet": { input: Record<string, unknown>; output: unknown };
    "pdf.ocrCachePut": { input: Record<string, unknown>; output: unknown };
    "pdf.ocrCacheStats": { input: Record<string, unknown>; output: unknown };
    "pdf.ocrCacheClear": { input: Record<string, unknown>; output: unknown };
    "pdf.ocrJob": { input: Record<string, unknown>; output: unknown };
  };
}
