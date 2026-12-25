# 大表操作下推可执行方案（排序先行 → 其余大范围操作）

> ⚠️ 后续决策更新：native sidecar / 原生二进制路线已彻底取消；M1b XLSX 大表排序改由 WASM 引擎实现，详见 [`xlsx-large-file-v2-plan.md`](./xlsx-large-file-v2-plan.md)。本文中 M1b 的 sidecar 前置条件作废。

> 状态：可执行方案（M0 已完成；M1a 已实现并接入插件 UI；M1b/M2/M3 待实施）
> 关联：[`xlsx-large-file-plan.md`](./xlsx-large-file-plan.md)（大文件读/写/引擎底座）· [`xlsx-design.md`](./xlsx-design.md)
> 约束不变：**不动 SDK、不改 WorkStudio 宿主、不改 vendor submodule**；全部落在 `packages/xlsx`。

---

## 0. 背景与目标

39.2 MB 订单明细 CSV 已能流式打开/浏览/查找/筛选，但点排序/移动区域会弹
“此操作需要完整加载 / 此工作簿过大，无法完整载入内存”。根因：Univer 的排序/移动
命令要求在页面 JS 模型里持有全部数据，而大表只加载了视口窗口；完整加载预算
（值/公式格 1M、存储格 2M、网格 10M）是为了防 OOM/卡死。

目标（按优先级）：

1. **M0（完成）**：先提供一个**立即可执行**的大 CSV 外部归并排序工具（另存新文件），
   内存有界，可用于 39MB 级订单 CSV。
2. **M1**：插件内“大表排序并另存副本”（CSV 先，XLSX 后）——不改变 Univer 模型、
   不碰撤销栈，风险最低，达到“大表能排序”的可用效果。
3. **M2**：插件内**原地排序**（引擎产出置换表 + 编辑日志/epoch/撤销逆操作 + 流式保存）。
4. **M3**：按同一模式下推其余大范围操作（去重、替换全部、结构增删/移动、错误检查、
   聚合/导出等）。

---

## 1. 原则：分层下推，不是全部下推

| 类型 | 例子 | 归属 |
| --- | --- | --- |
| 只读/全局扫描 | meta/range、`find_cells`、`filter_rows`、audit、大 CSV 读取 | ✅ 引擎（已下推） |
| 大范围变换 | 排序、去重、替换全部、大区域清除/填充、移动区域、行列增删、文本分列 | ✅ 引擎（本方案） |
| 大文件写出 | 保存/另存、导出 CSV/PDF/打印 | ✅ 引擎 + 流式（已部分下推 `stream_patches`） |
| 细粒度编辑 | 单格输入、小选区粘贴/格式/合并/验证/富文本/剪贴板/撤销 | ✅ 留在页面 Univer |
| 小表操作 | 预算内的排序/移动/公式模式 | ✅ 页面现有路径 |

**下推的代价（必须在实现中显式处理）**：
语义一致性（公式相对/绝对引用、跨表引用、定义名、条件格式、数据验证、表格、合并区）、
撤销/坐标映射、CAS/自动保存/草稿、进度/取消/超时、双路径对拍测试、磁盘预算。

---

## 2. 里程碑与任务

### M0（已完成，可立即执行）：大 CSV 外部归并排序 CLI

**文件**：
- `packages/xlsx/scripts/sort-large-csv.mjs`（可执行脚本；无额外依赖）
- `packages/xlsx/tests/sort-large-csv.test.mjs`（3 用例：数值降序+引号/字段内换行/BOM/CRLF/稳定序；
  文本升序+1-based 列号；2 万行分块多 run 归并）

**算法**：读文件头 64KB 探测 BOM/换行/分隔符/表头 → 流式逐条解析（RFC4180：引号、
转义引号、字段内换行）→ 每 `--chunk-rows`（默认 50,000）行在内存排序并写 run
（JSONL：`{key, raw, seq}`）→ K 路最小堆归并写输出（原始记录文本原样保留，稳定排序）。

**内存模型**：`O(chunk-rows + 行数/块数缓冲)`；临时 run 写系统临时目录，结束清理。
实测：33.4 MB / 40 万行（`--chunk-rows 20000`，20 个 run）耗时 **8.7s**。

**用法**：

```bash
node packages/xlsx/scripts/sort-large-csv.mjs \
  -i orders.csv -o orders.sorted.csv \
  --column-name 金额 --numeric --desc
# 参数：--column-name <表头名> | --column <1-based 列号>；--numeric；--desc；
#       --no-header；--delimiter <,|;|\t>；--chunk-rows <N>
```

输出 JSON 摘要（rows/runs/bytes/elapsedMs），便于批处理与校验。

---

### M1（建议下一批实施）：插件内“大表排序并另存副本”

**用户路径**：大表（流式/超出完整加载预算）点排序 → 弹“排序并另存副本”对话框
（选排序列/升降序/是否含表头/数值列）→ 选择保存位置（现有 `pickSaveFile` 拿
`save:` token）→ 引擎流式排序写新文件 → toast 成功 + `ctx.changed` 通知工作区；
**不改原文件、不动当前 Univer 模型/撤销栈**，用户在工作区打开新文件即可。

#### M1a：CSV 源（✅ 已完成）

- 新增 `packages/xlsx/src/engine/csv-sort.ts`：把 `sort-large-csv.mjs` 的算法搬进引擎
  （复用 `sortLargeCsv(options)`；支持进度回调与取消 `signal`）。
- `engine/commands/page.ts` 新增只读+写盘 op：
  - `op: 'sortSave'`（需令牌，走 `saveOps`/令牌校验规则，与 `exportCsv` 同族）；
  - `input: { sheetId?, columnName? | columnIndex?, numeric?, desc?, hasHeader?, saveToken }`；
  - 输出目标：`getScope().files.resolveSave(saveToken)`（必须在目标目录写临时文件 +
    `rename` 原子替换；禁止写 `.xlsx` 扩展名除非格式匹配）；写前校验 `save:` 前缀与
    CSV/TSV 扩展名；大小上限 `maxFileBytes`；完成后 `ctx.changed?.(targetRef, 'content')`；
  - 返回 `{ ref, name, size, hash, rows, runs, sortedBy, elapsedMs, notices? }`。
  - **不物化 XLSX 基线、不经过 Univer**：直接流式处理磁盘 CSV，39MB 级别秒级~十秒级。
- 页面桥/宿主：
  - `page/bridge.ts` 增加 `sortSave(request)`（`channel.call('sortSave', request)`）；
  - `editor/workstudio-host.ts` 增加 `sortSaveCsv(request)`（先 `pickSaveFile` 拿 token 再调桥）；
  - 渲染层入口（fork 的 App/Ribbon 或大筛选面板旁的“对文件排序并另存”按钮）：
    仅在流式大表显示；小表继续用 Univer 原生排序。
- 约束/边界：
  - 只处理 `.csv/.tsv`（编码：UTF-8 优先；UTF-16/GBK 沿用 `decodeCsvBuffer` 检测，写回 UTF-8+BOM 规则与现有 CSV 保存一致，代码里要注明可能转码）；
  - 多级排序键（`keys: [{column, order, numeric}]`）预留参数；M1a 先单键，接口不锁死；
  - 排序期间禁止对同一文件并发保存（复用 `withLock(file.ref)`）。
- 测试（`tests/csv-sort-save.test.mjs`）：
  1. 39MB 级夹具（生成 ~9MB 或 gated）：`sortSave` 输出行数/顺序/表头/引号/BOM 正确，
     `baseHash` 校验生效，目标写盘原子；
  2. TSV/分号方言参数；
  3. 取消/进度回调；超限/非法 saveToken 拒绝；
  4. 源 CSV 未被修改（哈希不变）、当前页面会话不受影响。


#### M1a 落地记录（已完成）

- 引擎实现：`src/engine/csv-sort.ts`（流式外部归并；UTF-8/UTF-16LE/BE + BOM/换行/分隔符保留；
  多排序键；数值列 `auto` 按首个 chunk 自动判定；非 UTF-8/UTF-16 明确拒绝；AbortSignal 可取消）；
- page op：`commands/page.ts` 新增 `sortSave`（令牌校验、`save:` token、源文件不可覆盖、
  目标仅 .csv/.tsv、源哈希前后校验、临时文件 + 原子 rename、`ctx.changed`、回执含
  rows/runs/elapsedMs/keys/hash）；
- 桥与宿主：`page/bridge.ts` `sortSaveCsv`；`editor/workstudio-host.ts` `desktopApi.sortCsvCopy`
  （`pickSaveFile` 默认 `<原名>.sorted.csv` + 成功 toast）；
- UI：`editor/ExcelShell.tsx` 排序对话框新增「另存为排序副本」按钮（CSV 会话显示），
  `editor/App.tsx` 透传请求并显示结果/错误；i18n 22 语言新增 `appSortCopySave`；
- 测试：`tests/csv-sort-save.test.mjs`（5 用例：数值降序+BOM/CRLF/引号/字段内换行/稳定序；
  多键 TSV；权限/参数/源类型/GBK 编码拒绝；~9MB 45,000 行分块多 run 排序；UTF-16LE 与取消）；
- 限制：目标仅 CSV/TSV（xlsx 大表排序另存见 M1b）；GBK/GB18030 需先另存 UTF-8；
  排序期间源 CSV 被改动会 stale 取消。

#### M1b：XLSX 源（3–5 人日，依赖 sidecar 基建）

- 新增引擎命令（协议内部命令，不改 SDK）：`sort_sheet_to_file`
  ```json
  { "command": "sort_sheet_to_file", "path": "/tmp/session.xlsx",
    "outputPath": "/tmp/out.xlsx", "sheetId": "sheet-1",
    "range": { "startRow": 0, "endRow": 1048575, "startColumn": 0, "endColumn": 15 },
    "hasHeader": true,
    "keys": [{ "column": 3, "order": "desc", "numeric": true }],
    "writeMode": "values-inline" }
  ```
- 实现（Rust，在 `build-wasm` 锚点副本 / native sidecar 源码副本上）：
  1. 用分块索引只读排序列（`chunks.rs`），生成 `(key, rowIndex)` 表；
  2. 内存超阈值（如 >64MB 或 >50 万行）时**外部归并**到临时 run（复用 CSV sort 思路），
     否则内存排序；
  3. 归并出有序行号后，按 256 行块重读源行（chunk 文件有 LRU/缓存），用现有 cell 记录
     序列化 `<c>`（保留 `s` 样式与类型；字符串先内联 `inlineStr`，后续可重建 sharedStrings 优化体积）；
  4. 流式写新 worksheet XML 到新包：**未改动条目 raw copy（I1）**；保留 dimension/cols/
     mergeCells 等表级元素（排序区域外的合并区需按行号重映射）；
  5. 限制：`maxSortRows`（默认 1,048,576）、`maxSortCells`、取消信号（`Cancel`）、超时 180s；
  6. **公式策略（M1b）**：待排序区域含公式时：
     - 默认拒绝：`command.invalid` + 文案“大表排序暂不支持含公式区域（可在小表/Excel 中处理）”；
     - 或 `writeMode: 'values'` 仅按缓存值排序并写结果为值（需用户显式确认）；
     - M2 再实现相对引用平移的公式重写。
- 打包/写入：输出先写 `engine.tempDir`，校验 `driftedEntriesFromPaths`（未改条目不变），
  再原子 `copyFile+rename` 到 `save:` token 目标路径；流式 `sha256File` 回执。
- 前置：`pnpm build:sidecar`（原生多线程/取消）；无 sidecar 时 wasm 单线程可跑但更慢、
  取消只在下一次请求生效，需前端提示。
- 测试（`tests/xlsx-sort-save.test.mjs`）：
  - 小表/大表对拍：同一 workbook 走 TS 路径（小表 Univer/gateway 排序）与引擎
    `sort_sheet_to_file`，比较单元格值/样式/未改条目字节；
  - 样式/数字格式/隐藏行列/合并区（区域内/外）/多键/升序降序/空值/数字文本混合；
  - 含公式区域默认拒绝；I1 漂移检查；取消/超时/越界参数；
  - gated 50 万行排序耗时与 RSS 预算。

---

### M2（2–3 周）：原地排序（真正 WPS 体验）

在 M1 基础上把“另存副本”升级为“就地生效”：

1. **引擎返回变换结果而非直接改盘**：`plan_sort` 输出行置换表
   `permutation[newRow] = oldRow`（或分块区间）到临时文件；同时产出“新版本 sheet 流式
   重写”所需的补丁计划（复用 `stream_patches` 思路）。
2. **页面/日志记录结构变换**：
   - `editJournal` 新增 `sortRange` 结构操作（记录范围/键/置换表位置/逆置换）；
   - 推进 `structureEpoch`（现有 stale-index 机制自动作废在途 agent 命令）；
   - Undo：逆置换（排序可逆；稳定排序下同一 key 的逆映射明确）；Redo 重放；
   - 视口缓存/合并区/选区/公式栏刷新（通过 epoch + 重新加载窗口实现）。
3. **保存**：保存时把置换应用为流式重写（沿用 M1b 的引擎 writer + `stream_patches`）；
   `docRev` 推进；草稿/崩溃恢复记录 journal 或直接以草稿字节为准。
4. **公式重写**：排序区域内公式的相对引用需随行平移（复用 gateway `sort_range` 的
   语义规范，建议抽成算法规范 + Rust/TS 对拍；含 `$` 锚定、跨表引用、定义名、
   条件格式/验证/表格区域的边界）。
5. 测试：排序→撤销→重做→保存→重开全链路；agent 并发 stale-index；与 Excel 语义对拍。

---

### M3：其余大范围操作下推矩阵（按同一模式滚动）

| 优先级 | 操作 | 实现方式（引擎） | 备注 |
| --- | --- | --- | --- |
| P0 | 排序（已设计） | 外部排序 + 置换/重写 | M1/M2 |
| P0 | 去重（删除重复项） | 按 key 哈希/排序后标记保留行 | 复用排序内核 |
| P1 | 大区域清除/填充/替换全部 | 分块扫描 + 置换/流式改写 | 替换全部可按值/公式条件 |
| P1 | 行/列结构增删、移动区域 | 行列映射 + 引用重写内核 | 与排序共用引用平移引擎 |
| P1 | 全表错误检查 | 分块扫描 + 规则引擎 | 替代页面 400k 扫描预算 |
| P2 | 聚合/透视下推 | 引擎侧 hash 聚合 / pivot 引擎 | `xlsx.read` 新增 aggregate |
| P2 | 整表导出 CSV/PDF/打印 | 引擎流式生成 | 避免完整加载 |

---

## 3. 前置基建（M1b/M2 前必须完成）

1. **原生 sidecar 生效**：目标平台执行 `pnpm --filter @workstudio/plugin-xlsx build:sidecar`，
   重跑 `build.mjs` 使 `dist/native` 计入 distHash；否则 wasm 单线程无真取消/耗时更长。
2. **进度与取消**：引擎协议新增 `progress`（或结果带 `polls`/`cursor` + `cancel` 已存在于
   sidecar 协议），页面显示进度条/取消按钮；超时沿用 `limits.timeouts`（排序给 180s/可配置）。
3. **限额**：`limits.ts` 增加 `maxSortRows` / `maxSortCells` / `maxSortTempBytes`；超限
   `command.too-large` 明确提示；临时 run/输出目录写 `engine.tempDir`，结束/崩溃清理。
4. **保存事务**：输出统一走“临时目录写 → 校验（包结构/I1）→ 原子 rename 到 save token 目标”，
   回执含 `size/hash/notices`；失败不留半成品。
5. **双路径对拍测试框架**：同一组 fixture（样式/公式/引用/合并/隐藏/数字格式）分别走
   小表 TS 路径与大表引擎路径，断言输出等价；这是防止两套实现漂移的唯一可靠手段。

---

## 4. 现在就能执行的操作（39.2MB 订单 CSV 排序）

```bash
# 1) 外部归并排序另存新 CSV（按“金额”数值降序）
node packages/xlsx/scripts/sort-large-csv.mjs \
  -i "D:\data\订单明细表_orders.csv" -o "D:\data\订单明细表_orders.sorted.csv" \
  --column-name 金额 --numeric --desc

# 2) 校验：行数一致、首行表头、金额降序
#    （输出 JSON 里有 rows/runs/elapsedMs；也可直接 head/tail 抽查）
```

> 说明：该脚本只读源文件、写新文件，不改插件/原文件；临时 run 在系统临时目录，结束自动清理。
> 若排序键列是文本编号（如订单号），去掉 `--numeric`；日期列请先按 `YYYY-MM-DD` 文本序或预处理。

---

## 5. 风险与回退

| 风险 | 缓解 |
| --- | --- |
| 公式/引用重写语义与 Excel 不一致 | M1 默认拒绝含公式区域；M2 前完成规范对拍测试 |
| 排序大表耗时/临时盘占用 | 分块+外部归并、进度/取消、`maxSortTempBytes` 预算与清理；sidecar 多线程 |
| 双路径行为漂移 | 共用算法规范 + 小/大表对拍测试门禁；极限情况统一返回明确错误 |
| 保存破坏未改条目 | 复用 `driftedEntriesFromPaths`（I1 逐块校验）+ 原子写 |
| 用户误操作覆盖原文件 | M1「另存副本」默认不覆盖；覆盖需显式确认并保留 `save:` token/CAS |
| wasm 无真取消/单线程 | 大排序要求 sidecar；无 sidecar 时提示并限制行数上限 |

---

## 6. 立即可排期的第一批任务清单（M1a）

1. `packages/xlsx/src/engine/csv-sort.ts`：抽取/复用 `sortLargeCsv`（加 `onProgress`、`signal`）。
2. `engine/commands/page.ts`：新增 `sortSave` op（令牌校验、`save:` token、原子落盘、回执）；
   `commands.json` 枚举会随 `PAGE_OPS` 自动更新。
3. `page/bridge.ts` / `editor/workstudio-host.ts`：`sortSave` 桥接与“选保存位置”；
   渲染层大表入口按钮（fork 的 App/Ribbon，`editor.manifest.json` 已含 fork 文件）。
4. 测试：`tests/csv-sort-save.test.mjs`（含 9MB 夹具 + 方言/表头/引用字段/BOM/取消/错误令牌）。
5. 打包验证：`pnpm build:xlsx`、`verify:xlsx`、`test:xlsx`，本地 pack + 替换 dev 插件。
