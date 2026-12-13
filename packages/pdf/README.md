# pdf（PDF · `.pdf`）

`pdf` 只做一件事：**打开一个 PDF 看，并让助手读它的文本与版面**。

- **只读**：没有编辑、注释写回、合并 / 拆分；唯一的写盘动作是「另存副本」（`pdf.saveCopy`）。
- **不做**目录与集合：`resources.pdf` 的 `ls` / `find` 恒为空。
- **不做**整份抽出到资源层：`read` 只给元数据，抽全文必须走页面通道。

| 项 | 值 |
| --- | --- |
| 包 | `@workstudio/plugin-pdf` `0.3.11` |
| 宿主契约 | `@work-studio/sdk` `^0.2.0` |
| 实现方案 | [`docs/pdf-design.md`](../../docs/pdf-design.md)（命令与资源 / 页面通道 / 字节预算 / 文本抽取 / 验收） |
| 未完成的边界与宿主缺口 | [`docs/genoffice-feature-gap.md`](../../docs/genoffice-feature-gap.md) §6 |

## 安装与启用

```jsonc
{
  "exports": { "./workstudio": "./dist/engine.js" },
  "workstudio": {
    "id": "pdf",
    "label": "PDF 文档",
    "pages": {
      "content": "dist/page/index.html",
      "settings": "dist/page/settings/index.html"
    },
    "claims": [{ "extensions": ["pdf"], "priority": 100 }],
    "skills": ["skills/pdf"]
  }
}
```

- 认领 `pdf`，priority 100；同一扩展名只能有一个插件生效。
- 安装方式见主 [`README.md`](../../README.md#开发)；zip 自包含，装完**重启 WorkStudio**。
- OCR 的三级引擎里，`tesseract-wasm` 与语言模型随包分发；外部命令 / 系统 tesseract 需要本机自备。

## 命令（4 条）

| 命令 | 通道 | 作用 |
| --- | --- | --- |
| `pdf.read` | 助手 | `context / outline / pages / text / blocks / tables / find`；`blocks/tables` 默认 JSON（`format:"md"` 换 Markdown）；扫描件 `ocr:true` 走离线 OCR；找编号用 `mode:"field"` |
| `pdf.load` | 页面 | 元数据 + hash；≤16 MB 直接把字节一起给 |
| `pdf.chunk` | 页面 | 大文件按范围读（4 MB/块、预取 3 块、一次性预分配拼装，避免 2× 峰值） |
| `pdf.saveCopy` | 页面 | 另存副本：宿主 `saveFile` 签 token + 页面当前字节；**唯一的写** |

资源层 `resources.pdf`：`ls / find` 恒为空（没有目录与集合）；`read` 只给这一个文件的元数据
（页面打开时订阅 `workspace/<ref>`，snapshot 就是 `read`，所以不能在这里抽全文）；`grep` 走文本检索；
`open` 交给页面。

## 数据与安全

- 只读保证：页面不调 `save`；`verify.mjs` 断言 `events !== true`（不需要页面队列）且 `claims` 只有 `pdf`。
- 唯一的写是 `pdf.saveCopy`，且目标必须在工作区内，需要宿主签发的 `saveFile` token。
- 加密 PDF：`pdf.read` 可带 `password`；页面打开时由查看器收口令，**不落盘**。
- 上限（源码常量）：

| 约束 | 值 | 常量 |
| --- | --- | --- |
| 可打开的 PDF | 128 MB | `MAX_PDF_BYTES` |
| `load` 内联字节 | 16 MB | `INLINE_BYTES` |
| 分块大小 / 单块上限 | 4 MB / 8 MB | `CHUNK_BYTES` / `MAX_CHUNK_BYTES` |
| OCR 查找页窗 | 必须给 `page` 或 `fromPage`，最多 20 页 | 引擎入口 |
| 另存/保存冲突 | `baseHash` 不一致即拒 | `command.stale` |

超过 128 MB 直接拒绝打开，**不静默截断**。

## OCR（离线，三级回退）

顺序写死在 `src/engine/ocr/engine.ts`：

1. **显式外部命令**：`WORKSTUDIO_PDF_OCR_CMD`（自备引擎 / 脚本，stdin-in / stdout-out）；
2. **插件离线引擎**：`tesseract-wasm`（`chi_sim` / `eng` 模型随包，`scripts/ocr-assets.mjs` 就位）；
3. **系统 tesseract + 光栅化器**：`pdftoppm` / `mutool` / `gs` 之一，输出 TSV 词框。

语言用 `WORKSTUDIO_PDF_OCR_LANGS` 覆盖。三条都不可用时 `ocr:true` 报 `pdf.ocr-unavailable`，
**不会静默返回空文本**。

```bash
pnpm --filter @workstudio/plugin-pdf ocr:smoke   # 端到端冒烟：三级引擎都试一遍
```

第三方组件与许可声明见 `scripts/ocr-NOTICE.txt`、`scripts/ocr-core-third-party.txt`。

## 页面与设置

`?ref=` → `pdf.load` → 注入 `__pdfBoot` → 启动 PDF.js 查看器；主题跟随 `shell/appearance`。
`plugin://pdf/settings`（`dist/page/settings/index.html`）由插件自渲染，值存在 `plugins/pdf/settings.json`：

| 键 | 说明 |
| --- | --- |
| `locale` | 查看器语言（词典只有中 / 英；`auto` 跟随系统） |
| `view.defaultZoom` | 默认缩放（如 `fitWidth`） |
| `view.defaultSidebar` | 默认侧栏（`none` / 缩略图 / 大纲） |
| `view.defaultSpread` | 默认页排布（`single` / `double`） |
| `view.nightMode` | 夜间阅读（`auto` 跟随界面主题 / `on` / `off`） |
| `view.handPan` | 手型工具（拖动平移，不动文字选择） |
| `view.remember` | 按文件自动保存阅读状态（缩放 / 侧栏 / 页排布 / 旋转 / 页码） |

默认值与归一化在 `src/shared/settings.ts`，设置页与查看器共用。

查看器键位与上游 `keyNav.ts` 一致：空格 / PageUp / PageDown 整屏滚动，←→ 按页（双页模式按行），
缩略图侧栏内有焦点时 ↑↓ 按页，Home / End 到首尾；Ctrl/Cmd+P 打开打印对话框。
阅读位置按「行内比例」记忆，换窗口尺寸或缩放后仍回到原处。

## 目录与产物

```text
src/
├─ engine/index.ts      definePlugin：4 命令 + resources.pdf（只读）
├─ engine/{load,meta,ref,resource,text,text-client,cache}.ts
├─ engine/ocr/          OCR 三级引擎与模型资产
├─ page/{main,channel}.ts      页面入口与命令通道
├─ viewer/              PDF.js 查看器（渲染 / 大纲 / 搜索 / 打印对话框与预览 / 双页 / 夜间 / 手型 / 文本导出 / OCR）
└─ shared/              页面与引擎共用的纯逻辑（chunk / settings / pdf-types / …）
scripts/{build,gen-commands,verify,ocr-assets,ocr-smoke,audit-upstream-coverage}.mjs
tests/*.test.mjs        chunk / engine / layout / geometry / search / text / print / spread / heading-outline / rule-geom / unread-chars / ocr-text / …
src/page/public/icon.svg  插件图标
```

```text
dist/engine.js        definePlugin（没有页面队列，只读）
dist/page/**          ?ref= 页面 + 设置页 + pdfjs 静态资源
commands.json / api.json / api.d.ts
```

## 构建 / 测试

```bash
pnpm --filter @workstudio/plugin-pdf build
pnpm --filter @workstudio/plugin-pdf typecheck
pnpm --filter @workstudio/plugin-pdf test      # 先构建 engine + shared
pnpm --filter @workstudio/plugin-pdf verify    # 契约校验 + 旧面扫描 + OCR 资产自查
pnpm --filter @workstudio/plugin-pdf audit:upstream  # 上游覆盖审计（写 .tmp-docs/pdf-upstream-coverage.md）
```

## 限制与已知缺口

- 上游 `apps/pdf` 是完整 PDF 编辑器（pin `f6c2358c` 下 120 个 TS 文件，HEAD `f444c55a` 137 个），
  本插件只接「查看 + 只读文本 + 离线 OCR」：pin 基线同名已接 22、未覆盖 98
  （写盘导出 28 / 标注 17 / 签名 11 / 文本编辑 10 / AI 6 / 脱敏 6 / 表单 6 / 查看器 6 / 其它 8）。
  逐组原因见 [`docs/genoffice-feature-gap.md`](../../docs/genoffice-feature-gap.md) §6。
  剩余查看器侧可做项已清空；其余属编辑层 / 宿主能力（P4）。多语言 UI 仍只有 zh / en（其余按 en 回落）。
- 打印是页面栅格（150–200 DPI）+ 每张纸一页的版式；书册 / 海报 / 多页合一与原文件向量打印
  需要宿主 `print-to-pdf`（工单 H7）。
- 「页面规则」只用于导出时校正表格列边界，不在界面上画表格线；标注 / 表单 / 编辑层仍属范围外。
- 文本抽取一期只保证「能取到文本」；版面重建（行 / 栏 / 表）以代码与测试为准。
- 搜索需要页面拿到整份字节（PDF.js 的要求），所以大文件的打开成本主要是拼装，不是解析。
- UI 只有 zh / en；上游是多语资源。

## 故障排查

| 症状 | 错误码 | 原因 | 处置 |
| --- | --- | --- | --- |
| 打开被拒 | `pdf.encrypted` | 文档有打开口令 | `pdf.read` 带 `password`；页面里由查看器收口令 |
| 打开被拒 | `pdf.corrupt` | 字节不是可用 PDF / 结构损坏 | 换一份源文件；`pdf.read` 的 audit 结果可定位 |
| 打不开 | `command.too-large` | >128 MB | 拆分或先压缩，插件不静默截断 |
| 抽不到文本 | — | 没有文字层（扫描件） | `ocr:true`；三级引擎都缺时报 `pdf.ocr-unavailable` |
| OCR 报错 | `pdf.ocr-unavailable` | 外部命令 / wasm / 系统 tesseract 都不可用 | `pnpm --filter @workstudio/plugin-pdf ocr:smoke` 定位，必要时装 `pdftoppm` |
| OCR 报错 | `pdf.ocr-budget` | `find` 没给页窗 | 带 `page` 或 `fromPage`（最多 20 页） |
| 另存被拒 | `command.stale` | 文件被外部改过 | 重新打开再另存 |
| 页面打不开 | `command.page-unavailable` | `load` / `chunk` 没有对应页面 | 由宿主打开 `?ref=` 页面后再调 |

## 依赖与许可

PDF.js（Apache-2.0）、`tesseract-wasm` 与 OCR 语言模型随包分发，第三方声明见
`scripts/ocr-NOTICE.txt` / `scripts/ocr-core-third-party.txt`；页面层版面重建来自 GenOffice
（Apache-2.0，见 `NOTICE` 与 `vendor/genoffice/LICENSE`）。插件代码 Apache-2.0。
