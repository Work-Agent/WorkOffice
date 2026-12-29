# P3：Owned Raw UTF-8 可观测性与失败路径测试报告

生成日期：2026-12-28  
范围：P3-A（`tableToIPC` 自身失败注入）、P3-B（Service 级缓存淘汰 + 在途查询）、P3-C（macOS Node 22 W7 补跑）。  
约束：不修改统一结果协议、不引入新的内存管理抽象、不改默认 `materialized`/Owned 核心行为；仅增加测试与最小 test-only 注入钩子。

## 1. P3-A：`tableToIPC` 自身失败注入

测试文件：`packages/xlsx/tests/owned-raw-utf8-p3-failures.test.mjs`  
注入方式：测试构建时用 esbuild shim 包装 `apache-arrow.tableToIPC`（不修改生产代码），可在指定调用次数主动抛 `test.table-to-ipc-failed`，同时记录已成功构建并进入 IPC 的 Arrow Table 行列数。

### 场景 1：B3 payload + 第二个 chunk 失败

- 配置 `registrationChunkRows=1`，先创建旧表 `IPCChunkFail`；
- 第 1 次 `tableToIPC` 成功并插入第一个 chunk，第 2 次主动抛出异常；
- 验证：
  - Arrow Table 构建已成功（2 次 tableToIPC 调用均收到有行/2 列的 Table）；
  - 异常原样透传，无吞噬：`test.table-to-ipc-failed` / `injected tableToIPC failure #2`；
  - `registerRelations` 的 finally 释放 task lease：`payload.released=true`、payload owners `activeLeaseCount===0`、内部 maps/leases 清空；重复 `release()` 幂等且 lease 保持释放；
  - Relation 未失效：行数/值保持正确、批次无 raw/owner/lease 字段；
  - A4 回滚/恢复：旧表 `IPCChunkFail` 内容保留、`p3_stable` 未受影响、`engine.alive=true`、自动带 `engine.duckdb-connection-recovered`；
  - 后续无 payload 重新注册同一 Relation 成功，查询结果正确。

### 场景 2：Owned Relation 直接注册失败

- Owned Relation（`storageMode='owned-raw-utf8'`）首次 `tableToIPC` 主动失败；
- 验证：
  - 不自动回退 materialized、不 mutate Relation/Owned buffers：`storageMode`/`ownedRawBytes`/列 `memoryBytes`/`storage`/`values===null`/无 raw 字段全部保持；
  - 旧表回滚保留、engine 恢复；
  - 后续直接注册同一 Owned Relation 成功，查询 `COUNT/SUM/ORDER BY c0` 与 expected 一致；
  - `tableToIPC` 失败不使 Owned buffers/Relation 失效。

## 2. P3-B：Service 级缓存淘汰 + 在途查询

测试文件：`packages/xlsx/tests/owned-raw-utf8-p3-cache-inflight.test.mjs`  
注入方式：service 增加仅测试用 no-op hooks（通过 `__xlsxTest.setAnalysisTestHooks` 暴露；默认 null，不改变生产路径）；不引入 Owner/Lease 管理抽象。

时序与验证：

- T1：Owned 预热查询 S1 → Relation A 进入内存 LRU（entries=1，`cachedOwnedRawBytes>0`）；
- T2：开始 S1 查询，在 `executeReadOnlyQueries` 注册完成后、SQL 执行前暂停（占住 withDuckDb 队列；捕获 A 的 `WeakRef`）；
- T3：创建/缓存 S2 Relation B（entries=2，未淘汰 A；B 的 DuckDB 执行排在 A 后）；
- T4：创建/缓存 S3 Relation C，条目数上限 2 触发 LRU 淘汰最旧 A（`onRelationEvicted=['S1']`；entries=2；`cachedOwnedRawBytes = bytes(B)+bytes(C)`）；
- T5/T6：LRU 淘汰后、查询结束前，A 仍被在途查询强引用；释放 gate 后 A 查询恢复执行；
- T7：A/B/C 三个查询全部成功、结果正确（A: count=3,sum=6；B: count=4,sum=100；C: count=3,sum=18），均 `complete=true` 且无 fallback warning；
- T8：撤掉测试 hook 后，事件循环 settle + GC 验证 A 的 `WeakRef` 可回收（无长期资源持有）；缓存仍保持 entries=2 且字节为 B+C；后续 S1 查询可重新构建并返回正确结果。

结论：**LRU 淘汰只移除缓存 map 持有，不影响已经开始执行的查询持有的 Relation 强引用；查询结束后 Relation/Owned buffers 可回收。**

## 3. P3-C：macOS Node 22 W7

- 现有 W7 矩阵未修改；当前环境无 GitHub API 凭证（无 `gh`/`GITHUB_TOKEN`），无法对 `feat/file-analysis` 触发 `workflow_dispatch`，也未创建 PR；
- 历史证据：核心门禁（Ubuntu Node 22/24、Windows Node 22、`XLSX_REQUIRE_WASM=1`）已通过；更早 run 中 macOS job 因无可用 Runner 被 cancelled；
- **2026-12-28 补充观察（只读 GitHub API）**：main run `52243481545`（head `c99fe6d`，C/P1/P2/P3 之前的主线代码）的 5 个 job 均成功，其中 `xlsx wasm runtime (macos-latest, Node 22)` 于 07:01:06Z–07:07:48Z **success**；说明 macOS Runner 基础设施当时可用；
- 但该 run 不包含本分支 C0–C3/P1–P3 代码（`67cfe6f` 未被任何 workflow 覆盖：workflow 仅在 push main / tag / PR / 手动触发时运行）；因此 P3-C 仍需在合并后 main push 或 Runner 可用时补跑；
- **2026-12-28 合入主线后实跑（run `52267547455`，head `2162ee2`，包含 C0–C3/P1–P3 全部代码）**：
  - `Gates, then publish plugin zips on tags`：**success**（09:36:22–09:42:55 UTC）
  - `xlsx wasm runtime (ubuntu-latest, Node 22)`：**success**（09:39:02 UTC）
  - `xlsx wasm runtime (ubuntu-latest, Node 24)`：**success**（09:39:33 UTC）
  - `xlsx wasm runtime (windows-latest, Node 22)`：**success**（09:42:55 UTC）
  - `xlsx wasm runtime (macos-latest, Node 22)`：**cancelled**（09:36:17–09:51:17 UTC；约 15 分钟一直 `queued`，无 Runner 分配、无 steps 执行，随后 cancelled；run 因此整体标记 failure，但唯一失败原因是 macOS 基础设施未分配 Runner，非真实执行失败）
- 按既定 W7 两层规则：核心门禁（Ubuntu Node 22/24 + Windows Node 22 + `XLSX_REQUIRE_WASM=1` + 三组测试）已通过；macOS Node 22 记录为**基础设施阻塞豁免/待补跑**，不修改 workflow 矩阵或触发条件；后续 Runner 可用时可直接重跑现有矩阵。

## 4. 验收结果

- P3-A 2 项通过；P3-B 1 项通过；
- 全量测试：**303 tests / 302 pass / 1 skipped / 0 fail**；TypeScript 检查通过；
- 默认 materialized 路径无回归；Owned 路径默认行为不变；统一结果协议未改；未引入新的内存管理抽象；未单独升版本/发版。
