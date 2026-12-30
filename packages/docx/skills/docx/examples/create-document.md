# 示例：新建空白 Word 文档并写入正文

用户请求：新建一个空白 Word 文档并写入一段正文。

```text
1. ws docx/docx create file:///w/新文档.docx
   → 创建空白 .docx（目标必须不存在）

2. 用宿主 open 工具打开 file:///w/新文档.docx（或让用户打开）

3. ws docx/docx read file:///w/新文档.docx --what blocks
   → 取得 hash / docRev 与当前块索引

4. ws docx/docx apply file:///w/新文档.docx \
     --commands '[{"op":"insertParagraph","after":null,"text":"正文内容"}]' \
     --baseHash <hash> --docRev <n>

5. 页面 save（保存由页面完成，本插件不提供另存为）
```

注意：

- `docx.create` 只创建空白模板，不写正文；正文仍须页面打开后 `docx.apply`。
- 页面未打开时 `docx.apply` 返回 `command.page-unavailable`，应让用户先打开文档，不要改用 `write`/`edit`。
