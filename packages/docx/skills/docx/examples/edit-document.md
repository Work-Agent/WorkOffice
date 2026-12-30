# 示例：读取并修改已打开的 Word 文档

用户请求：把报告第 3 段的标题改成「2026 年度计划」，并保留修订。

```bash
# 1. 先读页面当前状态，取 hash / docRev 与块索引
ws docx/docx read file:///w/报告.docx --what blocks

# 2. 确认要用的 op 与参数
ws docx/docx guide file:///w/报告.docx --op setText

# 3. 提交命令批（hash 与 docRev 来自上一步，示意值）
ws docx/docx apply file:///w/报告.docx \
  --commands '[{"op":"setText","index":3,"text":"2026 年度计划"}]' \
  --baseHash <hash> --docRev 12 --trackChanges true

# 4. 复核修订
ws docx/docx read file:///w/报告.docx --what revisions
```

说明：

- `baseHash` / `docRev` 必须来自最近一次读取，过期会返回 `command.stale` / `command.stale-index`。
- 若一批中某条被拒，整批回滚；按回执 `index` + `code` 只修那一条后整批重发。
