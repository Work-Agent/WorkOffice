# 示例：读取、搜索与 OCR 栏名

用户请求：在扫描验收单中查找「设备编号」并给出位置。

```bash
# 1. 先看元数据、页数、文本层与 OCR 可用性
ws pdf/pdf read file:///w/验收单.pdf --what context

# 2. 扫描页按栏名查找（find 必须给 page 或 fromPage）
ws pdf/pdf read file:///w/验收单.pdf \
  --what find --ocr true --fromPage 1 --mode field --query '设备编号'

# 3. 如需普通文本搜索，核对 complete 与 scanned/total
ws pdf/pdf read file:///w/验收单.pdf --what find --query 'QL-820' --fromPage 1
```

报告要点：

- `field.status=recognized` 时才报告 `field.value`。
- `field.status=unrecognized` 时写「第 N 页 · 设备编号：未能识别，需人工核对」，不改写成「空缺/空白/未填写」。
- 未读完或 `complete:false` 时说明已覆盖页范围。
- 需要打开原文时，用宿主 `open` 工具原样传入结果的 `locator`。
