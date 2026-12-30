# pptx（PowerPoint · `.pptx` / `.pptm` / `.potx` / `.ppt` / `.odp` / `.otp`）

`pptx` 只做一件事：**打开一个演示文稿页面，页面上编辑，引擎只做校验 + 落盘**。

- **不做**无页面写：`pptx.apply` 只入队；没有页面直接 `command.page-unavailable`
  （唯一例外是 `pptx.create`）。
- **不做**按页加载：编辑模型始终是整份 deck，分片只发生在传输上。
- **不做**宿主职责：标签页、文件列表、dirty、另存为对话框。

| 项 | 值 |
| --- | --- |
| 包 | `@workstudio/plugin-pptx` `0.3.18` |
| 宿主契约 | `@work-studio/sdk` `^0.2.0` |
| 实现方案 | [`docs/pptx-design.md`](../../docs/pptx-design.md)（范围 / 契约映射 / 通讯 / 页面接缝 / 「先看再修」状态机 / 验收） |
| 未迁完的上游差异 | [`docs/genoffice-feature-gap.md`](../../docs/genoffice-feature-gap.md) §4（以自动审计为准） |

## 安装与启用

```jsonc
{
  "exports": { "./workstudio": "./dist/engine.js" },
  "workstudio": {
    "id": "pptx",
    "label": "PowerPoint 演示文稿",
    "pages": {
      "content": "dist/page/index.html",
      "settings": "dist/page/settings/index.html"
    },
    "claims": [{ "extensions": ["pptx", "pptm", "potx", "ppt", "odp", "otp"], "priority": 100 }],
    "skills": ["skills/pptx"]
  }
}
```

- 认领 `pptx pptm potx ppt odp otp`，priority 100；同一扩展名只能有一个插件生效。
- `.ppt`（ppt2pptx）与 `.odp/.otp`（odf2ooxml）是导入不是编辑：打开时转换到源文件旁的 `.pptx` 副本
  （同名副本已存在则复用，被占用则改名 `名称.imported.pptx`），之后只写副本，原文件永不被覆盖；
  `pptx.load` 的 `format` 为 `ppt` / `odp`，并带 `importRef` / `persisted` / `warnings`。
- 安装方式见主 [`README.md`](../../README.md#开发)；装完**重启 WorkStudio**。
- zip 里只有精简 `package.json` + `dist/`（`engine.js` / `seed.pptx` / `page`）+ `commands.json` + `api.*` + `skills/`；
  `dist/engine.js` 与 `dist/seed.pptx` 必须同级（`create` 用 `new URL('./seed.pptx', import.meta.url)` 找模板）。

## 命令（20 条）

| 命令 | 通道 | 用途 |
| --- | --- | --- |
| `pptx.guide` | 助手 | 三级命令目录（7 组 / 63 op：上游 75 条注册里暴露 62 条 + `editChart`） |
| `pptx.read` | 助手 | context / slide / notes / comments / charts / tables / theme / audit / find；有页面读 live |
| `pptx.locate` | 助手 | 在已打开页面里跳到搜索命中页，不重载 |
| `pptx.check` | 助手 | 风格清单 / outline 校验 / pages 对账 / 长度契约 / 几何审计 / 版面骨架 |
| `pptx.assets` | 助手 | 素材计划与入选记录：每页需要什么图、查询词、来源/许可、视觉确认 |
| `pptx.render` | 助手 | 页面已打开时渲染 PNG（隐藏目录 `.workstudio/tmp/pptx/<hash>/`） |
| `pptx.review` | 助手 | 提交视觉评审回执（需先 render 当前版本） |
| `pptx.insertImage` | 助手 | 插入图片（URL / `file://` / data URL），字节由插件解析 |
| `pptx.replaceImage` | 助手 | 替换图片元素内容（URL / `file://` / data URL） |
| `pptx.create` | 助手 | 新建（seed + `buildCreateOps`，或设计稿 `pages` → 字节） |
| `pptx.apply` | 助手 | 只入队，等页面 `ack` |
| `pptx.load` | 页面 | `{ name, size, hash, bytes }`：一次拿整份字节（>8 MB 走 `chunked`） |
| `pptx.save` | 页面 | 页面唯一落盘点 |
| `pptx.saveAs` | 页面 | `shell/native.saveFile` 的 token → 写工作区内目标 |
| `pptx.broadcast` | 页面 | 把本地已应用的 ops 广播给同 ref 的其他窗口（共享会话） |
| `pptx.attach` / `pending` / `report` / `detach` / `ack` | 页面 | 租约 5 min、心跳 15 s、请求超时 30 s |

写入链路与「先看再修」状态机：

```text
打开：pptx.load → openPptx + buildSlides → attach → 队列就绪
写入：pptx.apply → 页面 runTxn（一批一个 undo 步）→ pptx.save → ack
修图：assets → create → render → review（review 之后才能继续改同一版）
```

地址固定 `pptx/pptx/<action>`；根目录 `commands.json` 由 `scripts/gen-commands.mjs` 生成，
必须与引擎命令双向对齐。

## 数据与安全

- 字节只由页面产生：`pptx.save` / `pptx.saveAs`；引擎不直接改文件内容。
- 冲突检测：保存时 `baseHash` 不一致返回 `command.stale`；不做 watcher，不覆盖外部改动。
- 传输分片只影响 IPC，不影响编辑模型：2 MB/片、最多 3 个会话、空闲 30 s 回收。
- 上限（源码常量）：

| 约束 | 值 | 常量 |
| --- | --- | --- |
| 单文件（load / save） | 64 MB | `MAX_FILE_BYTES` |
| 单次提交 | 64 MB | `MAX_COMMIT_BYTES` |
| 租约 TTL | 5 min | `LEASE_TTL_MS` |
| 请求超时 | 30 s | `REQUEST_TIMEOUT_MS` |
| 另存范围 | 当前工作区内 | `ctx.fs` 边界，跨盘回 `denied` |

## 页面与设置

`plugin://pptx/content?ref=…`：先挂载编辑器壳，首帧后再 `openPptx + buildSlides`，期间 `host.ready()`
等待解析完成再 attach / 排队。同一内容 hash 再次打开时，启动屏显示上次缓存的第一页预览
（localStorage，容量有限，失败静默降级）。

`plugin://pptx/settings` 由插件自渲染，值存在 `plugins/pptx/settings.json`：

| 键 | 说明 | 生效点 |
| --- | --- | --- |
| `autoSave.on` / `autoSave.intervalSec` | 自动保存默认开关与间隔（5–600 秒） | `useAutoSavePref` 的全局默认 + 自动保存 tick；pill 改动经 `setAutoSavePref` 写回 |
| `newDocument.size` | 新建演示文稿的舞台尺寸（16:9 / 4:3） | 引擎 `pptx.create` 未显式给 `size` 时的默认值 |
| `locale` | 界面语言（`auto` 跟随系统） | `LocaleProvider` 初始语言 |

## 目录

```text
src/
├─ engine/index.ts     definePlugin：adapter + 19 命令 + events + lifecycle（单文件，同 docx）
├─ engine/{read,check,create,build,images,abi}.ts
├─ page/{main,host,channel,lease,env.d.ts,index.html}
├─ shared/             与页面共用的纯逻辑（deck / read / check / spec / ops / design / …）
├─ editor/             GenOffice Slides 整包（fork 常驻，改动只在接缝处；24 个无关文件由 sync-upstream 物化）
└─ tools/              op 目录（op-catalog.generated.ts 由 gen-op-catalog 生成）
scripts/{build,gen-commands,gen-op-catalog,gen-seed,verify}.mjs
benchmarks/run.mjs       5 / 8 / 12 / 24 / 36 页 benchmark（含 airy/dense 对比、字体回退/rhythm 指标）
benchmarks/quality.mjs   渲染成功率 / 字体回退 / 版式重复度指标（写 .report/quality.json）
benchmarks/large-deck.mjs 200 页 deck 基准（60 页 create + duplicateSlide 扩页，或 BENCH_LARGE_FIXTURE）
benchmarks/render.mjs    无头渲染 smoke：deck → 5 页 PNG（不依赖 WorkStudio 页面）
benchmarks/visual.mjs    版面骨架 smoke（可选；golden 在 benchmarks/golden/）
tests/*.test.mjs         引擎 / 页面接缝 / 素材 / 渲染 / 打印等测试
tests/harness.mjs        内存 fs + 假页面
assets/seed.pptx         create 的空白模板
skills/pptx/             SKILL.md / references/ / examples/
```

## 构建 / 测试

```bash
pnpm --filter @workstudio/plugin-pptx build      # op 目录 → engine.js + commands.json → 页面
pnpm --filter @workstudio/plugin-pptx typecheck
pnpm --filter @workstudio/plugin-pptx test       # 只读 / 无页面拒绝 / 页面队列 / CAS / lint
pnpm --filter @workstudio/plugin-pptx verify     # 上游同步检查 + i18n + 清单 / 对齐 / 旧面扫描 / 一次往返
pnpm --filter @workstudio/plugin-pptx bench      # 创建 benchmark + 质量指标（含 airy/dense）
pnpm --filter @workstudio/plugin-pptx bench:quality  # 只跑渲染成功率 / 字体回退 / rhythm
pnpm --filter @workstudio/plugin-pptx bench:large    # 200 页 deck 读取预算
pnpm --filter @workstudio/plugin-pptx render     # 无头渲染 PNG + review.md/json 到 benchmarks/.render/
pnpm --filter @workstudio/plugin-pptx visual     # 可选结构 smoke；不是质量指标；UPDATE_GOLDEN=1 可重写
```

## 限制与已知缺口

- 单文件 ≤ 64 MB（`load` / `save` 上限；`.ppt/.odp/.otp` 导入同样按 64 MB 输入上限；超限 `command.too-large`）。
  大文件只在**传输**上分片，没有「按页加载」。
- 外部修改不做 watcher：保存时用 `baseHash` 发现冲突 → `command.stale`。
- 另存为只写当前工作区内（`ctx.fs` 的边界），跨盘另存会回 `denied`。
- 观众窗口是独立的 Document PiP 窗口，可手动拖到第二显示器；自动全屏 / 交换显示器需要宿主提供 screen API。
- 上游差异以 `pnpm --filter @workstudio/plugin-pptx audit:upstream` 为准，逐项原因见迁移 checklist §3。

## 故障排查

| 症状 | 错误码 | 原因 | 处置 |
| --- | --- | --- | --- |
| 助手写入被拒 | `command.page-unavailable` | 页面没打开（`create` 除外天然允许） | 先打开 deck，等 `host.ready()` / `attach` 完成 |
| 保存报冲突 | `command.stale` | 文件被外部改过（`baseHash` 不符） | 重开页面拿新基线 |
| 超限打不开 | `command.too-large` | >64 MB | 拆分 / 压缩图片；插件不做按页加载 |
| 改到旧版本上 | `command.stale-index` | 引用旧的元素索引 | 重新 `pptx.read` 取最新索引 |
| 不能编辑 | `visual.blocking-open` | 当前页还没完成评审闭环 | 先 `render` → `review` |
| 评审被拒 | `visual.not-rendered` / `visual.stale-render` | 没渲染，或渲染后内容又变了 | 对当前版本重新 `pptx.render` |
| 评审被拒 | `visual.not-reviewed` / `visual.stale-review` | 没提交评审，或评审后又改了 | 重新 `pptx.review` |
| 评审只接受一部分 | `visual.partial-review` | 只评审了部分页面 | 补全页面再提交 |
| 另存被拒 | `denied` | 目标在工作区外 | 另存到当前工作区内 |

## 依赖与许可

页面层是 GenOffice Slides 的 fork（Apache-2.0，见 `NOTICE` 与 `vendor/genoffice/LICENSE`），
改动集中在接缝处，其余文件由 `pnpm --filter @workstudio/plugin-pptx sync:upstream` 物化。
插件代码 Apache-2.0。
