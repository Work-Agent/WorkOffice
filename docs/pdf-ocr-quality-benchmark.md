# PDF OCR 质量基准报告（FU-08）

> 分支：`feat/pdf-ocr-performance`
> 脚本：`packages/pdf/scripts/qa/ocr-quality-bench.mjs`
> 原始数据：`packages/pdf/.cache/fu01/quality-result.json`（本地产物，不提交）
> 引擎：真实离线 `tesseract-wasm`，语言 `chi_sim + eng`，经 `pdf.read { ocr:true, forceOcr:true }` 全链路结果评估

---

## 1. 基准集

| 样本 | 类型 | 覆盖点 |
| --- | --- | --- |
| `tests/fixtures/ocr-acceptance.pdf` | CJK 验收表单 | 中文标题/字段/编号/值：`设备验收单`、`设备编号: TL-410`、`验收结果: 合格` |
| `tests/fixtures/ocr-blurred-acceptance.pdf` | 模糊低清晰度 3 页表单 | `field` 模式：第 2 页应识别 `BK-716`，第 3 页应标记 `unrecognized` 供人工核对 |
| 运行时合成 `table.pdf`（pdf-lib） | 拉丁表格 4 行 3 列 | 表头与数值 token：`Model / Qty / Price`、`TL-410 / BK-716 / MX-220`、`680.00 / 120.50 / 49.90` |

比较三种渲染设置（其余默认）：

- `default`：`ocr.adaptiveDpi=false`、`ocr.preprocess=none`
- `binarize`：`ocr.preprocess=binarize`
- `adaptive`：`ocr.adaptiveDpi=true`

---

## 2. 实测结果

| 设置 | CJK 表单精确命中 | CJK 表单置信度 | CJK 字段 `设备编号` | 模糊样本字段 | 表格 token 命中 | 表格置信度 |
| --- | --- | --- | --- | --- | --- | --- |
| `default` | **3/3** | 0.90 | recognized `TL-410` | 第 2 页 recognized `BK-716`；第 3 页 unrecognized | **9/9** | 0.90 |
| `binarize` | 3/3 | 0.90 | recognized `TL-410` | **0 recognized / 1 unrecognized**（第 2 页字段缺失） | 9/9 | 0.91 |
| `adaptive` | 3/3 | 0.91 | recognized `TL-410` | **0 recognized / 1 unrecognized**（第 2 页字段缺失） | 9/9 | 0.91 |

表格 OCR 文本在三种设置下均完整：

```text
Model Qty Price
TL-410 12 680.00
BK-716 3 120.50
MX-220 8 49.90
```

---

## 3. 结论与配置建议

1. **默认设置（灰度、非自适应）是当前推荐默认值**：清晰 CJK 表单 3/3、拉丁表格 9/9，模糊样本保持「可识别字段 + 不可识别字段明确标记」的预期行为。
2. **`binarize` 与 `adaptiveDpi` 保留为可选设置**：在清晰样本上与默认一致，但在模糊低清样本上第 2 页 `BK-716` 字段未被识别（仅剩第 3 页 unrecognized），存在质量回退风险；不应作为默认开启项。
3. **设置页提示已同步该结论**：`ocr.preprocess` / `ocr.adaptiveDpi` 的提示说明按文档试验后启用。
4. **缓存 variant 正确性**：不同设置写入不同 `render.preprocess` / `scale`，会形成独立缓存 variant；切换设置不会误用旧结果。

复现：

```bash
pnpm --filter @workstudio/plugin-pdf build
pnpm --filter @workstudio/plugin-pdf qa:quality -- --out packages/pdf/.cache/fu01/quality-result.json
```
