# SDK / 宿主阻塞清单

> 基线：本仓 `0.3.18` · 本地 WorkStudio `0.6.30` · SDK `0.3.7`（2026-12-14）
>
> 目的：把“现在确实因为 SDK / 宿主能力缺失而做不了”的项，与“本仓还没接”
> “已有替代路径”“文档口径过期”分开，避免继续提无效工单。
>
> 关联文档：[`genoffice-feature-gap.md`](./genoffice-feature-gap.md) ·
> [`genoffice-optimization-plan.md`](./genoffice-optimization-plan.md) ·
> [`pdf-design.md`](./pdf-design.md) · [`xlsx-feature-status.md`](./xlsx/xlsx-feature-status.md)

## 0. 结论

- **真正的硬阻塞有 7 类**：打印管线、第二屏、截图取源、关闭前保存、外部修改通知、
  任意路径/多文件/目录写出、字体索引；xlsx 另有 2 个显式降级的宿主数据 API。
- **文档里的 11 项宿主工单不是全部成立**：H1、H3、H4、H6 都有替代路径，
  建议从“宿主工单”降级为“插件 backlog”。
- **PDF 标签标题已解封**：WorkStudio `8ce44a5` 已提供页面更新自身标签标题的命令。
- **pptx 的“缺 0 宿主成员”不能当作宿主缺口 0**：审计脚本把兜底桩也算作“已实现”，
  当前是真实现 286 / 兜底桩 30（21 AI + 9 宿主/shell），清单剩余项已清零。
- **xlsx 的“缺宿主 0”也是分类口径**：真实情况是 `ok 10 · 显式降级 2`。

---

## 0.1 影响面分级（先做不影响第三方 / SDK 的）

判定分三档：

- **L0 本仓插件内**：只改 `packages/docx|xlsx|pptx|pdf`；不改 WorkStudio，不改 SDK；
  第三方插件无需改动、无感。
- **L1 宿主新增**：改 WorkStudio `main` / `preload` / `shell`；SDK 不变；
  第三方插件不需要改，但新增命令/事件必须 **opt-in + 鉴权**，否则会扩大第三方页面的能力面。
- **L2 SDK 变更**：改 `packages/sdk` 的类型/契约；即使只是 additive，也要 SDK 发版，
  所有第三方插件都要做一次类型与运行回归。

| 清单项 | 档位 | 改 SDK | 第三方需改 | 备注 |
| --- | --- | --- | --- | --- |
| H1 邮件合并数据源 | L0 | 否 | 否 | `<input>` + `fileToken`；xlsx 源要本仓补解析 |
| H3 文件选择器 | L0→L1 | 否 | 否 | 导入/读文件已可做；但“在新标签打开另一个工作簿”需要新 ref/页面，合并需要引擎 session，见 §0.2 |
| H4 跨窗口广播 | L0 | 否 | 否 | 用已有 `<pluginId>/events`；只改 pptx 页面桥 |
| H6 视频流式写盘 | L0 | 否 | 否 | 分片命令 + `tempDir` + `save:` token；是性能优化 |
| PDF 标签标题 | L0 | 否 | 否 | 调宿主已有 `shell/<ws>/views/title`；需宿主版本含该命令 |
| docx 比较文档选文件 | L0 | 否 | 否 | 把 `openDocx` 桩换成 `<input>` + `fileToken` |
| docx 样式写回（选保存位置版） | L0 | 否 | 否 | `saveFile` token + `node:fs`；不要求静默写回 |
| pptx 重用幻灯片 / 连接放映 / 动作文件 / 声音对象 | L0 | 否 | 否 | 页面 `<input>`；连接放映只是产品交互差异 |
| xlsx 打开其它文件 / 合并工作簿 | L0→L1 | 否 | 否 | `fileToken` 只把文件复制到临时区，不能替换当前 ref；见 §0.2 |
| B8 大筛选 / 查询刷新（页面侧降级实现） | L0→L1 | 否 | 否 | 流式工作簿的整表不在页面模型里；需要宿主索引，见 §0.2 |
| B1 打印管线 | L1 | 否 | 否 | 宿主新增 `printToPDF/print/listPrinters`；插件接 adapter |
| B2 第二屏 / 屏幕枚举 | L1 | 否 | 否 | 宿主新增 screen API；pptx 接 |
| B3 截图取源 | L1 | 否 | 否 | 宿主新增 `captureScreenSource`；pptx/xlsx 接 |
| B4 关闭前保存确认 | L1 | 否 | 否（需 opt-in） | 若宿主全局改关闭流程，会影响所有视图；必须只对注册过的页面生效 |
| B5 外部修改通知 | L1 | 否 | 否（需 opt-in） | 复用 `workspace/<ref>/changed` 会让已订阅的第三方也收到新事件；建议新事件名或显式订阅 |
| B6 多文件 / 目录写出（宿主页级命令版） | L1 | 否 | 否 | 页面调新宿主命令写 token / 目录；引擎不改 SDK |
| B7 字体索引 | L1 | 否 | 否 | 宿主新增 `fontMetrics`；不改 SDK |
| B8 大筛选 / 查询刷新（宿主索引版） | L1 | 否 | 否 | 宿主新增 `filterWorkbookRows` / `refreshWorkbookConnection` |
| B6 任意路径写出（`ctx.files.write` 版） | L2 | **是** | **是** | 要改 `PluginFs` / `PluginScope.files` 类型面；需 SDK 发版 |
| B6 目录 / 多文件 token（`PluginFiles` 版） | L2 | **是** | **是** | 同上；比页级命令更规范，但影响面最大 |
| PDF range read | L2 | **是** | **是** | `PluginFs.stat/readRange`；当前整份读只是性能问题 |
| 页面 session / view 生命周期 | L2 | **是** | **是** | 会改 `PluginScope`；现有租约已能工作，不建议为此改 |
| `ArgSpec` 对象 / 数组 | L2 | **是** | **是** | 当前 JSON 字符串已够用，不建议改 |

**排序建议**：先做 L0（H1/H4/H6、docx 比较、样式写回、pptx 重用、PDF 标题），
再做 L1（打印、屏幕、截图、字体、xlsx 宿主 API / H3 打开新文件），最后才评估 L2。

### 0.2 L0 执行记录（2026-12-14）

| 项 | 状态 | 落点 |
| --- | --- | --- |
| PDF 标签标题 | ✅ 已交付 | `packages/pdf/src/page/channel.ts`、`main.ts` 调宿主已有 `shell/<ws>/views/title` |
| docx 比较文档选文件 | ✅ 已交付 | `packages/docx/src/page/host.ts` 的 `openDocx` 改为 `<input>` + blob URL |
| docx 样式写回另一个文件 | ✅ 已交付 | `StyleOrganizerDialog` 用 `writeDocxStyles` + `showSaveFilePicker` / 下载兜底 |
| H1 邮件合并 | ✅ 已交付（CSV / TSV / XLSX） | 新增 `MailMergeDialog`、`ribbon-mailings-tab`、`mail-merge/xlsx-source.ts`；入口在「邮件」选项卡 |
| H4 跨窗口广播 | ✅ 已交付 | pptx `pptx.broadcast` 命令 + `<pluginId>/events` + 页面 `applyRemoteOps` |
| H6 视频写盘 | ✅ 已交付 | pptx host 优先 `showSaveFilePicker` 直接写盘；不可用时退回内存分片下载 |
| pptx 重用幻灯片 | ✅ 已交付 | pptx host `reusePick/reuseInsert/reuseClose`，用页面 `<input>` 解析源 deck |
| H3 xlsx 打开其它文件 / 合并工作簿 | ↪ L1 | 文件导入只得到临时副本，替换当前 ref 或合并 sheet 需要宿主新页面 / 引擎 sidecar；不在 L0 硬做 |
| B8 xlsx 大筛选 / 查询刷新 | ↪ L1 | 流式工作簿的整表不在页面模型里，需要宿主索引与联网取数 |

> H1 的 XLSX 读取只取首表缓存值（公式值，不读公式），与上游 `readSheetRows` 的数据源语义一致；
> 日期仍是文件里的序列号，不做格式化。

> “新增 API 不破坏现有调用”不等于“零影响”：L1 会扩大插件页面的能力面，L2 会改 SDK 类型面并触发所有第三方插件回归。

---

### 0.3 本轮额外交付（可执行清单第一批）

| 项 | 状态 | 落点 |
| --- | --- | --- |
| docx 邮件合并规则 + 收件人/筛选/排序 | ✅ 已交付 | `mail-merge/rules.ts`、`recipients.ts`、`range.ts`、`RecipientDialogs.tsx`、`MailMergeDialog` |
| pptx 动作/声音/放映设置读取 | ✅ 已交付 | `getActions`、`setActions`、`getSlideActions`、`getActionSoundUrl`、`getTransitionSoundUrl`、`pickSoundFile`、`pickActionFile`、`getShowSetup`、`getCustomShows`、`handoutSetup` |
| pptx 替代文字 / 插入对象 | ✅ 已交付 | `getAltText`、`setAltText`、`pickObjectFile`、`insertObject`（OLE 图标/空对象） |
| docx 页码对话框 | ✅ 已交付 | `PageNumbersDialog` + 插入▸页码菜单入口 |
| pdf 日期表单域写回 | ✅ 已交付 | `save-map.ts` 不再把 `formFields.dateFormat` 标成 unsupported；按 text field 写回 |
| pdf 页面几何操作 | ✅ 已交付 | `shared/edit/page-layout.ts`：改纸张尺寸、裁剪、N-up 拼版、网格拆页、替换页；host 接 `setPageSize/cropPages/mergePages/splitPages/replacePages` |
| pdf 图片替换落盘 | ✅ 已交付 | `save-map.ts` 支持 `imageEdits.replaceImage`，裁剪/抠图/视觉替换按覆盖图写入 |
| pptx 文档属性 / 只读标记 | ✅ 已交付 | `getProperties`、`setProperties`、`getReadOnly`、`setReadOnlyRecommended` |

---

## 1. 硬阻塞总表

| ID | 优先级 | 阻塞项 | 主要影响 | 卡点 | 现有兜底 |
| --- | --- | --- | --- | --- | --- |
| B1 | P0 | 宿主打印 / PDF 输出管线 | pdf 向量打印、拼版；docx 导出 PDF/图片；xlsx 打印/PDF；pptx 打印参数 | 宿主无 `printToPDF` / `print` / 打印机能力 | 页面 `window.print()` 栅格；部分导出直接失败 |
| B2 | P0 | 第二屏 / 屏幕枚举 | pptx 自动第二屏、自动全屏、交换显示器 | 宿主无屏幕枚举/窗口放置 API | Document PiP 手动拖；`getScreenDetails` 在 Electron 不可靠 |
| B3 | P1 | 屏幕截图取源 | pptx 截图；xlsx 截图插入 | 宿主无 `desktopCapturer` / `captureScreenSource` | 统一返回 `denied` / `null` |
| B4 | P1 | 页面关闭前保存确认 | 四插件脏文档关闭 | 宿主 `setViewDirty` 空实现，无关闭前询问通道 | 自动保存 + 恢复副本 |
| B5 | P1 | 外部修改通知 | 四插件外部改文件提示 | 工作区 watcher 只刷新资源树，不给已打开的 ref 发 `changed` | 保存时 `baseHash` 报 stale |
| B6 | P1 | 任意路径 / 多文件 / 目录写出 | docx 样式写回另一个文件；pdf 拆分/拼版 PDF；docx/pptx 导出图片到目录 | SDK `ctx.fs.write` 仅工作区 ref；只有单文件 `save:` token | 每次弹保存框；`node:fs` + `resolveSave`；浏览器下载 |
| B7 | P2 | 本机字体索引 | docx 字高 / 行距精度 | 宿主无 `fontMetrics` / 本机字体目录服务 | `word-faces.json` 降级 |
| B8 | P1/P2 | xlsx 查询刷新 / 打印 | 查询刷新、打印导出 | 宿主缺 `refreshWorkbookConnection` / 打印管线（大筛选已走 wasm `filter_rows`） | 页面桥显式降级并显示原因 |

---

## 2. 逐项清单

### B1 宿主打印 / PDF 输出管线

- [ ] **B1-1 pdf 向量打印 / 命名打印机**
  - 现状：`printFile` / `printImposed` / `imposePrint` / `saveImposedPdf` 明确失败。
  - 证据：`packages/pdf/src/viewer/genoffice/host.ts:415-417`。
- [ ] **B1-2 pdf 拼版（书册 / 海报 / N-up 向量）**
  - 现状：`mergePages` 报“需要宿主 print-to-pdf”；页面只做栅格 2/4 页合一。
  - 证据：`packages/pdf/src/viewer/genoffice/host.ts:361`。
- [ ] **B1-3 docx 导出 PDF**
  - 现状：`printPdfBuffer` 返回 `{ ok: true }` 但没有字节；单纸张路径调用
    `window.desktop.exportPdf`，而 host adapter 没有该方法。
  - 证据：`packages/docx/src/page/host.ts:275-281`；
    `packages/docx/src/editor/file-actions.ts:1491,1583`。
- [ ] **B1-4 docx 导出图片**
  - 现状：`pickExportImagesTarget` 返回 `null`、`writeExportImage` 空实现；
    需要“目录 token + 多文件写”。
  - 证据：`packages/docx/src/page/host.ts:275-276`。
- [ ] **B1-5 docx 分组打印 / 多纸张合并**
  - 现状：`saveMergedPdf` 空成功；`printPdfBuffer` 无输出。
  - 证据：`packages/docx/src/page/host.ts:280-281`。
- [ ] **B1-6 xlsx 打印 / 导出 PDF / 打印机列表**
  - 现状：`printWorkbook`、`exportPdf` 返回“暂不支持”；`listPrinters` 返回空。
  - 证据：`packages/xlsx/src/editor/workstudio-host.ts:1007-1009`。
- [ ] **B1-7 xlsx 双面 / 份数 / 选机**
  - 现状：只有能力探测，没有宿主打印任务。
- [ ] **B1-8 pptx 打印驱动参数**
  - 现状：`printSlides` 会先探测宿主 `shell/native/print`；不存在时回退 iframe，
    份数/双面/选机不生效。
  - 证据：`packages/pptx/src/page/host.ts:1982-2012`。

**建议宿主接口（草案）**：

```ts
// 二选一：直接给页面一个打印任务通道，或给插件主进程 printToPDF/print
printToPDF(htmlOrUrl, options): Promise<Uint8Array>
print(htmlOrUrl, options: {
  deviceName?: string
  copies?: number
  duplex?: 'simplex' | 'short-edge' | 'long-edge'
}): Promise<{ ok: boolean; error?: string }>
listPrinters(): Promise<PrinterInfo[]>
printerOptions(queue: string): Promise<PrinterOption[]>
```

**验收**：pdf 能导出向量 PDF；docx 能导出 PDF/图片；xlsx 能打印并选双面；
pptx 打印对话框的份数/双面/选机生效。

---

### B2 第二屏 / 屏幕枚举

- [ ] **B2-1 pptx 自动检测第二屏**
- [ ] **B2-2 pptx 自动全屏到第二屏**
- [ ] **B2-3 pptx 交换显示器**

现状与证据：

- `setShowFullScreen` 抛“全屏切换是宿主窗口能力（工单 H5）”：
  `packages/pptx/src/page/host.ts:3192`。
- `presenterSwap` 依赖 `window.getScreenDetails`，不可用时返回 `false`：
  `packages/pptx/src/page/host.ts:2570-2578`。
- `docs/architecture.md` 已注明 Chromium 不向页面暴露屏幕枚举/PiP 全屏权限。

**建议宿主接口**：

```ts
screens(): Promise<{ id: string; bounds: Rect; primary: boolean }[]>
moveWindowToScreen(windowId, screenId): Promise<boolean>
setViewFullScreen(viewId, screenId | null): Promise<boolean>
```

**验收**：进入放映能自动选择非主屏并全屏；可交换两个屏幕。

---

### B3 屏幕截图取源

- [ ] **B3-1 pptx 屏幕截图**
- [ ] **B3-2 xlsx 截图插入（如需要）**

现状与证据：

- xlsx host adapter：`captureScreenSources` 返回 `denied`，`captureScreenSource` 返回 `null`：
  `packages/xlsx/src/editor/workstudio-host.ts:923-924`。
- pptx host 没有实现 `captureScreenSource`，走 Proxy 兜底返回 `null`；
  `ScreenshotDialog` 已随 pin 进来，但取不到源。

**建议宿主接口**：

```ts
captureScreenSources(): Promise<{ status: 'ok' | 'denied'; sources: ScreenSource[] }>
captureScreenSource(id: string, options?: { hideWindow?: boolean }): Promise<Uint8Array | null>
```

**验收**：pptx 截图对话框能列出窗口/屏幕并截到图。

---

### B4 页面关闭前保存确认

- [ ] **B4-1 docx 关闭前保存确认**
- [ ] **B4-2 xlsx 关闭前保存确认**
- [ ] **B4-3 pptx 关闭前保存确认**
- [ ] **B4-4 pdf 关闭前保存确认（页面只读时可不做）**

现状与证据：

- 宿主 `setViewDirty` 是空实现：
  `D:/TS/Work Agent/WorkStudio/src/main/domains/shell/native.ts:1138`。
- 插件侧 `onCloseSaveRequest` 要么是空订阅，要么没有调用方：
  docx `packages/docx/src/page/host.ts:298`；
  pptx `packages/pptx/src/page/host.ts:745` 只是注册 handler，没有宿主触发方。
- xlsx 依赖自动保存与恢复副本，README 已写明“不弹保存确认”。

**建议宿主接口**：

```ts
// 关闭视图前询问；页面返回 save / discard / cancel
views.requestClose(windowId, viewId): Promise<'save' | 'discard' | 'cancel'>
// 或宿主发事件到页面，页面回执
onCloseRequest(handler): () => void
respondClose(result): void
```

**验收**：有未保存修改时关闭标签会询问；取消后标签保留。

---

### B5 外部修改通知

- [ ] **B5-1 四插件的外部改文件提示**

现状与证据：

- WorkStudio 有工作区 watcher：
  `D:/TS/Work Agent/WorkStudio/src/main/domains/workspace/module.ts:280-308`。
- 但 watcher 只做 `scheduleResourceRefresh(['docs'])`，没有按 ref 调
  `registry.changed(ref)`；打开中的文档收不到 `workspace/<ref>/changed`。
- 本仓 pdf 已经订阅 `workspace/<ref>` 的 `changed`：
  `packages/pdf/src/page/channel.ts:56-64`；其他插件没有。
- 当前只能保存时用 `baseHash` 发现冲突（四插件一致）。

**建议宿主接口**：

```ts
// 对已打开/已订阅的 ref 发 changed；只在内容真的变化时发
workspace.watchRef(ref): () => void
// 或复用现有事件：workspace/<wsId>/<ref> 的 changed
```

**验收**：用外部编辑器改文件后，已打开页面出现“文件已变化，是否重载”提示。

---

### B6 任意路径 / 多文件 / 目录写出

- [ ] **B6-1 docx 样式管理器“写回另一个文件”**
- [ ] **B6-2 pdf 拆分多文件**
- [ ] **B6-3 pdf 保存拼版 PDF**
- [ ] **B6-4 docx 导出图片到目录**
- [ ] **B6-5 pptx 导出图片到目录**

现状与证据：

- SDK `PluginFs` 只有 `read(ref)` / `write(ref)`：
  `D:/TS/Work Agent/WorkStudio/packages/sdk/src/context.ts`。
- `PluginScope.files` 只有 `resolveInput` / `resolveSave`，`save:` token 是单文件：
  `D:/TS/Work Agent/WorkStudio/packages/sdk/src/scope.ts`；
  `src/main/plugin/files.ts`。
- 页面只能通过 `shell/native/saveFile` 拿单文件 token：
  `packages/xlsx/src/page/bridge.ts:141`；
  `packages/pptx/src/page/channel.ts:84`；
  `packages/pdf/src/page/channel.ts:48`。
- 结果：
  - docx `StyleOrganizerDialog` 明确不做“写回源文件”；
  - pdf `splitPdf` / `splitPages` 报“需要宿主多文件写入”；
  - docx `pickExportImagesTarget` 返回 `null`。

**建议 SDK 接口（二选一）**：

```ts
// 方案 A：给插件主进程按 token 写
ctx.files.write(token: string, bytes: Uint8Array): Promise<void>
ctx.files.writeMany(items: { token: string; bytes: Uint8Array }[]): Promise<void>

// 方案 B：给页面/插件一个目录 token
pickDirectoryToken(): Promise<{ token: string; name: string }>
ctx.files.writeInDirectory(token, relativePath, bytes): Promise<void>
```

**验收**：pdf 一次拆成多份；docx 样式管理能选定另一个 .docx 并写回；
导出图片能选目录并一次写多张。

---

### B7 本机字体索引

- [ ] **B7-1 docx 字高 / 行距精确排版**

现状与证据：

- docx 的 `font-resolve.ts` 会探测 `window.desktop.fontMetrics`，没有就降级。
- WorkStudio 全仓没有 `fontMetrics` 相关实现。
- `docs/genoffice-feature-gap.md` §3 已把 H2 列为宿主工单。

说明：这不是“绝对做不了”——插件主进程理论上可以扫系统字体文件；
但按当前分层，字体目录/度量更适合宿主提供，插件不重复造。

**建议宿主接口**：

```ts
fontMetrics(families: string[]): Promise<Record<string, {
  ascent: number
  descent: number
  lineGap: number
  unitsPerEm: number
}>>
```

**验收**：docx 字高/行距与 Word/WPS 对比在 1px 内。

---

### B8 xlsx 大筛选 / 查询刷新

- [ ] **B8-1 大筛选面板**
  - 需要宿主先索引整张表，再按列分页。
  - 现状：页面桥显式抛错：
    `packages/xlsx/src/editor/workstudio-host.ts:716-718`。
- [ ] **B8-2 查询刷新**
  - 需要宿主按工作簿连接联网取数。
  - 现状：页面桥显式抛错：
    `packages/xlsx/src/editor/workstudio-host.ts:720-722`。
- [ ] **B8-3 双面打印**
  - 归入 B1 打印管线。

`packages/xlsx/scripts/audit-features.mjs` 的口径是“降级 2”，不是“缺 0”。

---

## 3. 已解封 / 可降级清单

| 原项 | 新判定 | 替代路径 | 证据 |
| --- | --- | --- | --- |
| H1 邮件合并数据源 | **不再是宿主阻塞** | 页面 `<input type=file>` + `fileToken`；CSV 直接解析，xlsx 需本仓补导入 | `packages/sdk/src/bridge.ts:84`；`packages/docx/src/editor/mail-merge/csv-source.ts` |
| H3 文件选择器 | **不再是宿主阻塞** | `fileToken` + `scope.files.resolveInput`；原生 `pickFile` 未对插件页开放但不是必须 | `src/preload/work-studio.ts:84-88`；`src/main/plugin/files.ts:48-60` |
| H4 跨窗口广播 | **不再是宿主阻塞** | 插件事件 `<pluginId>/events` 已能广播到所有订阅窗口；pptx 需加广播命令并接 `onDeckChanged` | `packages/sdk/src/contribution.ts`；`src/main/plugin/manager.ts`；`src/main/registry/resource.ts` |
| H6 视频流式写盘 | **降级为性能项** | 分片命令 + 插件临时文件 + `save:` token 可做；没有流式 IPC 只是内存/时延问题 | `packages/pptx/src/page/host.ts:1910-1935` |
| PDF 标签标题 | **已解封** | 宿主 `shell/<ws>/views/title` 命令 | WorkStudio `8ce44a5`；`src/main/domains/shell/domains.ts:482` |
| PDF range read | **降级为性能项** | 当前整份读 + 内存切片；不影响功能 | `docs/pdf-design.md` §10 |
| H2 字体索引 | **宿主优先，但不是绝对不可做** | 插件主进程也可扫字体；建议仍由宿主提供 | `packages/docx/src/editor/font-resolve.ts` |

---

## 4. 文档写成“等宿主”、其实是本仓可做的项

- [x] docx 比较文档选第二个文件（页面 host.ts `openDocx()` 用 `<input type=file>` 实现，`pickCompareFile` 已接）
  - `review-actions.ts:352` 调 `window.desktop.openDocx()`；
    `packages/docx/src/page/host.ts:179` 返回 `null`。
  - 改为 `<input type=file>` + `fileToken` 即可。
- [x] docx 样式管理器写回另一个文件（`writeDocxStyles` + File System Access / 下载兜底）
  - 如果接受“先选保存位置”，用 `saveFile` token + `node:fs` 可做；
    只有“静默写回上游打开的文件”才需要宿主 `organizerOpen/organizerSave`。
- [x] pptx 重用幻灯片 / 连接放映 / 打开动作文件 / 选声音/对象文件（`page/host.ts` 的 `pickFile` 统一实现）
  - 代码注释写“需要宿主文件选择器”，但页面 `<input>` 已够用；
    “连接放映需要另开文件窗口”属于产品交互，不是 SDK 阻塞。
- [x] xlsx 合并工作簿（`selectWorkbooksForMerge` 本地文件选择实现；打开其它文件走宿主菜单）
  - `selectWorkbook` 当前提示“宿主未提供文件选择器”，但 `fileToken` 路径可用；
    属于本仓没接。
- [x] docx `pickDocx` / 索引 concordance（已用 `<input type=file>` 绕过）
  - 已经用 `<input type=file>` 绕过，不需要宿主。

---

## 5. SDK 能力缺口

| 缺口 | 影响 | 是否阻塞功能 | 现有绕过 |
| --- | --- | --- | --- |
| `ctx.fs.write` 只允许工作区 ref | 不能直接写用户选的任意路径 | 是（B6） | `resolveSave` + `node:fs`（pdf 已用） |
| 没有 `ctx.files.write(token, bytes)` | 插件主进程写 save token 仍要碰绝对路径 | 是（B6 的规范缺口） | `node:fs/promises.writeFile` |
| 没有目录 / 多文件 token | 拆页、图片导出目录 | 是（B6） | 每次弹保存框；浏览器下载 |
| 没有 range read | pdf 大文件只能整份读 | 否（性能） | 主进程缓存 1–2 份 |
| 没有 page session / view 生命周期 | docx/xlsx/pptx 需自维护租约 | 否 | 插件租约（lease） |
| `ArgSpec` 没有对象/数组 | 复杂命令参数只能 JSON 字符串 | 否 | `JSON.stringify` |
| `PluginScope` 没有 view title | PDF 标签标题 | 否（已由页面命令补上） | `shell/<ws>/views/title` |

---

## 6. 审计口径说明

- `node packages/pptx/scripts/audit-host-surface.mjs`
  - 输出“缺 0”，但它把 `stubs.*` 也算作已实现。
  - 当前：真实现 286 · 兜底桩 30 · 桩被真实现覆盖 143（大多是字面量与已交付真实现覆盖的旧桩）。
  - 因此“缺 0”只代表**成员名没有缺**，不代表宿主能力齐。
- `node packages/xlsx/scripts/audit-features.mjs`
  - 输出 `ok 10 · 降级 2 · 缺 0`；真正的宿主缺口看“降级 2”。
- `node packages/docx/scripts/audit-upstream.mjs`
  - 只比文件/上游覆盖，不判断宿主能力。
- `node packages/pdf/scripts/audit-upstream-coverage.mjs`
  - 同名口径，未覆盖 90 不等于全部是宿主缺口。

---

## 7. 建议的工单修订

### 保留

- [ ] H5：屏幕枚举 / 第二屏
- [ ] H8：`captureScreenSource`
- [ ] H10：页面关闭前保存确认
- [ ] H11：外部修改通知
- [ ] H2：字体索引（按需）

### 合并 / 扩写

- [ ] **H7 + H9 → 宿主打印管线**
  - 覆盖 pdf 向量/拼版、docx 导出 PDF/图片、xlsx 打印/PDF、pptx 打印参数。

### 新增

- [ ] **H12：目录 / 多文件写出 token（SDK）**
  - 解决 pdf 拆分、拼版 PDF、docx/pptx 图片导出目录。
- [ ] **H13：save token 写入 API**
  - `ctx.files.write(token, bytes)`，避免插件直接碰绝对路径。

### 降级 / 删除

- [ ] H1 → 插件 backlog（邮件合并数据源）
- [ ] H3 → 插件 backlog（用 `fileToken` / `<input>`）
- [ ] H4 → 插件 backlog（插件事件广播）
- [ ] H6 → 性能项（分片 + 临时文件）
- [ ] PDF 标签标题 → 从缺口文档删除

---

## 8. 复跑命令

```bash
# xlsx：功能接线 + 显式降级
node packages/xlsx/scripts/audit-features.mjs

# pptx：宿主面（注意“缺 0”含兜底桩）
node packages/pptx/scripts/audit-host-surface.mjs

# docx：上游覆盖
node packages/docx/scripts/audit-upstream.mjs

# pdf：上游同名覆盖
node packages/pdf/scripts/audit-upstream-coverage.mjs

# 宿主侧关键证据（WorkStudio 仓）
grep -rn "printToPDF\|webContents.print\|desktopCapturer\|fontMetrics" src/main packages/sdk/src
grep -n "setViewDirty" src/main/domains/shell/native.ts
grep -n "title" src/main/domains/shell/domains.ts | head
```

---

## 9. 变更记录

| 日期 | 变更 |
| --- | --- |
| 2026-12-14 | 初版：按 WorkStudio `0.6.30` / SDK `0.3.7` 复核 11 项宿主工单，确认 7 类硬阻塞；H1/H3/H4/H6 降级；PDF 标签标题标记为已解封 |
