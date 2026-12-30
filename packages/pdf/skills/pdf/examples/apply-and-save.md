# 示例：修改 PDF 并另存

用户请求：旋转第 2 页、删除第 5 页，给副本加 Bates 编号后另存。

```bash
# 1. 读取 hash 作为写前基线
ws pdf/pdf read file:///w/档案.pdf --what context

# 2. 先用 dryRun 检查报告
ws pdf/pdf apply file:///w/档案.pdf \
  --ops '[{"op":"rotate","pages":[2],"degrees":90},{"op":"delete","pages":[5]}]' \
  --target file:///w/档案-整理.pdf \
  --bates '{"prefix":"WS-","start":1,"digits":6,"position":"bottom-right"}' \
  --baseHash <hash> --dryRun true

# 3. 确认后去掉 dryRun 执行写回/另存
ws pdf/pdf apply file:///w/档案.pdf \
  --ops '[{"op":"rotate","pages":[2],"degrees":90},{"op":"delete","pages":[5]}]' \
  --target file:///w/档案-整理.pdf \
  --bates '{"prefix":"WS-","start":1,"digits":6,"position":"bottom-right"}' \
  --baseHash <hash>
```

注意：

- 复杂参数（`ops` / `merge` / `form` / `metadata` / `bates`）都是 JSON 字符串。
- 写回同一 ref 后查看器会收到 `changed`，提示用户重载。
