# 旧版式文本几何历史问题修复记录

> 独立于 P0/P1 冻结内容的旧版式修复提交；对应 `docs/pptx-typography-layout-known-issues.md` 的 HIST-TYPO-1/2。
> 约束：不静默删除内容、不通过整体缩小版式字号规避、不随意调整旧允许项、旧 48 组基线 hash 保持不变。

## 修复 1：`bold-red × before_after` 文字区域重叠

- 原因：`beforeAfter` 的 value 文本框固定高 70px；`bold-red` 的 `scale.number=60pt` 实际行高约 96px，导致与下方 note 文字区域重叠。
- 修复：`src/shared/layouts.ts` 中 `valueH = max(70, round(scale.number * 96/72 * 1.2))`，note 位置 = `y + 78 + valueH + 10`；44pt 等小数字 valueH=70，noteY 保持原地（不改变原有基线页面；该版式不在旧 48 页集合中）。
- 复测：`tests/typography-layout.test.mjs` 校准全量 27×3 + 10 预设样张无 text_collision；P3-B 覆盖矩阵允许项移除 `before_after` 既有 overlap 记录（已解决，不再需要允许）。

## 修复 2：`two_column_comparison` 大字号 value 末行孤字

- 原因：value 徽标盒固定宽 150px；大字号预设（tech-dark / editorial-warm / bold-red / finance-clean）下「2 小时」换行末行只剩「时」。
- 修复：按 value 文本估算宽度，徽标宽度在 150–280px 自适应；超宽时仅对徽标值字号降档（最低 14pt），不缩正文、不删文案；无 value 的旧基线页面（旧 48 组包含此版式）路径保持不变，hash 不变。
- 复测：校准样张无 title_orphan；徽标宽度/字号调整后，旧 `two_column_comparison` 的框级 overlap 也不再复现：
  `tests/preset-samples.test.mjs` 的 `ALLOWED_FINDINGS` 清空、`tests/preset-coverage.test.mjs` 移除 `two_column_comparison` 允许项（仅保留既有 `agenda`/`quote` 结构）；旧 48 组 hash 仍未变。

## 验收

- `npx tsc --noEmit`；全量测试（含旧 48 hash / P3 样张 / P0 真实案例）通过；
- `npm run gate:style` / `gate:style:full`（56 L4）通过；
- `npm run verify`、`build --page-only` 通过；
- 历史问题清单中两项标记为已修复；`tests/typography-layout.test.mjs` 校准白名单清空，任何新文本几何问题必须直接通过修复或显式评审，不得默认加白。
