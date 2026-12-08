# pptx（PowerPoint · `.pptx`）

WorkStudio SDK 文档页插件：完整 GenOffice Slides 编辑器跑在 `plugin://pptx/content?ref=…` 页面里，
引擎只做"校验 + 落盘"，助手写一律经页面队列。

- **打开**：页面一次 `pptx.load` 拿整份字节（不分块、不流式）；先挂载编辑器壳，
  首帧后再 `openPptx + buildSlides`，期间 `host.ready()` 等待解析完成再 attach/队列；
  同一内容 hash 再次打开时，会把上次缓存的第一页预览显示在启动屏（localStorage，
  容量有限，失败静默降级）
- **保存**：页面 `savePptx(opened)` 产整份字节 → `pptx.save`（`baseHash` CAS + 包校验 + 写盘）
- **助手写**：`pptx.apply` 只入队 → 页面 `runTxn`（一批一个 undo 步）→ 保存 → `ack`
- **无页面**：`apply` 直接 `command.page-unavailable`；唯一例外是 `pptx.create`

## 设置页

`plugin://pptx/settings`（`dist/page/settings/index.html`）由插件自渲染，值存在 `plugins/pptx/settings.json`：

| 键 | 说明 | 生效点 |
| --- | --- | --- |
| `autoSave.on` / `autoSave.intervalSec` | 自动保存默认开关与间隔（5–600 秒） | `useAutoSavePref` 的全局默认 + 自动保存 tick；pill 改动经 `setAutoSavePref` 写回 |
| `newDocument.size` | 新建演示文稿的舞台尺寸（16:9 / 4:3） | 引擎 `pptx.create` 未显式给 `size` 时的默认值 |
| `locale` | 界面语言（`auto` 跟随系统） | `LocaleProvider` 初始语言 |

## 命令（15 条）

| 命令 | 助手 | 作用 |
| --- | --- | --- |
| `pptx.guide` | ✅ | 三级命令目录（7 组 / 75 op） |
| `pptx.read` | ✅ | context / slide / notes / comments / charts / tables / theme / audit / find；有页面读 live |
| `pptx.check` | ✅ | 风格清单 / outline 校验 / pages 对账 / 长度契约 / 几何审计 / 版面骨架 |
| `pptx.assets` | ✅ | 素材计划：每页需要什么图、已有/缺失、有没有图注 |
| `pptx.render` | ✅ | 页面已打开时渲染 PNG（落在 deck 同目录 `-pN.png`） |
| `pptx.create` | ✅ | 新建（seed + `buildCreateOps`，或设计稿 `pages` → 字节） |
| `pptx.apply` | ✅ | 只入队，等页面 `ack` |
| `pptx.load` | — | `{ name, size, hash, bytes }` |
| `pptx.save` | — | 页面唯一落盘点 |
| `pptx.saveAs` | — | `shell/native.saveFile` 的 token → 写工作区内目标 |
| `pptx.attach` / `pending` / `report` / `detach` / `ack` | — | 租约 5 min、心跳 15 s、请求超时 30 s |

地址固定 `pptx/pptx/<action>`；根目录 `commands.json` 由 `scripts/gen-commands.mjs` 生成，必须与引擎命令双向对齐。

## 目录

```text
src/
├─ engine/index.ts     definePlugin：adapter + 15 命令 + events + lifecycle（单文件，同 docx）
├─ engine/{read,check,create,build,images,abi}.ts
├─ page/{main,host,channel,lease,env.d.ts,index.html}
├─ shared/             与页面共用的纯逻辑（deck / read / check / spec / ops / design / …）
├─ editor/             GenOffice Slides 整包（fork 常驻，改动只在接缝处）
└─ tools/              op 目录（op-catalog.generated.ts 由 gen-op-catalog 生成）
scripts/{build,gen-commands,gen-op-catalog,gen-seed,verify}.mjs
benchmarks/run.mjs     8 / 12 / 24 页 benchmark（warning 阈值 0）
benchmarks/render.mjs  无头渲染 smoke：deck → 5 页 PNG（不依赖 WorkStudio 页面）
benchmarks/visual.mjs  版面骨架 smoke（可选；golden 在 benchmarks/golden/）
tests/{engine.test.mjs,harness.mjs}
assets/seed.pptx       create 的空白模板
skills/pptx/           SKILL.md / design.md / spec.md
```

## 构建 / 测试

```bash
pnpm --filter @workstudio/plugin-pptx build      # op 目录 → engine.js + commands.json → 页面
pnpm --filter @workstudio/plugin-pptx typecheck
pnpm --filter @workstudio/plugin-pptx test       # 32 个用例：只读 / 无页面拒绝 / 页面队列 / CAS / lint
pnpm --filter @workstudio/plugin-pptx verify     # 清单 / 对齐 / 旧面扫描 / 一次往返
pnpm --filter @workstudio/plugin-pptx bench      # 8 / 12 / 24 页 benchmark；warning 阈值为 0
pnpm --filter @workstudio/plugin-pptx render     # 无头渲染 PNG + review.md/json 到 benchmarks/.render/
pnpm --filter @workstudio/plugin-pptx visual     # 可选结构 smoke；不是质量指标；UPDATE_GOLDEN=1 可重写
```

产物：

```text
dist/
├─ engine.js        exports['./workstudio']
├─ seed.pptx
└─ page/            ?ref= 页面
```

## 打包 / 安装

```bash
pnpm pack:pptx                              # release/pptx-0.3.6.zip (+ .sha256)
pnpm install:plugins --only pptx            # 复制到宿主插件目录（重启生效）
```

zip 里只有 `package.json`（精简清单）+ `dist/`（engine.js / seed.pptx / page）+ `commands.json` +
`api.*` + `skills/`；不含源码、node_modules、测试。`dist/engine.js` 与 `dist/seed.pptx` 必须同级
（`create` 用 `new URL('./seed.pptx', import.meta.url)` 找模板）。

## 限制

- 单文件 ≤ 64 MB（`load` / `save` 上限；超限 `command.too-large`，不分块）
- 外部修改不做 watcher：保存时用 `baseHash` 发现冲突 → `command.stale`
- 另存为只写当前工作区内（`ctx.fs` 的边界），跨盘另存会回 `denied`
