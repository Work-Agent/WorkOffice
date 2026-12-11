# XLSX 可立即修复清单（不加宿主依赖）

> 范围：**只改 `packages/xlsx/src/**`（fork 覆盖、引擎、共享层）与 `docs/`、`tests/`、`scripts/`**。
> 不动 `vendor/genoffice`、不动 Univer/`node_modules`、不要求 WorkStudio 加 IPC。
> 宿主侧事项已按评审结论挂起，见 `docs/xlsx-host-review.md`。

## 状态（本轮已全部落地）

**P0 五项已完成**，`tsc` 0 error、`node --test` 35/35、`vite build` 通过、
`verify` 仅剩改动前就存在的 wasm sha256 一项。

| # | 落地内容 |
|---|---|
| 1 | `src/shared/settings.ts`：`LocaleChoice` / `LOCALE_CHOICES` / 设置页选项扩到 21 种语言（原生名称）；`src/editor/lang.ts` 改用 SDK 的 `normalizeLang`（顺带修好 `zh-Hant`、`in`、`iw` 这些 navigator 写法）。Univer 自带面板对 th/nl/ms/he/hi/cs 仍英文，设置页 hint 已写明。|
| 2 | 删掉 `src/editor/picture-paste.ts`（回落上游）：网页里「表格 + 图片」的复制现在能粘成图片，Excel 来源仍按 `htmlIsFromExcel` 判成单元格粘贴（genoffice#2566）。|
| 3 | 新设置项 `csv.importLimitMb`（默认 64MB，1–256）+ `desktop-api.getCsvImportLimit()` + `workstudio-host.ts` 实现；`data-tools-actions.ts` 回落上游 → Data ▸ 导入 CSV 的上限从此可配（不再是硬编码 32MB）。|
| 4 | `workstudio-host.ts`：`hasQueuedWorkbook()` 时 arm 一次性标记，`selectWorkbook()` 只在启动 nudge 返回当前文件；用户从菜单点「打开」改为提示 + 取消（不再静默重载当前文件）。`selectWorkbooksForMerge()` 同样提示「合并工作簿需要文件选择器」。|
| 5 | `scripts/verify.mjs` 新增 check「i18n 键集一致」：21 种语言的 `app` / `dialogs` 键集必须等于 zh（已通过）。|

**P1 五项已完成**：

| # | 落地内容 |
|---|---|
| 6 | CSV 存公式提示：`save-actions.ts` 第一次保存某个 CSV 会话时，若活动表含公式 → 状态栏 + toast 说明「CSV 只保存值，公式会变成数值」（新键 `appCsvValuesOnly`，21 语言：zh 中文、其余先英文）。|
| 7 | CSV 会话命令闸：`ExcelShell.tsx` 的 `dispatchCommand` 前置拦截 `CSV_BLOCKED` + 前缀规则（格式/表格/图表/对象/批注/链接/保护/名称/页面设置/切片器），命中时走既有 `error:` 通道解释原因，不再让用户改完在保存时丢掉。|
| 8 | `.tsv` 独立认领：`package.json` claims 与 `csv` 同条（priority 90）+ `engine/ref.ts` 的 `CSV_EXTS`/`isTsvPath` + `csv-source.ts` 对 `.tsv` 强制 `\t` 方言 + `create`/`saveAs` 写 `.tsv` 时用制表符；`verify` 的 CSV 会话 check 新增 `.tsv` 断言。|
| 9 | `save-actions.ts` 移植上游 `liveFormulaCacheValues` + `dedupeFormulaValues`（逐格与文件缓存比对，`CACHE_COMPARE_MAX = 50k`，跳过坐标位移的表，`incompleteRuns` 的表不写回），修「网格里新输入的公式只存了文本、依赖项留旧 `<v>`」。同时给 `univer-state` 补了 `externalOverlay` 占位（外链接线时直接可用）。|
| 10 | `formula-values.ts` 导出 `parseAddressParts`（脱敏接线时复用）。|

## P2 进展

**已落地：脱敏（隐藏选区不让 AI 看）** —— 整条链路通了：

| 层 | 改动 |
|---|---|
| 契约 | `readWorkbookRedactions()`、保存请求 `redactionStates`（`null` = 不知道 → 保持部件原样）、`WorkbookRedactionsResult`（`absent`/`ok`/`unreadable`） |
| 引擎 | 新 `src/engine/redactions.ts`（只解 `xl/gxRedactions.json` 一个条目）+ `xlsx.page` 只读 op `redactions` + `planCellEditsToXlsx` 的 `redactionStates` 位 |
| 页面 | 打开时读一次（fail-closed）、右键「对助手隐藏所选单元格」、`RedactDialog`、底色绘制/还原、结构位移重放、保存 tick 的 `redactionsPendingSave`、拼写检查按标记过滤 |
| 顺带 | `univer-locales.ts` 回落上游（拿回 `hideFromAiLocale`，右键项才会显示本地化标签）；`i18n/locale.tsx` 补上上游的柯里化 `translateFor` |
| 验证 | `verify` 新增「脱敏往返」：写 → 读回一致 → `null` 保存不抹标记 → 部件损坏报 `unreadable` |

## 尚未做（P2，仍需排期）
- 外部链接「更新值/断开」（页面选文件取源字节 + `externalOverlay` 写回）— 2–3 天
- 合并工作簿的替代路径（页面选文件 → 引擎 `openTransient(bytes)`）— 1.5–2 天
- 切片器/时间线持久化（契约 + 引擎读写）— 2–3 天
- 图表 combo 守卫（先对齐 `desktop-api.seriesSet`）— 3–4h

## 仍需你决策

1. **CSV 原编码写回**：是否引入 `iconv-lite`（否则继续统一 UTF-8 + 提示）。
2. **`pnpm verify` 的 wasm sha256 不一致**：重新 `wasm:pin` 还是保持现状。

