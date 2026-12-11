# PPTX 剩余清单（同步版）

> 汇总 `pptx-plugin-side-backlog.md`、`pptx-host-side-plan.md`、`genoffice-gap-checklist.md` 的**未完成项**。
> 核对时间：2026-12；WorkStudio 未改动。
> 状态口径：`可执行` = 本仓库能独立做；`等宿主` = 需要 WorkStudio 命令；`不做` = 已决策。

## 一、插件侧剩余（✅ = 本轮刚完成）

| # | 项 | 类型 | 说明 | 参考 |
| --- | --- | --- | --- | --- |
| 1 | 母版插入的自动化用例 | ✅ 已完成 | `applyOnMasterBytes` + `tests/master-edit.test.mjs`（3 条：写入、空 target 拒绝、幻灯片不变） | backlog A1 |
| 2 | 渐变蒙版 / 全出血安全区规则 | 可选增强 | `imageTint`（实色蒙层）+ `imageStyle`（duotone/lum）已够用；渐变蒙版需要新能力 | backlog B2 |
| 3 | 渲染成功率/字体回退/版式重复度指标 | 可选增强 | 依赖 `benchmarks/render.mjs`，接进 `bench:large` / `bench` 报告 | backlog B6 |
| 4 | UI 首屏/滚动帧率 | 手测 | 引擎基准已过（60 页 read≈0.3s）；页面需真实 WorkStudio 手测 | backlog C3 |
| 5 | 200 页 deck fixture | 可选增强 | `create` 上限 60 页；更大 deck 需准备已有文件 fixture | backlog C3 |
| 6 | SVG 导出补 `letterSpacing` | ✅ 已完成 | `export-svg.ts` 写入 `letter-spacing` | drift |
| 7 | SmartArt 类型来源 | ⛔ 不做 | 上游改为 monorepo 相对路径引入；我们保留 `@genoffice/pptx-engine/smartart-layout` 包导出 | drift |
| 8 | OLE 对象归类 | ✅ 已完成 | `picture + ole` → shape 页签 | drift |

> 说明：上游漂移 31 个文件已全部给出结论（见 `pptx-upstream-drift.md`）；其中 `image-loader` 懒加载 metafile、
> `index.html` CSP `wasm-unsafe-eval` 经核对**不做**（我们用 data URL、不用 harfbuzz，CSP 由宿主负责）。

## 二、等宿主（WorkStudio）

| # | 项 | 插件侧状态 | 宿主需要提供 | 参考 |
| --- | --- | --- | --- | --- |
| 1 | 打印驱动参数（份数/逐份/双面/选机） | **已就绪**：`listPrinters/printerOptions/print` 能力探测 + 回退 | `shell/native` 三个命令 + 白名单 | host plan §1 |
| 2 | 观众窗口第二屏 / 交换显示器 | 回退可用（Document PiP）；宿主路径未接 | `presenterView/displayList/moveToDisplay` + 白名单 + audience 路由 | host plan §2 |
| 3 | AI 命名文件 | 未接线（无 `file-naming.ts`） | `suggestFileName`（单轮 completion + 授权/脱敏） | host plan §3 |
| 4 | 视频流式写盘 | 回退可用（内存分片 + 下载） | `fileOpen/fileWrite/fileClose` | host plan §4 |
| 5 | 跨窗口共享会话 | 无 | `slide-update` 广播 / `onDeckChanged` | drift 清单 |
| 6 | 观众窗口回退测试 | 等宿主 presenter 命令 | —（测试随 ② 一起补） | backlog C2 |

## 三、明确不做

| 项 | 原因 |
| --- | --- |
| 模板库（3–5 套母版 + 示例） | GenOffice 无可移植模板库；属自建资产/授权，业务决策 |
| 图片搜索适配器（Unsplash/Bing/Serper 等） | 需外部凭证与许可；宿主已有 `web_search/browser_extract/web_image_search` |
| 像素级回归（golden diff） | roadmap 已决策暂缓 |
| AI 面板 / Ask AI / Restyle / 提示词生成 | 按架构删除 |
| 母版来源/模板授权 | 业务/设计/法务 |

## 四、已完成（本轮汇总）

- 上游对齐：母版插入、右键菜单分组、语言名、字体滚动、文字细节、漂移审计、最近色会话/子菜单/字体映射。
- 功能：打印版式（4/9、顺序）、导出视频、尺寸对话框、JPG、画布字距、Draw 笔收藏夹、hu/tr、母版插入。
- 质量：B1 参数化（tone/density/decor/align/imageRatio）、B2 图片效果（tint + duotone/lum）、B3 生成模型设置、
  B4 Art Direction、B6 基准扩档、B7 阻断分级、C1 i18n 校验、C2 宿主接缝测试、C3 引擎大 deck 基准、C4 无障碍。
