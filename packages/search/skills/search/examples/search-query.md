# 示例：按设备编号检索工作区

用户请求：在工作区里找 `QL-820` 出现在哪些文件，并给出位置。

```bash
# 1. 用当前工作区根目录 ref 做一次统一搜索，保留编号中的连字符
ws search/search query file:///w/ --query 'QL-820'

# 2. 若索引仍在构建，可等待索引就绪后再查一次
ws search/search query file:///w/ --query 'QL-820' --wait true
```

汇报要点：

- 原样使用命中结果的 `position`（幻灯片页码、PDF 页码、工作表名与单元格位置）。
- 需要打开 PDF 原文时，用命中目标的 `ref` 与 `locator` 调用 `open`；未指定逐条打开时只打开相关性最高的一处。
- 若 `coverage.indexing=true`、`coverage.failed>0`、`coverage.partial>0` 或 `truncated=true`，说明未覆盖范围，不把“没搜到”当成“不存在”。
