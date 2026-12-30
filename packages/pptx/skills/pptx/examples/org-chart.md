# org_chart 参数化版式示例

适用：3 层或 5 人以上、需要表达汇报关系/层级的组织架构/团队结构。
不适用：≤4 人简单平铺（用 `team_grid`）、并列要点（用 `three_column_cards`）、超过 12 节点或 3 层（拆页）。

```json
{
  "layout": "org_chart",
  "type": "content",
  "title": "区域运营组织架构",
  "params": {
    "items": [
      {
        "name": "陈静", "role": "总经理", "note": "区域运营",
        "children": [
          { "name": "李航", "role": "销售总监", "children": [{ "name": "王敏", "role": "华东经理" }, { "name": "赵磊", "role": "华南经理" }] },
          { "name": "周婷", "role": "运营总监", "children": [{ "name": "孙博", "role": "交付经理" }, { "name": "吴倩", "role": "客服经理" }] }
        ]
      }
    ]
  }
}
```

边界：单根；总节点 ≤12；深度 ≤3；`role`/`note` 可省略（会汇总 notes）。
错误：2 个根节点、13 节点/4 层、节点缺 `name` 都会被 `check`/`create` 拒绝，带字段路径返回，不静默截断。
