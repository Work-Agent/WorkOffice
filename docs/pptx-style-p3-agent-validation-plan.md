# P3 生产 Agent 使用效果验证方案（设计草案 · 待评审冻结）

> 状态：**采集协议 v1 已冻结并完成旁路实现（默认关闭，显式 opt-in）**；生产采集试点尚未开始。实施记录见 §10.1。
> 前置：P3 已冻结（见 `docs/pptx-style-p3-freeze.md`，最终加固提交 `e0d5148`）。P3 测试证明的是 schema/Builder/回归正确性，**不能证明生产 Agent 会稳定选对版式并正确构造参数**。
> 关联遗留项：`bold-red × before_after` 既有重叠为独立旧版式视觉修复 backlog（不阻塞本方案）；T（OOXML Theme 输出）为独立实验，不与本方案混做。

---

## 0. 目标与非目标

**目标**：用真实任务中的匿名结构数据 + 小样本人工评审，回答：

1. Agent 在需要组织架构 / 多阶段路线图时，是否选择 `org_chart` / `roadmap`，而不是继续把结构拆成会截断的卡片/时间线？
2. Agent 构造 `page.params` 的首次通过率如何？高频失败是哪些字段/错误类型？
3. 旧版式容量警告是否被理解并转化为正确动作（改用参数化版式/拆页/合并）？
4. 是否仍存在内容丢失风险、频繁回退旧版式/低层 `elements`、或用户手动纠正？
5. 验证结果是否足以决定后续是否立项 `pricing_table` 或其他参数化版式。

**非目标**：

- 不验证 P3 已证明的 schema/Builder 正确性（由既有 224 项测试 + 门禁保证）；
- 不新增参数化版式、不改 `org_chart`/`roadmap` 几何、不混入 T 实验；
- 不做像素 diff、不采集完整业务文案、不做用户行为画像；
- 不以 telemetry 数据替代人工审阅；不对无样本的版式/场景硬下结论。

---

## 1. 指标与要回答的问题

| 指标 | 定义（匿名结构） | 回答的问题 |
| --- | --- | --- |
| `layout_selection` | 页面请求/实际生效的版式、是否参数化、显式/自动、`preset_id`、`page_type`、参数形状桶（节点数/深度或阶段数/条目数） | Agent 是否选对版式？参数化采用率？ |
| `validation_failure` | 校验结果（ok/error）、归一化错误路径模式、错误类型、字段计数桶 | 参构造是否频繁失败？失败集中在哪？ |
| `capacity_warning` | 旧版式容量告警：layout、字段（items/images）、容量 N、输入 M、保留 N、丢弃数、建议目标（org_chart/roadmap/split/other） | 内容是否经常超容量？警告是否有指向性？ |
| `content_loss_risk` | 风险枚举：`none` / `warned_truncation` / `blocked_error`；由容量/校验事件派生，不采正文 | 是否存在静默/显式内容丢失风险？ |
| `fallback_usage` | 回退事件：from/to layout、to `elements`、原因枚举（missing_image/unknown_layout/param_error/other） | 是否频繁退回旧版式/低层元素？ |
| `user_correction` | 用户纠正类型枚举：改版式 / 编辑 params / 重新生成 / 删除页；from/to layout、距创建时间桶 | 用户是否频繁手动纠正？ |

**必要分析维度**：`plugin_version`、`schema_version`（telemetry schema 版本）、`preset_id`、`layout`、`page_type`、`error_type`、`hint_target`、`agent_surface`（如宿主可提供，枚举）、时间桶。所有维度按白名单枚举/分桶输出，禁止自由文本。

---

## 2. 遥测事件模型（匿名结构白名单）

### 2.1 公共信封

| 字段 | 类型 / 允许值 | 说明 |
| --- | --- | --- |
| `schema_version` | 整数（首版 `1`） | 事件 schema 版本 |
| `plugin_version` | 语义版本字符串（如 `0.3.18`） | 对应 @workstudio/plugin-pptx 版本 |
| `event_type` | `layout_selection` / `validation_result` / `capacity_warning` / `fallback_event` / `user_correction` | 事件类型 |
| `timestamp` | UTC 日期（`YYYY-MM-DD`）或小时桶 | 不做精确到秒的用户时序追踪 |
| `anonymous_id` | 随机 UUID / 轮换盐 hash | 仅用于会话/去重，不可反推用户或文件；不存原文件 ref/path |
| `preset_id` | 预设 id 或 `custom` | 来自 StyleSpec/preset 选择 |
| `layout` | `LAYOUT_NAMES` 枚举或 `elements` / `unknown` | 页面主版式字段 |

### 2.2 分事件字段（仅允许以下结构；未列字段一律禁止）

1. **`layout_selection`**
   - `requested_layout`（枚举/`auto`）、`effective_layout`（枚举）、`layout_source`（`explicit` / `auto` / `fallback`）
   - `page_type`（`cover`/`content`/`data`/`closing`/`other`）
   - `param_shape`（仅参数化版式）：
     - org_chart：`node_count_bucket`（`1`/`2-4`/`5-8`/`9-12`/`>12`）、`depth_bucket`（`1`/`2`/`3`/`>3`）、`has_missing_optional`（boolean）
     - roadmap：`phase_count_bucket`（`2`/`3`/`4`/`5`/`>5`）、`items_count_bucket`（`1`/`2`/`3`/`4`/`>4`）、`has_missing_period`（boolean）
   - `outline_layout`（若为 outline 驱动且可得：枚举）
2. **`validation_result`**
   - `outcome`（`ok` / `error`）
   - `error_type`（白名单枚举：`missing_required` / `count_over_limit` / `count_under_limit` / `invalid_type` / `empty_string` / `null_forbidden` / `unknown_field` / `cycle_or_duplicate_ref` / `fit_overflow` / `other`）
   - `error_path_pattern`（仅归一化路径模式，索引替换为 `[*]`，如 `params.items[*].name`、`params.phases[*].items[*]`、`params`；**禁止携带任何实际值**）
   - `error_count_bucket`（`1`/`2`/`3-5`/`>5`）
   - `style_error_count_bucket`（可选，仅计数）
3. **`capacity_warning`**
   - `field`（`items` / `images`）
   - `capacity`（整数，如 4/8）、`input_count`（整数或桶；建议保留精确小整数以便核对丢弃数）
   - `kept_count`、`dropped_count`（整数；与实现 `slice(0,N)` 一致）
   - `hint_target`（`org_chart` / `roadmap` / `split` / `other`；来自 warning 的指向，不存 hint 文案）
4. **`fallback_event`**
   - `from_layout` / `to_layout`（枚举，`to_layout` 可为 `elements`）
   - `reason`（`missing_image` / `unknown_layout` / `invalid_params` / `other`）
5. **`user_correction`**
   - `correction_type`（`change_layout` / `edit_params` / `regenerate_page` / `delete_page`）
   - `from_layout` / `to_layout`（枚举；仅改版式/参数时）
   - `time_since_create_bucket`（`<1m` / `1-10m` / `10-60m` / `>60m`）
6. **`content_loss_risk`**（可由 `capacity_warning` / `validation_result` 聚合派生，不单独要求新事件）
   - `risk`（`none` / `warned_truncation` / `blocked_error`）
   - `layout`（枚举）

**明确禁止采集（黑名单）**：任何 `title/subtitle/kicker/body/items/params` 文案、姓名/角色/备注、阶段名/交付物文本、图片 URL/data、文件路径/文件名/ref、样式文本 `style.md`、用户邮箱/姓名/IP/设备原始 ID、模型 prompt/响应原文、完整错误 message 字符串（只允许 error_type + 归一化 path）、截图或渲染 PNG。

---

## 3. 采集位置（代码边界，实施阶段再落代码）

> 原则：采集是只读旁路，不改变 create/check 输出、notes、旧基线 hash、渲染结果；无 telemetry sink/未 opt-in 时严格 no-op。

| 位置 | 负责事件 | 说明 |
| --- | --- | --- |
| `packages/pptx/src/shared/layout-params.ts` | `validation_result`（错误类型/路径模式） | 复用现有 `validateLayoutParams` 的 issue path/message 分类；实施时增加稳定错误码映射，不从自由文案猜测；不改变返回值语义 |
| `packages/pptx/src/shared/design.ts` (`expandDeck`) | `layout_selection`、`capacity_warning`、`fallback_event`、`content_loss_risk` 派生 | 容量容量表 `FIXED_LAYOUT_CAPACITY` 已结构化；实施时可在 `ExpandedDeck` 旁路返回只读 `telemetry` 结构，或由注入的 collector 回调接收，**不要求解析 notes 文案**；不能改变现有 notes 输出 |
| `packages/pptx/src/shared/check.ts` (`runCheck` pages/outline) | `validation_result` | check 阶段的参数校验错误同样上报（用于区分 Agent 预检失败 vs create 失败）；不采 outline 文案 |
| `packages/pptx/src/shared/outline.ts` (`parseOutlineCompat`) | `layout_selection`（outline_layout/params 失败） | 仅当 outline 页面带 params 时校验；规划阶段无 params 不上报缺参失败 |
| `packages/pptx/src/engine/index.ts`（`pptx.create` / `pptx.check`） | 事件封套与上报 | 从 `parseDesignDeck` / `runCheck` 获取结构化指标，经宿主提供的 opt-in `telemetrySink` 发送；无 sink 即 no-op；不改变返回结构（可另加内部回调） |
| 宿主/编辑器层（`page/host.ts` 或后续宿主事件桥） | `user_correction` | **依赖宿主是否提供结构化编辑事件**：仅当宿主能识别「改 layout / 改 params / regenerate / delete」时上报枚举；若宿主不具备，则本指标标记为 `not_instrumented`，不得伪造或用文案猜测 |

**实施约束**：

- 事件收集必须是旁路（failure-safe）：telemetry 异常不得阻断 create/check/apply，不得写入 deck/notes；
- 事件 schema 用 allowlist 校验后再发送；未知字段/超长字符串直接拒绝并本地计数（不发送原始内容）；
- 所有测试只使用 fixture 假数据；不新增对真实业务文件的依赖。

---

## 4. 隐私与数据边界

1. **默认关闭 / 显式 opt-in**：由宿主设置控制，仅显式同意的工作区/用户采集；提供清晰开关与说明；关闭时完全 no-op。
2. **最小化白名单**：只允许第 2 节列出的枚举/布尔/计数桶/归一化路径模式；实施时在发送前执行 schema allowlist 校验（黑名单字段与额外字段一律丢弃并本地计数）。
3. **不可反推**：匿名 ID 使用随机 UUID/轮换盐 hash，定期轮换；不与应用账号、文件名、路径、URL 关联；不跨 deck 拼接用户画像；报告只做聚合。
4. **路径归一化**：错误路径中的数组索引统一替换为 `[*]`；禁止携带字段值、错误原文、节点名等。
5. **保留期**：原始结构化事件最多保留 **90 天**，之后只保留聚合统计与验证报告；聚合报告小样本（同一维度 <5 用户/工作区）不对外展示。
6. **人工评审样本**：只对明确选出的样张做结构/视觉评分，不把业务文案写入仓库报告；报告只写匿名编号与结论。
7. **审计与撤回**：用户可请求删除其匿名事件；发布前做一次隐私/安全评审并记录清单。

---

## 5. 样本规模与观察期（建议冻结值）

- **试点周期**：4 周；若样本未达门槛，自动延长到最多 8 周。
- **最低样本门槛**（达到才做结论性判断）：
  - 全量页面生成事件 ≥ **200** 页，覆盖 ≥ **10** 个不同 deck、≥ **5** 个不同用户/工作区；
  - `org_chart` 尝试 ≥ **30** 页（`layout_selection` 或校验失败事件均可计入）；
  - `roadmap` 尝试 ≥ **30** 页；
  - 有效人工抽检：每个参数化版式 ≥ **20** 个输出页（不足 20 则全量抽），按预设/内容类型分层抽样，双人 rubric 复核争议样本。
- **机会识别（用于选型评估）**：
  - 由于不采集业务文案，无法自动判定「所有本应使用 org_chart/roadmap 的机会」；使用两个可观测代理指标 + 人工抽样：
    1. 旧版式 `capacity_warning` 中 `hint_target` 指向 `org_chart`/`roadmap` 的事件；
    2. 人工抽检样本中审阅者按 rubric 判断「是否存在层级/多阶段结构被塞进旧版式或低层 elements」；
  - 报告中明确该代理限制，不把代理指标冒充完整召回率。
- **不足处理**：8 周后仍不足 30 次尝试/版式 → 结论标记 **inconclusive**，只报告观察计数与原因（如功能未触达/任务类型少），不强行下 go/no-go。

---

## 6. 成功指标与判定阈值（建议冻结值）

| 指标 | 成功目标 | 预警/失败区间 | 判定方式 |
| --- | --- | --- | --- |
| 参数化版式首次校验通过率（`org_chart` / `roadmap` 分别） | ≥ **90%** | 80–90% 预警；<80% 失败 | `validation_result` 中首次 create 前/校验首次结果；按版式统计 |
| 静默内容丢失 | **0 例** | 任意 1 例即失败/停止 | `content_loss_risk` 中未显式 warning/error 的截断或人工抽检发现；任何静默丢失立即触发 stop |
| 高频校验错误收敛 | Top 错误路径类型不超过 3 类且占比 >80% 被记录归档 | 未收敛则改进指南/schema 后复测 | 按 `error_type + error_path_pattern` 聚合 |
| 参数化版式人工选择正确率 | ≥ **80%** | 60–80% 预警；<60% 失败 | 人工 rubric：抽检页/机会中「版式是否符合层级/多阶段结构」 |
| 参数结构正确率（人工） | ≥ **80%** | 60–80% 预警；<60% 失败 | 人工 rubric：节点/阶段/条目结构、可选字段使用合理 |
| 用户纠正率（参数化页） | ≤ **15%** | 15–30% 预警；>30% 失败 | `user_correction` / 参数化页面创建数；若宿主无法识别则标 `not_instrumented`（不得记 0） |
| 回退率（目标场景） | ≤ **10%** 退回旧版式/低层 elements | 10–25% 预警；>25% 失败 | `fallback_usage` + `layout_selection` |
| 旧版式容量警告处理动作 | ≥ **60%** 相关警告后续页使用参数化版式/拆页/合并（有目标指向时） | <60% 预警；<40% 失败 | 同一 deck/会话后续事件匹配；无法匹配时按可观测口径报告限制 |
| L4 视觉抽检 | 无 blocking；非 blocking 记录进入 polish backlog | 任意 blocking 需修复后复核 | 沿用 P3 L4 rubric；不引入像素 diff |

**综合判定**：

- **Green（通过，可继续推进下一阶段，包括按证据评估 `pricing_table`）**：样本门槛达标、隐私审计通过、所有硬门槛（0 静默丢失、首次校验 ≥90%、人工选择/结构 ≥80%、用户纠正 ≤15%、回退 ≤10%）达标，或未达标项有明确可复现原因且已修复复测。
- **Yellow（观察/定向改进）**：部分指标落在预警区间 → 不新增版式；针对具体失败路径改 SKILL/指南/错误提示/参数校验后延长试点，最多再 4 周。
- **Red（失败/停止）**：触发任一停止条件（见 §7）；回滚 telemetry/功能开关或停止推广，不做后续版式立项。

---

## 7. 停止条件（立即/阶段终止）

**立即停止（安全/正确性）**：

1. 发现任何禁止字段（业务文案、姓名、路径、URL、用户标识等）被采集/发送；
2. telemetry 导致 create/check/apply 失败、性能显著下降或改变原有输出/notes/基线；
3. 发现任何静默内容丢失（超容量未 warning、参数超限未 error、截断与提示不一致）；
4. 出现严重回归：旧 48 组基线变化、旧允许项被放宽、gate:style/verify 失败且无法归因。

**阶段终止/重新设计（效果门槛）**：

1. 8 周后样本仍不足（`org_chart` 或 `roadmap` 尝试 <30）→ 结论 inconclusive，不扩版式；
2. 任一参数化版式首次校验通过率 <80%，或人工选择正确率 <60%，或用户纠正率 >30%，或回退率 >25%；
3. 容量警告被忽略（后续动作 <40%）且提示文案/指南调整后仍无改善；
4. 出现无法在方案范围内解释的生产事故或隐私合规阻断。

---

## 8. 实施步骤（方案冻结后，另行提交/评审）

1. **Phase 0（本文件评审冻结）**：确认事件 schema、采集位置、隐私 opt-in 策略、样本/阈值/停止条件；不改代码。
2. **Phase 1（无行为变化的旁路埋点）**：
   - 增加 allowlist schema 与归一化函数（纯函数单测：禁止字段拒绝、路径归一化、count bucket、无文案）；
   - 在 `expandDeck` / `validateLayoutParams` / `runCheck` 旁路产出结构化 metrics（不改变返回/notes/渲染/基线）；
   - 通过宿主 opt-in sink 发送；无 sink/关闭时零副作用；gate 全绿（224 tests + gate:style + verify）。
3. **Phase 2（试点采集）**：4 周（最多延到 8 周）真实任务；同步人工抽检 20/版式 + L4 rubric；每周检查样本量、隐私零违规、停止条件。
4. **Phase 3（分析报告与 go/no-go）**：产出匿名聚合报告 `docs/pptx-style-p3-agent-validation-report.md`（不写业务文案），按 §6 判定 Green/Yellow/Red；结果决定：
   - 是否推广/保留当前指南与 schema 改进；
   - 是否立项 `pricing_table` 或第三个参数化版式（仅当真实内容缺口证据明确）；
   - 是否启动独立 T（OOXML Theme）实验评估。

---

## 9. 待评审确认点（请在冻结前拍板）

1. **opt-in 默认策略**：建议默认关闭、仅显式同意工作区采集；是否接受，或宿主已有统一 telemetry 同意机制需对齐？
2. **传输通道**：建议由宿主提供可选 `telemetrySink`（无 sink 即 no-op），不在插件内自建网络上报；是否接受？
3. **样本门槛**：4 周 / ≥200 页 / ≥30 次每版式 / 人工 ≥20 每版式——是否需要调整？
4. **成功阈值**：首次校验 ≥90%、人工选择/结构 ≥80%、用户纠正 ≤15%、回退 ≤10%、容量处理 ≥60%——是否同意作为 Green 标准？
5. **`user_correction` 可得性**：若宿主无法提供结构化编辑事件，是否接受标记 `not_instrumented`（而非强行实现或省略该指标）？
6. **保留期与匿名化**：原始结构化事件 90 天、匿名 ID 轮换、索引归一化路径、聚合小样本 <5 用户不展示——是否需要更严格？
7. **人工评审组织**：每版式 20 页分层抽样 + 双人 rubric（争议复核）——资源与流程是否接受？


---

## 10. 采集协议 v1（已冻结）

按评审意见，第一版不默认采集业务文案，`user_correction` 是否采集单独作为隐私/产品决策，**默认不纳入第一版**；事件模型调整为：

| 事件 | 允许字段（白名单，枚举/计数/归一化路径） |
| --- | --- |
| `deckplan_created` | plugin_version、schema_version、preset_id、agenda_count、page_count、parent_depth_bucket |
| `layout_selected` | plugin_version、schema_version、preset_id、layout、layout_source（explicit/auto/fallback）、page_role |
| `layout_validation_failed` | plugin_version、schema_version、layout、error_type、error_path_pattern（索引归一为 `[*]`）、error_count_bucket |
| `capacity_warning` | plugin_version、schema_version、preset_id、layout、warning_kind（capacity/density/evidence）、capacity、input_count_bucket、dropped_count_bucket |
| `layout_fallback` | plugin_version、schema_version、from_layout、to_layout（含 `elements`）、reason 枚举 |
| `quality_gate_result` | plugin_version、schema_version、preset_id、blocking_count_bucket、warning_count_bucket、rule_kind_counts（按规则类别计数，不含文案） |
| `user_correction`（可选，默认关闭） | 仅在单独隐私/产品评审通过后启用；只记 correction_type 枚举与 from/to layout，不采集输入和修改后文本 |

公共约束：全部匿名结构；禁止任何业务文案（title/keyMessage/evidence/takeaway/agenda 标题内容/模板正文）、
文件路径/URL、用户原始 ID、prompt/响应；错误路径只保留归一化模式；无 opt-in sink 时 no-op；实施排期保持后续独立任务，不混入 P0/P1。


### 10.1 协议 v1 冻结与实施记录

**冻结结论**

- **默认关闭 / 显式 opt-in**：新增设置项 `telemetry.enabled`（默认 `false`），设置页「隐私与匿名统计」分组给出说明；关闭时所有采集点为严格 no-op。
- **第一版不含 `user_correction`**：事件白名单不包含该事件，代码入口也不接受该事件名；后续需单独隐私/产品评审通过后再作为独立版本引入。
- **传输通道**：不新增网络上报。开启后仅通过宿主事件通道 `scope.events.emit('telemetry', event)` 发送匿名结构事件；宿主未订阅/未转发时自然丢弃。无 sink 即 no-op；插件不自行联网。
- **failure-safe**：collector 与宿主 emit 的异常全部吞掉，不阻断 `create/check/apply`，不改变任何输出、notes、渲染结果或基线。
- **白名单清洗**：只保留协议表字段；`preset_id/layout/layout_source/page_role/error_type/from_layout/to_layout/reason/warning_kind` 为枚举/安全 token；计数统一映射计数桶（`0 / 1 / 2-5 / 6-10 / 11-20 / 21+`）；错误路径索引归一化为 `[*]`；禁止字段（标题/正文/证据/路径/URL/邮箱/用户 ID/错误文案等）即使传入也被丢弃。

**代码落地**

| 位置 | 实现 | 事件 |
| --- | --- | --- |
| `src/shared/telemetry.ts` | 事件白名单、sanitizer、错误分类/路径归一化、计数桶、collector、`DeckTelemetry` 结构 | 公共协议 |
| `src/shared/settings.ts` | `telemetry.enabled` 默认 false + 设置页隐私分组 | opt-in 开关 |
| `src/shared/layout-fit.ts` / `src/shared/design.ts` | 结构化旁路：版式选择/来源、容量告警计数、回退、参数校验错误（不解析 notes 文案） | `layout_selected` / `capacity_warning` / `layout_fallback` / `layout_validation_failed` |
| `src/engine/build.ts` | `parseDesignDeck` 可选 `onTelemetry` 回调（在抛出前旁路发出，失败不影响主流程） | create 侧事件 |
| `src/shared/check.ts` | `qualityTelemetryOf` 输出 blocking/warning 计数与按规则类别计数（不含文案） | `quality_gate_result` |
| `src/engine/index.ts` | `pptx.create` 记录 plan/布局/容量/回退/校验失败；`pptx.check` 记录参数校验失败与质量门禁结果 | 全部 6 个 v1 事件 |

**事件采集点（v1 实现）**

- `deckplan_created`：`pptx.create` 接收 DeckPlan 并通过 plan+pages 校验时；字段 `agenda_count / page_count / parent_depth_bucket / preset_id`。
- `layout_selected`：`pptx.create` 每页展开后记录（含 `elements` 低层页）；`layout_source=explicit/auto/fallback`。
- `layout_validation_failed`：`pptx.check` / `pptx.create` 参数化版式 `params` 校验失败时；按版式聚合错误数量，路径归一化，错误类型枚举。
- `capacity_warning`：`pptx.create` 固定版式超容量时；记录 cap/input/dropped 计数桶。
- `layout_fallback`：`pptx.create` 未知版式或需要图片但缺图回退时；只记 from/to/reason 枚举。
- `quality_gate_result`：`pptx.check({quality:true})` 时；记录 blocking/warning 计数桶与按规则类别计数。

**测试**

- `tests/telemetry.test.mjs`：白名单/禁止字段丢弃、`user_correction` 拒绝、路径归一化、错误类型枚举、计数桶、collector failure-safe、默认关闭完全 no-op、开启后事件键严格等于白名单且不含业务文案/文件名/路径。
- `tests/settings.test.mjs`：`telemetry.enabled` 默认 false、非布尔回落 false、设置页字段存在。

**尚未完成 / 不声称**

- 尚未在生产或真实 Agent 任务中采集任何数据；上述测试是确定性单元/集成验证，不是生产 telemetry 结果，也不构成 Agent 使用效果证明。
- 仍待宿主侧确认订阅 `telemetry` 事件并转发到其可控 sink；未确认前事件只存在于 `<pluginId>/events` 通道，不会被插件自行外发。
- 4–8 周试点、隐私零违规每周检查、样本阈值与 go/no-go 分析尚未开始；试点启动前需产品/隐私最终确认 opt-in 文案与数据保留策略。
