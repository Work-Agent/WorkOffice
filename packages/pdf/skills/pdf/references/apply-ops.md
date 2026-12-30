# pdf.apply 修改说明

`pdf.apply` 默认写回 `ref`；给 `target` 则另存。写前先 `pdf.read context` 拿 `hash`，再把它作为 `baseHash` 传入，文件被外部改过会回 `command.stale`。复杂参数是 **JSON 字符串**。

## 示例

```bash
# 旋转第 2 页 90°、删除第 5 页、把第 3 页移到第 1 位
ws pdf/pdf apply <ref> --ops '[{"op":"rotate","pages":[2],"degrees":90},{"op":"delete","pages":[5]},{"op":"move","from":3,"to":1}]' --baseHash <hash>

# 填表单（文本 / 复选 / 单选 / 下拉）
ws pdf/pdf apply <ref> --form '{"name":"示例","agree":true,"kind":{"type":"radio","value":"A"}}'

# 另存 + Bates 编号 + 属性；dryRun 只返回报告不写盘
ws pdf/pdf apply <ref> --target file:///w/out.pdf \
  --bates '{"prefix":"WS-","start":1,"digits":6,"position":"bottom-right"}' \
  --metadata '{"title":"归档副本"}' --dryRun true
```

## 页操作

- `rotate`：`degrees` 为 90 的倍数。
- `delete`：删除指定页。
- `move`：`from` / `to` 是当前顺序的 1-based 位置。
- `insertBlank`：`at`，可给 `width` / `height`。
- `extract`：保留哪些页，可重复。
- `append`：配合 `merge` 的 1-based 来源序号。
- `merge`：额外 PDF 的 `file://` ref 数组。

## 注意

- `flattenForms:true` 会把表单字段变成普通内容（之后不能填）。
- 标注 / 页面侧编辑只能通过查看器保存副本，`pdf.apply` 不接收标注 JSON。
- 写回后同一 ref 的查看器会收到 `changed`，提示用户重载。
- 页操作保留页对象与书签指向；合并 / 抽取不复制来源文档的书签树。

## 加密 PDF

查看器可输入密码打开；助手遇到 `pdf.encrypted` 时不要猜密码，也不要一次尝试多组密码；让用户先解锁或在明确授权后重试。证书签名 / 加密 / 权限保护 / 内容流真删不做。
