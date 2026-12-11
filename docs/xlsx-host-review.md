# XLSX 宿主能力评审（A 组：当前阻塞项）

> 对象：`docs/genoffice-gap-checklist.md` §4.2 列出的 9 项「需要宿主 IPC」的功能。
> 目的：说清**哪些真要宿主做、宿主具体做什么、对现有框架有什么影响**，并给出落地顺序。
> 结论先行：**9 项里只有 3 项必须由 WorkStudio 提供能力，其余 6 项是我们插件自己的工程**
> （引擎有 Node、字节本来就在引擎里流动），`desktop-api.ts` 是插件内部契约，扩它不需要宿主配合。

---

## 1. 现状：三层契约与能力边界

```
┌──────────── 插件页面（iframe, 无 fs / 无网络 / 无 Node） ─────────────┐
│  App.tsx / ExcelShell.tsx / csv-export.ts …                          │
│  window.desktopApi  ← src/editor/workstudio-host.ts（页面侧实现）      │
└───────────────┬──────────────────────────────┬──────────────────────┘
                │ window.workStudio.command    │ window.workStudio.command
                │ ('xlsx','xlsx','page',op)    │ ('shell','native',action)
                ▼                              ▼
┌──────────────────────────────┐   ┌──────────────────────────────────┐
│ 我们的引擎（Node，插件进程）    │   │ WorkStudio 宿主（shell/*）        │
│ src/engine/**、xlsx-gateway   │   │ 文件对话框、窗口、剪贴板、外观…    │
│ ctx.fs（只能按 ref 读写）      │   └──────────────────────────────────┘
└──────────────────────────────┘
```

三条关键事实（都有代码依据）：

1. **`src/editor-shared/desktop-api.ts` 是插件内部契约**，不是宿主契约。
   它由 `src/editor/workstudio-host.ts`（1000 行）在页面侧实现，绝大多数方法最终落到
   `xlsx.page` 的某个 op（`src/page/channel.ts`）或 `shell/native/*` 宿主命令。
   → 扩 `desktop-api` 的代价是"写一个 op + 一个页面侧实现"，**不需要 WorkStudio 改代码**。
2. **宿主对外只有命令面**：`window.workStudio.command(domain, plugin, action, args)`
   （`@work-studio/sdk` README §4/§5）。我们目前只用了 `shell/native/saveFile` 与
   `shell/appearance`（`src/page/bridge.ts:118`、`src/editor/workstudio-host.ts`）。
   宿主没注册的命令 = 不存在，插件必须 feature-detect。
3. **SDK 给插件引擎的能力很窄**：`PluginFs` 只有 `read(ref) / write(ref, bytes)`、
   `settings`、`credentials`、`log`（`node_modules/@work-studio/sdk/dist/context.d.ts`）。
   没有任意路径 IO、没有网络 API、没有剪贴板、没有 `webFrame`。
   → 需要"网络/剪贴板/渲染器内部 API"的能力**才**必须由宿主开。

另外一个必须先修的现状：**`selectWorkbook` / `selectWorkbooksForMerge` /
`openWorkbooksForMerge` 在我们这边是 stub**（`workstudio-host.ts:687-691`，分别返回
`currentFile` / `null`）。后果：
- Ribbon 的「合并工作簿」按钮（`ribbon-actions.ts` 的 `merge-workbooks`）**点下去是空操作**；
- 外部链接"定位源工作簿"、脱敏/加密的"重新打开"都没有真实入口。

---

## 2. A 组逐项评审

### 2.1 汇总

| # | 功能 | 归属 | 宿主工作量 | 插件工作量 | 风险 |
|---|---|---|---|---|---|
| 1 | 剪贴板 EMF | **宿主** | 小（2 个方法） | 很小 | 低（只写、可静默失败） |
| 2 | 拼写引擎 | **宿主**（或有替代） | 小（preload 暴露 2 个函数） | 已接完 | 低 |
| 3 | 跨窗口引用点选中继 | **宿主** | 中（页面间总线 + 授权） | 中 | 中（越权/串台） |
| 4 | 通用"打开其它文件"选择器 | **宿主**（建议） | 小（1 个命令） | 小 | 低 |
| 5 | 工作簿加密 | 插件 | 无 | 中（4–6 天） | **中高**（密码/落盘/夹具） |
| 6 | Power Query 列表与刷新 | 插件 | 无 | 中（3–4 天） | **高**（新增网络面 + SSRF） |
| 7 | 外部链接面板 | 插件 | 无（复用 #4） | 中（4–5 天） | 中（改写别人文件的值） |
| 8 | 脱敏（隐藏选区） | 插件 | 无 | 小中（2–3 天） | **高**（读不到就丢标记） |
| 9 | CSV 导入上限与进度 | 插件 | 无 | 小（1 天） | 低 |

依赖：#5/#7 依赖 #4；#8 只是少了 `readWorkbookRedactions` 的宿主实现，而那个实现本来就该在引擎里。

---

### 2.2 宿主必须做的 3 项

#### ① 剪贴板 EMF（`isCopyEmfAvailable` / `appendCopyEmf`）

- **现状**：`copy-emf.ts` 已经在渲染器里把选区矢量化成 EMF 字节
  （`buildCopyEmfPayload`，172 行，含行列上限守卫），只差"写进系统剪贴板"。
- **宿主工作**：preload 暴露 `isCopyEmfAvailable(): Promise<boolean>`、
  `appendCopyEmf(payload): Promise<void>`；主进程用 Electron `clipboard` 的
  `writeBuffer('EnhancedMetafile', buf)`（Windows），并与 Univer 已写的 text/html
  **并列**而不是覆盖（Electron 需要在一次 `write()` 里给出全部格式）。
- **影响面**：只影响复制动作的附加格式；失败必须静默（现有代码就是 `catch {}`）。
- **风险**：低。唯一注意点：`clipboard.write()` 是覆盖式，插件与宿主都要写剪贴板时
  加一个"追加格式"语义，别让两次 write 互相清掉。
- **建议**：直接做，0.5–1 天。价值集中在 CAD/Office 互转场景。

#### ② 拼写引擎桥（`window.nativeSpell`）

- **现状**：UI 全部接完（`SpellingDialog` + F7 + Review ▸ 拼写 + Proofing 开关 +
  批注框 `spellCheck`），`src/editor/env.d.ts` 已把 `window.nativeSpell` 声明为
  **可选**，缺失时对话框显示"不可用"，不会崩。
- **宿主工作**：preload 暴露
  `isWordMisspelled(word): boolean` / `getWordSuggestions(word): string[]`，
  实现照抄上游：`webFrame.isWordMisspelled` / `webFrame.getWordSuggestions`
  （Chromium/OS 词典，文本不出机器）。
- **影响面**：新增一个只读、纯本地的桥；无 IPC 到主进程，无数据外发。
- **风险**：低。注意 `webFrame` 只在渲染器可用，插件页若不在同一渲染器上下文则需要
  宿主把它注入到插件页的 preload 里。
- **替代方案（若宿主排期紧）**：插件内置 `nspell` + 词典（每语言 ~300–500 KB），
  代价是包体增大、语言覆盖与 OS 词典不一致，且需要自己维护词表。**建议优先宿主桥**。

#### ③ 跨窗口表引用点选中继（`armWorkbookPick` 一族）

- **现状**：函数参数对话框里"点选另一个工作簿的区域"需要 A 页 arm → 用户在 B 页网格
  上点选 → B 把选区发回 A。插件页之间没有总线，无法自建。
- **宿主工作**：一条页面对页面的定向消息通道（arm / cancel / selected / armed /
  cancelled 五个事件），带授权：只有源页签命名的目标 ref 才能应答，且要有超时与撤销。
- **影响面**：新增跨页面消息面，是本组**唯一需要宿主做权限设计**的项。
- **风险**：中。必须防"任意页面劫持选择"、"已关闭页签仍被投递"。
- **建议**：与 #4 一起做（都要"文件/页签身份"概念），1–2 天宿主 + 1 天插件。

---

### 2.3 宿主建议做 1 项（否则两个功能永远是空转）

#### ④ 通用"打开其它文件"选择器

- 我们已有的 `shell/native/saveFile` 只解决"写"。**读**需要对等的
  `shell/native/openFile`（返回 ref/路径 + 可选只读字节），或者把上游的
  `selectWorkbook()` 真正实现掉。
- 解锁：#7 外部链接"定位源工作簿"、`merge-workbooks`（现在点了没反应）、
  脱敏/加密的"重新打开校验"。
- 设计要点：返回**ref**而不是绝对路径（插件页不该拿路径，现有
  `desktop-api` 注释也是这个口径）；选中的文件不需要进标签页，只要给引擎一个
  临时 ref 读字节即可（`ctx.fs.read(ref)` 的语义需要宿主确认能否读"未打开的文件"，
  这是本项唯一的契约问题）。

---

### 2.4 插件自己能做的 5 项（不需要宿主改代码）

#### ⑤ 工作簿加密（打开 / 设 / 改 / 移除密码）

- **为什么不需要宿主**：加密包不是 zip，而是 CFB(OLE2)：`EncryptionInfo` + `EncryptedPackage`。
  vendored 里两块都是现成的：
  - `vendor/genoffice/packages/compound-file`（134 行，CFB 目录读取）；
  - `vendor/genoffice/apps/docs/src/main/docx-encryption.ts`（249 行，MS-OFFCRYPTO
    Standard=AES-128/SHA-1、Agile=AES-256/SHA-512，依赖 npm `officecrypto-tool`）。
- **插件工作**：
  1. 引擎打开链路：`assertXlsxFile` 之前先探 CFB → 返回 `passwordRequired`，
     页面弹 `EncryptedWorkbookPasswordDialog`，再发 `openWithPassword` op 解密后继续；
  2. 保存链路：`save` op 里在 `encodeCsvBytes`/`writeRequest` 之后、`ctx.fs.write`
     之前加密（Agile），写盘仍走 `save:` token；
  3. 密码**只存内存**（`Map<ref, password>`），不落设置、不落日志、重启重问（上游同款）；
  4. `ChangeWorkbookPasswordDialog` 接上（改/移除 = 解密→重加密/直写）。
- **影响面**：碰**打开与保存两条主链路**，是本组风险最高的改动之一。
- **风险与缓解**：
  - 误把普通 zip 当 CFB → 只按 CFB 魔数 `D0 CF 11 E0` 探测，失败立即回退原路径；
  - 密码错误 → 明确错误码，不进恢复/自动保存；
  - 加密写盘失败 → **不能**留下半个文件：沿用现有 `save` 的原子替换（先写临时再 rename）；
  - 需要测试夹具（上游 `encrypted-fixtures/` 有 Agile/Standard 的 docx，需要造 xlsx 的）。
- **估时**：4–6 天（含夹具与 `verify` 用例）。

#### ⑥ Power Query 列表 / 刷新

- **为什么不需要宿主**：gateway 已有 `xlsx-connections.ts`（`parseConnections` /
  `listWorkbookQueries`）与 `xlsx-connection-refresh.ts`（URL→行的落地规则）；缺的只是
  "谁来 fetch" 和 "谁来写格子"。fetch 放**引擎**（Node），写格子走页面 journal。
- **插件工作**：
  1. 引擎 op `queriesList` / `queriesRefresh`：读包内 `connections.xml` +
     `tables/tableN.xml` / `ExternalData_N` 定义名，返回连接与目标区域；
  2. 引擎 fetch：`https` 拉取，按 `xlsx-connection-refresh` 规则解析成二维数组、
     处理 header/totals 行，返回给页面；
  3. 页面按普通编辑写回（journal + undo + dirty），`ImportProgressCard` 接进度/取消；
  4. 刷新后保存由现有 `save` 计划完成（值进 journal，`refreshOnLoad` 交给 gateway）。
- **影响面**：**新增网络出网能力**，是本组唯一的新攻击面。
- **风险与缓解（必须评审）**：
  - SSRF：只允许 http/https，解析后按 IP 拒绝私网/环回/链路本地/metadata 段，
    `redirect` 手动跟且每次重判，限跳数；超时（连接/总时长）与响应体上限；
  - 凭据：现代 Excel 连接常带认证/`web query` 脚本 —— v1 **只支持匿名 URL**，
    其余明确报"不支持"；
  - 数据规模：单次刷新行/列上限 + 截断提示（现有 `import-progress.ts` 有类似语义）。
- **估时**：3–4 天（列表与解析 1 天、fetch+SSRF 1.5 天、写回与进度 1 天）。

#### ⑦ 外部链接面板（查看 / 更新 / 断开 / 改源）

- **为什么不需要宿主**：`xl/externalLinks/*` 的读写与引用改写都在 gateway
  （`xlsx-external-links.ts`），值为"重新算一遍源文件"得到的，读源文件走 #4 的 ref。
- **插件工作**：
  1. 引擎 op `externalLinksList`（链接、工作表引用、缓存值）；
  2. 取/更新值：按链接打开源 ref → 读区域 → 回传，页面写进 `externalOverlay`
     （**注意**：`univer-state.ts` 现在没有 `externalOverlay` 字段，要随本项补上，
     并让保存把它算作待保存工作）；
  3. 断开 / 改源：改写 `externalLink` 关系并在 journal 里记一笔（现在
     `edit-journal.ts` 缺这块日志）；
  4. 面板 UI 用现成的 `ExternalLinksPanel`。
- **影响面**：保存路径（外链缓存值覆盖公式的 `<v>`）+ journal 新增成员。
- **风险**：中。改源/断开是破坏性操作，需要明确的确认与可撤销；源文件不可达时必须
  保留旧缓存值而不是写空。
- **估时**：4–5 天。

#### ⑧ 脱敏（隐藏选区不让 AI 看）

- **为什么不需要宿主**：脱敏状态存在**文件内自定义部件**，gateway 的
  `xlsx-redaction.ts` 已经读写；缺的只是引擎 op + 页面 UI。
- **插件工作**：
  1. 引擎 op `redactionsRead`（打开时）与保存时带上状态；
  2. 页面：`RedactDialog`、右键菜单项、底色渲染、范围位移（`redact-*` 5 个文件都现成）；
  3. `save-scheduler.ts` 补 `redactionsPendingSave`，让"只做了脱敏"也算脏。
- **风险与缓解**：**必须 fail closed** —— 读不到文件里的既有标记时，禁止保存
  （否则会用空集合覆盖用户的脱敏标记）；这是本组唯一"读失败即数据损坏"的项。
- **估时**：2–3 天（含 fail-closed 用例）。

#### ⑨ CSV 导入上限与进度

- `getCsvImportLimit` 可以落到插件设置（不用宿主）；`ImportProgressCard` 与
  `import-progress.ts` 已就绪，接到 `data-tools-actions.ts` 的导入流程即可。
- **估时**：1 天。风险低。

---

## 3. 对现有框架的影响评估

### 3.1 分层与职责：**不破**

页面仍然没有 fs / 网络 / Node，所有解析、加解密、出网都在引擎；新增能力以
`xlsx.page` 的 op 形式出现，保持"页面只发意图、引擎碰字节"的既有边界。
**反模式**：为了省事把 CFB 解析、fetch、剪贴板字节拼装塞进页面。

### 3.2 契约演进：低破坏，但要立规矩

- `DesktopApi` 是插件内部契约：新增方法建议**全部可选**（`readonly foo?: () => …`），
  页面侧集中 feature-detect，缺失时降级（现有 `window.nativeSpell?` 就是范例），
  这样老宿主 + 新插件不会白屏。
- `commands.json` / `api.json` 是**对外（agent）契约**：新增 op 会进入 `xlsx.guide`
  的词汇表，直接影响助手提示词预算。建议只把"用户会主动要的"放进 DSL
  （如 `queries.list`），纯 UI 动作（刷新进度、面板可见性）留在 page op 里，不进 DSL。

### 3.3 与 SDK/宿主的版本耦合

- 3 个宿主能力（EMF、拼写、pick 中继）+ 1 个 picker 必须进 SDK 文档与 release notes；
  插件锁定 SDK 版本、按 `capabilities()` 探测（建议宿主提供一次性能力表，
  而不是逐个方法 try/catch）。
- 若宿主要"一次到位"，建议在 SDK 里加一个 `shell/native/capabilities` 查询，
  返回 `{ clipboards: ['text','html','emf'], fileDialogs: ['open','save'],
  spell: true, pageBus: true }` 之类的清单，插件据此决定显示哪些入口。

### 3.4 安全面（本组新增两块，必须过评审）

| 面 | 新增内容 | 要求 |
|---|---|---|
| 出网（Power Query） | 引擎首次联网 | 协议白名单、私网/环回/metadata 拒绝、重定向逐跳重判、超时与体积上限、只支持匿名 URL（v1） |
| 密码（加密） | 内存态密码 | 不落设置/日志/恢复副本；错误信息不回显密码；加密写盘走原子替换 |
| 脱敏 | 读失败要 fail closed | 读不到既有标记就禁止保存 |
| 剪贴板 | 追加格式 | 只写、不读；写失败静默；不覆盖其它格式 |
| 跨页总线 | 页面间消息 | 定向 ref + 超时 + 撤销；拒绝已关闭页签 |

### 3.5 数据完整性与测试

加密、外链、脱敏、查询刷新**四个都改保存路径**，建议统一加：
- `scripts/verify.mjs` 各加一条 check（真写盘 + 回读）；
- 夹具：加密 xlsx（Agile/Standard 各一）、带外链的簿、带脱敏标记的簿、带 web query 的簿；
- 回归：`xlsx.read` / `xlsx.apply` 对上述文件仍可用（agent 路径不能因新特性退化）。

### 3.6 并发与租约

查询刷新、外链取值、加密重开都是**异步且可能超时**的动作：必须走 `xlsx.page` 的
op + 租约令牌（页面关闭/换文件要能取消），不能页面直连宿主去做，否则会出现
"页签已关闭、写回打到别的文件"的经典竞态。

---

## 4. 建议落地顺序

```
宿主侧（并行，1–3 天总量）
  ①EMF ──┐
  ②拼写 ──┤ 独立、无依赖，先做
  ④openFile picker ─┬─→ 解锁 合并工作簿（现为 stub）+ 外部链接
  ③pick 中继 ───────┘（可与 ⑦ 一起）

插件侧
  P1 ⑨CSV 上限/进度（1d） → ⑧脱敏（2–3d，纯读+UI，风险可控）
  P1 ④→②（等 picker）合并工作簿真正可用（0.5d）
  P2 ⑤加密（4–6d，需安全评审 + 夹具）
  P2 ⑦外部链接（4–5d，依赖 picker）
  P3 ⑥Power Query（3–4d，需网络/SSRF 评审，建议最后做）
```

理由：先做**不改保存主链路**的项（EMF/拼写/CSV/脱敏），把"改保存路径"的
加密与外链放在夹具与 fail-closed 策略齐了之后；出网能力放最后，因为它需要独立的安全评审。

---

## 5. 需要宿主方确认的问题

1. `shell/native/openFile`（或 `selectWorkbook` 的真实实现）能否给插件一个"未打开文件"的
   ref，让 `ctx.fs.read(ref)` 直接读字节？这决定外部链接/合并工作簿的实现形态。
2. 剪贴板是否需要"追加格式"语义？Electron `clipboard.write` 是覆盖式，
   需要宿主提供"在现有 text/html 基础上追加 EMF"的封装。
3. 插件页是否与主窗口同一渲染器上下文？若是，`webFrame` 桥可以只暴露给插件页；
   若插件页在独立进程/iframe，需要宿主把拼写结果通过消息传回。
4. 页面间能否开一条受控总线？若暂不支持，跨簿点选建议先降级为"手输 `[1]Sheet1!A1`"。
5. 引擎出网是否受宿主代理/证书策略约束？Power Query 刷新要跟随宿主的网络设置。
6. `capabilities` 查询能否作为 SDK 的正式能力表（而不是逐个方法探测）？
7. 加密文件的**保存**是否允许插件用 `save:` token 写自定义字节（我们加密后不再是 zip），
   现有 `resolveSave` 的校验是否会拒绝非 zip 内容？

---

## 6. 明确不建议的做法

- ❌ 把 CFB/加密、fetch、EMF 拼装放进页面（破坏"页面不碰字节"的边界，且页面无 Node）。
- ❌ 为省事让宿主替我们解析 xlsx（解析逻辑在 gateway，重复实现必然分叉）。
- ❌ 给页面开放任意路径 fs（现有 ref 模型是安全边界，不能为个别功能开口子）。
- ❌ 脱敏/外链/加密功能"读失败就按空处理"（会静默丢用户数据，必须 fail closed）。
- ❌ 把纯 UI 动作加进 `commands.json`（污染助手提示词，收益为零）。
