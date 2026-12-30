# PDF OCR QA-03：旧实现依赖盘点与清理方案

> 分支：`feat/pdf-ocr-performance`
> 交付物：依赖矩阵 + 清理方案（本任务**不执行删除**）
> 方法：静态检索 `src` / `scripts` / `tests` / 构建产物来源，逐项确认生产入口、测试、类型与 vendor 引用。

---

## 1. 结论摘要

1. 新 OCR 链路（`OcrWorkerSession` + host `createOcrPass` + Engine `ocr/service` + Result Store + `pdf.editTextInserts`）**没有依赖**下列历史 OCR 实现；
2. 旧写回路径（`shared/edit/ocr-bake.ts` + `applyPdfEdits({ocrTexts})` + `save-map.ts` 的 `ocrTexts`）在生产中**不可达**，仅有单测和类型引用；
3. 旧 viewer 的 OCR 组件 / 入口（`PdfPage.tsx`、`components/OcrDialog.tsx`、`components/OcrTextLayer.tsx`、`text-export.ts` 的 OCR 投影等）没有任何活动入口引用；
4. `vendor/genoffice/apps/pdf/src/renderer/ocr-bake.ts` 是**当前真实烘焙算法**（fork `App.tsx` 通过 `./ocr-bake` 使用），**不能**当作旧实现删除；
5. `vendor/.../main/ocr.ts`（平台 Vision / Windows OCR helper）不在当前插件运行链路上（只被未入包的 vendor `main/pdf-main.ts` 引用）；
6. 本轮按评审要求**只盘点与制定计划，不删除任何文件**。

---

## 2. 依赖矩阵

状态分类：`ACTIVE`（生产运行）｜`TYPE/TEST-ONLY`（仅类型或测试）｜`DEAD`（无调用方）｜`DEV-ONLY`（开发/测试工具）｜`VENDOR-UNUSED`（上游保留、本地未用）。

| 对象 | 证据（当前引用） | 状态 | 清理风险 | 建议动作 |
| --- | --- | --- | --- | --- |
| `vendor/genoffice/apps/pdf/src/renderer/ocr-bake.ts` → 物化 `build/pdf/src/renderer/ocr-bake.ts` | `src/editor/App.tsx:332` `import { buildOcrBakeInserts } from './ocr-bake'`；保存 payload `App.tsx` `textInserts` → `host.ts:205-224` `pdf.editTextInserts` | **ACTIVE** | 删除会破坏页面 OCR 烘焙 | **保留**；不要与 `shared/edit/ocr-bake.ts` 混淆 |
| `pdf.editTextInserts` + `vendor/.../main/text-edit.ts`（render mode 3 + hb-subset） | `engine/index.ts:817`；`host.ts` 保存路径；`engine.test.mjs` / `edit-apply` 相关测试 | **ACTIVE** | 删除会破坏可见文本/OCR 写回 | 保留 |
| `src/shared/ocr-text.ts`（`ocrPageOf` / `tessConfidence01` / `OCR_LANGUAGES`） | `engine/ocr/offline.ts`、`viewer/ocr.ts`、`shared/ocr-contract.ts`、tests | **ACTIVE**（其中 `parseOcrRange`/`MAX_OCR_PAGES` 见下） | 主体被新链路使用 | 保留主体 |
| `src/shared/edit/ocr-bake.ts` | `edit-apply.ts:48`（type import）、`save-map.ts:29`（type import）、`tests/ocr-bake.test.mjs`；`scripts/build.mjs:229` 构建入口；**无生产调用** | **TYPE/TEST-ONLY** | 低；删除需同步移除 type / 旧分支 / 测试 / build 入口 | 纳入清理阶段 B |
| `applyPdfEdits({ ocrTexts })`（`src/shared/edit/edit-apply.ts:116,1053`） | 唯一调用尝试：`host.ts:425/439` 传 `mapped.ocrTexts`，但 `save-map` 从未 push；唯一断言：`tests/edit-apply.test.mjs:258` | **DEAD**（仅测试覆盖） | 低；旧 PDF 已写入内容不受影响 | 纳入清理阶段 B |
| `save-map.ts` 的 `ocrTexts` | 声明 `:40`、`const :142`、条件展开 `:516`；全文件无 push | **DEAD** | 低 | 与上一项一起移除 |
| `host.ts` 中 `mapped.ocrTexts` 透传（`:425,:439`） | 仅当 `mapped.ocrTexts` 存在；当前永远不存在 | **DEAD**（兼容透传） | 低 | 与 `save-map` 一并移除 |
| `src/viewer/ocr.ts` `recognizePages` + `rasterize` + `OcrOutcome` | 仅有定义（`ocr.ts:130,325`）；无调用方；旧 `OcrPage` 路径 | **DEAD** | 低；删除需同步移除 `@genoffice` 遗留类型？无生产依赖 | 纳入清理阶段 A（保留 `OcrWorkerSession` / `workerJob` / `startWorker`） |
| `src/viewer/ocr.ts` `recognizeImageBase64` | 仅自身定义；`host.ts` 已改用 `OcrWorkerSession`；`ocr-session.test.mjs` 断言其作为薄包装存在；无生产调用 | **COMPAT-EXPORT** | 极低；移除需同步调整守卫测试 | 阶段 A 决定：保留一版或与旧 viewer 一起删除 |
| `parseOcrRange` / `MAX_OCR_PAGES`（`src/shared/ocr-text.ts:4-5,84`） | 仅 `viewer/components/OcrDialog.tsx`（旧 viewer，DEAD）+ `tests/ocr-text.test.mjs` | **DEAD**（等待旧 viewer 清理） | 低 | 阶段 A 与旧 viewer 一起处理，同步改测试 |
| `src/viewer/components/OcrDialog.tsx` | 无活动入口引用；仅 `parseOcrRange` 使用 | **DEAD** | 低 | 阶段 A |
| `src/viewer/components/OcrTextLayer.tsx` | 仅被 `src/viewer/PdfPage.tsx:10` 引用；`PdfPage.tsx` 无活动入口引用 | **DEAD** | 低 | 阶段 A |
| `src/viewer/PdfPage.tsx` | 旧本地 viewer 页面；活动入口为 `viewer/genoffice/main`；无引用 | **DEAD** | 中：删除前确认无外部脚本/历史分支动态加载 | 阶段 A |
| `src/viewer/text-export.ts`（含 `ocrPages` 投影） | 仅被 `src/viewer/export-image.ts:8` 引用；`export-image.ts` 仅被 `viewer/edit/ExportImagesDialog.tsx:4` 类型引用；无活动入口 | **DEAD**（旧 viewer 导出链） | 中：确认旧 viewer 整体清理范围；不要误删活动 `viewer/edit/rasterize.ts` | 阶段 A（与旧 viewer 批次） |
| `src/viewer/export-image.ts` / `viewer/edit/ExportImagesDialog.tsx` | 旧 viewer 图片导出 UI；活动图片导出在 GenOffice fork | **DEAD**（旧 viewer） | 中；与 OCR 关联较弱，随旧 viewer 清理 | 阶段 A 后续或独立批次 |
| `vendor/genoffice/apps/pdf/src/main/ocr.ts`（`ocrPagePng`，macOS Vision / Windows OCR helper） | 仅被 vendor `build/pdf/src/main/pdf-main.ts:1714` 引用；本地构建入口为 `src/engine/{index,text}.ts` + vite 页面，不使用 vendor main 入口 | **VENDOR-UNUSED** | 低（勿改 submodule）；如上游同步删除无本地影响 | 保持上游原样；记录决策，不打包；阶段 D 确认 |
| `packages/pdf/src/viewer/ocr.ts` `OcrWorkerSession` / host `createOcrPass` / `recognizeImageBase64` | 新链路核心 | **ACTIVE** | 高 | 保留 |
| `packages/pdf/scripts/ocr-adapter-tesseract.py` | 仅通过 `WORKSTUDIO_PDF_OCR_CMD` 显式配置时运行；文件头标注 DEV / LOCAL TEST ONLY（PyMuPDF AGPL） | **DEV-ONLY** | 低；不得进入发布链路 | 保留为开发工具，维持许可警告，不清理 |
| `packages/pdf/.cache/ocr*` | 本机开发缓存（tesseract CLI / tessdata / venv），`.gitignore` 忽略 | **DEV-ONLY** | 无 | 不入库；无需清理计划 |

### 2.1 与 OCR 无直接关系但同属旧 viewer 的文件（背景）

- `viewer/genoffice/host.ts` 仅依赖 `src/viewer/edit/rasterize.ts`（`rasterizeText`）；**`viewer/edit/rasterize.ts` 是 ACTIVE**，不能随旧 viewer 目录一起删除；
- `viewer/components/*`、`viewer/edit/*` 其余组件、`viewer/geometry.ts`、`viewer/search.ts` 等是否仍被测试/共享模块引用需在更大范围旧 viewer 清理工单中再做一次完整矩阵（本报告只覆盖 OCR 相关项）。

---

## 3. 新链路不依赖旧实现的证明（关键调用链）

```text
页面识别：
  App.tsx (fork) → host.createOcrPass() → OcrWorkerSession (viewer/ocr.ts)
    → OCR 结果 contractFromRenderer → pdf.ocrCachePut → Engine ocr/store
    → runAutoOcr 缓存/识别 → ocrPages → OcrTextLayer/OcrBake(active vendor renderer/ocr-bake)
保存写回：
  App.tsx ocrBakeInserts → buildOcrBakeInserts (vendor renderer/ocr-bake.ts)
    → pdf.editTextInserts → vendor main/text-edit.ts + pdfium + hb-subset

助手/引擎读：
  pdf.read → engine/ocr/service → Engine Adapter(offline/external/system)
    → OcrPageResult + Result Store → PageLayout/PageEntry/FindHit
```

上述链路均不引用：`shared/edit/ocr-bake.ts`、`applyPdfEdits({ocrTexts})`、`save-map.ocrTexts`、`viewer/PdfPage.tsx`、`components/Ocr*`、`viewer/text-export.ts`、`viewer/ocr.ts recognizePages`、`vendor/main/ocr.ts`。

---

## 4. 分批清理计划（盘点完成后另开工单执行）

> 原则：**先移除引用与测试，再删除文件**；每批独立提交，避免与性能/功能改动混合；每批跑全量 PDF 测试 + typecheck + verify + build + Chromium 冒烟（可选）。

### 阶段 A：旧 viewer OCR 死代码（最低风险）

**移除目标**

- `src/viewer/components/OcrDialog.tsx`
- `src/viewer/components/OcrTextLayer.tsx`
- `src/viewer/PdfPage.tsx`（仅当其无其它活动引用确认后）
- `src/viewer/ocr.ts` 中 `recognizePages` / `rasterize` / `OcrOutcome`（保留 `OcrWorkerSession`、`workerJob`、`startWorker`、`imageLinesOf`）
- `parseOcrRange` / `MAX_OCR_PAGES`（`src/shared/ocr-text.ts`）——同步更新 `tests/ocr-text.test.mjs`（删除 range 测试或改测引擎 20 页页窗常量/行为）

**前置确认**

- `grep -rn "PdfPage\|OcrDialog\|OcrTextLayer\|recognizePages\|parseOcrRange\|MAX_OCR_PAGES"` 只剩定义 / 测试 / 文档；
- `recognizeImageBase64` 决策：仓库内部无生产调用；若没有外部插件 API 兼容需求，可在此阶段一起删除并更新 `ocr-session.test.mjs`；否则保留一版薄包装并标注 deprecate。

**验证**

- `pnpm --filter @workstudio/plugin-pdf test`（更新 `ocr-text.test.mjs` / `ocr-session.test.mjs` 后全绿）
- `typecheck`、`verify`、`build`；
- `qa:chromium --only auto40` 冒烟（或 `ocr:smoke --fake`）。

**回滚**：单提交 revert；无数据/协议变更。

### 阶段 B：旧写回路径与 `ocrTexts` 协议字段

**移除目标**

- `src/shared/edit/ocr-bake.ts`
- `src/shared/edit/edit-apply.ts`：`OcrBakeLine` 导入、`ocrTexts` 选项与 `applyPdfEdits` 内 `if (options.ocrTexts...)` 分支
- `src/viewer/genoffice/save-map.ts`：`OcrBakeLine` 导入、`ocrTexts` 字段 / 局部变量 / 条件展开
- `src/viewer/genoffice/host.ts`：`mapped.ocrTexts` 条件与 `applyPdfEdits` 传参
- `tests/edit-apply.test.mjs:258` 旧 `ocrTexts` 用例
- `scripts/build.mjs` shared 入口 `'ocr-bake'`

**前置确认**

- 确认没有外部脚本/文档仍依赖 `applyPdfEdits({ocrTexts})`（当前只有 `edit-apply.test.mjs`）；
- 真实烘焙路径只走 `buildOcrBakeInserts` → `pdf.editTextInserts`。

**验证**

- `pnpm --filter @workstudio/plugin-pdf test`（含 `edit-apply` 其余用例、`renderer-fork.test`）
- 保存副本冒烟（扫描页 OCR → 保存 → 重开 `pdf.read text` 可读）可用 Engine/Chromium 测试覆盖。

**回滚**：单提交 revert；旧 PDF 已写入的不可见文本不受影响。

### 阶段 C：旧 viewer 导出链（与 OCR 关联较弱，可独立批次）

- `src/viewer/text-export.ts`（含 `ocrPages` 投影）、`src/viewer/export-image.ts`、`src/viewer/edit/ExportImagesDialog.tsx` 等旧 viewer 组件；
- 先完成整个旧 viewer 目录的引用矩阵（注意保留 `viewer/edit/rasterize.ts` 与测试仍使用的 `viewer/geometry.ts`、`viewer/search.ts` 等）。
- 删除前确认活动入口 `src/page/main.ts` 只 import `../viewer/genoffice/main`；`viewer/genoffice/host.ts` 仅依赖 `../ocr`、`../edit/rasterize`、`../pdf-document`。

### 阶段 D：vendor 平台 OCR 与文档收尾

- `vendor/genoffice/apps/pdf/src/main/ocr.ts` 属于 submodule 上游，本地运行链不使用；
- 不直接修改 submodule；在 `docs` / `editor.manifest` 清理记录中注明“上游平台 OCR helper 未接入，本地使用 tesseract.js / tesseract-wasm”；
- 确认 `build/pdf/src/main/ocr.ts` 仅为本地产物（gitignored），不会被 `pack` 打包；如未来上游同步移除，无需本地适配。
- 更新 `docs/pdf-ocr-inventory.md` 的“未接线清单”为“已清理 / 保留原因”，避免文档再次漂移。

### 阶段 E（可选）：`recognizeImageBase64` 与 `OcrPage` 旧兼容类型

- 若确认无外部调用，删除 `recognizeImageBase64`（或保留一版标注 `@deprecated` 并在下一主版本移除）；
- `OcrPage`（`shared/ocr-text.ts`）目前仍被 `offline.ts` 复用构建 contract，暂保留；
- `ocr-task` 旧路径（`text.ts` 中 `kind:'ocr'` + `text-client` 旧函数）是否仍有测试/外部调用需要再确认：新链路走 `ocrInspect`/`ocrRecognize`，旧 `kind:'ocr'` 仅测试/兼容保留候选（需单列确认，不随本批盲删）。

---

## 5. 建议的验收与提交拆分

| 提交 | 内容 | 必须通过的验证 |
| --- | --- | --- |
| Commit 1（QA-03 盘点） | 本报告（不改生产代码） | 文档评审 |
| Commit 2（阶段 A） | 旧 viewer OCR 死代码清理 + 测试更新 | `pnpm --filter @workstudio/plugin-pdf test/typecheck/verify/build` |
| Commit 3（阶段 B） | 旧 `ocrTexts` 写回路径清理 | 同上 + 保存副本 OCR 冒烟 |
| Commit 4（阶段 C） | 旧 viewer 导出链清理（如需） | 同上 + 旧 viewer 引用矩阵复核 |
| Commit 5（阶段 D/E） | 文档收尾 / 兼容导出决策 | `verify:readme` + 全量 gates |

> 每个提交独立可回滚；清理前不再往旧路径添加新依赖；任何清理阶段若发现新链路引用即停止并回退。

---

## 6. 明确不在本任务做的事

- 不删除任何文件；
- 不修改 vendor submodule；
- 不清理与 OCR 无关的旧 viewer 组件（除非单列批次并有完整引用矩阵）；
- 不改变 OCR 行为或对外协议。

---

## 7. 执行记录（QA-03 清理阶段 A/B/C 已完成）

在盘点评审通过后，已按本计划执行低风险清理（与 OCR 功能/性能实现分开记录）：

### 已执行 phase A（旧 viewer OCR 死代码）

删除：

- `src/viewer/PdfPage.tsx`
- `src/viewer/components/OcrDialog.tsx`
- `src/viewer/components/OcrTextLayer.tsx`
- `src/viewer/ocr.ts` 中 `recognizePages` / `rasterize` / `OcrOutcome`（`OcrWorkerSession`、`workerJob`、`startWorker`、`recognizeImageBase64` 保留）
- `src/shared/ocr-text.ts` 中 `parseOcrRange` / `MAX_OCR_PAGES`
- 对应 `tests/ocr-text.test.mjs` 的 range 用例

### 已执行 phase B（旧 OCR 写回路径）

删除 / 移除：

- `src/shared/edit/ocr-bake.ts`（文件删除）
- `tests/ocr-bake.test.mjs`（文件删除）
- `scripts/build.mjs` shared 入口 `'ocr-bake'`
- `src/shared/edit/edit-apply.ts`：`OcrBakeLine` 导入、`ocrTexts` 选项、`report.ocrText` 字段与旧绘制分支
- `src/viewer/genoffice/save-map.ts`：`OcrBakeLine` 导入、`ocrTexts` 字段 / 局部变量 / 返回展开
- `src/viewer/genoffice/host.ts`：`mapped.ocrTexts` 透传与 `applyPdfEdits({ ocrTexts })` 传参
- `tests/edit-apply.test.mjs` 中旧 `ocrTexts` 写回用例

保留：真实烘焙链路 `vendor/.../renderer/ocr-bake.ts`（经 fork `App.tsx` 调用）→ `pdf.editTextInserts`。

### 已执行 phase C（旧 viewer 导出链）

删除：

- `src/viewer/text-export.ts`
- `src/viewer/export-image.ts`
- `src/viewer/edit/ExportImagesDialog.tsx`

### 仍保留 / 后续事项

- `recognizeImageBase64`（`viewer/ocr.ts`）：保留薄兼容包装；
- `vendor/genoffice/apps/pdf/src/main/ocr.ts`：上游 submodule 内保留，不修改；本地运行链不使用；
- `src/engine/text.ts` 旧 `kind:'ocr'` 兼容任务路径：已在后续 FU-05 清理（详见 `docs/pdf-ocr-followup-report.md`）；
- 其余旧 viewer 组件（非 OCR 专项）不在此批处理；如需继续清理，先补完整引用矩阵；
- 验证：全量 PDF 测试、typecheck、verify、build、readme 检查通过（见 QA-03 执行后的门禁结果）。
