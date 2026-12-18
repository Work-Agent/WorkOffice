# PDF 下一批工单清单（2026-12-14）

> 依据：`node packages/pdf/scripts/audit-upstream-coverage.mjs`
> 当前口径：上游 137 个 TS/TSX · 同名命中 47 · 同名未覆盖 90。
> 注意：47 个命中里 `main/index.ts`、`preload/index.ts`、`renderer/edit-ops/index.ts`
> 都按 `index.ts` 命中同一个本地 `shared/layout/index.ts`，属于脚本口径噪音；
> `src/editor/App.tsx`、`ocr-layer.tsx` 是显式 fork；其余本地换名实现使“未覆盖 90”不等于 90 项待办。
>
> 本清单只列**用户可感知的功能**；逐文件覆盖见审计输出。
> 已交付的标注 / 表单填写 / 页操作 / 属性 / Bates / 脱敏 / 签名（扁平化）不再重复。

---

## 0. 现状

- 页面侧编辑层已交付：标注、表单填写、页操作、文档属性、Bates、自动脱敏、手写签名、图片插入、测量、评论侧栏、附件管理、链接编辑、文档对比、已有注释读取。
- 助手命令：`pdf.read`（含 `what:"forms"`）、`pdf.apply`、`pdf.load` / `pdf.chunk` / `pdf.saveCopy`；页面文字编辑新增内部 `pdf.editText`（pdfium 真内容流）。
- 回归：`pnpm --filter @workstudio/plugin-pdf test` → **187 tests**；`typecheck` / `build` / `verify` 全绿。
- GenOffice renderer fork Phase 0/1：已作为默认入口，能打开 / 渲染 / 标注 / 真实便签回复 / 表单字段 / 对比 / 附件 / 基础打印 / 另存副本；`src/editor` + `build/pdf/src` 物化链路已接，旧 viewer 已移除。
- 页面只写副本；助手写回只走 `pdf.apply`。加密 PDF 可读，编辑需先另存未加密副本。

---

## 1. P1：页面侧可继续做

### PDF-N1 附件管理（✅ 已交付 2026-12-14）

> 已落点：`shared/edit/attachments.ts`、`viewer/edit/AttachmentsPanel.tsx`；支持列表 / 添加 / 导出 / 删除、同名替换、保存副本写入。

| 项 | 内容 |
| --- | --- |
| 上游参照 | `renderer/AttachmentsPanel.tsx`、`main/pdf-attachments.ts` |
| 目标 | 查看 PDF 内嵌附件；添加 / 导出 / 删除；保存副本时一并写入 |
| 落点 | `shared/edit/attachments.ts`（列表 / 添加 / 删除模型）、`viewer/edit/AttachmentsPanel.tsx` |
| 依赖 | pdf-lib `attach` 可写；读已有附件需解析 `Names → EmbeddedFiles`（低层 API） |
| 验收 | 添加附件 → 保存副本 → 重开可列出并导出；删除后保存不再出现；超大附件拒绝 |

### PDF-N2 文档对比（✅ 已交付 2026-12-14）

> 已落点：`shared/edit/compare.ts`（逐页行 diff）、`viewer/edit/ComparePanel.tsx`、`compare-source.ts`（PDF.js 文本）。

| 项 | 内容 |
| --- | --- |
| 上游参照 | `renderer/ComparePanel.tsx`、`compare-text.ts`、`main/read-text.ts` |
| 目标 | 选第二份 PDF，逐页对比文本；列出差异页，点击跳到当前文档对应页 |
| 落点 | `shared/edit/compare.ts`（纯 diff）、`viewer/edit/ComparePanel.tsx` |
| 依赖 | 复用现有 `extractDocument` / `buildSearchIndex`；第二份文件用 `<input type=file>` 读取 |
| 验收 | 相同文件显示 identical；增删段落计数正确；截断页有提示；跳转页码正确 |

### PDF-N3 链接编辑（✅ 已交付 2026-12-14）

> 已落点：Link annotation 写入 `edit-apply.ts`；拖框 + `LinkDialog`（URL / 页内页码）。

| 项 | 内容 |
| --- | --- |
| 上游参照 | `renderer/LinkDialog.tsx` |
| 目标 | 在页面上拖框 → 输入 URL 或页内目标页 → 保存为可点击链接 |
| 落点 | `shared/edit/links.ts`、`viewer/edit/LinkDialog.tsx`、`EditToolbar` 增加“链接”工具 |
| 依赖 | pdf-lib 低层写 Link annotation；URL / GoTo dest |
| 验收 | 保存后 PDF.js 与原 Acrobat 均可点击；页内链接跳转正确；可删除 |

### PDF-N4 已有注释的读取（✅ 已交付 2026-12-14）

> 已落点：`shared/edit/saved-annotations.ts`、CommentsPanel「文件中的注释」分组；已有注释删除 / 修改由 `annotDeletes` + `noteUpdates` 写回。

| 项 | 内容 |
| --- | --- |
| 上游参照 | `renderer/annotation-catalog.ts`、`note-threads.ts` |
| 目标 | 列出文件里**已有**的 markup / note / 评论，而不只是本次编辑；支持跳转与导出 |
| 落点 | `viewer/edit/saved-annotations.ts`、`CommentsPanel` 增加“已有注释”分组 |
| 依赖 | PDF.js `page.getAnnotations()`；删除已有注释需 main（先只读显示） |
| 验收 | 打开带批注的 PDF 能列出；点击跳转；导出文本包含已有评论 |

### PDF-N5 评论线程 / 页边批注（✅ 已交付 2026-12-14）

> GenOffice renderer fork 已带 `NoteMargin` / `note-threads` 页边卡片；保存时便签与回复写成真实 `/Text` 注释（`/IRT` 保留线程），已有注释的编辑 / 删除按 rect + old contents 匹配。旧 viewer 已移除。

| 项 | 内容 |
| --- | --- |
| 上游参照 | `renderer/note-threads.ts`、`note-margin-layout.ts`、`NoteMargin.tsx` |
| 目标 | 便签回复、线程折叠、页边卡片与引线；与已有 / 本次注释共用 |
| 落点 | `shared/edit/threads.ts`、`viewer/edit/NoteMargin.tsx`、`CommentsPanel` 分组 |
| 依赖 | PDF annot `/IRT`（回复）解析；便签保留注释字典，普通标注仍扁平化 |
| 验收 | 一条便签可回复多条；页边卡片位置随页面/缩放；导出保留线程顺序 |

### PDF-N6 OCR 结果写回（✅ 已交付 2026-12-14）

> 已落点：`pdfApi.ocrPage` 接 Tesseract；保存请求的 `textInserts` 走引擎 `pdf.editTextInserts` + pdfium + hb-subset，拉丁 / CJK 不可见文本均可写回。

| 项 | 内容 |
| --- | --- |
| 上游参照 | `renderer/ocr-bake.ts`、`ocr-layer.tsx` |
| 目标 | 把 OCR 结果按行写成**不可见但可搜索**的文本层，保存后扫描件可搜索 |
| 落点 | `shared/edit/ocr-bake.ts`（行分组 / 插入计划）、`applyPdfEdits` 增加 invisible text |
| 依赖 | pdf-lib 绘制透明文字或低层 render mode 3；复用现有 OCR word 框 |
| 验收 | 保存后重开 `pdf.read text` 能读到 OCR 文本；页面视觉无变化；不重复烘焙 |

### PDF-N7 图片替换 / 裁剪 / 抠图 / 导出（✅ 已交付 2026-12-14）

> 已落点：`pdf.editImages` 走 vendor `main/image-edit` + pdfium，支持 insert / transform / replace / delete；`listPageImages` / `pageImagePng` / `pagePreview` 用于编辑预览；`replaceImage` 承载裁剪 / 抠图后的替换图。

| 项 | 内容 |
| --- | --- |
| 上游参照 | `ImageEditLayer.tsx`、`ImageDialogs.tsx`（Crop / Cutout）、`cutout.ts`、`main/image-edit.ts`、`main/export-images.ts` |
| 目标 | 选中已有图片替换、裁剪、去背景；导出页面图片 |
| 落点 | `shared/edit/image-edit.ts`、`viewer/edit/ImageEditLayer.tsx`、`ImageDialogs.tsx` |
| 依赖 | 替换已有图片对象需内容流编辑（可能走 main）；裁剪/抠图可先做“覆盖 + 新图” |
| 验收 | 替换后旧图不残留；裁剪边界正确；抠图透明；导出 PNG/JPEG |

### PDF-N8 表单设计（✅ 已交付 2026-12-14）

> 已落点：文本 / 复选 / 下拉 / 单选 / 日期（文本写回）/ 签名字段（`/FT /Sig`）已通；必填 / 多行 / 最大长度 / 字号 / 对齐已落到 AcroForm 属性；已有字段移动 / 必填 / 删除由 `formWidgetEdits` 写回。

| 项 | 内容 |
| --- | --- |
| 上游参照 | `FormDesignLayer.tsx`、`form-catalog.ts`、`form-mark-target.ts`、`main/form-text.ts` |
| 目标 | 创建 / 编辑文本、复选、单选、下拉、日期、签名字段；设置必填 / 只读 / 最大长度 / 对齐 |
| 落点 | `shared/edit/form-design.ts`、`viewer/edit/FormDesignLayer.tsx`、`applyPdfEdits` 创建 AcroForm |
| 依赖 | pdf-lib `createTextField` / `createCheckBox` / `createRadioGroup` / `createDropdown` 等 |
| 验收 | 新建字段可填写、保存后重开仍可填；删除字段；与现有填写面板不冲突 |

### PDF-N9 打印拼版（部分交付：栅格拼版已接；向量 / 系统任务仍等 H7）

> 已落点：引擎 `pdf.imposePrint` 复用 vendor `main/print-imposition.ts`，支持多页合一 / 书册 / 海报栅格拼版；普通打印走系统对话框；向量 / 命名打印机仍等 H7。

| 项 | 内容 |
| --- | --- |
| 上游参照 | `shared/print-layout.ts`、`main/print-imposition.ts`、`PageSetupDialog.tsx`、`usePrintJob.ts` |
| 目标 | 书册 / 海报 / 多页合一 / 页面设置；系统打印任务与纸张列表 |
| 落点 | `shared/edit/imposition.ts`、`viewer/print.ts` 扩展、`PageSetupDialog` |
| 依赖 | 栅格拼版可页面侧做；向量 / 系统打印任务需宿主 H7 |
| 验收 | 2×2、书册小册子、海报分块预览正确；打印页数与顺序正确 |

### PDF-N10 小件（✅ 已交付 2026-12-14）

| 项 | 上游参照 | 说明 |
| --- | --- | --- |
| 导出页面图片 | `main/export-images.ts` | **已交付**：当前页/全部页、PNG/JPEG、1–3× 栅格 |
| 空白 PDF | `main/blank-pdf.ts` | **已交付**：引擎 `pdf.blank` 生成 A4 空白 PDF，host 另存副本（新标签页仍需宿主页面 / ref） |
| PDF 压缩 | `main/pdf-shrink.ts` | **已交付**：引擎 `pdf.shrink` 重压 Flate 流 + 大图降采样，host `reduceFileSize` 另存副本 |
| 自动保存 | `useAutosave.ts` | 与“只写副本”边界冲突，先不做；如要做需宿主 save token |

---

## 2. P2：需要 main / 宿主

| 功能 | 上游参照 | 原因 |
| --- | --- | --- |
| 证书签名 / 验签 / 签名域 | `CertSignDialog`、`SignaturesDialog`、`SignDropOverlay`、`signature-field`、`main/pdf-sign*`、`system-certificates`、`forge-native` | 证书、系统密钥链、主进程签名 |
| 加密 / 权限保护 | `ProtectionDialog`、`protection-gate`、`main/pdf-crypt` | pdf-lib 不支持加密写回 |
| 真正的脱敏删除 | `main/redaction` | 需重写内容流，确保文字真正移除；当前黑框只是视觉覆盖 |
| 保持原字体的文本编辑 | `text-edit-preview`、`text-block`、`text-line`、`doc-font`、`main/font-*`、`main/text-edit` | 已接 `pdf.editText` → vendor `main/text-edit` + pdfium + `hb-subset.wasm`；CJK 新字形可写回（极复杂字体仍可能退化） |
| 向量打印 / 系统打印任务 | `main/print-imposition`、`usePrintJob`、`PageSetupDialog` | 宿主打印能力（H7） |
| 图片对象真替换 | `main/image-edit` | 需定位并移除内容流里的旧图片对象 |

---

## 3. P3：明确不做

- GenOffice AI 面板 / 选区：`AiPanel`、`AiAskPopover`、`AiRegionLayer`、`ai/*`（8 个文件）
- 上游内部协议：`shared/ipc.ts`、`shared/op-docs.ts`、`shared/x-layers.ts`
- 上游 pending-edit 桶：`edit-ops/ops.ts`、`edit-ops/registry.ts`（本地用 `edit-state` + `edit-apply`）
- 上游多语言分片：`i18n/locale.tsx`、`i18n/strings.ts`、`cert-sign-strings`、`protect-strings`、`redact-find-strings`（当前 zh / en 内联）
- 查看器内部工具：`control.ts`、`date-format.ts`、`file-bytes.ts`、`modal-dialog.ts`、`open-document.ts`、`page-probe.ts`（本地已有等价实现）

---

## 4. 已交付、不要重复做

- 高亮 / 下划线 / 删除线 / 波浪线 / 墨迹 / 矩形 / 椭圆 / 箭头 / 白块 / 脱敏框
- 便签 / 文本框 / 图章 / 手写或键入签名 / 图片插入 / 测量
- AcroForm 填写 + flatten
- 页操作：旋转 / 删除 / 重排 / 插入空白页 / 抽取 / 合并
- 文档属性元数据 / Bates / 自动脱敏模式 / 评论侧栏（平坦列表）
- 打印预览 / 手动双面 / 夜间 / 手型 / 双页 / 标题大纲 / 文本导出
- `pdf.apply` / `pdf.read forms`

---

## 5. 建议排期

1. **PDF-N5 / N6 剩余**：CJK OCR 写回 —— 页边批注新 renderer 已接；fork 路径 `pdf.editTextInserts` + 系统字体子集已支持 CJK 不可见文本（需本机有覆盖字体；旧 `shared/edit` 路径仍只写拉丁）
2. **PDF-N7 剩余**：裁剪 / 抠图 / 真替换图片对象 —— 大块功能
3. **PDF-N9 剩余**：书册 / 海报 / 向量打印 —— 部分等 H7
4. **PDF-N10 剩余**：空白 PDF / 压缩 / 批量导出
5. P2 逐项开工单，不混入页面侧批次

---

## 6. 验证命令

```bash
node packages/pdf/scripts/audit-upstream-coverage.mjs
pnpm --filter @workstudio/plugin-pdf typecheck
pnpm --filter @workstudio/plugin-pdf test
pnpm --filter @workstudio/plugin-pdf verify
```

> 文档旧读数 `28 / 109` 已更新为 `47 / 90`；其中 3 个 `index.ts` 为脚本同名假匹配。
