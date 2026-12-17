# 双源操作日志（Op Journal）与影响分析设计方案

> 目标：人在插件页面上直接操作后，agent 能知道「改了什么」（L1），并能回答「这些操作
> 有什么影响」（L2）；agent 自己的操作同样可区分、可审阅、可回滚。
>
> 非目标：不做四格式统一的「文档内修订 UI」（只有 docx 有原生修订）；不做跨会话持久化
> 审计（只预留可序列化接口）；不做实时多人协作。

## 0. 结论

- **统一抽象**：新增 `packages/journal`，定义双源 `OpEvent`（`human` / `agent`）与会话级
  ring buffer；四格式各自在既有单一写入路径上挂采集，不新造写入协议。
- **docx 走修订优先**：正文变更以 Word 修订（`w:ins/w:del/…`）为原生记录与 what-if，
  结构化读视图 + 非正文动作用 `OpEvent` 补齐。
- **pptx / xlsx / pdf 走统一操作日志**：三者都没有修订模型，靠事件流 +（pdf）另存对比兜底。
- **通道不变形**：`report` 只报「有新变化」信号（新增 `journalSeq`），正文一律 `read`
  带 `sinceSeq` 拉增量——不改 `report` 现有幂等快照语义。
- **归属正交**：`author`（兼容 docx `w:author`）保留，新增 `source: 'human' | 'agent'`。

## 1. 数据模型（`packages/journal`）

```ts
export type OpSource = 'human' | 'agent'

export interface OpEvent {
  /** 每文档单调递增，页面会话内唯一 */
  seq: number
  /** 对应 docRev（xlsx 同时带 structureEpoch 的变化） */
  rev: number
  ts: number
  source: OpSource
  author: string
  /** 归一化操作名（格式内词表，与现有 ops / actions 对齐） */
  kind: string
  /** 格式特定定位器，复用现有 locator 语义 */
  target: OpTarget
  /** 截断摘要（文本 ≤ 300 字；结构化 ≤ 2KB） */
  before?: string
  after?: string
  /** 同一次 edit session / apply 批次 */
  batchId?: string
  status: 'applied' | 'reverted' | 'accepted'
  /** 撤回事件专用：被撤回的 seq 列表（kind === 'revert'） */
  reverts?: number[]
  meta?: Record<string, unknown>
}
```

- 定位器：
  - docx：`docx:block:N` + 范围 + 引文（沿用 `locate` locator）
  - xlsx：`sheetId` + `A1`/range（`parseRange`/`columnLabel`）
  - pptx：`slide` index + `el` id
  - pdf：`page` + edit id / 字段名
- ring buffer：每文档上限 2000 条，超出丢最旧并在 read 里回报 `truncatedFromSeq`。
- **不写入文档字节**（docx 修订除外——它是文档本身的一部分，有意为之）。
- 合并窗口：页面侧 600ms 空闲 / blur / 显式批次边界 flush；连续键入合并成一条
  `replaceText`，`batchId` 相同。
- undo/redo：记为 `kind: 'undo' | 'redo'`，能精确映射的格式（docx 修订、pptx 快照步）
  把被撤销事件标 `reverted`；否则记独立事件，由读侧消费。
- 撤回事件：`kind: 'revert'`，`reverts: [seq…]`，被撤事件标 `status: 'reverted'`（见 §5）。

## 2. 通道与命令

### 2.1 agent 读

在各格式 `read` 上扩展（不新增写命令）：

- `read what: 'changes'`（docx 保留 `what: 'revisions'` 兼容，内部走同一结构化视图）：
  入参 `sinceSeq?`、`source?`、`author?`、`limit?`；返回
  `{ baseRev, seq, tracking?: boolean, events: OpEvent[], truncatedFromSeq? }`。
- 文本形态（现有 `read` 的返回是字符串）：顶部带一行
  `ops=12 sinceSeq=34 tracking=on`，详情按需用 `what:'changes'` 拉。
- 无页面（`source=disk`）：退回磁盘修订/字节 diff，与现状一致，不伪造 journal。

### 2.2 上报

- 页面 `report` 增两个轻量字段：`journalSeq`、`journalCount`（不传正文）。
- agent 用现有 `docRev` 判定 stale；`journalSeq` 变化只作「有新东西」提示。

### 2.3 写侧（不变）

仍只有 `apply` / 页面命令。`source` 由页面在写入口标注，不接受 agent 自报。

## 3. 每格式接缝

| 插件 | 采集点 | 必须排除（不进 journal） |
| --- | --- | --- |
| docx | PM `transaction`（`page/lease.ts attachEditor`）；`executeOps` 已有 `docsOps` meta；修订开启时 `collectRevisions(doc)` 出结构化视图 | `DOC_MIRROR_META`、`TRACK_IGNORE`、`history$`、dryRun + `restore()`、IME 组合中间态 |
| pptx | `host.ts runPageTxn`（人类 + agent 唯一入口）；收口 12 处 `runTxn` 直调 | `applyingRemote`、`runTxn dryRun:true`、`runSteps` 中间回滚、`undoModel/redoModel` 快照 pop（记为 undo/redo 事件） |
| xlsx | `edit-journal.ts` 旁挂事件流（统一包 `record*` 出口）；`App.tsx applyOps` 同路标 `agent` | `journalSuppression`、视口驱逐重挂、`dryRun` 计划、保存后 journal 清空（事件流不清） |
| pdf | `shared/edit/edit-state.ts` reducer 旁路记 `EditAction`；保存副本时用 `compare-source` 出 diff 摘要 | `undo/redo/remap/clearForm` 记为 undo/redo，不当作新改 |

> xlsx 现状是「相对基线的合并态」（`JournalEntry` 按单元格 last-write-wins），事件流与它
> 双轨并存：合并态继续服务保存/流式叠加，事件流只服务 agent 读与影响分析。

## 4. docx 修订优先

1. **`read what=revisions` 结构化**：改为页面侧 `collectRevisions(doc)`（19 种 kind、
   author/date/moveId、位置），带 `docx:block:N` locator 和引文；支持 `author`、`since` 过滤。
   现有 `engine/read.ts` 的正则版仅作无页面兜底。
2. **AI 作者接线**：`docx.apply` 带 `trackChanges: true`（或当前已开修订）时，临时把
   `storage.author` 设为 AI 身份（设置项，默认 `AI 助手`），`finally` 恢复；
   `page/command-batch.ts` 把 `track: { author }` 传给 `executeOps`，与 `tools.ts:2089`
   路径统一（`OpContext.track` 已有现成实现）。
3. **`docsOps` → 来源**：`TrackChangesExtension.appendTransaction` 识别
   `docsOps.source === 'ai'`，把来源落到修订元数据，避免依赖临时开关的竞态。
4. **修订生命周期入日志**：接受 → `status:'accepted'`；拒绝 → `status:'reverted'`，
   补上「接受即销毁历史」的缺口；按作者接受/拒绝接 `applyRevisionsBy(editor, author, mode)`
   （已有实现、当前无调用点）。
5. **tracking 关闭时**：正文仍可从 PM 事务出结构化摘要，但 read 返回
   `tracking:false`，明确告诉 agent「没有修订痕迹，非正文操作未记录」。

## 5. 撤回与通讯

### 5.1 撤回三层语义

| 层 | 语义 | 命令 / 入口 |
| --- | --- | --- |
| A 人自己撤销 | UI undo/redo | 各格式现有原生栈（不变） |
| B agent 撤回人的操作 | 按 `batchId` / `seq` / `source` 回滚 | `apply { revert: {...} }` |
| C agent 撤回自己的操作 | 回滚最近一批 / 指定批次 | 同上，`source: 'agent'`；或暴露 `<domain>.undo` 走原生栈一步 |

```ts
// 统一写面：不改 apply 既有字段，增加一个可选的 revert 分支
apply {
  revert?: {
    batchId?: string
    seq?: number            // 回滚到该 seq 之后（含）的全部事件
    source?: 'human' | 'agent'
    author?: string
  }
  dryRun?: boolean           // revert 必须先 dryRun，返回 conflicts 再决定执行
}
```

`revert.dryRun` 回执：`{ wouldRevert: [seq…], conflicts: [{ seq, reason }] }`；
存在 `conflicts`（目标之后有依赖变更，如 xlsx 公式被引用、docx 段落被移动）时拒绝静默覆盖，
要求先处理/重读。

### 5.2 每格式可撤回能力与实现路线

| 能力 | docx | pptx | xlsx | pdf |
| --- | --- | --- | --- | --- |
| A 人 undo/redo | PM history + 修订 | 快照栈（`MAX_HISTORY=50`，整 deck 克隆，**人 + agent 共用**） | Univer 原生栈（`EditorHandle.undo/undoDepth`） | `edit-state` reducer `past/future` 快照（`MAX_HISTORY=100`） |
| C 撤自己上一批 | `apply dryRun` + 快照回滚 | `runTxn dryRun` + host `undo` 暴露给命令面 | `applyOps dryRun` + Univer undo | 页面编辑 reducer；引擎 `pdf.apply` 只能逆操作 |
| B 按 `seq`/`batchId`/`source` 回滚 | **现成**：修订按 author reject（`applyRevisionsBy`） | 事件重放（op 已规范、人/agent 同走 `runPageTxn`）优先；或保最近 K 个 `seq→快照` map | 逆操作表（`StructuralJournalOp` 成对可逆）+ 事件流 `before` 写回；复杂对象需 before 快照 | 页面编辑 restore `PdfEdit[]` 快照；已写盘 `pdf.apply` 只能逆操作 |

- **pptx**：快照栈只能顺序 pop，跳步靠重放或 keyed 快照；单条中间 op 的精确逆操作不做。
- **xlsx**：单元格/样式/结构（插删行列、移动、合并、行高列宽、隐藏、大纲）可逆；
  图表、透视表、条件格式、数据验证、筛选、定义名称等复杂对象先存 before 全量快照才可逆；
  流式大工作簿不做整份字节 checkpoint。
- **pdf**：页面内标注/表单完全可撤回（纯 reducer）；已落盘写入（页操作/表单/元数据/Bates）
  只能重发逆操作；**脱敏（redaction）破坏性不可逆，必须在 dryRun 回执与错误里明确标注**。
- **docx**：既有修订 reject 即撤回；`source:'agent'` 回滚 = reject AI 作者修订（人改保留）。

### 5.3 撤回语义入日志

- 撤回本身产生 `OpEvent`：`kind:'revert'`、`reverts:[seq…]`、`source` 标明谁撤的；
  被撤事件 `status:'reverted'`。
- 影响分析只消费 `status:'applied'` 的事件；`reverted` 用于判断“影响已抵消”。
- 撤回的撤回（redo）记 `kind:'redo'`，对应事件恢复 `applied`。

### 5.4 通讯模型（现状与补齐）

**docx / pptx / xlsx 已是双向**（请求-响应 + 事件唤醒）：

```
agent → 引擎:  command(apply/read)
引擎 → 页面:   scope.events.emit('request',{id,type}) → workstudio:update
               → onUpdate → command('pending',{id}) 取正文 → 执行
页面 → 引擎:   command('ack',{id,payload}) 回执
               command('report',{docRev,hash,journalSeq}) 心跳/事务
               command('save') / subscribe
```

- docx：`attach/pending/ack/report/detach`，时序见 `docs/docx-comm-protocol.md`；
- pptx：同 docx，另有已上线的跨窗口广播 `pptx.broadcast` + 页面 `applyRemoteOps`（H4）；
- xlsx：同模型，收在 `xlsx.page` 一个命令里（`op: attach/pending/ack/report/detach/…`）。

**pdf 缺页面队列（P1 补）**：`pdf.apply` 在引擎直接对字节 `applyPdfEdits` 写盘
（`packages/pdf/src/engine/index.ts:448`），agent 看不到页面未保存状态；需照 docx/pptx 补
`attach/pending/ack/report/detach` + `pdf/events`，否则 pdf journal 只能靠保存后字节 diff，
也做不了 B 层撤回。

**页面 → 正在运行的 agent 的实时推送**：需宿主把 `<pluginId>/events` 转发给 agent runtime
（L1，见 `docs/host-sdk-blockers.md` B5/H4），本仓不做硬依赖。零宿主改动的替代：
`report.journalSeq` + 工具返回附 `unread = journalSeq - seenSeq`，agent 下次调用
`read changes sinceSeq` 拉增量；体验等价于“agent 下次开口时知道你刚改了什么”。

## 6. 影响分析（L2）

每格式一个 `ImpactIndex`：

| 格式 | 确定性影响来源 |
| --- | --- |
| docx | 目录项、书签/交叉引用、编号（numId）、批注锚点、页眉页脚域、脚注引用 |
| xlsx | 公式依赖闭包（跨表/命名区域）、图表与透视表数据源、条件格式、数据验证 |
| pptx | 母版/版式/占位符、图表数据引用、超链接、动画目标 |
| pdf | 表单域、注释、书签大纲、页码/Bates |

- 命令：`<domain>.impact`（或 `read what:'impact'`），入参 `{ ref, sinceSeq? | ops? }`，
  输出**严格分成两类**：
  - `deterministic`：引擎算出的（如公式重算、引用断裂、目录过期）
  - `advisory`：agent 结合任务/plan 的语义解读，标注为推断
- what-if：pptx `runTxn dryRun`、xlsx `applyOps dryRun`、docx 修订 reject / `apply dryRun` +
  既有快照回滚；统一回执 `{ wouldChange, impactPreview }`。
- xlsx 公式依赖先做 2–3 天 spike 再定 `deterministic` 的覆盖范围；拿不到依赖闭包则该项
  降级为 `advisory`。

## 7. 安全与边界

- 日志不落文档字节；跨会话持久化（侧车）不在本期，但 `OpEvent` 保持可序列化。
- 所有输出截断：引文 ≤ 300 字、单次 ≤ 200 条、分页读。
- 无页面时无 journal；`read` 只能给磁盘结果（`source=disk`），行为与现状一致。

## 8. 阶段、验收与闸门

### P0（约 1 周）
- `packages/journal`：schema + ring buffer + 纯函数单测。
- pptx：`runPageTxn` 记 journal + `read changes` + `report.journalSeq`；
  `host-seams/host-surface` 回归。
- docx：`read revisions` 结构化 + AI 作者。
- 闸门：`pnpm verify:pptx && pnpm test:pptx`、`pnpm verify:docx && pnpm test:docx`、
  `pnpm verify:readme`。
- 验收：
  - pptx 人改一页后，`pptx.read changes` 列出「人类改了 slide 2 的 title（before → after）」；
  - docx 开修订后 agent `apply trackChanges:true` 的修订署 AI 作者，`read revisions` 按段落
    定位列出，且 `applyRevisionsBy(aiAuthor,'reject')` 能整批撤销。

### P1（约 1–2 周）
- xlsx 事件流双轨 + `applyOps` 标 `source:'agent'`（更新 `editor.manifest.json`，
  过 `editor-diff.mjs --check`）。
- pdf `edit-state` 旁路 + `read changes` + 保存副本 diff 兜底；**补 pdf 页面队列**
  （`attach/pending/ack/report/detach` + `pdf/events`），对齐 docx/pptx。
- docx 非正文动作（`appStateMutated` 的 actions）记账 + `tracking` 标注。
- **撤回命令面**：`apply { revert:{…, dryRun} }` 进 docx（按作者 reject）与 pptx（原生 undo 一步
  + 重放回滚）；三格式把 `undo/redo` 记为 journal 事件；`revert` 接入 `OpEvent` 与影响分析过滤。
- 验收：pptx 人改一步 → agent `revert { seq }` 回到改前（或 native `undo`），journal 出现
  `revert` 事件、原事件 `reverted`；pdf 页面标注撤销后 `read changes` 可见。

### P2（约 2–3 周）
- `impact` 命令：docx、pptx 先上；xlsx spike 后接公式依赖；pdf 最后。
- docx 按作者接受/拒绝接通命令面；what-if 统一回执。
- xlsx 逆操作表 + 复杂对象 before 快照；pptx `seq→快照` keyed map 或重放；
  `revert.dryRun` 冲突检测（依赖图）；页面 → agent 实时推送评估（宿主 L1）。

## 9. 风险与回退

- **录制完整性**（最大风险）：每格式把第 3 节的排除项写成 fixture 单测（undo/redo/dryRun/
  rollback/镜像重锚/视口重挂各一条），缺口不补不上线。
- **撤回的边界要写进对 agent 的说明**：pptx 快照栈只有 50 步且只能顺序 pop；xlsx 复杂对象
  与流式大工作簿不做整份 checkpoint；pdf 脱敏不可逆。`revert` 不可行时返回明确错误码，
  不静默失败。
- **report 语义**：只加 `journalSeq`，不改节流/心跳/幂等；增量靠 `read sinceSeq` 补拉。
- **影响分析**：`advisory` 兜底始终可用；`deterministic` 按格式逐步加，失败不影响日志交付。
- **闸门**：每阶段独立可发布——journal 只是读侧新增字段，不改现有写路径。
