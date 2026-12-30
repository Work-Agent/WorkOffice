# render → review → deliver 示例

```text
ws pptx/pptx create file:///w/deck.pptx --plan "$PLAN" --pages "$PAGES" --style corporate-light --length 14
# 用宿主 open 打开 deck 页面后：
ws pptx/pptx render file:///w/deck.pptx
# read 返回的 pages[].ref 查看 PNG（至少封面/正文/数据/结尾）
ws pptx/pptx check file:///w/deck.pptx --audit true
ws pptx/pptx review file:///w/deck.pptx --round 1 --verdicts "$VERDICTS"
ws pptx/pptx check file:///w/deck.pptx --deliver true
```

`verdicts` 必须覆盖本次渲染的每一页：

```json
[
  { "page": 2, "severity": "blocking", "issue": "三栏卡片数字和说明挤在一起", "fix": { "kind": "geometry", "op": "setTransform" } },
  { "page": 0, "severity": "ok" }
]
```

有 blocking 时：`apply` 修 → 重新 `render` → 重新 `review`；`apply` 后未重评会被 `visual.stale-review` 拒绝。
`deliver` 返回的 `images` 清单用于写图注（`图源：<站点>《标题》`）。
