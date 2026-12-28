# xlsx 文档索引

> 本目录集中存放 xlsx 插件的全部设计、方案、评估与验收文档。
> 插件代码见 [`packages/xlsx`](../../packages/xlsx/README.md)；跨插件总体架构见 [`../architecture.md`](../architecture.md)。

## 主线设计

| 文档 | 说明 |
| --- | --- |
| [`xlsx-design.md`](./xlsx-design.md) | xlsx 改造总方案（范围 / 契约映射 / fork 策略 / 通讯 / 引擎改造 / 验收） |
| [`xlsx-feature-status.md`](./xlsx-feature-status.md) | 功能面状态（由 `packages/xlsx/scripts/audit-features.mjs --write` 自动生成） |
| [`xlsx-large-file-plan.md`](./xlsx-large-file-plan.md) | 大工作簿方案设计（历史设计，已由 V2 WASM 主线取代 sidecar 部分） |
| [`xlsx-large-file-v2-plan.md`](./xlsx-large-file-v2-plan.md) | 大文件处理引擎 V2 实施方案（WASM 主线：xlsx-engine + DuckDB） |
| [`xlsx-large-table-ops-plan.md`](./xlsx-large-table-ops-plan.md) | 大表操作下推方案（排序 / 去重 / 保存归 xlsx-engine） |

## 分析链路与协议

| 文档 | 说明 |
| --- | --- |
| [`xlsx-analysis-architecture-contract.md`](./xlsx-analysis-architecture-contract.md) | 分析架构边界、接口契约、统一结果协议（冻结稿，冲突时以此为准） |
| [`xlsx-analysis-design.md`](./xlsx-analysis-design.md) | 大表格分析设计（结构 / 维度 / 画像 / 聚合下推） |
| [`xlsx-analysis-inspect-query-design.md`](./xlsx-analysis-inspect-query-design.md) | inspect → 只读 SQL query → 按需 diagnose 重构设计 |
| [`xlsx-export-relation-design.md`](./xlsx-export-relation-design.md) | `export_relation` / XRB1 v1 流式导出协议设计 |
| [`xlsx-downstream-performance-experiments.md`](./xlsx-downstream-performance-experiments.md) | Arrow / DuckDB 下游性能实验报告（T1 / T2 / T3） |

## 性能与物化专项

| 文档 | 说明 |
| --- | --- |
| [`xlsx-materialization-column-reader-poc.md`](./xlsx-materialization-column-reader-poc.md) | XCH2 Direct Column Reader PoC 评估报告 |
| [`xlsx-direct-column-reader-production-integration.md`](./xlsx-direct-column-reader-production-integration.md) | Direct Column Reader C2a 生产集成设计与风险评审 |
| [`xlsx-utf8-raw-buffer-design.md`](./xlsx-utf8-raw-buffer-design.md) | Utf8 Raw Buffer 生产接入设计（Task B） |
| [`xlsx-bool-raw-bitmap-assessment.md`](./xlsx-bool-raw-bitmap-assessment.md) | Bool 原始 Bitmap Arrow 直构路径评估（A3，不进入生产） |
| [`xlsx-task-c1-owned-raw-utf8-design.md`](./xlsx-task-c1-owned-raw-utf8-design.md) | Task C1：Owned Raw Utf8 Column 设计（C1.1 修订版） |
| [`xlsx-owned-raw-utf8-deployment-guide.md`](./xlsx-owned-raw-utf8-deployment-guide.md) | P2：Owned Raw Utf8 部署配置与内存风险说明（opt-in、预算、fallback、回滚） |
| [`xlsx-owned-raw-utf8-p3-reliability-report.md`](./xlsx-owned-raw-utf8-p3-reliability-report.md) | P3：Owned Raw Utf8 失败路径与在途查询/缓存淘汰可靠性测试报告 |

## 验收与审计报告

| 文档 | 说明 |
| --- | --- |
| [`xlsx-task-a-production-optimization-report.md`](./xlsx-task-a-production-optimization-report.md) | Task A 生产优化验收报告（A1 / A2 / A3 / A4） |
| [`xlsx-task-ab-final-acceptance-report.md`](./xlsx-task-ab-final-acceptance-report.md) | Task A + Task B 最终验收报告（P0 交付闭环） |
| [`xlsx-task-c0-relation-string-materialization-audit.md`](./xlsx-task-c0-relation-string-materialization-audit.md) | Task C0：Relation-backed 分析链路 JS String 物化路径审计 |
| [`xlsx-task-c2a-owned-raw-utf8-poc-report.md`](./xlsx-task-c2a-owned-raw-utf8-poc-report.md) | Task C2-A：Owned Raw Utf8 Column 独立 PoC 报告 |
| [`xlsx-task-c2b-owned-raw-utf8-relation-poc-report.md`](./xlsx-task-c2b-owned-raw-utf8-relation-poc-report.md) | Task C2-B：Owned Raw Utf8 Relation 集成 PoC 报告 |
| [`xlsx-task-c3-owned-raw-utf8-production-decision.md`](./xlsx-task-c3-owned-raw-utf8-production-decision.md) | Task C3：Owned Raw Utf8 生产接入决策（opt-in，默认 materialized） |
| [`xlsx-owned-raw-utf8-1m-scale-report.md`](./xlsx-owned-raw-utf8-1m-scale-report.md) | P1：Owned Raw Utf8 1M×20 规模与真实内存校准报告 |
