# 示例：预演写批、排序并新建报告工作簿

用户请求：把 B2 改成 9，按金额降序排序，并把汇总写入新的报告工作簿。

```bash
# 1. 写前查 op schema
ws xlsx/xlsx guide file:///w/明细.xlsx --group cells --op set_cell

# 2. 读最近一次基线令牌（首行 hash/size；有页面时取 docRev/structureEpoch）
ws xlsx/xlsx read file:///w/明细.xlsx --what context

# 3. 预演写批
ws xlsx/xlsx apply file:///w/明细.xlsx \
  --commands '[{"op":"set_cell","sheet":"数据","address":"B2","value":9}]' \
  --baseHash <hash> --dryRun true

# 4. 正式执行（排序按整行搬家，表头不参与）
ws xlsx/xlsx apply file:///w/明细.xlsx \
  --commands '[{"op":"set_cell","sheet":"数据","address":"B2","value":9},{"op":"sort_range","sheet":"数据","range":"A1:C200","hasHeader":true}]' \
  --baseHash <hash>

# 5. 新建报告工作簿（不改源文件）并复读校验
ws xlsx/xlsx create file:///w/分析报告.xlsx \
  --sheets '[{"name":"汇总","rows":[["区域","金额"]]},{"name":"说明","rows":[["来源 hash","<hash>"]]}]'
ws xlsx/xlsx read file:///w/分析报告.xlsx --what range --sheet 汇总 --range A1:B10
```

注意：一批 ≤200 条；一条被拒整批回滚，按回执 `index` + `code` 修该条后重发。相关参考：`references/read-write.md`。
