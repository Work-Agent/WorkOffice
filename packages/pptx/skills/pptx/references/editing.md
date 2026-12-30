# 改已有 deck、低层元素与错误恢复

## 改已有 deck（七组 op，用 guide 取 schema）

所有 `apply` 都在已打开页面内执行（一个事务、一个 undo 步）。先用 `read --what context` 取 `s_*` 上下文，再 `guide --group <group>` / `--op <op>` 取 schema，再 `apply --commands '[...]'`；改完 `check --audit`。

| 组 | 可用 op 示例 |
| --- | --- |
| `text` | `setText` `setFont` `setParagraphFormat` `insertEquation` |
| `element` | `setTransform` `setFill` `setStroke` `groupElements` `alignElements` `setEffects` |
| `insert` | `addElement` `addTable` `addChart` `addSmartArt` `addConnector`；图片/媒体需页面 |
| `table` | `setTableCell` `tableMerge` `tableStructure` `setTableRowHeight` `setTableStyle` |
| `slide` | `addBlankSlide` `deleteSlide` `moveSlide` `setBackground` `setNotes` `addAnimation` |
| `deck` | `setSlideSize` `findReplace` `applyTheme` `addSection` `setSections` |
| `chart` | `editChart`（高层字段，内部映射 setChart） |

`addPicture`/`addMedia`/`addModel3d`/`pasteElements`/`setAnimations` 等依赖页面内素材/剪贴板的 op 也走页面通道；页面没开整批被拒。模板复制后用 `findReplace` 换词 + 逐页 `setText`；用 `locate`/搜索命中的 locator 在打开页跳转。交付检查可传 `requiredSlides`（逗号分隔 0-based 页索引）。

## 低层 `elements`（精确控制/预设外设计）

画布 **1280×720 px** 整数，原点左上，`x/y/w/h` 必填，数组顺序 = z-order；页数 ≤60，每页 ≤48 元素、≤8 张图。三种元素：

- `text {type,x,y,w,h,paragraphs,valign?}`
- `shape {type,shape,x,y,w,h,fill?,stroke?:{color,widthPt},paragraphs?,valign?,flipH?,flipV?}`，`shape` ∈ rect roundRect ellipse triangle rightArrow leftArrow upArrow downArrow chevron diamond parallelogram trapezoid hexagon pentagon pie donut star5 heart cloud line lineArrow
- `image {type,x,y,w,h,url}`

段落 `{runs:[…], align?, lineSpacingPct?, spaceBeforePt?, spaceAfterPt?, bullet?}`；run `{text, sizePt?, bold?, italic?, color?, font?}`。文本框零内边距、按真实字体度量自动长高（不缩）；越界元素 clamp；背景色写整页矩形即可，引擎提升为原生背景。全字段见 `references/spec.md`，设计流程全文见 `references/design.md`。

## 批处理与错误码

- 一批 ≤200 条；一条被拒整批回滚，按回执 `index` + `code` 修那一条后整批重发；
- `target.slide` 用 `s_*` 或 0-based 索引，`target.el` 用 `e_*`；能用 id 就别用数字；
- 结构命令（增删页、插入/删除行）会移动后面的索引；跨批修改重新 read；插入 slide 后不要在同一批编辑新页（拆两批）；
- `command.stale` = 文件被外部改过 → 重新 read，不重放旧批次；`command.stale-index` = 页面模型已变（docRev 不符）→ 重新 read 再发；
- `command.page-unavailable` = 文档没打开或页面已与插件失联 → 先 `open(ref)`；仍不行让用户关闭该标签页重开，不反复 open、不回退 write/edit；
- `command.timeout` = 页面 30 秒没回执 → 先 read 确认状态再重试，不连发；`command.too-large` = 批 >200 或文件 >64MB → 拆批/压缩；
- 只有回执有 `applied` + `hash` 才算真的改了；要内容用 `read`；不要自己拼“撤销”（撤销是页面模型历史/引擎快照）；
- 坐标单位：EMU（1 in = 914400，1 pt = 12700，1 px@96dpi = 9525）；pages 用 px，op 用 EMU；默认 16:9 = 12192000 × 6858000 EMU；
- 表格整块：`setTableCell` 按 row/col；图表用 `editChart`，不要用低层 `setChart`；目录里没有的 op 都不存在，不要臆造批注/脚注/页眉页脚 op。

## 复用版面骨架

`ws pptx/pptx check <ref> --skeleton true` 打印当前 deck 的版面骨架（背景、标题框盒位与字号、品牌图槽、装饰形状）；和预设一起留在工作区，下次生成按同样盒位写页面，标题和 logo 就不会逐页漂移。
