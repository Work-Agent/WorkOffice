# 示例：inspect → query → 按需 diagnose

用户请求：按区域汇总已完成订单金额，并确认异常数据是否影响结果。

```bash
# 1. 轻量结构发现：确认 relation、列 id、表头与确认项
ws xlsx/xlsx inspect file:///w/销售.xlsx --sheet 销售明细

# 2. 生成只读 SQL 汇总（表名与列 id 来自 inspect）
ws xlsx/xlsx query file:///w/销售.xlsx \
  --sql 'SELECT "c0" AS region, SUM("c1") AS total FROM "销售明细" WHERE "c10" = '\''已完成'\'' GROUP BY "c0" ORDER BY total DESC' \
  --limit 1000

# 3. 仅在 needsDiagnose=true 或用户要求定位时诊断相关列一次
ws xlsx/xlsx diagnose file:///w/销售.xlsx --sheet 销售明细 --cols c1
```

报告模板：

```text
工作表/区域：销售明细!A1:F200；关系：销售明细；视图：flat
覆盖：exact，扫描 199 / 总计 199 行，truncated=false
口径：已排除表头与汇总行；未使用 overrides
警告：无 / 列出 affectedWarnings 与公式缓存提示
```

相关参考：`references/analysis.md`；复杂 JOIN/pivot 见 `references/analysis-advanced.md`。
