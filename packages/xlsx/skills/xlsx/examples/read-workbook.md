# 示例：读取工作簿、查看版式并定位单元格

用户请求：查看订单工作簿的隐藏列和合并单元格，并定位「已完成」所在单元格。

```bash
# 1. 先看工作表概览、隐藏行列与 hash/size 令牌
ws xlsx/xlsx read file:///w/订单.xlsx --what context

# 2. 看合并区、行高、列宽、隐藏行列
ws xlsx/xlsx read file:///w/订单.xlsx --what layout --sheet 销售

# 3. 分页读取指定列与范围
ws xlsx/xlsx read file:///w/订单.xlsx \
  --what range --sheet 销售 --range A1:F500 --cols A,C:E --maxRows 200

# 4. 查找并核对覆盖范围
ws xlsx/xlsx read file:///w/订单.xlsx \
  --what find --sheet 销售 --query '已完成' --limit 100

# 5. 用命中结果的 locator 在已打开页面定位
ws xlsx/xlsx locate file:///w/订单.xlsx --locator <locator>
```

报告要点：

- `context` 没有 `hiddenCols=` 才是真的没有隐藏列；隐藏的空白列也要报告。
- `find` 返回 `truncated=true` / `complete=false` 时说明覆盖范围。
- 相关参考：`references/read-write.md`。
