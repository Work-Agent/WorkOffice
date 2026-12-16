# docx（Word · `.docx` / `.docm` / `.dotx` / `.doc` / `.dot` / `.odt` / `.ott` / `.hwp` / `.hwpx`）

`docx` 只做一件事：**给定一个已存在的 `.docx` ref，打开文档页并读写这个文档**。

- **不做**宿主的活：标签页、文件列表、dirty 标记、新建流程、另存为对话框。
- **不做**后台写：页面打开才允许写；没有页面时 `docx.apply` 直接拒绝。
- **不做**跨文件：一次只认一个 ref，不批量、不跨目录。

| 项 | 值 |
| --- | --- |
| 包 | `@workstudio/plugin-docx` `0.3.15` |
| 宿主契约 | `@work-studio/sdk` `^0.2.0`（`definePlugin` + `exports['./workstudio']`） |
| 实现方案 | [`docs/docx-runtime.md`](../../docs/docx-runtime.md)（运行时 / 租约）· [`docs/docx-comm-protocol.md`](../../docs/docx-comm-protocol.md)（通讯与编辑时序）· [`docs/architecture.md`](../../docs/architecture.md)（GenOffice 分层与 fork 策略） |
| 未迁完的上游功能 | [`docs/genoffice-feature-gap.md`](../../docs/genoffice-feature-gap.md) §3 |

## 安装与启用

```jsonc
{
  "exports": { "./workstudio": "./dist/engine.js" },
  "workstudio": {
    "id": "docx",
    "label": "Word 文档",
    "icon": "icon.svg",
    "pages": {
      "content": "dist/page/index.html",
      "settings": "dist/page/settings/index.html"
    },
    "claims": [{ "extensions": ["docx", "docm", "dotx", "doc", "dot", "odt", "ott", "hwp", "hwpx"], "priority": 100 }],
    "skills": ["skills/docx"]
  }
}
```

- 认领 `docx docm dotx doc dot odt ott hwp hwpx`，priority 100；**同一扩展名只能有一个插件生效**。
- zip 安装 / 本地目录原地加载 / `pnpm install:plugins` 三条路见主 [`README.md`](../../README.md#开发)；
  zip 自包含（只有 `package.json` + `dist/`），不跑 `npm install`。
- 装完**必须重启 WorkStudio** 才会装载。
- `.doc/.dot`（doc2docx）、`.odt/.ott`（odf2ooxml）、`.hwp/.hwpx`（hwp2docx，二进制 `.hwp` 经 rhwp）是导入不是编辑：
  打开时转换到源文件旁的 `.docx` 副本（同名副本已存在则复用，被占用则改名 `名称.imported.docx`），
  之后只写副本，原文件永不被覆盖；`docx.load` 的 `format` 分别为 `legacy-doc` / `odt` / `hwp`。

## 命令（12 条）

| 命令 | 通道 | 用途 |
| --- | --- | --- |
| `docx.guide` | 助手 | 54 条 op 的三级目录（无参分组 / `group` 取 schema / `op` 取单条） |
| `docx.read` | 助手 | `context/blocks/find/comments/notes/revisions/styles/audit` |
| `docx.locate` | 助手 | 在已打开文档中定位段落 / 表格，不重载页面 |
| `docx.create` | 助手 | 创建空白 seed 文件；不写正文；目标必须不存在 |
| `docx.apply` | 助手 | 命令批（≤200 条）；`commands` 是 JSON 字符串；**无页面即拒** |
| `docx.load` | 页面 | 加载当前 ref 字节（≤16 MB） |
| `docx.save` | 页面 | 保存当前 ref（**页面唯一落盘点**） |
| `docx.attach` / `report` / `detach` / `pending` / `ack` | 页面 | 页面租约与 Agent 队列 |

写入链路只有一条，任何一步缺失都不会落盘：

```text
docx.apply → 事件 → 页面 PM 事务 → docx.save
```

同一 ref 的新页面 `attach` 视为**接管**：旧页面的 pending 全部拒绝，队列不跨页面重放。

## 页面与设置

`pages.content` 是 GenOffice Docs 编辑器 fork；`?ref=` 启动后 `docx.load` → 注入启动字节 → 挂载编辑器。
`plugin://docx/settings` 由插件自渲染，值存在宿主 `plugins/docx/settings.json`：

| 键 | 说明 | 生效点 |
| --- | --- | --- |
| `units` | 度量单位（`auto` 按界面语言推断） | 标尺 / 页边距 / 尺寸字段；与「Word ▸ 偏好设置」弹窗同一份存储 |
| `spellcheck` | 输入时检查拼写 | 页面启动写入 `aidocs.spellcheck`，设置改动即时派发 |
| `autoSave.on` / `autoSave.intervalSec` | 自动保存默认开关与间隔（5–600 秒） | 编辑器自动保存 tick 与 AutoSave 开关 |
| `newDocument.paper` / `orientation` / `margins` | 新建默认版式 | 引擎 `docx.create` 改写 seed 的 `w:sectPr` |
| `identity.authorName` | 批注 / 修订作者名 | 宿主 `getAuthorName` 的兜底值 |
| `docTheme` | 纸张配色（跟随 / 白纸 / 深色） | `data-doc-theme` |
| `locale` | 界面语言 | 编辑器语言与日期格式 |

默认值与归一化写在 `src/shared/settings.ts`，设置页与编辑器共用；写入走 `<id>/settings` 资源的 `set`（浅合并）。

## 数据与安全

- 读写只经宿主 `ctx.fs`，插件不拼绝对路径、不直接落盘。
- 字节只有一个出口：`docx.save`。引擎侧没有任何后台写、定时写、导入写。
- 外部修改不做 watcher：保存时 `baseHash` 不一致返回 `command.stale`，不覆盖别人的改动。
- 上限（全部来自源码常量）：

| 约束 | 值 | 常量 |
| --- | --- | --- |
| 页面可加载 / 保存（`docx.save`）的文档 | 64 MB | `MAX_READ_BYTES` / `MAX_PAGE_BYTES` |
| `docx.read` 可读的文档 | 64 MB | `MAX_READ_BYTES` |
| 非 DOCX 导入（.doc/.dot/.odt/.ott/.hwp/.hwpx） | 256 MB | `MAX_LEGACY_BYTES` |
| 一批 `apply` 命令 | 200 条 | 字面量 |
| 单次读回 blocks | 500 条 | `MAX_BLOCKS` |
| 单次读回文本 | 200 000 字符 | `MAX_READ_TEXT` |
| 页面请求等待 | 30 s | `REQUEST_TIMEOUT_MS` |

## 产物与目录

```text
dist/engine.js                definePlugin：ResourceAdapter + 命令 + 页面队列
dist/page/**                  GenOffice Docs 编辑器页面
dist/page/settings/index.html 插件设置页（plugin://docx/settings）
dist/build.json               全量构建指纹（version / repoCommit / distHash）
commands.json / api.json      workstudio-plugin 等价的静态描述
skills/docx/SKILL.md          4 个助手命令与写入前提
```

## 构建 / 测试

```bash
pnpm --filter @workstudio/plugin-docx build
pnpm --filter @workstudio/plugin-docx typecheck
pnpm --filter @workstudio/plugin-docx test
pnpm --filter @workstudio/plugin-docx verify
```

页面构建依赖 `vendor/genoffice`；引擎 bundle 自带 SDK 等价入口与 `fflate`，插件 zip 不依赖 `node_modules`。

## 限制与已知缺口

- 标签页、dirty、文件列表、新建、另存为：宿主职责，插件不做也不兜底。
- `docx.create` 只造空白 seed，正文仍必须经 `apply` 在页面里写。
- 无 `.docx → .doc` 导出；旧格式只进不出。
- 仍需定期同步 GenOffice Docs 上游，并补齐部分 WorkStudio 系统命令
  （逐项原因见 [`docs/genoffice-feature-gap.md`](../../docs/genoffice-feature-gap.md) §3）。
- 插件 UI 只有 zh / en。

## 故障排查

| 症状 | 错误码 | 原因 | 处置 |
| --- | --- | --- | --- |
| 助手写入被拒 | `command.page-unavailable` | 该 ref 没有打开的文档页 | 先让宿主打开文件，确认 `attach` 成功再 `apply` |
| 保存报冲突 | `command.stale` | 文件在编辑器外被改过（`baseHash` 变了） | 重开页面拿到新基线，不要重试同一条命令 |
| 打开就失败 | `command.too-large` | 页面加载/保存 >64 MB / read >64 MB / 一批 >200 条 | 大文档用 `read` 分页读，写拆分批次 |
| 改错位置 | `command.stale-index` | 引用了旧 block 索引 | 重新 `docx.read` 拿最新索引 |
| op 报不存在 | `op.not-found` / `group.not-found` | op 名凭记忆写的 | 用 `docx.guide` 取 schema |
| `.doc` 打开后多了副本 | — | 导入语义（见上） | 正常行为，编辑/保存都落在副本上 |
| 旧文档 / ODF / HWP 打不开 | — | 转换失败 / 副本被占用 / 超 256 MB | 关掉占用程序；确认源文件旁的 `.docx` 副本 |

## 依赖与许可

引擎 bundle 带 `fflate`、SDK 等价入口与旧格式转换器（vendor 的 `doc2docx` / `odf2ooxml` / `hwp2docx`）；
`.hwp` 二进制的 rhwp wasm（MIT，见 `NOTICE`）随 `dist/node_modules/@rhwp/core/` 分发。
页面层复用 GenOffice Docs（Apache-2.0，见 `NOTICE` 与 `vendor/genoffice/LICENSE`）。插件代码 Apache-2.0。
