# PPTX 文本几何检查：既有版式历史问题清单

> 关联：P0-A2 `typographyLayoutFindings`（`src/shared/typography-layout.ts`）。
> 原则：旧版式既有问题**不忽略、不偷偷修改旧几何/旧 48 基线**；在此显式登记，
> 作为后续独立旧版式修复任务输入。新发现若不在本清单内会导致 `tests/typography-layout.test.mjs` 校准失败。

## 校准范围

- 27 个固定版式 × 3 代表预设（`corporate-light` / `consulting-navy` / `bold-red`）
- 10 预设 × 5 类基础样张（`STYLE_SAMPLE_PAGES`）
- 检查规则：`title_orphan`（大字号换行末行单字/孤立单位，blocking）、
  `text_collision`（实际字形墨迹区域相交，blocking；非容器矩形相交）

## 已登记历史问题

| 编号 | 预设 / 版式 | 规则 | 观察 | 状态 |
| --- | --- | --- | --- | --- |
| HIST-TYPO-1 | `bold-red` / `before_after` | `text_collision` | value「3 天 / 2 小时」与 note 实际字形区域垂直重叠约 7px（旧 P3 覆盖矩阵已登记的 `bold-red × before_after` 既有 overlap 问题的文字级表现） | 保留，独立修复 backlog；不改旧几何/旧基线 |
| HIST-TYPO-2 | `tech-dark` / `editorial-warm` / `bold-red` / `finance-clean` × `two_column_comparison` | `title_orphan` | value 徽标盒宽 150px 容纳不下大字号「2 小时」，末行只剩「时」（如 tech-dark 64px 字号） | 保留，独立修复 backlog；不改旧几何/旧基线 |

## 后续修复任务（独立立项）

1. 先核对实际字体度量、value 徽标盒宽与字号策略；优先调整 `two_column_comparison` 的
   value 徽标宽度/字号上限（不静默删文案、不缩小到不可读）；
2. `before_after` 大数字预设下调整 value 内容区域/行高（与 P3 遗留 `bold-red × before_after` 一并评估）；
3. 修复后单独审查旧 48 组 hash、旧允许项与本清单变化，独立提交评审。
