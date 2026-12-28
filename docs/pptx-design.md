# pptx 改造方案（GenOffice Slides → WorkStudio SDK 文档页插件）

对象：旧 `packages/pptx-pro`（URA apiVersion 2 + `plan` 写）→ `packages/pptx`（`@work-studio/sdk` 插件，
当前 `0.3.18`）。姊妹文档：[`docx-runtime.md`](./docx-runtime.md)、[`pdf-design.md`](./pdf-design.md)、
[`xlsx-design.md`](./xlsx/xlsx-design.md)、[`architecture.md`](./architecture.md)。

结论先说：

- **页面是唯一写者**：`pptx.save` 只由页面调用；助手写一律 `apply` → 事件 → 页面事务 → 保存 → `ack`，
  没有页面租约就直接拒绝（唯一例外是 `create`，那时页面还不存在）。
- **不做分块编辑，做分块搬运**：打开时整份字节进内存，>8 MB 才走 `load` 分片传输（2 MB/片）；
  编辑模型始终是整份 deck，没有"按页加载"。
- **GenOffice 的 Slides 渲染层整包 fork**：`src/editor` 是 247 个文件的全量副本（原因见 §3.3）；
  而 print / i18n / 笔迹 / 视频导出这些**与宿主无关**的文件改由 `scripts/sync-upstream.mjs` 物化，
  `--check` 保证不漂移。
- **助手面 = 目录 + 语义 op**：上游注册 75 条 op，对模型暴露 62 条，再补一条本插件的 `editChart`
  （落地成上游 `setChart`），分 7 组；页面独占 op 12 条在无页面时整批拒绝。
- **"先看再修"是命令前置条件**：`assets` → `create` → `render` → `review` → `apply` 串成状态机，
  落在 `.workstudio/tmp/pptx/<hash8>/build.json`；deck 变了，渲染与评审自动失效。
- **宿主零改动**：页面身份靠 `attach` 发放的租约令牌，不依赖 `ctx.origin`；脏态用 `report` + 自动保存兜住。

---

## 0. 范围：单个演示文稿文件

| 项 | 规则 |
| --- | --- |
| ref | 必须是 `file://` 且指向**普通文件**；目录 / `http(s)://` / `plugin://` 一律拒绝 |
| 扩展名 | `.pptx` / `.pptm` / `.potx`（与 `claims.extensions` 同集，正则 `\.(pptx|pptm|potx)$`） |
| `resources.pptx.ls/find` | 恒返回 `[]`（不枚举目录，不进资源树） |
| `resources.pptx.read` | 单条投影：`locator = ref#s:<n>` 的幻灯片段（`limit` 默认 40、上限 200；`searchIndex` 时给 `ref#deck` 整体投影，8 MB / 25 万字符封顶，超出标 `partial`） |
| `resources.pptx.grep` | 按页聚合（最多 50 条）：`{locator:ref#s:<n>, kind:'slide', index, title, snippet}` |
| 写 | 单文件整份写；没有多文件批，没有目录级操作 |
| 大小 | 单文件 ≤ 64 MB（`MAX_FILE_BYTES`），超限 `command.too-large` |
| 新建 / 另存 | 单文件；另存必须落在当前工作区内（`ctx.fs` 边界），跨盘 `denied` |

不做：打开文件夹、批量转换、跨 deck 合并、目录监听、外部修改 watcher（保存时靠 `baseHash` 发现冲突）。

---

## 1. 契约映射（旧 → 新）

| 旧（pptx-pro，URA apiVersion 2） | 新（pptx，SDK 0.3） | 说明 |
| --- | --- | --- |
| `apiVersion` / `write:'plan'` / `content` / `model` | **删除** | 新清单没有这些字段 |
| `workstudio.page` | `workstudio.pages.content` | 字段名变化 |
| `workstudio.pages.settings`（无） | `workstudio.pages.settings` | 插件设置页 `plugin://pptx/settings` |
| `workstudio.engine.{tools,plan,exec,read,runtime}` | `exports['./workstudio'] → dist/engine.js` | 五模块塌缩成一个 `definePlugin` |
| `workstudio.skills: [{name,dir}]` | `workstudio.skills: ['skills/pptx']` | 名称/描述由 SKILL.md frontmatter 定义 |
| （无） | `workstudio.claims: [{extensions:['pptx','pptm','potx'], priority:100}]` | 取代 codec 认领 |
| `registerCodec`（MIME → 快照） | `resources.pptx.read()/grep()` → `Item` | codec 概念消失 |
| `registerPresenter`（page + sessionId + data） | `pages.content` + `?ref=` | 页面不再收"会话数据包" |
| `ura.page.bytes` 分块 | `pptx.load {chunked:true}` + `transferId/offset` | 分片仍在，但走命令 |
| `ura.page.commit({type:'plan', plan})` | `pptx.save {bytes, baseHash}` | 写 = 命令 |
| `ura.page.invoke(id, 'pptx_read', …)` | `pptx.read` / 页面内 `pending` 请求 | 页面白名单自动放行自己的域 |
| `ura.page.agentResult` / `extension.bus agent-request` | `ctx.events.emit('request')` + `pending`/`ack` + 租约 | 见 §6 |
| `extension.bus.send({type:'dirty'\|'theme'})` | `pptx.report` 命令 / `subscribe('shell','appearance')` | 见 §6.1 |
| `EngineCtx.{budget, sessionDir, importEpoch}` | `PluginContext` + 插件自管常量（`shared/runtime.ts`） | 预算改自管 |

---

## 2. 依赖策略：vendor 直取 + 页面层整包 fork

### 2.1 三层来源

```text
vendor/genoffice                        ← git submodule，钉 commit（sparse checkout，见 scripts/setup-genoffice.mjs）
  packages/pptx-engine/                ← 打开 / 保存 / 元素级 XML 打补丁（不复制）
  packages/pptx-ops/                   ← runTxn：一批 op = 一个事务、一个 undo 步（不复制）
  packages/pptx-render/                ← Konva 渲染、preset 几何、字体度量（不复制）
  packages/zip-gate/                   ← guardPackage：ZIP 安全解包（不复制）
  apps/slides/src/renderer/            ← 页面层原版（基线）

packages/pptx/src/editor/              ← GenOffice Slides renderer 的全量 fork（247 个文件）
packages/pptx/src/shared/              ← 宿主 / 页面共用的纯逻辑（与上游无关的我们自己写）
packages/pptx/src/engine/              ← 主机侧适配：命令、租约、状态机
```

解析规则（Vite / esbuild / tsconfig 三处同一套 alias）：`@genoffice/<pkg>` 直接指向
`vendor/genoffice/packages/<pkg>/src`，插件包不重复实现引擎。

### 2.2 物化清单：能取上游的绝不 fork

`scripts/sync-upstream.mjs` 从 vendor 取 24 个**与宿主无关**的文件，逐字节对齐：

| 组 | 文件 |
| --- | --- |
| 打印 | `shared/print-html.ts`（4/9 讲义拼装） |
| 共享会话 | `shared/slide-update.ts`（按 partPath 合部分更新） |
| 画布 | `editor/canvas-kerning.ts`（Konva `fontKerning` 修正） |
| 笔迹 | `ink.ts` / `InkOverlay.tsx` / `ink-presets.ts` / `components/DrawTab.tsx` / `components/icons.tsx` |
| 视频导出 | `video-export/{encoder,export-video,frames,timeline,transitions}.ts` + `ExportVideoDialog.tsx` + `AnimatedSlide.tsx` + `MorphStage.tsx` |
| 尺寸 | `slide-size.ts` + `SlideSizeDialog.tsx` |
| 语言包 | `i18n/{app,panes,ribbon}/{hu,tr}.ts` |

transform 只做两件机械剥离：① 去掉依赖上游完整键集的 `satisfies Record<keyof typeof zh>`；
② 视频导出对话框改走宿主的 `useModalDialog`（`role` / `aria-modal` / 焦点归还）。

```bash
node scripts/sync-upstream.mjs          # 写入
node scripts/sync-upstream.mjs --check  # verify 里跑：有漂移就退出 1
```

### 2.3 为什么 Slides 页面层整包 fork，而不是像 xlsx 那样物化

xlsx 用的是「构建期物化完整目录树 + 只 fork 改过的文件」（见 `xlsx-design.md` §2.1）。pptx 没有走
这条路，理由是**改动面本身就在页面主干上**：

- 宿主接缝（`window.__pptxProBoot` / `__pptxProHost` / `__pptxProUi`）要被 `App.tsx`、Ribbon、
  舞台、对话框同时读到，等于把 `renderer/**` 的主干全部改过一遍；
- Slides renderer 的页面状态（当前页、选择集、`docRev`、undo 栈）由 `App.tsx` 持有，
  "页面是唯一写者"要求这些状态与 `savePptx` 绑在同一个模块里；
- 上游 Slides 迭代快（Morph / 视频导出 / 3D 模型），整包 fork 让 `sync-upstream` 只需照看
  **24 个可物化文件**，剩下的差异用 `audit:upstream` 出清单按需移植。

代价是 fork 体量大（247 文件），收益是接缝清晰：**`src/page/host.ts` 是唯一适配层**，
`src/editor/**` 里不出现任何 `window.workStudio`。

### 2.4 上游漂移审计

```bash
pnpm --filter @workstudio/plugin-pptx audit:upstream
```

输出 `.tmp-docs/pptx-upstream-drift.md`（临时生成物，不入库）：列出"上游有、我们没跟"的代码行，
排除 AI / 宿主适配噪声。每条要么移植，要么在输出里标注「有意不跟」并补一行原因。

---

## 3. 包结构与产物

```text
src/
├─ engine/index.ts          definePlugin：19 命令 + resources + events + lifecycle（单文件，同 docx）
├─ engine/abi.ts            错误码前缀（宿主只有 5 个码，语义码写在 message 前缀）
├─ engine/read.ts           字节 → OpenedPptx → 投影（read / check 复用）
├─ engine/check.ts          pptx.check 的执行点
├─ engine/create.ts         文字稿路径：DeckSpec → seed + addElement/addBlankSlide
├─ engine/build.ts          设计稿路径：1280×720 页面 spec → buildDeckPptx
├─ engine/build-state.ts    构建状态机（planned → picked → created → rendered → reviewed）
├─ engine/images.ts         图片来源解析（data: / http(s) / file:// / 相对路径）
├─ engine/image-effects.ts  图片效果（亮度/对比度/水印等 blip 补丁）
├─ page/{main,host,channel,lease}.ts   页面入口 / 适配层 / 通道 / 队列
├─ page/{index.html,settings/,public/} 页面壳、设置页、图标
├─ shared/                  与页面共用的纯逻辑（deck / read / check / spec / ops / design / picture-adjust / …）
│   └─ ops-picture-adjust.ts  页面自带 op：setPictureAdjust（图片校正/重新着色，写 <a:lum>/<a:duotone>/<a:grayscl>/<a:biLevel>）
├─ editor/                  GenOffice Slides renderer 全量 fork
└─ tools/{catalog.ts,op-catalog.generated.ts}  op 目录（分组 / 签名 / 示例）
scripts/{build,gen-commands,gen-op-catalog,gen-seed,verify,sync-upstream,audit-upstream-drift,port-i18n-keys}.mjs
benchmarks/{run,quality,large-deck,render,visual}.mjs
tests/*.test.mjs            13 个：引擎 / 页面接缝 / 尺寸 / 视频时间线 / 打印 / 设置 / 主版 / 图片效果 / …
assets/seed.pptx            create 的空白模板（16:9 一页）
skills/pptx/{SKILL.md,design.md,spec.md}
```

产物：

```text
dist/engine.js        definePlugin（Node ESM；SDK 与 pptx-engine / pptx-ops 已 bundle）
dist/seed.pptx        create 的模板，必须与 engine.js 同级（`new URL('./seed.pptx', import.meta.url)`）
dist/page/**          ?ref= 页面 + 设置页
commands.json / api.json / api.d.ts
```

`commands.json` 由 `scripts/gen-commands.mjs` 从 `definePlugin` 的声明生成，必须与引擎双向对齐（§10）。

---

## 4. 命令面

### 4.1 助手可见（`expose: { agent: true }`，11 条）

| 命令 | 作用 | 关键约束 |
| --- | --- | --- |
| `pptx.guide` | 三级目录：无参给分组，`group` 给组内 schema，`op` 给单条 | 不读字节 |
| `pptx.read` | `context / outline / slides / slide / notes / comments / charts / tables / theme / audit / find` | 有页面读 live（含未保存修改） |
| `pptx.locate` | 在已打开页面跳到搜索命中页 | 带 `docRev` 校验，过期 `command.stale-index` |
| `pptx.check` | 风格清单 / outline 校验 / pages 对账 / 长度契约 / 几何审计 / 版面骨架 | 只读 |
| `pptx.assets` | 素材计划与入选记录（每页要什么图、查询词、来源/许可、视觉确认） | 写入 `build.json` |
| `pptx.render` | 页面已打开时渲染 PNG 到 `.workstudio/tmp/pptx/<hash>/` | 需租约 |
| `pptx.review` | 提交视觉评审回执 | 必须先 `render` 当前版本 |
| `pptx.insertImage` | 插入图片（URL / `file://` / data URL） | 字节由插件解析 |
| `pptx.replaceImage` | 替换图片元素内容 | 同上 |
| `pptx.create` | 新建：`templateRef` 复制 / 文字稿 `slides` / 设计稿 `pages` | 唯一可在无页面时写的命令 |
| `pptx.apply` | 一批 op（≤200）**只入队**，等页面 `ack` | 无租约 → `command.page-unavailable` |

### 4.2 页面通道（`expose: { agent: false }`，8 条）

| 命令 | 语义 |
| --- | --- |
| `pptx.load` | `{ref, chunked?, transferId?, offset?}`；>8 MB 且 `chunked` 时开分片会话（2 MB/片、8 MB 内一次给全、最多 3 个会话、空闲 30 s 回收） |
| `pptx.save` | `{ref, pageId, bytes, baseHash}` → `{hash, size}`；`withLock(ref)` 串行 + CAS |
| `pptx.saveAs` | `{ref, pageId, token, bytes}`；token 由 `shell/native.saveFile` 签发 |
| `pptx.attach` | 登记租约，返回 `{hash, docRev, pending[]}`（含重连时要补做的请求） |
| `pptx.pending` | 页面取回请求正文（引擎侧 30 s 超时就取不到，视为不再归属本页） |
| `pptx.report` | 续租 + 上报 `{hash, docRev, dirty}`（页面侧 400 ms 防抖；心跳 15 s） |
| `pptx.detach` | 释放租约（`beforeunload`） |
| `pptx.ack` | 回执 `{id, ok, payload}`，结算 `pending` |

地址固定 `pptx/pptx/<action>`。

### 4.3 op 目录

上游 6 组注册 75 条 op → 目录暴露 `aiCallable` 的 62 条 → 加本插件的 `editChart` = **63 条 / 7 组**
（`text / element / insert / table / slide / deck / chart`）。

页面侧另自带 1 条 op（不进模型目录）：`setPictureAdjust`（图片格式的校正/重新着色，见 `shared/ops-picture-adjust.ts`）——
在 `page/host.ts` 里注册到同一张 pptx-ops 注册表，所以和别的编辑一样共享 runTxn 事务与 undo 栈。

两条硬规则：

1. **目录里没有的 op 就是不存在**——`isKnownOp()` 拒绝未注册名，`guide` 也不列；
2. **`PAGE_ONLY_OPS` 在无页面时整批拒绝**：`addPicture / replacePicture / setImageFill / addMedia /
   addNarration / clearNarration / addModel3d / setModel3dView / pasteElements / pasteSlide /
   insertSlidePptx / setAnimations`（都要页面 UI、二进制或剪贴板状态）。

`editChart` 是唯一的高层映射：`{kind?, categories?, series?, title?, legendPos?, dataLabels?,
gridlines?, catAxisTitle?, valAxisTitle?, gapWidthPct?, switchRowCol?, pointColors?}` →
上游 `setChart` 的 `patch`（`normalizeOps` 在进入 `runTxn` 前完成，页面与执行点同一份实现）。

---

## 5. 通讯

### 5.1 通道总表

| 方向 | 机制 | 位置 |
| --- | --- | --- |
| 打开 | `pptx.load`（可选分片） | `page/channel.ts` → `engine/index.ts` |
| 人保存 | `host.save()` → `savePptx(opened)` → `pptx.save` | `page/host.ts` → `channel.save` |
| 另存 | `shell/native.saveFile` 拿 token → `pptx.saveAs` | `channel.pickSaveFile` |
| 助手写 | `events.emit('request')` → `channel.onRequest` → `pending` → `runTxn` → `save` → `ack` | `engine` ⇄ `page/lease.ts` |
| 助手读 | 有租约 → 同上走 `read` 请求；无租约 → 磁盘 | `engine.readText` |
| 状态 | `report {hash, docRev, dirty}`（400 ms 防抖 + 15 s 心跳） | `page/main.ts` |
| 主题 | `subscribe('shell','appearance')` | `page/channel.ts` |

### 5.2 打开

```text
?ref=file:///…/a.pptx
  ① channel.theme() / initSettings() / channel.load(ref) 三路并行
  ② window.__pptxProBoot = {ref, name, pageId, hash, bytes, slideIndex?}
  ③ installWorkStudioSlidesHost({bytes, save, saveAs, report, theme})   ← 只定义，不 await 解析
  ④ mountEditor()                                                      ← 先出 Ribbon/舞台
  ⑤ 撤掉 .ws-boot 遮罩 → host.ready()（内部等一帧再 openPptx + buildSlides）
  ⑥ installPageQueue + channel.attach → 处理 attach 返回的 pending
```

关键取舍：**解析放在首帧之后**。`openPptx + buildSlides` 会阻塞主线程（大 deck 数百毫秒到数秒），
放在首帧前会让用户看到一片白；先挂壳再解析，解析失败时 `fail()` 会另起一条红色错误条
（`.ws-boot` 已被移除，不能再靠它显示）。

编辑器（约 2.5 MB）与 host 的模块请求与 IPC 并行发出，且先挂 `catch` 防未处理拒绝。

### 5.3 人保存

`save` / `saveAs` 都走 `withLock(ref)`：同一 ref 的落盘严格串行，避免两次保存交错写同一文件。
CAS 用 `baseHash`：磁盘 hash 与页面打开的基线不一致 → `command.stale`，页面提示另存或重载。

### 5.4 助手写

```text
pptx.apply {ref, commands, dryRun?}
  ├─ 无活租约 → command.page-unavailable
  ├─ normalizeOps：数组/JSON 文本 → ops；editChart → setChart；>200 条拒绝
  ├─ PAGE_ONLY_OPS 命中且无页面 → 整批拒绝（不部分执行）
  └─ requestPage(ref, {type:'apply', commands, dryRun})
       → events.emit('request') → 页面 pending → host.applyBatch
       → runTxn（一个事务 = 一个 undo 步）
       → host.save() → pptx.save → report → ack {receipt:{ref,hash,size,at,applied}}
```

`dryRun: true` 只执行并回 `plan`，不落盘。任何一步失败都回带 `index` 的 `command.invalid`，
让助手知道坏在第几条。

### 5.5 助手读

有页面时 `read / check / guide` 也走 `pending`，读的是**活的**模型（含未保存修改）；
这与"读磁盘"是两条路，`readText` 先看 `liveLease(ref)`。好处是助手看到的和用户屏幕一致，
代价是读依赖页面线程——页面卡住时读也会 30 s 超时。

### 5.6 租约与失败语义

| 项 | 值 | 后果 |
| --- | --- | --- |
| 租约 TTL | 5 min 无心跳失效 | 失效时 `rejectPendingFor(ref)`，让等待中的请求立刻报错 |
| 心跳 | 15 s `report` | 插件重载后 `leases` 被清空，靠心跳补登记（否则文件永久"页面未打开"） |
| 请求超时 | 30 s | `command.timeout`，并清除 `pending` |
| 单批上限 | 200 条 op | `MAX_COMMANDS` |
| 接管 | 新 `pageId` 的 `attach` 即接管 | 宿主销毁 WebContentsView 不保证 `detach` |

补登记只在**完全没有租约**时发生：已有租约时只认 `attach`，心跳抢不走别人的页面。

---

## 6. 页面

### 6.1 `page/host.ts`：唯一适配层（约 2.9k 行）

GenOffice Slides 通过 `window.slidesApi` 调用"主进程"能力；页面里这套 API 直接落到本地模型：

| 上游调用 | 落到 |
| --- | --- |
| `openPptx` / `savePptx` | `options.bytes` / `options.save()` → `pptx.save` |
| `applyBatch` | `runTxn` + `rebuildRenderTree`（保证与 `builtFitWidth` 同步） |
| `read / check / guide / render` | 页面 live 投影（未保存修改可见） |
| 主题 / 语言 / 字体 / 附件 | WorkStudio 页面桥 |
| 视频导出 | 页面内攒分片，`close` 时一次性下载（宿主暂无流式写盘 IPC） |

三条纪律：

1. 这里**不 import node 模块**——文件 I/O 全部经 `options` 回调交给页面通道；
2. 所有 mutation（人 + 助手）都进 `applyBatch` 的同一个 undo 栈；
3. `markDirty()` 是唯一出口，一步防抖后 `report`。

### 6.2 编辑器 fork

`src/editor/**` 只碰 `window.__pptxPro{Boot,Host,Ui}`，不出现宿主协议（`window.workStudio` 只在
`src/page/**`）。启动时 `page/main.ts` 把插件设置镜像成编辑器读的 localStorage 偏好
（`ai-slides-auto-save`），间隔与语言由 settings store 实时提供——两个入口不漂移。

---

## 7. 引擎实现要点

- **只读投影同源**：`shared/read.ts` 同时被引擎（磁盘）与页面（live）使用，语义不会分叉。
- **资源读走 worker**：`resources.pptx.read/grep` 交给 `resourceWorker`，避免大 deck 的
  `openPptx` 阻塞宿主主进程；`ls / find` 恒空。
- **包校验**：所有进入的字节先过 `guardPackage`——ZIP 魔数 + `openPptx` 解析 + 必须有
  `[Content_Types].xml`，任何一步失败都是 `command.invalid`，不让坏包进模型。
- **`create` 两条路径**：文字稿走 `buildCreateOps`（seed + `addElement`/`addBlankSlide`，
  不依赖母版占位符）；设计稿走 `buildDeckPptx`（形状/文本/图片、真实字体度量长高、背景提升）。
- **图片字节自解析**：`engine/images.ts` 支持 `data:` / `http(s)` / `file:` / 相对路径（相对 deck 目录），
  助手不必手写 base64。
- **状态文件**：`.workstudio/tmp/pptx/<refHash8>/build.json`，隐藏目录、按 deck 隔离、重跑覆盖。

---

## 8. "先看再修"：构建状态机

```text
planned（assets 记下 visual 与查询词）
  → picked（每张有图页都有 visionApproved 的候选）
  → created（deck 落盘）
  → rendered（PNG 与 deckHash 记下）
  → reviewed（评审结论覆盖渲染页）
```

约束：

- `assets` 未记录来源 → `apply`/`create` 提醒；
- `render` 需要页面租约；`review` 需要"当前 deckHash 的渲染"；
- `apply` 之后 `deckHash` 变 → `render` / `review` 失效，必须重跑；
- 交付（`check {deliver:true}`）要求素材与评审都能对上当前 deckHash。

状态只经命令读写，助手不直接编辑 JSON。

---

## 9. 测试 · 基准 · verify

```bash
pnpm --filter @workstudio/plugin-pptx test      # engine / slide-size / video-timeline / print-html /
                                                # host-seams / rubric-severity / layout-params /
                                                # art-direction / image-effects / settings /
                                                # master-edit / slide-update
pnpm --filter @workstudio/plugin-pptx verify    # sync-upstream --check + check-i18n + engine 构建 + 契约校验
pnpm --filter @workstudio/plugin-pptx bench     # 5/8/12/24/36 页创建基准 + 质量指标（airy/dense、字体回退、rhythm）
pnpm --filter @workstudio/plugin-pptx bench:large   # 200 页 deck 读取预算
pnpm --filter @workstudio/plugin-pptx render    # 无头渲染：deck → 5 页 PNG（不依赖 WorkStudio）
pnpm --filter @workstudio/plugin-pptx visual    # 版面骨架 smoke（golden 在 benchmarks/golden/）
```

`verify.mjs` 的硬断言（改代码时容易踩的几条）：

| 断言 | 原因 |
| --- | --- |
| 命令数必须 19 | `commands.json` 与 `definePlugin` 双向对齐，多一条少一条都失败 |
| 助手命令必须 `expose.agent: true`，页面命令不得暴露 | 防止助手直接 `save` / `attach` |
| `contribution.events === true` | 页面队列靠事件，不是轮询 |
| `workstudio.id === 'pptx'`、包名、`exports['./workstudio']` | 清单契约 |
| `claims` 恰好 `pptx/pptm/potx` | 认领面不能悄悄扩大 |
| 旧面扫描（`window.extension` / `ura.page` / `agent-request` / `registerCodec`） | 代际隔离 |
| 一次真往返：load → attach → apply → save | 契约能用，不只是文件齐全 |

---

## 10. 已知边界与不做的事

- **单文件 ≤ 64 MB**：`load` / `save` 上限；超限 `command.too-large`。宿主 `authority.readArtifact`
  会整份读入内存，实际预算就是 64 MB，不是 200 MB。
- **没有流式打开**：大文件只在**传输**上分片，模型仍是整份；打开时间随页数线性增长。
- **外部修改不 watcher**：保存时 `baseHash` 冲突 → `command.stale`。
- **观众窗口**：Document PiP 独立窗口，可手动拖到第二显示器；自动全屏 / 交换显示器需要宿主 screen API。
- **不做**：文件列表 / 标签页 / dirty 管理（宿主职责）、目录级批量操作、跨 deck 合并、
  AI 面板与 agent 循环（GenOffice 自带 AI 已剥离）。

---

## 11. 与 docx / xlsx 的对照

| 维度 | docx | xlsx | pptx |
| --- | --- | --- | --- |
| 页面层 | fork `packages/docx/src/editor` | 物化 + 只 fork 改过的文件 | 整包 fork（§2.3） |
| 打开 | 整份字节 | wasm 流式（`meta + range`） | 整份字节（>8 MB 才分片传输） |
| 写 | 页面事务 | 页面租约 / 无页面网关写盘 | 页面事务（无页面一律拒绝） |
| 助手面 | 12 命令 / 54 op | 6 命令 / 56 op | 19 命令 / 63 op（7 组） |
| 无页面写 | 允许（块级 XML 切片） | 允许（网关展开后写盘） | 只允许 `create` |
| 特殊 | `.doc` 导入为 `.docx` 副本 | CSV 物化 XLSX 基线 | 构建状态机（render/review 门禁） |
