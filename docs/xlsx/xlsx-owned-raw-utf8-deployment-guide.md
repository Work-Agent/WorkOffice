# Owned Raw UTF-8 部署配置与内存风险说明（P2）

生成日期：2026-12-28  
适用版本：`@workstudio/plugin-xlsx`（C3 opt-in 配置面 + P1 规模校准）  
范围：运维/部署配置说明、配置示例与风险边界；**不改变默认行为、不修改 Owned 核心实现或缓存架构**。

## 1. 默认与适用范围

- **默认关闭**：`analysisRelationStorageMode = 'materialized'`。不显式配置时，分析链路与原实现完全一致。
- **opt-in 启用**：通过既有插件设置 `xlsx.limits.analysisRelationStorageMode = 'owned-raw-utf8'`。
- **仅 flat XLSX fresh 生效**：
  - Profile / Aggregate / Query（含非 CSV 的 flat XLSX Relation / JOIN）在 fresh materialize 时可走 Owned；
  - L2 命中保持 materialized fallback（warning `relation.owned-raw-fallback:l2-cache-hit`）；
  - Mixed、CSV、live、非平表、Schema 预览保持 materialized；
  - Owned 模式不创建 B3 Registration Payload。
- **协议与缓存格式不变**：不修改 XRB1、C2b/Rust、统一结果协议、L2 `XRL2`、L3 JSON；回滚不需要清缓存或数据迁移。

## 2. 配置字段与默认值

| 字段（`xlsx.limits` 下） | 默认值 | 说明 |
|---|---|---|
| `analysisRelationStorageMode` | `'materialized'` | 显式 `'owned-raw-utf8'` 才启用；其他非法值回落 `materialized` |
| `analysisOwnedRawMaxBytesPerRelation` | `256 * 1024 * 1024`（256 MiB） | 单 Relation Owned canonical buffers 字节预算；超限整 Relation 回退 materialized + warning `relation.owned-raw-fallback:budget` |
| `analysisOwnedRawCacheMaxBytes` | `512 * 1024 * 1024`（512 MiB） | 内存 LRU Owned bytes retention budget；与条目数上限 2 共同约束；**不是进程硬上限** |

### 2.1 数值校验规则

- 三个字段都由 `limits()` 归一化；预算字段要求 **正安全整数**：`Number.isSafeInteger(value) && value > 0`；
- `NaN`、`±Infinity`、小数、0/负数、超出安全整数范围、空串/非数值均回落默认值；数值字符串兼容解析；
- `AnalysisCommandOptions` 显式覆盖同样校验，非法值回落配置默认；直接 `materializeRelation` 的非法显式预算 fail closed `relation.invalid-options`。

## 3. 启用前的数据规模与预算评估

### 3.1 实测 Owned bytes（P1，1000K/500K×20 strings，deterministic fixture）

| 规模 | 精确 `ownedRawBytes` | MiB | 256 MiB 预算 | 512 MiB 预算 |
|---|---:|---:|---:|---:|
| 500K×20 strings | 266,007,718 B | 253.685 MiB | 仅剩 **+2.315 MiB**（2,427,738 B） | — |
| 1M×20 strings | 532,015,237 B | 507.369 MiB | **超出 251.369 MiB**（263,579,781 B） | 仅剩 **+4.631 MiB**（4,855,675 B） |

> **对于 1M×20 strings，默认 256MiB per-Relation 预算会触发 materialized fallback。若部署环境不能提供足够的构建期内存余量，不建议仅为了获得 Owned 的性能收益而提高预算。**

其他结论：

- 不要简单把 1M 的 per-Relation 预算设为 512 MiB：该 fixture 只有 4.631 MiB headroom，实际数据可能有更长字符串、不同 offsets/validity 分布，容易再次超限；
- **本文不给出统一的 1M 推荐预算数字**。应按实际目标数据实测量 `ownedRawBytes`，再按部署机器可用内存与缓存命中需求确定预算：
  - `analysisOwnedRawMaxBytesPerRelation` 应高于目标 Relation 的实测 `ownedRawBytes`，并保留合理安全系数；
  - `analysisOwnedRawCacheMaxBytes` 应至少不小于单个 per-Relation 预算，并按希望保留的 Owned Relation 数量、并发构建/在途查询、其他 WASM/DuckDB/Arrow 内存余量评估；
  - 不要把默认 256/512 MiB 当作 1M 规模的安全配置。

## 4. 内存模型：三个必须分开的指标

Owned 不是“全面降低所有内存指标”。部署评估必须区分：

1. **稳定态（Relation 构建完成后）**：Owned canonical buffers 长期占用 `ownedRawBytes`（external/arrayBuffers），JS heap 中不再保留 Utf8 String 数组；
2. **构建期峰值**：事务提交前必须保留 raw XRB1 inputs 以支持 fallback，同时已构建 Owned buffers，因此构建期 external 峰值可能接近 **2× `ownedRawBytes`**：
   - 1M×20 strings：ownedRawBytes 507.369 MiB，构建期 external/arrayBuffers 峰值约 **1021.02 MB / 1018.81 MB**；
   - 500K×20 strings：253.685 MiB，构建期 external/arrayBuffers 峰值约 **511.62 MB / 509.26 MB**；
3. **预算超限 fallback 的二次峰值**：先构建部分 Owned buffers，超预算后丢弃并重新物化 JS String；在 fallback 完成前 raw inputs 仍需保留，可能产生更高瞬时内存压力：
   - 1M×20 strings 默认 256MiB 预算实测：
     - 构建阶段 RSS 峰值约 **830 MB**（external 536.7 MB / arrayBuffers 523.6 MB）；
     - fallback 物化阶段 raw frames 仍存活，heap 升至 ~889 MB，整体峰值 RSS **1820.27 MB**、heap **902.52 MB**、external **536.66 MB**；
     - 相对构建阶段 RSS 峰值约 **+990 MB**（+119%），接近 baseline 峰值 RSS **1854.94 MB**；
     - fallback 完成后释放并 GC：稳定 external 回落至 4.62 MB，稳定 RSS 约 1127.70 MB；
     - fallback 的 E2E 为 **73.23s**，比 baseline **69.26s** 慢约 **+5.7%**，没有性能收益；
   - `peakPendingOwnedRawBytes` 可能因“整帧构建后检查预算”而短暂超过预算一帧范围（256MiB 预算下实测 256.656 MiB，约 +0.656 MiB）。

**运维结论**：

- 不要把 fallback 当作峰值内存保护机制；它只是保证正确性的退路，可能产生比一开始就走 materialized 更复杂的瞬时内存压力；
- 确认数据规模在预算内再启用 Owned；不确定规模时保持 `materialized`；
- 机器内存余量不足时，宁可保持 `materialized`，不要为了性能提高预算。

## 5. 配置示例

以下为 `xlsx.limits` 插件设置的**示例**；正式部署自行决定是否采用。

### 5.1 默认/关闭 Owned（推荐基线）

```json
{
  "analysisRelationStorageMode": "materialized",
  "analysisOwnedRawMaxBytesPerRelation": 268435456,
  "analysisOwnedRawCacheMaxBytes": 536870912
}
```

### 5.2 显式启用 Owned（默认预算；仅适合已确认 ownedRawBytes 在预算内且余量充足的数据）

```json
{
  "analysisRelationStorageMode": "owned-raw-utf8",
  "analysisOwnedRawMaxBytesPerRelation": 268435456,
  "analysisOwnedRawCacheMaxBytes": 536870912
}
```

注意：500K×20 strings 实测 253.685 MiB，距 256 MiB 仅剩 2.315 MiB；1M×20 strings 超限并 fallback。不要把此示例直接用于未知规模或 1M 数据。

### 5.3 按目标数据实测扩容（模板，非可直接照抄的推荐值）

```text
{
  "analysisRelationStorageMode": "owned-raw-utf8",
  "analysisOwnedRawMaxBytesPerRelation": <正整数：> 实测 ownedRawBytes 并留安全余量>,
  "analysisOwnedRawCacheMaxBytes": <正整数：>= perRelation，且按目标缓存数量 / 可用内存余量确定>
}
```

评估顺序建议：

1. 先用默认 `materialized` 或小范围确认目标数据的列类型与规模；
2. 在受控环境测量目标 Relation 的 `ownedRawBytes`（可与 benchmark/内部诊断/pending 峰值对齐）；
3. 按 `ownedRawBytes` 设定 per-Relation 预算，预留构建期 `~2× ownedRawBytes` external 峰值 + DuckDB/Arrow/Node 余量；
4. 设定 cache retention budget（>= per-Relation，按缓存命中需求与机器内存定）；
5. 观察实际结果 warning：出现 `relation.owned-raw-fallback:budget` 说明预算不足或数据超出预期，应回退默认或重新评估，不要忽略。

## 6. 配置生效、回滚与缓存行为

- **建议重启生效**：修改 `xlsx.limits` 后重启进程，确保所有新请求使用新模式；运维变更记录中明确“重启生效”；
- **不动态迁移缓存**：运行时动态修改配置只影响之后新建/未命中的 Relation；进程内已有 LRU 中的 Owned Relation 不会自动转成 materialized（owned/materialized 缓存 key 已区分），不影响正确性；
- **回滚**：将 `analysisRelationStorageMode` 改回 `'materialized'` 或删除配置即可；无需清理 L2/L3；不涉及协议/缓存格式/数据迁移；
- Owned 模式不创建 B3 Registration Payload；L2 命中保持 materialized fallback，不实现 L2 Owned reconstruction。

## 7. 诊断、warning 与故障排查

| 现象 | 含义 | 处理 |
|---|---|---|
| `relation.owned-raw-fallback:budget` | 单 Relation Owned bytes 超过 per-Relation 预算，整 Relation 回退 materialized | 保持默认或按实测扩大预算；注意 fallback 二次内存峰值与 E2E 可能劣于 baseline |
| `relation.owned-raw-fallback:l2-cache-hit` | L2 命中保持 materialized fallback（C2 第一阶段边界） | 正常行为；如 L2 命中频繁且 fallback 成瓶颈，再单独立项评估 L2 Owned reconstruction |
| `relation.owned-raw-unsupported` | `relationColumnValues` 等 JS 侧展开接口遇到 Owned 列（非生产 flat 路径） | 不要用 JS 展开 Owned Relation；通过 DuckDB/Query 处理 |
| `relation.owned-raw-payload-conflict` | 同时请求 owned 与 B3 rawRegistrationPayload | 内部非法组合；owned 模式不需要 B3 payload |
| `xrb1-arrow.owned-raw-invalid` / `xrb1.invalid-utf8` | Owned/UTF-8 数据完整性错误 | fail closed，不回退掩盖；排查导出/数据源，不要当作预算问题 |
| `relation.invalid-options` | 直接 `materializeRelation` 显式预算非法 | 使用正安全整数；配置入口非法值会自动回落默认 |

- `storageMode` / `ownedRawBytes` / `ownedRawFallbackReason` 仍为内部诊断字段，不进入统一结果协议；部署侧以 warning 与内部日志/观测为准；
- 精确 `liveOwnedRawBytes` / `peakOwnedRawBytes` 当前 unavailable（不伪造数值）；以 RSS/external/arrayBuffers 进程监控为准。

## 8. 部署检查清单

- [ ] 是否确认为 flat XLSX fresh 场景，且愿意接受外部内存/构建峰值增加？
- [ ] 目标数据实测 `ownedRawBytes` 是否在 per-Relation 预算内并留有安全余量？
- [ ] 机器内存余量是否能覆盖构建期约 `2× ownedRawBytes` external 峰值 + DuckDB/Arrow/Node？
- [ ] 若预算不足触发 fallback，是否接受 fallback 二次内存峰值（1M 示例约 +990 MB RSS）与无性能收益？
- [ ] cache retention budget 是否 >= per-Relation 预算，且符合目标缓存命中数量？
- [ ] 是否安排重启生效，并准备回滚到 `materialized`？
- [ ] 是否接受 L2 命中 materialized fallback、不实现 L2 Owned reconstruction？

## 9. 相关报告

- C3 生产接入决策：`docs/xlsx/xlsx-task-c3-owned-raw-utf8-production-decision.md`
- P1 1M×20 规模与真实内存校准：`docs/xlsx/xlsx-owned-raw-utf8-1m-scale-report.md`
- C2-B Relation 集成 PoC：`docs/xlsx/xlsx-task-c2b-owned-raw-utf8-relation-poc-report.md`
