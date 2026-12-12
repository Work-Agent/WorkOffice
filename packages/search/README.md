# search（工作区内容搜索 · 无扩展名认领）

`search` 只做一件事：**一次检索工作区里已保存的正文，返回可直接打开的精确位置**
（幻灯片页码 / PDF 页码 / 工作表与单元格 / Word 段落）。

- **不是**文档页插件：没有编辑器，`pages.content` 只是一个说明页，真正的工作面是 `search.query`。
- **不认领**扩展名：没有 `claims`，不抢文件打开权；装上是常驻能力，由宿主 / 技能调用。
- **不做**持久索引：索引只在进程内存，退出即丢。

| 项 | 值 |
| --- | --- |
| 包 | `@workstudio/plugin-search` `0.3.10` |
| 宿主契约 | `@work-studio/sdk` `^0.2.0` |
| 总览 | 主 [`README.md`](../../README.md#插件) 的插件表 |

## 安装与启用

```jsonc
{
  "exports": { "./workstudio": "./dist/engine.js" },
  "workstudio": {
    "id": "search",
    "label": "工作区内容搜索",
    "pages": { "content": "dist/page/index.html" },
    "skills": ["skills/search"]
  }
}
```

- 没有 `claims`、没有 `pages.settings`、没有 events；装完**重启 WorkStudio** 即可用。
- 助手需要启用 `search` 技能才会主动调 `search.query`；宿主侧栏「搜索文件内容」共用同一份索引。
- 安装方式见主 [`README.md`](../../README.md#开发)。

## 命令（1 条）

| 命令 | 通道 | 说明 |
| --- | --- | --- |
| `search.query` | 助手 | `{ ref（工作区根目录 file://）, query, limit?, wait?, revision? }`：返回命中、`position`、`locator` 与索引覆盖；`wait:true` 等索引就绪再返回 |

结果里 `position` 是给人看的（页码 / 表名 / 单元格），`locator` 是给 `open` 用的；
`coverage` / `truncated` 说明这次到底覆盖了多少——索引还在建、某文件读不了、只纳入部分内容、
或 PDF 没有文字层，都要如实报告。

## 它检索什么

| 类型 | 扩展名 | 定位方式 |
| --- | --- | --- |
| Office | `docx/docm/dotx`、`xlsx/xlsm/xltx/csv`、`pptx/pptm/potx`、`pdf` | 复用对应插件的定位逻辑：`docx` 段落、`xlsx` 单元格、`pptx` 幻灯片（内部索引从 0 开始）、`pdf` 页 + 命中矩形 |
| 纯文本 | `txt md log json yaml toml ts js py go rs sql …` | 行号 + 字符偏移 |

## 数据与安全

- **只读**：不改文件、不建持久索引文件，进程退出即丢。
- 索引的是**已保存内容**（不读编辑器里的未保存修改）；扫描件 PDF 交给 PDF 插件离线 OCR 补。
- 不跨工作区：`ref` 必须是当前工作区根目录。
- 上限（源码常量）：

| 约束 | 值 | 常量 |
| --- | --- | --- |
| 文件数 | 20 000 | `MAX_FILES` |
| 索引片段 / 字符 | 500 000 / 32 000 000 | `MAX_INDEX_SEGMENTS` / `MAX_INDEX_CHARS` |
| 单次返回命中 | 100（默认 50） | `MAX_RESULTS` |
| 目录枚举每页 | 500 | `PAGE_SIZE` |
| 刷新节流 | 1.5 s | `REFRESH_MS` |

首次查询时构建内存索引，之后按文件指纹（mtime / size 等）只重读变化的文件；
`revision` 可用于跳过节流直接确认索引是否最新。

## 与其它插件的关系

- 读正文走各插件已有的解析代码，不重复实现 OOXML 解析：
  `pdf/src/shared/{vendor,match,locator}`、`pptx/src/shared/slide-location`、
  `xlsx/src/shared/search-location`、`shared/search`（片段与整词）；
- `open` 命中的 Office 位置由宿主转给对应文档插件打开（`locator` 决定落在哪一页 / 哪一格）；
- 助手启用 `skills/search` 后与侧栏共用同一份索引。

## 构建 / 测试

```bash
pnpm --filter @workstudio/plugin-search build
pnpm --filter @workstudio/plugin-search typecheck
pnpm --filter @workstudio/plugin-search test      # tests/index.test.mjs
pnpm --filter @workstudio/plugin-search verify    # build + typecheck + test
```

产物：`dist/engine.js`（`exports['./workstudio']`）+ `dist/page/index.html` + `commands.json` / `api.*`。

## 限制与已知缺口

- 只覆盖已保存的正文；未保存修改、图片里的文字（除 OCR 过的 PDF）搜不到。
- 单次 `truncated` 只返回前 100 条，不提供分页游标；缩小 `query` 或按目录分开搜。
- 索引全在内存：超大工作区触发 `MAX_INDEX_*` 会标记 `incomplete`，不会崩，但覆盖不全。
- 不支持跨工作区搜索、不支持正则 / 布尔表达式（`query` 是词面量）。

## 故障排查

| 症状 | 原因 | 处置 |
| --- | --- | --- |
| 结果为空但文件里明明有 | 内容未保存，或文件不在 `ref` 下 | 先保存；确认 `ref` 是当前工作区根 |
| `coverage.incomplete` / `truncated: true` | 索引还在建 / 触发上限 / 某文件读不了 | `wait:true` 重查一次；按目录分开搜；看返回里的失败文件列表 |
| 扫描件 PDF 搜不到 | 没有文字层 | 先用 PDF 插件 `pdf.read {ocr:true}` 得到文本层 |
| 反复查询很慢 | 索引没命中变化检测 | 传 `revision` 判断是否需要刷新；避免每次新建进程 |
| 助手不调搜索 | 技能没启用 | 启用 `skills/search` |

## 依赖与许可

构建只依赖 `esbuild` 与 SDK 类型；解析逻辑复用各插件源码（Apache-2.0，见 `NOTICE`）。
插件代码 Apache-2.0。
