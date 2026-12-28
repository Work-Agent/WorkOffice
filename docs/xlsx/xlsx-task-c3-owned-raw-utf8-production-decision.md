# Task C3：Owned Raw Utf8 生产接入决策

生成日期：2026-12-28  
依据：`docs/xlsx/xlsx-task-c1-owned-raw-utf8-design.md`、`docs/xlsx/xlsx-task-c2a-owned-raw-utf8-poc-report.md`、`docs/xlsx/xlsx-task-c2b-owned-raw-utf8-relation-poc-report.md`

## 1. 决策

- **批准以 opt-in 形式接入生产配置**：通过既有插件设置 `xlsx.limits` 暴露：
  - `analysisRelationStorageMode`：默认 `'materialized'`；显式设为 `'owned-raw-utf8'` 才启用 Owned Relation 存储（非法值回落 `'materialized'`）；
  - `analysisOwnedRawMaxBytesPerRelation`：默认 `256 MiB`；单 Relation 超限整 Relation 回退 materialized；
  - `analysisOwnedRawCacheMaxBytes`：默认 `512 MiB`；内存 LRU retention budget（非进程硬上限）。
- **不把 `owned-raw-utf8` 设为默认**：C2-B 证明时间与 JS heap 收益显著，但 Owned 增加 `arrayBuffers/external`；当前仅 LRU retention budget，没有进程级硬 admission control；默认继续 `materialized`，保持零回归和最小内存风险。
- **首版 placement 仍为 flat XLSX fresh**：L2 命中保持 materialized fallback（`relation.owned-raw-fallback:l2-cache-hit`）；Mixed/CSV/live/非平表/Schema 预览保持 materialized；owned 模式不创建 B3 Registration Payload。
- **不修改协议与缓存格式**：XRB1/C2b/Rust/统一结果协议/L2 `XRL2`/L3 JSON 均不变；关闭配置即回滚到旧路径，无需清缓存或数据迁移。
- **不新增强制生命周期/admission 设计**：本次仅把已验证的 C2-B 路径接入配置面；全局 hard cap/live bytes 精确跟踪留待后续按实测需求评估。

## 2. 生产配置与行为

### 2.1 `xlsx.limits` 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `analysisRelationStorageMode` | `'materialized'` | `'owned-raw-utf8'` 为 opt-in；仅 flat XLSX fresh 生效 |
| `analysisOwnedRawMaxBytesPerRelation` | `256 * 1024 * 1024` | 单 Relation Owned buffers 字节预算；超限回退 materialized + warning |
| `analysisOwnedRawCacheMaxBytes` | `512 * 1024 * 1024` | 内存 LRU Owned bytes retention budget；与条目数上限 2 共同约束 |

- 显式服务选项（`AnalysisCommandOptions.relationStorageMode*`）仍可覆盖 `xlsx.limits`（优先于配置），便于内部测试/benchmark；
- 配置值经 `limits()` 归一化：数值预算字段必须为**正安全整数**（`Number.isSafeInteger(value) && value > 0`）；`NaN`、`±Infinity`、小数、0/负数、超出安全整数范围、空串/非数值均回落默认值；数值字符串兼容解析；非法 storage mode 回落 `'materialized'`；
- `AnalysisCommandOptions` 显式覆盖同样经过正安全整数校验（非法值回落当前配置默认，不产生小数/不安全预算）；`materializeRelation` 直接调用仍对非法显式预算 fail closed `relation.invalid-options`；
- 默认 `materialized` 下无任何行为/shape/缓存格式变化。

### 2.2 运行行为

- 开启后 Profile / Aggregate / Query（含多源/JOIN 中非 CSV 的 flat XLSX Relation）在 fresh materialize 时走 Owned 事务路径：raw skip decode → batch-level `OwnedRawUtf8Column` → Relation（替换 JS String）→ Arrow direct → DuckDB；
- 预算超限：整 Relation 回退 materialized，warning `relation.owned-raw-fallback:budget`，不提交部分 owned buffers；
- 数据/UTF-8/offset 错误：fail closed，不回退掩盖；Arrow 构建失败不自动回退/不 mutate Relation；
- L2 命中：materialized fallback，warning `relation.owned-raw-fallback:l2-cache-hit`；
- 内存 LRU：按 `cachedOwnedRawBytes` 与条目数双约束淘汰；在途查询通过局部强引用保持有效；`pendingOwnedRawBytes` 提交后归零；`liveOwnedRawBytes`/`peakOwnedRawBytes` 精确值仍显式 unavailable（不伪造）。

## 3. C2-B 证据摘要

- 正确性：组件 5 项 + service 3 项全部通过；SQL/Profile/Aggregate 与 baseline 逐值一致；预算 fallback、非法 UTF-8 fail closed、Arrow 失败语义、L2 fallback、LRU 淘汰/并发均覆盖；
- 性能（100K/500K×20 strings，当前基准运行）：
  - 100K e2e：baseline-default 4312.517ms / B3 2755.044ms → owned **981.741ms**；
  - 500K e2e：baseline-default 26140.713ms / B3 11842.858ms → owned **5352.370ms**（相对 default -79.5%，相对 B3 -54.8%）；
  - 500K Arrow 构建：default 14872.059ms / B3 399.787ms → owned 107.689ms；
- 内存（同一 harness 中 fixture frames 对两个 variant 同等驻留；因此绝对 RSS 含等量 frames）：
  - 500K stable heap：baseline 447.5MB → owned 19.0MB；
  - 500K stable arrayBuffers：baseline 265.4MB → owned 521.5MB（其中约 266.5MB 为等量驻留 fixture frames，owned canonical buffers 约 255MB）；
  - 增量近似：baseline 关系本身约 448MB heap；owned 关系本身约 266MB external + 少量 heap；
  - **结论**：实际生产中 raw frames 在 materialize 后释放，Owned 的稳定占用可能低于 materialized，但外部内存峰值/分配形态不同且无进程级硬上限；因此默认不切换，需部署侧按内存预算显式开启并监控 RSS/external。

## 4. 验收与回滚

### 4.1 新增 C3 验收（`tests/owned-raw-utf8-c3-production.test.mjs`）

全量回归：**298 tests / 297 pass / 1 skipped / 0 fail**；TypeScript 检查通过（含数值校验边界测试 1 项）。

- `xlsx.limits.analysisRelationStorageMode='owned-raw-utf8'` 时，通过正常 `xlsx.analyze`（profile/aggregate）与 `xlsx.query` 命令实际走 Owned 缓存（`cachedOwnedRawBytes>0`），结果与默认 materialized 一致；
- 默认/非法模式回落 materialized（`cachedOwnedRawBytes=0`）；
- `xlsx.limits` 的 cache budget / per-relation budget 生效：budget 统计更新、超限回退 + warning、非 owned 无 fallback warning；
- 数值校验边界：`NaN`、`±Infinity`、小数、超出安全整数范围、0/负数均回落默认，且 owned 路径不崩溃/不误触发 fallback。

### 4.2 回滚与配置生效策略

- 将 `analysisRelationStorageMode` 改回 `'materialized'` 或删除配置即可回滚；不涉及 manifest/版本/协议迁移；默认行为下与原实现一致；
- **部署采用重启生效策略**：配置变更后重启进程，确保所有新请求使用新模式；不为动态切换增加缓存迁移逻辑；
- **运行时动态修改配置**：仅影响之后新建/未命中的 Relation；已存在于进程内 LRU 的 Owned Relation 不会被自动转换成 materialized，仍可用于同 storage key 的缓存命中（owned/materialized 缓存 key 已区分），不影响正确性；
- **无需清理 L2/L3**：两者未发生格式变化；内存中旧 Relation 随进程重启或 LRU 淘汰释放。

## 5. 未做/后续

- **C2 第二阶段（可选）**：L2 命中 Owned reconstruction；需单独验证 L2 bytes 复制所有权、预算/回退、命中性能与内存；
- **默认切换**：不在 C3 决策范围内；需额外证明不同规模/并发/内存预算下 RSS/外部内存可控后再评审；
- **全局 hard cap / exact live bytes**：当前仅 LRU retention budget 与 pending/peak 观测；如实际并发导致不可控再独立设计 admission control；
- **诊断外显**：`storageMode`/`ownedRawBytes`/`fallbackReason` 仍为内部字段与 warning，不修改统一结果协议；后续如需外显另行评审；
- **1M×20 Owned 规模验证**：C2-B 覆盖 100K/500K；1M 规模及 L2 跳过场景可在后续大表回归中补充。
