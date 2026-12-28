# A3 评估：Bool 原始 Bitmap 的 Arrow 直构路径

状态：**评估完成，不进入本轮生产实现**。结论：当前不满足独立、安全实施准入条件，需等待 Task B 的 raw view 所有权/生命周期契约评审通过后再评估接入。

## 1. 当前事实

- XRB1 协议中 Bool 列以 packed bitmap（`ceil(rowCount / 8)` 字节，LSB-first）存储。
- 生产 Decoder（`src/engine/analysis/xrb1.ts`）当前把 packed bitmap 展开为 `Uint8Array(rowCount)`，每行 1 字节 0/1，作为 `Xrb1TypedColumn<Uint8Array>['values']` 输出。
- `Xrb1ColumnarBatch` 不保留 XRB1 frame 引用，也不包含 bool raw bitmap 的 offset/buffer 字段；`columnarBatchToArrowTable` 的输入只有 `ColumnarBatch`。
- 因此，从 decoded 路径构造 Arrow Bool Vector 时必须重新把 0/1 字节 pack 为 Arrow bitmap（`xrb1-arrow.ts` 当前 Bool 仍走既有 `vectorFromArray(values, Bool)` 数组构建路径；A1/A2 均未把 Bool 标为零拷贝）。

## 2. 获取 raw bitmap 的可行路径与准入检查

| 方案 | 是否改动协议 | 是否改动 Decoder 公共契约 | 是否引入 raw frame 所有权 | 结论 |
| --- | --- | --- | --- | --- |
| 从 decoded `Uint8Array(0/1)` 重新 pack | 否 | 否 | 否 | 不是零拷贝；与现有 Bool builder 同属复制路径；收益有限，不属于 A3 目标 |
| Decoder 额外返回 raw bitmap 只读视图（view 引用原 frame） | 否 | 是（新增 raw view 字段/接口） | **是**（必须决定 frame 强引用/lease/存活期） | 与 Task B Utf8 raw view 的通用所有权问题耦合；违反 A3 准入约束 |
| Decoder 在解码时复制 packed bitmap 到独立 buffer | 否 | 是（新增字段） | 否（脱离 frame） | 仍需新增 Decoder 输出契约；复制 n/8 字节 + 维护双表示，复杂度高于收益；不是零拷贝 |
| 把 `values` 改为 packed bitmap（替换 0/1 展开） | 否 | **是，破坏性** | 否 | 所有消费者（Relation/anomaly index/analyzer/测试）都依赖逐行 0/1；禁止 |

A3 任务书准入规则明确：若需要引入新的 raw frame 所有权机制，或与 Task B 的 Utf8 raw view 生命周期设计产生耦合，本阶段只提交技术评估，不得擅自扩大修改范围，也不得提前引入通用 RawFrame 所有权框架。当前唯一能共享原始 bitmap 的路径属于后一种情况，因此本轮不实现生产代码。

## 3. 收益量级评估

- Bool 列在典型 Relation 中占比很低（实验 `mixed` / `types` fixture 中仅 2 列，其余为 Float64/Int64/Utf8/Mixed）。
- 既有多批性能数据中，主要收益来自 Float64/Int64/Null（A1）与 Utf8 raw buffer（Task B 设计）；Bool 重新 pack 是 O(rowCount) 位操作，远小于 Utf8 的逐 cell 编解码成本，也不是 T1/T2 的主导瓶颈。
- 在 Task B 的 raw view 机制落地前，为 Bool 单独建立 frame 所有权框架会造成重复抽象和生命周期风险，收益/风险比不足。

## 4. 后续建议

1. 将 Bool 原始 bitmap 直构纳入 Task B 的 raw view 设计评审：若 raw view 能统一提供只读 `uint8` bitmap 视图与 frame lease/owner，可在后续单独提交中复用同一生命周期模型。
2. 在 Task B 评审通过前，保持当前生产 Bool 行为不变（解码 0/1 数组 → 现有 Arrow 构建方式），不声称 Bool 为零拷贝。
3. 后续若实现 raw bool，需单独验证：跨字节边界位图、null validity、rowFilter 重新 pack/复制回退、多 Vector 共享同一 frame、IPC 前后 frame 存活、Relation/LRU 释放后无残留引用。
4. 任何实现不得改变 XRB1 协议、Decoder 既有输出契约或 `wasm.lock.json`。
