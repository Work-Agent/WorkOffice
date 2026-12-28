# XLSX Materialization Benchmark — XCH2 Direct Column Reader PoC

独立性能实验项目，**不修改生产实现、不改 XRB1 协议、不改 TS Decoder、不改 DuckDB**。

当前 PoC 只验证一个问题：

> 能不能不构造 `CellRecord` / `SourceCell`，直接从 XCH2 列式 chunk 生成与现有 `ColumnBuilder` 等价的 Column Buffers？

## 背景

当前生产热路径不是 JSON，而是：

```text
XCH2 列式 chunk
  → read_chunk → Vec<CellRecord>（AoS）
  → load_window_cells → Vec<SourceCell>（AoS）
  → build_relation_input → ColumnBuilder（SoA）
  → XRB1 encode
  → TS Decode → Arrow → DuckDB
```

PoC 对照三套实现：

| 实现 | 路径 | 目的 |
| --- | --- | --- |
| C0 | 生产完整路径（`chunks.rs` + `xrb1::build_relation_input`） | 当前基线 |
| C1 | 跳过 `Vec<SourceCell>`，`CellRecord` 直接构建 `FrameInput`（并移动字符串） | 判断 AoS 中间对象转换收益 |
| C2 | XCH2 直接扫描为 Direct Column Buffers（无 CellRecord/SourceCell/全局 sort，UTF-8 byte pool，跳过未请求元数据） | Direct Buffers 构建阶段（不含转换/编码） |
| C2a | XCH2 → Direct Column Buffers → 现有 `FrameInput` 转换 → 现有 XRB1 Encoder | 完整导出（转换成本计入） |

## 数据集

运行时确定性生成 XCH2 chunk 文件，不提交二进制夹具：

- `numeric`：500K×20 全数值，对齐 Route B 数值基准形态；
- `mixed`：500K×20 混合类型（数值、字符串、日期+style、布尔、Mixed、错误值、公式缓存/无缓存、array_ref、rich text、空串/空值/稀疏缺失）。

## 运行

在仓库根目录：

```bash
# Dataset B mixed，10 次正式测试
node packages/xlsx/benchmarks/xlsx-materialization/scripts/run-column-reader-poc.mjs \
  --rows 500000 --cols 20 --dataset mixed --warmup 3 --runs 10 --validate-all \
  --out packages/xlsx/benchmarks/xlsx-materialization/results/poc-500k-mixed.json

# Dataset A numeric
node packages/xlsx/benchmarks/xlsx-materialization/scripts/run-column-reader-poc.mjs \
  --rows 500000 --cols 20 --dataset numeric --warmup 3 --runs 10 --validate-all \
  --out packages/xlsx/benchmarks/xlsx-materialization/results/poc-500k-numeric.json

# 独立分配统计构建（计时会受统计器影响，只用于 allocation 指标）
node packages/xlsx/benchmarks/xlsx-materialization/scripts/run-column-reader-poc.mjs \
  --alloc-profile --rows 500000 --cols 20 --dataset mixed --warmup 0 --runs 1 \
  --skip-validation --out packages/xlsx/benchmarks/xlsx-materialization/results/poc-500k-mixed-alloc.json
```

WASM benchmark-only overlay（真实 XLSX Engine chunk cache，不修改生产构建/分发包）：

```bash
# 构建 benchmark-only wasm（输出到 .build/，不进入 dist/）
node packages/xlsx/scripts/build-wasm.mjs --bench-overlay \
  --out packages/xlsx/benchmarks/xlsx-materialization/.build/xlsx-engine-bench.wasm

# 真实 XLSX 数值 500K×20（生成 XLSX、open/index、warmup 3 + 10 次）
node packages/xlsx/benchmarks/xlsx-materialization/scripts/run-wasm-column-reader-poc.mjs \
  --rows 500000 --cols 20 --dataset numeric --warmup 3 --runs 10 \
  --out packages/xlsx/benchmarks/xlsx-materialization/results/wasm-500k-numeric.json

# 真实 XLSX mixed / strings 100K×20
node packages/xlsx/benchmarks/xlsx-materialization/scripts/run-wasm-column-reader-poc.mjs \
  --rows 100000 --cols 20 --dataset mixed --warmup 2 --runs 5 \
  --out packages/xlsx/benchmarks/xlsx-materialization/results/wasm-100k-mixed.json
```

WASM 注意：
- harness 与生产一致在 `worker_threads` 中运行 WASI；生产 `wasm.ts` 已对主线程 worker 缺失/初始化失败 fail closed（`worker-unavailable` / `worker-init-failed`），不再回退主线程进程内 WASI。直接 Node 主线程 WASI 在大型 mixed 导出下会触发 signal 11（详见 docs §5.1/§5.7）。
- 计时统一输出 `wasmTotalMs`（WASM 内逐帧累计，不是端到端墙钟）/ `wasmPhaseSumMs` / `jsCallWallMs`；benchmark-only `xrb1HashMs` 单列且不计入 `wasmTotalMs`；`wasmLinearMemory*` 是 `memory.buffer.byteLength` 观测高水位，不是 allocator live bytes。
- 正式 20 次门禁使用 `--variants c0,c2a --warmup 3 --runs 20 --seed 20261225`；严格字节 parity 使用 `--parity-only`（逐帧 Vec 比较，独立于性能运行）。

或直接：

Production Direct Reader 验收（Commit C）：

```bash
# 严格逐帧 C0 legacy vs Direct 字节 parity
node packages/xlsx/benchmarks/xlsx-materialization/scripts/run-production-reader-acceptance.mjs \
  --mode parity --dataset numeric --rows 500000 --cols 20 \
  --file .tmp/fixtures/prod-500k-numeric.xlsx --out .tmp/prod-parity-500k-numeric.json

# 生产路径 20 次性能基准（warmup 3 + formal 20，逐帧 worker IPC）
node packages/xlsx/benchmarks/xlsx-materialization/scripts/run-production-reader-acceptance.mjs \
  --mode bench --dataset mixed --rows 500000 --cols 20 --warmup 3 --runs 20 --seed 20261225 \
  --file .tmp/fixtures/prod-500k-mixed.xlsx --out .tmp/prod-bench-500k-mixed-20runs.json

# 三口径内存验收（需 --alloc-profile 构建；结果不进入生产 dist）
node packages/xlsx/scripts/build-wasm.mjs --alloc-profile --out .tmp/xlsx-engine-direct-alloc.wasm
node packages/xlsx/benchmarks/xlsx-materialization/scripts/run-production-reader-acceptance.mjs \
  --mode memory --dataset mixed --rows 500000 --cols 20 --warmup 3 --runs 20 \
  --wasm-b .tmp/xlsx-engine-direct-alloc.wasm --file .tmp/fixtures/prod-500k-mixed.xlsx \
  --out .tmp/prod-memory-500k-mixed-20runs.json
```

```bash
cd packages/xlsx/benchmarks/xlsx-materialization/rust
cargo run --release --offline -- --rows 500000 --cols 20 --dataset mixed --warmup 3 --runs 10 --validate-all
```

## 目录

```text
packages/xlsx/benchmarks/xlsx-materialization/
├── rust/
│   ├── Cargo.toml
│   └── src/
│       ├── lib.rs          # benchmark 类型 + 以 #[path] 纳入生产 chunks.rs（只读）
│       ├── fixture.rs      # 确定性 XCH2 数据集生成
│       ├── frame_builder.rs# C1: CellRecord -> FrameInput，跳过 SourceCell
│       ├── direct.rs       # C2: XCH2 Direct Column Scanner + StringBuffer
│       ├── pipeline.rs     # C0/C1/C2/C2a 计时、P50/P90、字节级 parity
│       └── main.rs         # CLI + JSON 报告 + 可选 alloc-count
├── wasm-engine/            # benchmark-only wasm overlay 模板（仅 --bench-overlay 注入）
├── scripts/
│   ├── run-column-reader-poc.mjs
│   ├── run-wasm-column-reader-poc.mjs
│   └── generate-materialization-xlsx.mjs
├── results/
│   ├── poc-500k-mixed.json
│   ├── poc-500k-numeric.json
│   ├── poc-500k-mixed-alloc.json
│   ├── wasm-500k-numeric.json
│   ├── wasm-500k-mixed.json
│   ├── wasm-500k-strings.json
│   ├── wasm-500k-numeric-20runs.json
│   ├── wasm-500k-mixed-20runs.json
│   ├── wasm-500k-strings-20runs.json
│   ├── wasm-parity-500k-numeric.json
│   ├── wasm-parity-500k-mixed.json
│   ├── wasm-parity-500k-strings.json
│   ├── wasm-100k-mixed.json
│   └── wasm-100k-strings.json
└── README.md
```

## 语义一致性门禁

- Edge fixture：6 种列类型（Float64 / Utf8 / Mixed / Bool / Int64 / Null），4 组 `RelationOptions`（含公式、缓存值、错误值、styleIndex 开关），`batchRows=3` 非对齐窗口，跨 chunk 窗口，全 348 帧逐字节比较 `C0 == C1 == C2` 的 XRB1 帧。
- Main fixture：500K×20 全部 245 帧逐字节比较。
- 任何不一致直接失败退出。

## 限制

- 本 PoC 为 **Native Rust** 结构性能验证，绝对耗时不能替代 WASM 验收；WASM 阶段需要在真实 wasm-engine benchmark overlay 中复测。
- C2 未实现新的 XRB1 Encoder，因此计时只覆盖 `XCH2 → Direct Column Buffers`；完整导出由 **C2a** 测量（包含 `FrameInput` 转换 + 现有 XRB1 Encoder）。C2/C2a 均通过逐字节 parity 验证。
- 未测试 TS Decoder / Arrow / DuckDB 阶段（保持不动）。
- 当前 500K mixed 真实 XLSX 的 C0/生产导出在 Node WASI 下触发 SIGSEGV，待定位；详见 docs 报告。

详细报告见 `docs/xlsx/xlsx-materialization-column-reader-poc.md`。
