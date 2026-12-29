# PPTX 风格系统 P2-C0：模板提取可行性 Spike 报告

> 状态：**已完成（P2-C0 通过），P2-C 第一版提取范围据此冻结**
> 承接：`docs/pptx-style-p2-design.md` §4.2 / §4.3（P2-C0 前置阶段）
> 复现脚本：`packages/pptx/benchmarks/style-extract-spike.mjs`
> 产物：`packages/pptx/benchmarks/.render/style-extract/c0-evidence.json`（gitignore，运行脚本生成）

---

## 1. 结论摘要

- 现有读取层（`openPptx` / `parseTheme` / slide·layout·master 读取 + 原始 part XML）**足够支撑 P2-C 第一版提取范围**，无需新增底层读取能力。
- 关键发现：
  1. **Theme 颜色与字体可直接读**：`parseTheme` 解析 `clrScheme` 12 槽与 major/minor（以及 ea/cs 字体字段）。
  2. **背景继承与归属可判定**：`slide.background` 已解析「master ← layout ← slide」继承结果；`bgOwn` 标识是否 slide 自己持有；再结合 slide / layout / master part 里的 `<p:bg>` 即可判定归属来源。
  3. **主题色引用（含 lumMod/lumOff）读取层已解析成最终 HEX**：形状填充 `accent1 + lumMod 60000 + lumOff 40000` → `#EA8369`（theme accent1 `#C43E1C`）；文本 run 主题引用 → `#C43E1C`。因此角色推断可以直接用读取模型的最终颜色，不需要自己解析 OOXML 颜色变换。
  4. **透明度以 8 位 HEX 保留**：如描边 `#DCE3EC80`（alpha 50%）。
  5. **渐变虽可读但第一版不使用**：读取模型能给出 `{type:'gradient', stops, angle, scaled}`，但按评审要求第一版记 unsupported/忽略，不参与角色推断。
  6. **模板的 theme 与实际视觉可能完全不一致**：`dark-brand` 模板 theme `accent1=#C8102E`（红），但实际形状重复色是 `#FFB000`（琥珀）；印证「不能把 accent1 直接当品牌主色」，accent 必须看实际使用频次/用途。
  7. **稀疏模板会缺少证据**：`minimal-sparse` 没有任何 shape 填充色、文本只有 `#111111` → accent 等角色必须走 fallback，不能凭空填满 11 槽。

---

## 2. 代表模板（fixture）

由 `benchmarks/style-extract-spike.mjs` 在内存中确定性生成（不提交二进制；P2-C 测试复用同一生成逻辑）：

| fixture | 定位 | 构造 | 字节量级 | 关键特征 |
| --- | --- | --- | --- | --- |
| `light-corporate` | 浅色商务 | `corporate-light` 3 页（cover / three_column_cards / chart_with_insight）+ 默认主题 | ~30KB | slide 级显式背景 `#FFFFFF`；形状填充 `#2563EB`×4 / `#F8FAFC`×3 / `#0F766E` / `#D97706` / `#DCE3EC`；文本 4 色；字体 微软雅黑×13 / Arial×8；8 种字号 |
| `dark-brand` | 深色 + 品牌覆盖（主题与实际不一致） | `consulting-navy` 2 页（cover / cards）+ `applyTheme BrandX`（accent1 `#C8102E`、majorFont Georgia、minorFont Arial） | ~20KB | theme accent1 红色但实际形状强调色 `#FFB000`×2；背景封面 `#0E1A2B` / 内容 `#FFFFFF`；用于验证「theme 候选 ≠ 实际主色」 |
| `minimal-sparse` | 简版稀疏（验证 fallback） | `minimal-mono` 2 页 title_and_bullets（无卡片/装饰形状） | ~10KB | 0 个填充色、0 描边；文本仅 `#111111`×8；字号 16×6 / 32×2；accent/chart/card/border 等证据缺失 → 必须 fallback |

---

## 3. 能力矩阵（实测结果 → 第一版决策）

| 能力 | 实测结果（证据） | 第一版决策 |
| --- | --- | --- |
| Theme 颜色 `clrScheme`（12 槽） | ✅ `parseTheme` 返回 12 槽（`light-corporate` 为 seed 主题 12 色；`dark-brand` 为 BrandX 12 色） | **支持（直接提取，source='theme'）** |
| Theme 字体 major/minor（含 ea/cs） | ✅ `parseTheme` 返回 `majorFont`/`minorFont`（`dark-brand`: Georgia/Arial）；fixture 未设 ea 字体字段为 null（字段存在，模板常为 Microsoft YaHei 等） | **支持（直接提取）** |
| master/layout/slide 明确背景 | ✅ `slide.background` 返回生效背景；注入 master `#111111` → effective `#111111` 归属 master；再加 layout `#222222` → effective `#222222` 归属 layout；slide 自有 `bgOwn=true` | **支持（solid fill；带归属 slide/layout/master 与继承优先顺序）** |
| 普通 shape 明确 fill | ✅ `el.fill = {type:'solid', color:'#RRGGBB'\|'#RRGGBBAA'}`；`presetGeometry` 可得 | **支持（solid fill，计入 observedColors/fill）** |
| shape 描边（stroke） | ✅ `el.stroke = {fill:{type:'solid',color}, width}`；alpha 保留（`#DCE3EC80`） | **支持（solid stroke，作为 border 证据；alpha 色不参与角色推断）** |
| 主题色引用 + lumMod/lumOff | ✅ 颜色变换由读取层解析为最终 HEX：`accent1 + lumMod60000/lumOff40000` → `#EA8369`；文本 run `accent1` → `#C43E1C` | **支持（直接用解析后 HEX；不要求第一版区分「原 XML 是否 theme 引用」）** |
| 文本 run 字体/字号/颜色 | ✅ `run.fontFamily` / `run.fontSize`（pt）/ `run.color`；隐式主题字体也会被解析成实际字体名（并带 `fontImplicit` / `styleSrc` 标记） | **支持（非空 run；按出现频次统计）** |
| 透明度 | ✅ 颜色 8 位 HEX（如 `#DCE3EC80`） | **记录证据；alpha 颜色不参与 palette/角色推断（避免半透明误判主色），记 warning/unsupported-color 提示** |
| 渐变填充 | ✅ 可读 `{type:'gradient', stops:[{pos,color}], angle, scaled}` | **第一版不支持（记 `extraction.unsupported.gradientFills`），不参与角色推断** |
| 其他填充（图案/图片等） | ⚠️ 非 solid/gradient 情况存在类型字段但第一版不解析 | **不支持（记 unsupported）** |
| 图表系列配色 | ❌ 图表 chart 模型存在，但主题/系列色提取不在本 spike 验证范围 | **第一版不支持（记 unsupported，不推断 chart.series）** |
| 表格样式 / 图片样式 | ❌ | **第一版不支持（记 unsupported）** |
| 装饰/圆角/版式语义推断 | ❌（`presetGeometry` 可得，但模板版式名与我方 25 版式不同体系，不做硬映射） | **第一版不支持；`radius`/`decor`/`layouts` 走 fallback 预设并在 inferenceNotes 说明** |
| Theme 默认色 vs 实际设计色 | ✅ 可分别拿到（`dark-brand`: theme `#C8102E` vs 实际 fills `#FFB000`） | **角色推断优先实际使用证据；theme 值只作为候选/证据** |

---

## 4. 第一版提取范围（据此冻结 P2-C）

### 4.1 支持（直接提取 + 角色推断）

1. **Theme**：`clrScheme` 12 槽 + major/minor 字体（含 ea/cs 可记录）。
2. **背景**：master / layout / slide 的**明确 solid 背景**（含继承后的生效值与归属）；gradient/图片背景 → unsupported（若某页无 solid 背景则跳过该页证据）。
3. **形状**：普通 `shape` 的 **solid fill** 与 **solid stroke**；记录颜色、用途（fill/stroke）、出现次数、几何类型计数（仅证据，不推断 radius/decor）；alpha 颜色只记录不计入角色推断。
4. **文本**：非空 run 的 `fontFamily` / `fontSize`（pt）/ `color` 出现频次（color 为读取层解析后的最终 HEX；隐式主题字体照常计入）。
5. **证据结构**：`theme` / `backgrounds[]`（role + color + attribution + path） / `observedColors[]`（color、count、usage fill/text/stroke） / `observedFonts[]`（name、count、implicit 计数） / `observedSizes[]`（pt、count） / `unsupported` 统计。对应 P2 设计 §4.1 的 `StyleExtractionEvidence`。

### 4.2 不支持（记录 unsupported / warning，不阻断）

- 渐变填充（虽可读但第一版不消费）、其他非 solid 填充、图片/图片背景；
- 图表系列配色、表格样式、图片样式；
- 复杂透明度/效果（alpha 只保留证据不参与推断）；
- 装饰/圆角/版式语义推断（`radius`/`decor`/`layouts` 走 fallback 预设）；
- 模板版式名到 25 个内置版式的硬映射（`layouts` 用 fallback 预设建议 + inferenceNotes 说明）。

### 4.3 置信度与 fallback 规则（C0 校准，P2-C 落地）

按 P2 设计 §4.4：**字段级 confidence + 整体 confidence（关键角色取 min）**，provenance 不重复计算。

- `bgContent`：内容页（非封面/章节判断不可靠时按全部 slide 背景频次）最频繁的 solid 背景色；来源 `backgrounds`，证据充分且一致 → `high`；仅单页证据/混合 → `medium`；无背景证据 → `fallback`。
- `bg`：首张（封面）slide 生效背景或 master/layout 背景；若与 `bgContent` 不同且来源明确 → `high/medium`；否则 `fallback`。
- `inkOnLight` / `mutedOnLight`：内容背景上文本色频次最高者（对比度 ≥4.5 且样本数足够）→ `high/medium`；不足 → `fallback`。
- `ink` / `muted`：深色背景文本 / 次级文本，或 theme dk1/dk2 与实际文本证据一致 → `high/medium`；否则 `fallback`。
- `accent`：**实际重复使用证据优先**——重复 shape fill/text 中非中性、非背景色的主色（如 `dark-brand` 的 `#FFB000`×2）；`theme.accent1` 仅作为候选/交叉验证：单独存在但无实际使用证据 ≠ high（例如 `minimal-sparse` 只有默认主题 accent1 而零填充证据 → 不采用 theme accent1 猜主色，直接 `fallback` 到预设 accent 并在 inferenceNotes 说明）。
- `card` / `border` / `accentSoft` / `onAccent`：有对应证据（重复表面色/描边/浅色变体）→ `medium/high`；否则 `fallback` 预设值 + `fallbackPreset` 记录。
- `font.title` / `font.body`：theme major/minor 与实际 run 字体频次交叉验证；安全字体直接可用，未收录品牌字体保留原名走字体解析报告（unknown）。
- `scale`：按观察到的字号聚类（高频大字号→h1/cover，正文高频→body，小字号→caption）；不足/不满足阶梯校验 → fallback 预设 scale（不 clamp）。
- `radius` / `decor` / `layouts` / `chart.series`：第一版统一 `fallback`（记录来源与说明）。
- **整体 confidence** = 关键角色（`bgContent`、`inkOnLight`、`accent`、`bg`）字段级置信度取最低值（high=3 / medium=2 / low=1 取 min）；写入 `extraction.confidence`（唯一来源）。

---

## 5. 对 P2-C 实现的影响与验收

- **可直接开工（范围已冻结）**：实现 `shared/style-extract.ts`（纯函数：输入 `StyleExtractionEvidence` → 推断 `StyleSpec` + inferenceNotes + provenance；与读取 I/O 解耦，便于单测）+ engine 接线（读模板 ref → 证据 → 提取 → 校验 → `style: { template }` 入口）。
- **C0 fixture 复用**：`benchmarks/style-extract-spike.mjs` 中的 3 个 fixture 构造逻辑（`light-corporate` / `dark-brand` / `minimal-sparse`）在 P2-C 测试中同源生成；不提交二进制。
- **P2-C 测试重点**：
  1. 3 个 fixture 的角色 `source`（theme/backgrounds/repeatedShape/textStyle/fallback）与字段置信度正确；
  2. `dark-brand`：accent 取实际 `#FFB000` 而非 theme accent1 `#C8102E`，并记录证据；
  3. `minimal-sparse`：缺失角色全部 fallback + inferenceNotes 说明，不伪装成提取值；
  4. 整体 confidence 规则 = 关键角色取 min；provenance 不重复计算；
  5. 低对比模板（可由 fixture 改色构造）→ 校验 error 报角色/实际色/背景/阈值，不自动修色；
  6. 确定性：同模板字节 → 相同 spec/evidence/inferenceNotes；
  7. 端到端：`style: { template: ref }` + `check/create` notes 说明视觉来源与结构模板（与 `templateRef` 并用时）。
- **后续（非第一版）**：渐变/图表/表格样式、装饰/圆角推断、theme 引用来源追踪（原 XML 是否 schemeClr）、模板版式映射——按真实需求再评估。
