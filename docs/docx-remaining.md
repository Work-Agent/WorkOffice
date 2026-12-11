# DOCX 后续修复清单

> 记录本轮未完成、后续继续处理的 DOCX 项。清单状态以
> `docs/genoffice-gap-checklist.md` 为准；这里只记录实现顺序、风险与验收口径。

## 1. 故事修订汇总 `story-revisions`

- [ ] 把页眉、页脚、脚注、尾注、文本框里的修订汇总进审阅窗格
- [ ] 支持定位、单条接受/拒绝
- [ ] 与正文修订共用过滤（插入/删除/格式、按作者）
- 依赖：`hfState`、`footnotes` / `endnotes`、`textboxes` 的 live 状态
- 风险：故事修订的位置不在正文坐标里，定位与接受/拒绝要分别走
  `resolveHfValue` / `resolveNotes` / `resolveTextboxes`

## 2. 排版内核同步

- [ ] `table-layout/*`
- [ ] `text-layout/*`
- [ ] `pagination-loop.ts` / `pagination-pass.ts` / `pagination-plan.ts` / `pagination-cuts.ts`

目标：

- CJK 断行与标点避头尾
- 表格列宽 / autofit / 内容宽度
- 字体回退、字面链、行高因子
- 新的分页 loop/pass/plan

风险：

- 会改变打开后的分页、行断点、表格宽度、页眉页脚位置、打印/PDF 分页
- 不会改写文档 XML；保存的文件结构不变
- 目标是更接近 Word，但不保证与 WPS 完全一致
- 当前仓库没有 Word/WPS golden PDF/截图回归集，不能直接硬切默认路径

落地要求：

1. 用 feature flag 同时保留旧/新排版
2. 建 Word / WPS 语料：页数、表格列宽、分页断点、页眉页脚位置、TOC/页码、修订结果
3. 新旧并排跑通后再切默认

## 3. 字体度量生成文件

- [ ] `line-factors.generated.ts`
- [ ] `stand-in-chains.generated.ts`
- [ ] `stand-in-boxes.json`

依赖第 2 项的新排版内核；没有 `text-layout/*` 时这些文件不会进入渲染路径。

## 4. move 修订记录（基础已完成）

- [x] `w:ins` / `w:del` 增加 `move` 属性
- [x] 剪切 + 粘贴、拖放配对为 move
- [x] `collectRevisions` 识别 mark 上的 move
- [x] 保存/序列化写回 `w:moveFrom` / `w:moveTo`
- [x] `TrackChangesOptionsDialog` 的“跟踪移动”生效

剩余：

- [x] 接受/拒绝时按 Word 的 move pair 联动处理两端
- [ ] 跨段落/表格的 move 边界回归
- [x] 页眉页脚编辑框未提交内容在批量接受/拒绝前先 drain

## 5. 暂不做

- 邮件合并 / Mailings：按需求暂不实现
- `write_document` / `generate_mindmap`：依赖已删除的 AI 面板，按架构不做
- 高级打印 / 纸张尺寸 / 双面 / 指定打印机：需要宿主原生打印通道
- `.docx → .doc` 写回：没有 docx2doc 写出器
