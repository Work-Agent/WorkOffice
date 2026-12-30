# 模板改稿示例

```text
# 1. 宿主 copy 复制模板到新文件（字节级复制，保留母版/版式/图片/配色）
# 2. 打开副本页面
ws pptx/pptx read file:///w/new.pptx --what context
ws pptx/pptx guide file:///w/new.pptx --group text
ws pptx/pptx read file:///w/new.pptx --what slides
ws pptx/pptx apply file:///w/new.pptx --commands '[{"op":"findReplace","find":"旧标题","replace":"新标题"}]'
ws pptx/pptx apply file:///w/new.pptx --commands '[{"op":"setText","target":{"slide":0,"el":"e_3"},"text":"新文案"}]'
ws pptx/pptx render file:///w/new.pptx
ws pptx/pptx review file:///w/new.pptx --round 1 --verdicts '[{"page":0,"severity":"ok"}]'
ws pptx/pptx check file:///w/new.pptx --deliver true
```

要点：模板文件用 `create --templateRef` 或宿主 copy；编辑只在已打开页面里执行；
`apply` 每批 ≤200 条，一条被拒整批回滚；跨批结构修改重新 `read`。
