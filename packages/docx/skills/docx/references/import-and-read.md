# docx 导入、读取与定位规则

## 旧格式导入

- 用户打开 `.doc/.dot` 时，引擎用 `doc2docx` 转成旁边的 `.docx` 副本（已存在则直接用；被占用时叫 `名称.imported.docx`）。
- `.odt/.ott`、`.hwp/.hwpx` 同样导入为同目录 `.docx` 副本；之后的 `read` / `apply` / 保存都落在副本上。
- 原文件只读，不会被覆盖；也没有 `.docx → 旧格式` 导出。
- `docx.create` 只接受 `.docx/.docm/.dotx`，不要试图新建 `.doc`。
- `docx.read` / `docx.load` 返回的 `hash` 是副本的 hash，直接把它传给 `apply`。

## 读取与写前基线

- 写入前提：**对应文档页面必须已经打开**。页面没打开时 `apply` 会失败；不要尝试后台改文件，也不要用 `write` / `edit`。
- 每次写前先 `docx.read` 取 `hash` / `docRev` 和块索引；`apply` 带上它们。
- 修改合同条款等需要留痕时，先读取当前版本，再调 `docx.apply` 并传 `trackChanges: true` 和 `docRev`；保存后用 `what: "revisions"` 核对。
- 读取结果带 `source: "disk"` 与 `warning`（文本输出为 `source=disk warning=...`）时，明确告知用户结果来自最近保存的文件，可能没包含未保存的修改。需要查看当前编辑或修改文档时，先打开文档并重新读取，取得当前页面的 `docRev`。

## 定位

- 用 `docx.read --what find --query <文本>` 获取段落命中与 `locator`。
- 打开中的文档用 `docx.locate`，传 `locator` 和该次查找的 `docRev`，不重载页面。
- 新建流程：`docx.create` 创建空白 `.docx` → 打开该 ref（或让用户打开）→ `docx.apply` 写入正文 → 页面 save。
