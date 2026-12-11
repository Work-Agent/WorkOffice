# xlsx（P3：流式打开 + 保存 + agent 写）

单个 `.xlsx` 工作簿的 WorkStudio 新框架插件（`@work-studio/sdk`）。
P3 做到：**契约、单文件守卫、编辑器、wasm 流式打开、保存 / 另存 / 分块保存、自动保存、
崩溃恢复副本、agent 读与写（`apply` / `create`）**。只剩清理与发布（P4）。

## 现在有什么

| 层 | 内容 |
| --- | --- |
| 清单 | `claims: xlsx/xlsm/xltx`（priority 100）、`pages.content` / `pages.settings`、`skills: ["skills/xlsx"]` |
| resources.xlsx | `ls/find/grep` 恒空；`read` 返回单条 `{locator:'xlsx:file', …}` |
| `xlsx.guide` | 56 条 op 目录（四组：cells 12 / structure 10 / sheets 6 / objects 28） |
| `xlsx.read` | `context / sheets / range / formulas / find / audit / layout / format`；`layout` 读合并区/行高/列宽，`format` 读字体/填充/边框；wasm 优先、TS 兜底 |
| `xlsx.apply` | 一批命令（≤200）：有页面进 Univer 事务（op 级令牌），无页面网关展开后写盘；`objects` 需页面 |
| `xlsx.create` | 单文件新建：`sheets/rows/csv`，目标必须不存在、父目录已存在 |
| `xlsx.page` | 页面通道：只读 op + `save*` / `saveAs` + `attach` 令牌 + `pending/ack` + `draft*` + `report/detach` |
| 页面 | `?ref=` 启动 → `@sheets/main`（GenOffice Sheets 渲染层）+ `__xlsxPlus` 桥；主题跟随 `shell/appearance`；15 s 租约心跳 |
| 打开 | wasm `open` 元数据 + `read_range`：只读可视区，不读整份字节；wasm 缺失时回退整份字节（≤64 MB） |
| 保存 | 页面交保存请求或整份字节 → 引擎先 `recalc_cells` 再 `planCellEditsToXlsx` 产字节 → `ctx.fs.write`（锁 + `baseHash`）；>8 MB 走 `saveBegin/saveChunk/saveCommit` |
| 另存 | `shell/native.saveFile` 签 `save:` token → 引擎写新文件，通道随之指向新 ref |
| 自动保存 | 默认值与间隔来自插件设置；AutoSave pill 改动写回 `plugins/xlsx/settings.json` |
| agent 写 | `apply`：有租约 → 事件 + `pending/ack`，页面执行事务并保存；无租约 → 引擎展开写盘 |
| 崩溃恢复 | 编辑器写恢复副本到插件数据目录；下次打开页面显示「恢复 / 丢弃」条幅 |
| 依赖 | GenOffice 走 `vendor/genoffice` submodule + 构建期物化（`build/sheets/src`）；`src/editor` 只有 125 个改过的文件 |

宿主零改动：`ctx.origin`、脏态、语言通道都不依赖，页面身份用 `attach` 发放的租约令牌区分。

## 设置页

`plugin://xlsx/settings`（`dist/page/settings/index.html`）由插件自渲染，值存在 `plugins/xlsx/settings.json`：

| 键 | 说明 | 生效点 |
| --- | --- | --- |
| `autoSave.on` / `autoSave.intervalSec` | 自动保存默认开关与间隔（5–600 秒） | `useAutoSavePref` 的全局默认 + 自动保存 tick |
| `calcMode` | 计算模式（自动 / 手动） | 打开工作簿时 `setManualCalculation`；Ribbon「计算选项」的改动会写回 |
| `locale` | 界面与公式语言（`auto` 跟随系统） | `LocaleProvider` 初始语言 + `applyUniverLocale` |

设置页与编辑器共用 `src/shared/settings.ts` 的默认值与归一化（`normalizeSettings` 会收敛脏值）。

## 构建 / 测试

```bash
pnpm --filter @workstudio/plugin-xlsx build
pnpm --filter @workstudio/plugin-xlsx typecheck
pnpm --filter @workstudio/plugin-xlsx test     # 需要先 build
pnpm --filter @workstudio/plugin-xlsx verify
```

## wasm 引擎怎么来的（固定版本，不再靠本地 cargo）

引擎产物只有一份真源：**`wasm.lock.json`**（`url` + `sha256` + `size` + `compile.rustc`）。
构建时 `scripts/ensure-wasm.mjs` 按 `XLSX_ENGINE_WASM` 决策：

| 模式 | 行为 |
| --- | --- |
| `auto`（默认） | 先按 lock 取产物（`.cache/<sha256>.wasm` → lock 的 url → npm 包），拿不到再用 Rust 源码编译 |
| `fetch` | 只取固定产物，不编译 |
| `build` | 只用 Rust 源码编译（上游 vendor 引擎 + `rust/xlsx-engine/wasm.rs` 覆盖层） |
| `off` | 不处理，页面回退「读整份字节」模式 |

`XLSX_REQUIRE_WASM=1`（或 `--require`）时，两条路都失败就构建失败——CI 必须开，不允许静默发降级包。

```bash
node scripts/ensure-wasm.mjs                 # 就位（日常）
node scripts/fetch-wasm.mjs --refresh         # 强制重新下载固定产物
node scripts/fetch-wasm.mjs --file <wasm> --update-lock   # 换了引擎版本后重新锚定
node scripts/build-wasm.mjs                   # 只编译（需要 cargo）
```

注意：编译必须用 `wasm.lock.json → compile.rustc` 那个版本（现在 1.99.1）。
Rust 1.100.0 起 `wasm32-wasip1` 会链接 `crt1-reactor.o`（自带 `_initialize`），和
`rust/xlsx-engine/wasm.rs` 里显式导出的 `_initialize` 撞 `duplicate symbol`，cargo 直接报错。
**同一版本编译出的字节可复现**：vendor `f6c2358c` + rustc 1.99.1 → `sha256 8d700c38…`
（与 `release/xlsx-0.3.{4,7}.zip` 里的 `dist/xlsx-engine.wasm` 逐字节相同）。

> **改 lock 的规矩**：`sha256` / `size` / `url` 必须指同一份产物，而且那份产物要能被
> 仓库自己的源码复现。历史上曾经把 `url` 指向 v0.3.9 包里的 `af4308…`（6972792 字节），
> 但那份来自不同的依赖集、vendor `f6c2358c` 编不出来，于是每台机器都会报
> 「wasm 与 wasm.lock.json 的固定 sha256 不一致」。现在 lock 回到可复现的 `8d700c…`
> 并指向 `v0.3.7` 的发布包；若日后拿到 v0.3.9 的 zip（或换了引擎源码），
> `node scripts/fetch-wasm.mjs --file <wasm> --update-lock` 之后**记得把 `url` 一起改**。

产物：

```text
dist/engine.js                 definePlugin（Node ESM，SDK 与网关已 bundle）
dist/xlsx-engine.wasm          wasm 引擎（open / read_range / recalc_cells）
dist/xlsx-engine.json          产物自证（体积 / sha256 / 导出面）
dist/page/**                   ?ref= 页面
dist/seed.xlsx                 空白工作簿模板
commands.json / api.json / api.d.ts
```

## 安装到本机 WorkStudio

```bash
node scripts/install.mjs --only xlsx
```

或在 WorkStudio 设置 → 插件添加本地目录。重启后打开工作区里的 `.xlsx`。

## 下一步

| 阶段 | 内容 |
| --- | --- |
| P1 | fork 收敛：`src/editor` 只放改过的页面文件，其余回落 vendor；接回 Univer 编辑器 |
| P2 | 写通路：`page {op:'save'/'saveAs'/'saveBegin'…}`、自动保存、恢复副本 |
| P3 | agent 面：`apply` / `create` + 页面租约执行 + 令牌分级 |
| P4 | 注册表发布 |
| P5 | CSV：导入导出接线（**C1**）+ 原生 CSV 会话（**C2**：`claims` 加 `csv`，物化 XLSX 基线，保存写回同方言文本）；TSV 与编码写回留给 C3 |

方案与取舍见仓库 `docs/xlsx-design.md`；CSV 补充方案见 [`docs/xlsx-csv.md`](../../docs/xlsx-csv.md)。
