# PPTX 宿主侧（WorkStudio）执行清单

> 目的：把 PPTX 剩余的 3 个「需宿主」缺口落成可执行工单：
> 打印驱动参数、观众窗口第二屏、AI 命名文件（外加可选的视频流式写盘）。
>
> 基准：`WorkStudio @ 0.6.18`（`electron ^44`）、`WorkOffice @ 0.3.10`、`vendor/genoffice @ f6c2358c`。
> 核对时间：2026-12。**状态：WorkStudio 无改动；打印契约的插件侧已就绪，其余三项等待宿主。**
> 剩余项总表见 [`pptx-remaining-checklist.md`](./pptx-remaining-checklist.md)。
>
> **约束：本仓库不修改 WorkStudio。** 插件侧已按下面的契约做了能力探测与回退
> （`page/host.ts` 的 `hostCommand`；宿主命令不存在/被拒时自动隐藏打印机设置并回退 `iframe.print`），
> 宿主团队按本文落地命令 + 白名单后，功能零改动自动启用。

---

## 0. 现状核查（决定了接入方式）

| 事实 | 证据 |
| --- | --- |
| 插件页只有三动词桥：`command/subscribe/notify` | `WorkStudio/src/preload/work-studio.ts` |
| 插件视图的命令授权白名单只有 `saveFile` / `openExternal` / `workspace …/resources action` / 自己域的 `shell/<ws>/views open` | `src/main/registry/authorization.ts`（`NATIVE_ALLOW`、`commandDenialOf`） |
| 宿主没有任何打印能力：全仓无 `webContents.print` / `getPrintersAsync` | `git grep -n "webContents.print\|getPrintersAsync"` → 无结果 |
| 没有显示器/第二屏命令：`screen` 只在 `native.ts` 里取光标位置 | `src/main/domains/shell/native.ts:492` |
| 没有页面级 AI 文本生成命令；AI 只服务助手会话 | `src/main/domains/agent/domains.ts`（只有 session/prompt 等） |
| 插件页可以要求宿主开自己的页面（同插件 URL） | `authorization.ts` 里 `shell/<workspaceId>/views` `open` 分支 |
| 上游已有可移植实现：打印任务/打印窗口/驱动选项、演示者窗口、命名 | `vendor/genoffice/packages/electron-utils/src/{print-job,print-window,printer-options}.ts`、`apps/slides/src/main/{presenter-show,print-window}.ts`、`apps/slides/src/renderer/file-naming.ts` |

**接入模式（三项通用）**：宿主新增命令 → 加进插件视图授权白名单 → 插件 `page/host.ts` 里对应的 shim 优先走宿主、失败回退现有实现。
`window.workStudio.command()` 是泛型字符串协议，**不需要改 SDK 类型**。

---

## 1. P1｜打印驱动参数（打印的最后一块）

**目标**：份数 / 逐份 / 双面 / 选择打印机 / 系统打印对话框 真生效；讲义 4-9、顺序、备注、方向、边框已在插件侧完成。

### 1.1 宿主（WorkStudio）

- [ ] 物化上游打印实现（**能 git 不 fork**）：在 WorkStudio 加 `scripts/sync-upstream.mjs`，从 `vendor/genoffice/packages/electron-utils/src/` 同步到 `src/main/platform/print/`：
  - `print-job.ts`（`PrintJobOptions` → `webContents.print` 参数、`printOutcome`）
  - `print-window.ts`（临时目录 + 隐藏窗口 + 字体/图片就绪探针 + Windows 需 `show()`）
  - `printer-options.ts`（`lpoptions` 解析、name/value 字符集校验）
  - `print-cups.ts`（可选：Linux 静默路由用；Windows/macOS 走 Electron）
- [ ] `src/main/domains/shell/native.ts`（`ShellHost`）新增：
  - `listPrinters(): Promise<PrinterInfo[]>` —— 取 `workbench.webContents.getPrintersAsync()`，映射 `{ name, displayName }`。
  - `printerOptions(queue: string): Promise<PrinterOption[]>` —— 仅 Linux/CUPS；其它平台返回 `[]`。
  - `printHtml(html: string, job: unknown, parent?: BrowserWindow): Promise<{ ok: boolean; canceled?: boolean; error?: string }>` ——
    建 `new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })`，
    调 `loadPrintHtml()` → `webContents.print(printJobOptions(job), cb)` → 清理临时目录/窗口。
- [ ] `src/main/domains/shell/domains.ts`（`shell/native` 资源）新增三个命令，风格照 `saveFile`：
  ```ts
  resource.command('listPrinters', { summary: '列出打印机', args: {}, run: () => host?.listPrinters() ?? [] })
  resource.command('printerOptions', { summary: '打印机驱动选项', args: { queue: { type: 'string', required: true } },
    run: (i) => host?.printerOptions(String(i.queue)) ?? [] })
  resource.command('print', { summary: '打印 HTML 文档',
    args: { html: { type: 'string', required: true }, job: { type: 'string' } },  // job 用 JSON 字符串，避免深层对象校验
    run: (i) => host?.printHtml(String(i.html), parseJson(i.job)) ?? { ok: false, error: 'print unavailable' } })
  ```
  安全：`html` 长度上限（如 64 MB）、`job` 白名单字段（`deviceName/copies/collate/duplex/pageSizeIn/driverOptions`）、
  只接受插件视图来源（`ctx.origin.type === 'view'` 且 `pluginId === 'pptx'`，或对所有插件开放但记审计日志）。
- [ ] `src/main/registry/authorization.ts`：`NATIVE_ALLOW` 增加 `'listPrinters'`、`'printerOptions'`、`'print'`。
- [ ] 测试：`e2e/specs` 或主进程单测——`printJobOptions` 参数校验（copies 1–999、duplex 三值、pageSize 1–200in、driverOptions 上限/字符集）、
  `printOutcome` 取消与失败语义、授权白名单（插件视图可调、web 视图不可调）。

### 1.2 插件（WorkOffice）

- [x] `packages/pptx/src/shared/ipc.ts`：新增 `PrintDuplex`/`PrinterInfo`/`PrinterOption`/`PrintJobOptions` 与 `PrintSlidesOp.job`（对齐上游类型），
  `SlidesApi` 加 `listPrinters()`、`printerOptions(queue)`。
- [x] `packages/pptx/src/page/host.ts`（能力探测，宿主未就绪时回退）：
  - `printSlides`：先 `buildPrintDocumentHtml(...)`（已接），再
    `window.workStudio.command('shell','native','print',{ html, job: JSON.stringify(op.job) })`；
    宿主不可用/`ok:false` 时回退现有 `iframe.print()`。
    `job.deviceName` 为空串表示系统对话框，`null/undefined` 同样走系统对话框；macOS 默认系统对话框。
  - `listPrinters` / `printerOptions`：转调宿主命令，异常返回 `[]`。
- [x] 打印对话框：已换上游 `apps/slides/src/renderer/components/PrintDialog.tsx`（含打印机/份数/逐份/双面/驱动选项），
  打印机设置段按宿主能力显示（`listPrinters` 失败/为空时隐藏，其余行为不变）。
- [x] i18n：打印机段文案（`appPrintPrinter*`、`appPrintCopies`、`appPrintCollate`、`appPrintDuplex*`）已进 21 语言包（值取自上游）。
- [ ] 验收：Windows 同名双面/份数/逐份 + 指定打印机；Linux CUPS 驱动选项；macOS 系统对话框；
  A4 讲义不被切成两页（`pageSizeIn` 已由上游 `printJobOptions` 处理）。

**估时**：宿主 1–1.5 天 + 插件 0.5 天（含 e2e/手动验收）。**依赖**：无。

---

## 2. P2｜观众窗口：自动第二屏 / 全屏 / 交换显示器

**目标**：`presenterStart` 在有外接屏时把观众视图自动放到第二屏全屏；无外接屏回退现有 Document PiP。

### 2.1 宿主

- [ ] `src/main/domains/shell/native.ts` 新增（或扩展 `shell/<ws>/views` 的 `open`）：
  ```ts
  presenterView(input: { url: string; fullscreen?: boolean; displayId?: number }):
    Promise<{ windowId: string; displayId: number } | null>
  ```
  - `screen.getAllDisplays()` 选屏：优先非主屏（`display.id !== screen.getPrimaryDisplay().id`），否则同屏全屏。
  - `new BrowserWindow({ fullscreen: true, autoHideMenuBar: true, backgroundColor: '#000' })`，加载插件页 URL
    （必须 `parsePluginUrl(url)?.id === pluginId`，防任意页面）。
  - 返回 `windowId`；窗口关闭时销毁并通知页面（沿用 `shell/<ws>/views` 的 close 事件即可）。
- [ ] `shell/native` 命令：`presenterView`、`displayList`（`{ id, label, primary, bounds, scaleFactor }`）、
  `moveToDisplay({ windowId, displayId, fullscreen })`。
- [ ] `authorization.ts`：允许插件视图调用上述 3 个命令（`NATIVE_ALLOW` 或新分支）。
- [ ] 参考实现：上游 `apps/slides/src/main/presenter-show.ts`（外接屏窗口 + 状态同步 + audience→presenter 回传），
  只移植窗口/选屏/同步，不搬 Electron IPC 名。

### 2.2 插件

- [ ] `page/host.ts` `presenterStart`：先问宿主 `displayList`；有第二屏 → `presenterView({ url: <自己页面 URL + ?audience=1>, fullscreen: true })`；
  否则回退 `documentPictureInPicture`（现有实现保留）。
- [ ] 页面 `?audience=1` 渲染 `AudienceView`（上游已有组件），数据仍走现有租约/`subscribe` 通道；关闭窗口时 `queue.stop()`。
- [ ] 验收：单屏/双屏/三屏、热插拔（`screen` 事件）、Esc 退出全屏、关闭观众窗后演示者仍可继续、拔掉第二屏自动回退。

**估时**：宿主 1.5–2 天 + 插件 0.5–1 天。**依赖**：插件需要一个 audience 页面路由（现有 `page/main.ts` 加参数分支）。

---

## 3. P2｜AI 命名文件（Name with AI…）

**目标**：文件菜单出现「用 AI 命名…」，用当前 deck 的**模型可见投影**生成文件名；用户确认后进另存为。

### 3.1 宿主

- [ ] `src/main/domains/agent` 新增资源动作（或独立 `ai` 域）：
  ```ts
  suggestFileName(input: { text: string; locale?: string; maxChars?: number }):
    Promise<{ name: string }>
  ```
  - 单轮 completion（无工具、无会话落盘），复用 `model-catalog`/`credentials` 的当前模型；
  - 10s 超时；失败返回 `CallFailure('failed', …)`，不自动改文件名；
  - 输入只接受纯文本（≤ 20k 字符），**不做**文件读写。
- [ ] `authorization.ts`：插件视图调用需一次授权（`grant: 'once'`，或首次弹窗后 session 记住）——
  命名会把文本发到模型，属于用户可见的外发行为。
- [ ] 测试：超时/无 provider/空文本/超长文本；不把返回内容当路径（只取文件名字符并截断）。

### 3.2 插件

- [ ] 物化上游 `apps/slides/src/renderer/file-naming.ts`（`textForModel` 投影 + 只取文件名字符 + 去扩展名）。
- [ ] `page/host.ts` 加 `suggestFileName` shim → 宿主命令；不可用时隐藏菜单项。
- [ ] Ribbon 文件菜单加「Name with AI…」（上游 `ribbonFileNameWithAi`），成功后填入另存为对话框。
- [ ] 验收：中文标题生成合法文件名；隐藏文本（redaction）不进输入；取消/超时不影响未保存状态。

**估时**：宿主 1 天 + 插件 0.5 天。**依赖**：产品需确认“页面内容外发到模型”的授权文案。

---

## 4. P2/P3｜视频导出改为流式写盘（可选）

现状：`videoFileOpen/Write/Close` 在 `page/host.ts` 里把分片攒在内存，长 deck 会吃内存。
上游 `encoder.ts` 本来就是流式写盘，所以只要宿主补文件句柄即可**不 fork 上游代码**。

- [ ] 宿主 `shell/native`：`fileOpen({ name, ext })` → token；`fileWrite({ token, dataB64, position })`；`fileClose({ token, discard })`。
  沿用 `PluginFiles` 的一次性 token 思路（插件临时区/保存对话框二选一），限制单文件大小与并发。
- [ ] `authorization.ts` 白名单 + 审计日志。
- [ ] 插件 `page/host.ts`：保留内存实现作为回退；宿主可用时用宿主句柄。
- [ ] 验收：30 页 1080p 导出内存平稳（< 200 MB）、取消即删除半成品、文件名/路径来自宿主保存对话框。

**估时**：1 天。

---

## 5. 顺序与验收矩阵

| 顺序 | 工作流 | 估时 | 验收 |
| --- | --- | --- | --- |
| 1 | 打印驱动参数 | 1.5–2 天 | Win 双面/份数/选机；macOS 系统对话框；A4 不被切页 |
| 2 | 观众窗口第二屏 | 2–2.5 天 | 双屏自动全屏、单屏回退 PiP、热插拔 |
| 3 | AI 命名 | 1.5 天 | 生成合法名称、redaction 生效、授权一次 |
| 4 | 视频流式写盘 | 1 天 | 长视频内存平稳、取消清理 |

**跨仓约定**：先在 WorkStudio 加命令 + 白名单（各自带单测），插件侧同一个 PR 里接线并保留回退；
WorkOffice 的 `pnpm verify:pptx` 仍应保持 `commands=19`（这些是页面能力，不是 agent 命令）。

**风险**

- 打印：Windows 隐藏窗口需 `show()` 才有原生对话框（上游已处理）；macOS `deviceName` 不生效，保持系统对话框；
  Linux 驱动选项依赖 `lpoptions`，非 CUPS 环境返回 `[]`。
- 观众窗口：需要插件页新增 audience 路由，注意租约（同一文件的第二个页面不能抢 attach）。
- AI 命名：外发文本的授权与 redaction 必须走 `textForModel`，不能传原始 run。
- 视频流式：写盘 token 不能泄漏绝对路径（沿用 `PluginFiles`）。

**WorkStudio 当前工作区有他人未提交改动**（`src/renderer/pages/settings/main.tsx`），动手前先确认分支。
