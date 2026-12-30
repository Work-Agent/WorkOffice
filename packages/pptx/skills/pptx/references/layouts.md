# 版式库（27 种）与参数化版式

`layout` 只能取下列 27 种之一；不存在的版式名会被 `check` 报错。版式建议（`check --styles` 的 `layouts`/`layoutPreferences`）是 advisory，不是白名单。

## 固定版式速查

| 版式 | 用途 | 必需字段 |
| --- | --- | --- |
| `cover_typography_hero` | 纯文字封面，靠字号和留白 | `title`，建议 `subtitle`/`kicker` |
| `cover_dark_minimal` | 暗色极简封面，一个强调块 | `title` |
| `cover_split_color` | 左文右色块，色块放关键数字 | `title`，`items[0].value` 可选 |
| `cover_magazine` | 杂志式大标题 + 细线 | `title` |
| `cover_split_image` | 左文右图 | `title` + `image` |
| `cover_full_image_overlay` | 全屏图 + 暗蒙版 | `title` + `image` |
| `section_divider` | 章节页：大号章节号 + 标题 + 副标题 | `title`，`items[0].value` 可选 |
| `three_column_cards` | 三个并列点/成本/方案 | `items` 2–4 项 |
| `agenda` | 议程：编号 + 条目 + 说明 | `items` 2–6 项 |
| `quote` | 引用页：大引号 + 引文 + 出处 | `title`（引文），`subtitle`（出处） |
| `image_grid` | 2–4 张图 + 图注 | `images` 2–4 个，`items[].title` 图注 |
| `team_grid` | 团队页：首字母 + 姓名 + 角色 | `items` 2–4 项 |
| `org_chart` | 组织架构/团队层级/汇报关系 | `params.items`（单根、总节点 ≤12、深度 ≤3） |
| `roadmap` | 项目路线/里程碑/多阶段交付 | `params.phases`（2–5 阶段，每阶段 1–4 项） |
| `before_after` | 左右对比 + 中间箭头 | `items` 2 项 |
| `kpi_cards_row` | 一排 KPI + 一句结论 | `items` 2–4 项，`body` 可选 |
| `chart_with_insight` | 柱状图 + 右侧洞察；value 必须可解析为数字 | `items` 2–4 项（`value` 数字/百分比），`body` 可选；加 `nativeChart: true` 原生图表 |
| `data_table` | 三列表格（项目/数值/说明） | `items` 1–8 行；`body` 前三行作表头；加 `nativeTable: true` 原生表格 |
| `hero_big_number` | 一个关键数字 + 支撑论据 | `items[0].value`，`body` |
| `two_column_comparison` | 对比（之前/之后、我方/对手） | `items` 2 项 |
| `two_by_two_grid` | 四个并列要点 | `items` 4 项 |
| `timeline_horizontal` | 3–5 步流程/时间线 | `items` 3–5 项 |
| `left_text_right_image` | 图文并排 | `body` + `image` |
| `full_image_text_overlay` | 整图 + 底部文字带 | `title` + `image` |
| `title_and_bullets` | 纯项目符号页 | `body` |
| `closing_thank_you` | 居中致谢 | `title`，建议 `subtitle` |
| `closing_cta` | 结尾行动号召 + 按钮 | `title`，`items[0].value` 是按钮文字 |

## 页面级视觉参数（只影响这一页，最多一个变化）

| 参数 | 取值 | 作用 |
| --- | --- | --- |
| `density` | `airy` / `normal` / `dense` | 内容盒按画布中心缩放（±6–8%）；全出血封面/全图不动 |
| `tone` | `light` / `dark` | 同一预设深/浅 token 互换 |
| `decor` | `none` / `line` / `block` | 覆盖装饰线/色块 |
| `align` | `left` / `center` / `asymmetric` | 只动标题：居中/贴左/收窄 68% |
| `imageRatio` | `1:1` / `4:3` / `16:9` / `full-bleed` | 单图版式的图位比例 |
| `imageTint` | `#RRGGBB` / `#RRGGBBAA` | 图片色调蒙层（建议带 alpha，如 `#0E1A2B66`） |
| `imageStyle` | `{duotone:[#RRGGBB,#RRGGBB]}` / `{brightness:-1..1, contrast:-1..1}` | 原生双色调与亮度/对比度，写进 OOXML |

`items` 数量决定栏数（2/3/4 项），`items[].value` 是大数字，`title` 卡片标题，`note` 说明；文字页用 `body` 字符串数组；不要为信息全把 8 条挤进一页。不写 `layout` 时会按内容自动挑，但显式写更稳、也便于 outline 校验版式变化。

## 参数化版式（`page.params` 独立对象）

语义内容写在 `page.params`，不要塞进 `items/body` 或写坐标。校验在 `check --pages`、`check --outline`（带完整 params 时）与 `create` 共用：缺失/超限/类型错误 → error 并带字段路径（如 `params.items[0].children[0].name`），未知字段 warning，不静默截断；给固定版式传 `params` 只 warning 忽略。

### `org_chart`

适用：3 层或 5 人以上、需表达汇报关系/层级的组织架构或团队结构。不适用：≤4 人简单平铺（`team_grid`）、并列要点/成本项（`three_column_cards`）、超过 12 节点或 3 层（拆页）。不要用会静默截断的 `three_column_cards`/`team_grid` 装组织架构。

```json
{
  "layout": "org_chart", "type": "content", "title": "区域运营组织架构",
  "params": {
    "items": [
      { "name": "陈静", "role": "总经理", "note": "区域运营",
        "children": [
          { "name": "李航", "role": "销售总监", "children": [{ "name": "王敏", "role": "华东经理" }, { "name": "赵磊", "role": "华南经理" }] },
          { "name": "周婷", "role": "运营总监", "children": [{ "name": "孙博", "role": "交付经理" }, { "name": "吴倩", "role": "客服经理" }] }
        ] }
    ]
  }
}
```

边界：最小 1 个根节点（`role`/`note` 可省略，省略会汇总 notes）；最大 12 节点/3 层。错误示例：13 节点/4 层、2 个根节点、缺姓名；会被 `check`/`create` 拒绝并带路径。

### `roadmap`

适用：2–5 个阶段、每阶段 1–4 项交付物/要点的路线图、里程碑或实施计划。不适用：3–5 步单线流程（用 `timeline_horizontal`，只保留前 5 步且不报错）、并列要点（`three_column_cards` ≤4 项）、6 个阶段以上（拆页）。超限报错，不静默截断。

```json
{
  "layout": "roadmap", "type": "content", "title": "实施路线图",
  "params": {
    "phases": [
      { "name": "启动", "period": "2026 Q1", "items": ["需求调研", "架构设计", "试点团队"] },
      { "name": "试点", "period": "2026 Q2", "items": ["核心功能", "A/B 验证", "反馈收集"] },
      { "name": "推广", "period": "2026 Q3", "items": ["全量上线", "培训体系", "指标看板"] }
    ]
  }
}
```

`name`/`period`/`items` 已提供但为空字符串或纯空白按非法 error（可选字段直接省略）；`period` 省略会汇总 notes，列头仅显示阶段名。边界：2 阶段 × 1 项；最大 5 阶段 × 4 项。错误示例：6 阶段、某阶段 5 项、空条目；未知字段 warning 忽略。

## 低层 `elements` 与完整字段

需要完全自由排版时用低层 `{background, elements:[...]}`（画布 1280×720 px，`text`/`shape`/`image`，run/paragraph 字段见 `references/spec.md`）；此时 `layout` 不生效。设计流程全文见 `references/design.md`。
