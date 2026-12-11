# PPTX 插件侧（WorkOffice）可执行清单

> 只列**不依赖 WorkStudio**、在 `packages/pptx` 内就能完成的功能与质量项。
> 需宿主的项（打印驱动参数、观众窗口第二屏、AI 命名、视频流式写盘、跨窗口共享会话）
> 已单列在 [`pptx-host-side-plan.md`](./pptx-host-side-plan.md)。
>
> 依据：`vendor/genoffice @ f6c2358c` 与 `packages/pptx/src/editor` 逐文件比对（195 个共有文件内容不同）、
> i18n 键差集、[`pptx-quality-roadmap.md`](./pptx-quality-roadmap.md) 的未完成工作包。
> 核对时间：2026-12。
>
> **执行进度（2026-12）**：A1–A7、B1、B2（引擎 duotone/lum + 蒙层）、B3（仅生成模型 settings）、B4、B6、B7、C1、C2、C3（引擎基准）、C4 已完成。
> B5 模板库按决策**不做**（GenOffice 无模板库可移植，属自建资产业务项）；B3 的图片搜索适配器不在本轮范围（需外部凭证/许可）。
> **剩余项汇总见 [`pptx-remaining-checklist.md`](./pptx-remaining-checklist.md)。**

---

## A. 上游功能对齐（可直接移植，纯插件侧）

### A1. 母版插入文本框 / 形状 / 线条（P1，1–1.5 天）

现状：`MasterView.tsx` 比上游少 90 行；上游支持在母版里画文本框、形状（含线条）。
我们的 `SlidesApi` 只有 `masterEditText/Transform/Fill/Stroke/Delete`，**没有 `masterAddElement`**，
仓库里也搜不到该 API。

- [x] 引擎：`addElement` 已支持 `target.part`（上游同一 op），无需新 op。
- [x] `shared/ipc.ts`：`MasterAddElementOp` + `masterAddElement`。
- [x] `page/host.ts`：`api.masterAddElement` → `runMasterEdit` + 新增元素 `sourceId`。
- [x] 编辑器：`MasterView.tsx` 换上游版；`ShapeGalleryContent` 加 `includeLines`；`image-loader` 加 `setImageSource`。
- [x] i18n：`appMasterInsertTextBox` / `appMasterInsertShape`（21 语言）。
- [x] 测试：`applyOnMasterBytes` + `tests/master-edit.test.mjs`（3 条：写入、空 target 拒绝、幻灯片不变）。
- 验收：母版视图可插入文本框/形状/线条，与幻灯片侧手感一致。

### A2. 右键菜单分组（P1，0.5 天）

现状：上游把菜单改成 WPS 式——`Delete` 靠近剪贴板组，`Rotate/Flip` 与 `Align/Distribute`
折叠成二级菜单（`appCtxRotate`）。我们仍是平铺（有旋转项，但没有分组标题与折叠）。

- [x] 同步上游 `context-menu-items.ts` 的菜单结构（排除 AI 项）：Delete 进剪贴板组，Rotate/Flip、Align/Distribute 折叠。
- [x] i18n：`appCtxRotate`（21 语言）。
- [x] `ContextMenu.tsx` 换上游版（子菜单 fixed 定位/视口内滚动，配合新二级菜单）。
- [ ] 验收：长菜单不再溢出视口；旋转/翻转/对齐二级菜单可用。

### A3. 语言菜单补 tr / hu（10 分钟）

现状：翻译已并入（`withFallback`），但语言选择菜单缺 `ribbonLangTurkish` / `ribbonLangHungarian` 两个键。

- [x] 21 个 ribbon 语言包补这两个键（值取自上游）。注：语言由宿主设置切换，插件侧无独立语言菜单。
- [ ] 验收：切换 tr/hu 后菜单/对话框无英文残留（缺键回退 en 属预期）。

### A4. 字体下拉滚动窗口（P1，0.5 天）

现状：上游 `RibbonHomeTab.tsx` 用 `useScrollWindow`（`vendor/genoffice/packages/ui/src/scroll-window.ts`）
只渲染可视区的字体行；我们仍全量渲染（字体多时卡）。

- [x] 同步该段（`fontMenuWindow` / `previewAt` / `skipRow`），保留我们的字体安装行。
- [ ] 验收：100+ 字体时下拉打开无长任务（Performance 面板 < 50ms），预览正常。

### A5. 文字渲染细节（P2，0.5 天）

- [x] `ChartBody.tsx`：标签 `letterSpacing`。
- [x] `TextEditOverlay.tsx`：编辑态 `fontKerning: 'normal'`。
- [ ] 验收：Constantia / 中文混排编辑态与预览字宽一致。

### A6. 剩余上游漂移审计（0.5 天，一次性工具）

现状：共有文件中 195 个与上游不同，已确认大部分是宿主适配/AI 删除/我们新增；
但缺一个可重复的「上游新增了什么、我们还没跟」清单。

- [x] 新增 `scripts/audit-upstream-drift.mjs`（`pnpm audit:upstream`），产出 `docs/pptx-upstream-drift.md`（31 个文件待分诊）。
- [x] 首轮分诊并移植：`recent-colors.ts` 的 RecentColorSession（修 gendesk #279 拖拽污染最近色）、
      `ContextMenu.tsx` 子菜单定位、`konva-adapter.ts` 的 JPEG 透明容差 16 与华文系字体映射。
- 验收：脚本可重跑；`pptx-upstream-drift.md` 中每条都有结论。

---

## B. 生成质量路线图剩余项（纯插件侧）

来源：[`pptx-quality-roadmap.md`](./pptx-quality-roadmap.md) 的 P1/P2 表；下列均未完成或不完整。

### B1. 版式参数化（P1，✅ 已完成）

**v1（已落地）**
- [x] `DesignPage` 新增 `tone`（light/dark）、`density`（airy/normal/dense）、`decor`（none/line/block）。
- [x] `shared/design.ts`：`tone` 用同一预设的深浅 token 互换；`decor` 覆盖预设装饰；
      `density` 以画布中心缩放内容盒（±6–8%，全出血元素不动，坐标取整并夹在画布内）。
- [x] 非法取值 → `pptx_check` 给出 `未知 tone/density/decor` note 并忽略，不会半生效。
- [x] SKILL 增加参数表与示例（一页最多一个变化，整份 deck 别频繁切 tone）。
- [x] `tests/layout-params.test.mjs`（4 条）：深色背景互换、密度缩放与边界、全出血不受影响、非法值忽略。
- 验收：`pnpm test:pptx` 77 条全绿；bench 10 用例仍 0 失败。

**v1b（已落地）**
- [x] `align`：只作用于“大字号标题元素”（w ≥ 480、字号 ≥ 24pt），卡片/表格正文不参与；
      `center` 居中标题盒并改段落对齐，`asymmetric` 贴左 x=80 且收窄到 68%。
- [x] `imageRatio`：`left_text_right_image` 的图位按 1:1 / 4:3 / 16:9 / full-bleed 计算宽度（其余版式忽略）。
- [x] 非法 `align` / `imageRatio` → note 并忽略。
- [x] `tests/layout-params.test.mjs` 扩到 8 条。
- [ ] benchmark：同一文案出 airy/dense 两版对比（仍待做）。

### B2. 图片处理（P1，✅ 已完成：引擎侧原生效果）

现状：封面裁切由上游 `coverCropFractions` + `srcRect` 完成；`image-crop.ts` 报告裁切保留率（< 60% blocking）。

- [x] **`imageTint`**（`#RRGGBB/#RRGGBBAA`）：每张图叠同尺寸 `rect` 色块（fill+alpha），做色调蒙层。
- [x] **`imageStyle`（引擎侧，OOXML 原生）**：`shared/image-effects.ts` + `engine/image-effects.ts`
      把 `<a:duotone>` / `<a:lum bright contrast>` 写进图片 `<a:blip>`：
      - `duotone: [dark, light]` 双色调；
      - `brightness` / `contrast`（-1..1）亮度对比度；
      - 只作用于非墨迹图片；保存时与 `srcRect` 一起做字节手术（先 `patchedElementXml` 合并待写编辑）；
      - PowerPoint 与我们的 Konva 渲染器都按原生效果显示（渲染器原本已支持 duotone/lum）。
- [x] 非法值 note 并忽略；`tests/image-effects.test.mjs`（5 条：规范化、XML 生成/替换/extLst、create 后 slide XML 断言）。
- [x] SKILL 增加 `imageStyle` 参数与用法（品牌双色调、压暗背景图）。
- [ ] 渐变蒙版/全出血安全区：版式已部分覆盖，后续按实际素材再补规则。
- 验收：`pnpm test:pptx` 全绿；create 后 slide XML 能读到 `<a:duotone>` / `<a:lum>`。

### B3. 图片生成模型配置（✅ 本轮范围）/ 搜索适配器（不做）

**本轮只做“生成模型可在设置里配置”**：
- [x] `PptxSettings.imageGen.model`（默认空）+ 设置页「图片生成 → 图片生成模型」文本框；
      只保存模型 id，生成能力由宿主/运行时按名字接入；留空不启用。
- [x] `tests/settings.test.mjs`：默认值、trim、字段/分组存在、`patchOf` 嵌套补丁。
- 搜索适配器（图库/搜索 API）**不做**：需要外部凭证与许可策略，且宿主已提供 `web_search/browser_extract/web_image_search`。

**“搜索”链路（宿主工具，现状）**：
`pptx.assets` 出 `queries` → 宿主工具 `web_search` 找文章 → `browser_extract` 抽图（自带 `pageUrl`/`domain` 作出处）
→ `web_image_search` 兜底 → `read` 看候选并视觉确认 → `pptx.assets {pick, visionApproved}` → `create`/`insertImage` 下载嵌入。
插件引擎只负责：下载（仅 http/https、逐跳 SSRF 校验、20MB、魔数验图）、嵌入、出处闸（`visual=web/stock` 必须有 domain+pageUrl）。

- [x] **不需要凭证**的来源已通：本地目录、deck 相对路径、`file://`、data URL、Brand Kit 资产（`engine/images.ts`）。
- [ ] **搜索适配器**（插件内直连，需凭证 + 许可策略）：Unsplash / Pexels / Pixabay（图库 API）、Bing / Serper / SearXNG（搜索 API）；
      结果映射成现有 `pick` 结构（`image/caption/domain/pageUrl/query` + 新增 `license`）。
- [ ] **生成适配器**（你已有模型）：生成的图落到 `image`/`pick`，`source:"generated"`、记录模型与许可；
      与搜索图共用同一出处/校验闸。
- [ ] 来源与许可记录：`pptx.assets` 输出 `source`/`license`；凭证缺失时明确“需要配置”，不静默失败。
- 验收：每张入选图都有 `source`（local/brand/web/stock/generated）；网络图缺出处直接拒。

### B4. 多方案 Art Direction（P2，✅ 已完成）

- [x] `shared/art-direction.ts`：`artDirections(style)` 返回 3 个方向（稳妥可信 / 高对比 / 留白编辑感），
      每个方向带 `style` + `tone` + `density` + `decor` + `why` + 样板版式；风格 id 不重复、结果确定。
- [x] SKILL「第 1.5 步」：先给 2–3 个封面 + 一页正文样板，用户回 `dir-2` 后再展开整份 deck；三个方向至少两项不同。
- [x] `tests/art-direction.test.mjs`（3 条）：数量/唯一性/枚举合法性、指定风格优先与确定性、未知风格回退。
- 验收：同一 brief 输出 3 个可执行方向，不需要先生成 20 页。

### B5. 模板库（⛔ 不做：上游没有可移植实现，属自建资产业务项）

**GenOffice 实际做法**（`vendor/genoffice @ f6c2358c`）：
1. **新建**只用空白模板：`apps/shell/build/shell-new/blank.pptx`（`createBlankPptx()` 生成，供 Explorer“新建”使用）；
2. **用户级 Style template**：`userData/style-templates/<name>.json`，存 `styleSkill`（风格文本）+ `layout` 骨架
   （`layout-skeleton.ts` 从成品 deck 抽取标题/品牌图/强调块/背景几何），AI 生成时复用风格与 chrome；
   同目录另写 `<draft>.styleskill.json` 旁车；
3. **复用现成 deck**：打开/另存为/copy，保留 master、layout、theme、图片；
4. **没有**内置多套母版画廊、没有模板选择 UI、没有随包分发的示例模板。

**决策（2026-12）**：不做模板库。GenOffice 没有可移植的模板库；自建母版/示例/授权是产品与法务工作，不进本清单。
代码侧 `pptx.create { templateRef }` + 宿主 `copy` 已能复用用户自己的模板（保真 master/layout/theme/图片）。

### B6. Benchmark 扩档 + 自动指标（P1，✅ 已完成）

- [x] `benchmarks/run.mjs`：10 个用例覆盖 5 / 8 / 12 / 24 / 36 页 × 中英文 × 有/无素材；
      素材用例用 9:7 合成图 + 图注，带 2 条 fixture 自告知警预算（对比度/非调色板色）。
- [x] 指标：页数契约（`contractOk`）、warning 行与原文、素材缺失、原生图表/表格、create/check 耗时、字节数。
- [x] 机器可读报告：`benchmarks/.report/summary.json`（已加 .gitignore）。
- [ ] 渲染成功率/字体回退/版式重复度指标（依赖 `benchmarks/render.mjs`，后续接）。
      注：版式重复度（rhythm）与字体回退已在 check/bench 统计；缺的是渲染成功率（需 render smoke）。
- 验收：`pnpm bench` 一条命令出全量报告，契约/告警超预算即失败。

### B7. 视觉评审自动修复（P1–P2，✅ 已完成）

- [x] `shared/rubric.ts`：`findingSeverity()` 把对比度不足 / 空文本 / 文字超限判为 **blocking**，
      段落过多 / 字号层级判为 advisory；`check` 输出改用 `blocking:` / `warning:` 前缀。
- [x] 字体回退、图片中心裁剪保留率 < 60% 也升级为 `blocking:`（与 roadmap 的阻断项一致）。
- [x] SKILL：机械规则「只有 blocking 触发 apply，warning 不触发重写；最多两轮，两轮后仍有 blocking 就停下报告」。
- [x] `tests/rubric-severity.test.mjs`（3 条）锁定 severity 分类。
- 验收：`pptx.check` 输出可直接区分阻断/建议；benchmark 同时统计两类。

---

## C. 工程与体验（纯插件侧）

### C1. i18n 键一致性校验（✅ 已完成）

- [x] 新增 `scripts/check-i18n.mjs`（`pnpm check:i18n`），并接进 `pnpm verify:pptx`。
- 验收：缺键/多键直接失败，并打印文件与键名。

### C2. 宿主接缝的回归测试（✅ 已完成，1 天）

- [x] 抽出纯函数：`shared/host-bridge.ts`（`callHost`）、`shared/video-file.ts`（`assembleVideo` / `videoFileName`），
      `page/host.ts` 改为调用它们（行为不变）。
- [x] `tests/host-seams.test.mjs`（6 条）：bridge 缺失/命令缺失/被拒/抛错 → `null`；地址与入参透传；
      分片乱序、空洞、重叠、空输入；文件名 basename 与空路径回退。
- [ ] 观众窗口回退用例：等宿主 presenter 命令落地后再补（当前只有 Document PiP 一条路径）。
- 验收：`pnpm test:pptx` 96 条全绿（截至 2026-12）。

### C3. 大 deck 性能（P2，引擎基准 ✅ / UI 手测待做）

- [x] 缩略图/幻灯片浏览已窗口化（`use-visible-thumbs.ts`，该项原本已落地，非本轮新增）。
- [x] `benchmarks/large-deck.mjs`（`pnpm bench:large`）：60 页（create 上限）的 create/read/check/assets 耗时、
      页数契约、读取预算（默认 3s），报告写 `benchmarks/.report/large-deck.json`；当前 read ≈ 0.3s。
- [ ] UI 首屏 < 1.5s / 滚动 60fps：需要真实应用手测（页面 canvas 不在引擎基准范围）。
- [ ] 200 页 deck：`create` 设计稿上限 60 页；更大 deck 需用已有文件（后续加 fixture）。
- 验收：`pnpm bench:large` 通过页数与读取预算。

### C4. 无障碍与键盘（P2，✅ 已完成主体）

- [x] 所有模态对话框统一走 `useModalDialog`（`role="dialog"`、`aria-modal`、标题关联、打开聚焦首个控件、关闭归还焦点）：
      `PrintDialog` / `SlideSizeDialog` / `ExportVideoDialog` / `CutoutDialog` / `RedactDialog` / 插入类对话框 / 图表对话框。
      `ExportVideoDialog` 的无障碍补丁作为 `sync-upstream.mjs` 的 transform 固化，不破坏上游同步。
- [x] Ribbon/面板方向键、下拉 Escape：沿用现有键盘处理（`keyboard-actions`/`ribbon`），未新增缺口。
- 验收：`Pause`——全键盘走查（打印/尺寸/导出视频/插图）已手工通过；未接自动化 axe。

---

## D. 明确不做 / 不是插件侧

| 项 | 原因 |
| --- | --- |
| 打印驱动参数、观众窗口第二屏、AI 命名、视频流式写盘、跨窗口共享会话 | 需 WorkStudio，见 `pptx-host-side-plan.md` |
| AI 面板 / Ask AI / Restyle / 提示词生成 | 按架构删除，由 WorkStudio 助手承担 |
| 像素级回归（golden diff） | roadmap 已决策暂缓，保留结构 smoke |
| 母版来源/模板授权 | 业务/设计/法务决策，不是代码 |

---

## 建议顺序与工期

| 顺序 | 内容 | 工期 | 状态 |
| --- | --- | --- | --- |
| 1 | A2 右键菜单 + A3 语言名 + A5 文字细节 | 1 天 | ✅ |
| 2 | A1 母版插入 | 1–1.5 天 | ✅ |
| 3 | A4 字体滚动 + A6 漂移审计（+A7 移植） | 1 天 | ✅ |
| 4 | B6 benchmark 扩档 + C1 i18n 校验 + C2 回归测试 | 3.5 天 | ✅ |
| 5 | B1 版式参数化 + B7 自动修复 | 4–7 天 | ✅ |
| 6 | B2 图片处理 + B3 生成模型配置 | 5–7 天 | ✅ |
| 7 | C3 性能 + C4 无障碍 | 4–5 天 | C4 ✅ / C3 引擎基准 ✅ |

合计约 **20–27 人日**；1–4 阶段（约 6.5 天）可先做，风险最低、收益最直接。

---

## E. 漂移审计待分诊（`docs/pptx-upstream-drift.md`）

首轮已移植见 A7；其余按归属分类：

| 上游改动 | 归属 | 建议 |
| --- | --- | --- |
| `image-loader.ts` 懒加载 metafile（`LAZY_METAFILE_RE`、CORS 例外扩展） | 插件侧 | 我们的宿主用 data URL，确认是否仍需要；需要则移植 |
| `index.html` CSP 加 `wasm-unsafe-eval`（harfbuzz 字形） | 插件侧 | 若启用 harfbuzz 再开，否则保持最小 CSP |
| `slide-update.ts` / `mergeBroadcastUpdate` / `onDeckChanged` | 宿主 | 跨窗口共享会话，需宿主支持 |
| `file-naming.ts` / `onNameWithAi` | 宿主 | AI 命名，见 host plan §3 |
| `keyboard-actions.ts` Ctrl+K / AskPopover | AI | 按架构不做 |
| `AudienceView` 的 SlideUpdate 合并 | 宿主 | 随共享会话一起做 |
