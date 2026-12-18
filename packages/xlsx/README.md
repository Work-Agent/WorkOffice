# xlsx（Excel · `.xlsx` / `.xlsm` / `.xltx` / `.xls` / `.xlsb` / `.ods` / `.ots` / `.csv` / `.tsv`）

`xlsx` 只做一件事：**打开一个工作簿，页面上读写它，字节由引擎产生**。

- **不做**多工作簿 / 多标签：一个页面一个 ref。
- **不做**宿主职责：文件列表、dirty、新建流程、保存对话框。
- **不做**无页面写：`apply` 在无租约时只能走引擎网关，`objects` 这类需要页面的 op 直接拒绝。

| 项 | 值 |
| --- | --- |
| 包 | `@workstudio/plugin-xlsx` `0.3.18` |
| 宿主契约 | `@work-studio/sdk` `^0.2.0` |
| 实现方案 | [`docs/xlsx-design.md`](../../docs/xlsx-design.md)（范围 / 契约映射 / fork 策略 / 通讯 / 引擎改造 / 验收） |

已实现：契约、单文件守卫、编辑器、wasm 流式打开、保存 / 另存 / 分块保存、自动保存、崩溃恢复副本、
agent 读与写（`apply` / `create`）、CSV 会话与编码写回、旧版工作簿导入（`.xls/.xlsb/.ods/.ots` → 同目录 `.xlsx` 副本）。

## 安装与启用

```jsonc
{
  "exports": { "./workstudio": "./dist/engine.js" },
  "workstudio": {
    "id": "xlsx",
    "label": "Excel 表格",
    "pages": {
      "content": "dist/page/index.html",
      "settings": "dist/page/settings/index.html"
    },
    "claims": [
      { "extensions": ["xlsx", "xlsm", "xltx", "xls", "xlsb", "ods", "ots"], "priority": 100 },
      { "extensions": ["csv", "tsv"], "priority": 90 }
    ],
    "skills": ["skills/xlsx"]
  }
}
```

- 主认领 `xlsx / xlsm / xltx / xls / xlsb / ods / ots`（priority 100）；`csv / tsv` 单独一条 priority 90——`.csv` 可双击打开、
  编辑并保存回同一个文件（引擎把 CSV 物化成临时 XLSX 基线，保存时按源方言写回文本：
  分隔符 / 行尾 / BOM 原样保留）。
- `.xls/.xlsb/.ods/.ots` 是导入不是编辑：读或打开时由 wasm 引擎 `convert_workbook`（calamine）转换到同目录
  `.xlsx` 副本（同名副本已存在则复用，被占用则改名 `名称.imported.xlsx`），之后读写与保存都落副本，原文件不改。
- `.tsv` 是支持的，方言由扩展名决定（`engine/ref.ts` 的 `TSV_EXTS`）。
- 安装方式见主 [`README.md`](../../README.md#开发)；zip 自包含，装完**重启 WorkStudio**。
- 宿主零改动：`ctx.origin`、脏态、语言通道都不依赖，页面身份用 `attach` 发放的租约令牌区分。

## 命令（6 条）

| 命令 | 通道 | 用途 |
| --- | --- | --- |
| `xlsx.guide` | 助手 | 56 条 op 目录（cells 12 / structure 10 / sheets 6 / objects 28） |
| `xlsx.read` | 助手 | `context/sheets/range/formulas/find/audit/layout/format`，只读不写盘；结果首行带 hash/size 基线令牌 |
| `xlsx.locate` | 助手 | 在已打开工作簿里定位单元格 / 区域，不重载 |
| `xlsx.create` | 助手 | 单文件新建（`sheets/rows/csv`）：目标必须不存在、父目录已存在 |
| `xlsx.apply` | 助手 | 一批命令（≤200）：有租约 → 事件 + `pending/ack`，页面事务后保存；无租约 → 网关展开写盘 |
| `xlsx.page` | 页面 | 页面通道：只读 op + `save*` / `saveAs` + `attach` + `pending/ack` + `draft*` + `report/detach` |

写入链路：

```text
xlsx.apply → (有租约) 事件 → Univer 事务 → save → ack
           → (无租约) 网关展开 → planCellEditsToXlsx → ctx.fs.write（锁 + baseHash）
```

## 数据与安全

- 读走 `xlsx.read`；写只经引擎产字节后 `ctx.fs.write`（带锁 + `baseHash`），页面不直接写盘。
- 加密工作簿（CFB / OLE2）：识别后由页面密码框收口令，`officecrypto-tool` 解密到**内存**只读打开；
  保存 / 另存 / `apply` 一律明确拒绝，不静默降级。
- 上限（全部来自源码常量）：

| 约束 | 值 | 位置 |
| --- | --- | --- |
| 无 wasm 时整份字节回退读 | 64 MB | `DEFAULT_MAX_BYTES` |
| 分块保存阈值 | >8 MB 走 `saveBegin/saveChunk/saveCommit` | 引擎保存路径 |
| 一批 `apply` | 200 条 | 引擎入口 |
| `read` 返回行数 | 默认 200，上限 2 000 | `read.ts` |
| `layout` / `format` | 500 行 / 100 列 / 200 合并区 / 2 000 单元格 | `read-layout.ts` |
| CSV 导入单文件 | 默认 64 MB（设置可调 1–256） | `csv.importLimitMb` |
| 租约心跳 | 15 s | 页面通道 |

## 页面与设置

`?ref=` 启动 → `@sheets/main`（GenOffice Sheets 渲染层）+ `__xlsxPlus` 桥；主题跟随 `shell/appearance`；
15 s 租约心跳。打开用 wasm `open` 元数据 + `read_range` 只读可视区；wasm 缺失时回退整份字节（≤64 MB）。

`plugin://xlsx/settings` 由插件自渲染，值存在 `plugins/xlsx/settings.json`：

| 键 | 说明 | 生效点 |
| --- | --- | --- |
| `autoSave.on` / `autoSave.intervalSec` | 自动保存默认开关与间隔（5–600 秒） | `useAutoSavePref` 的全局默认 + 自动保存 tick |
| `calcMode` | 计算模式（自动 / 手动） | 打开工作簿时 `setManualCalculation`；Ribbon「计算选项」的改动会写回 |
| `locale` | 界面与公式语言（`auto` 跟随系统；共 23 种） | `LocaleProvider` 初始语言 + `applyUniverLocale` |
| `csv.importLimitMb` | Data ▸ 导入 CSV 的单文件上限（默认 64 MB，1–256） | `desktopApi.getCsvImportLimit()` → 导入流程 |
| `csv.sanitizeFormulas` | 导出/保存 CSV 时给公式前缀（`=`/`+`/`@`）的文本加 `'`，默认关 | `serializeActiveSheetCsv` 的 `sanitizeFormulas` |

设置页与编辑器共用 `src/shared/settings.ts` 的默认值与归一化（`normalizeSettings` 收敛脏值）。

## 构建 / 测试

```bash
pnpm --filter @workstudio/plugin-xlsx build
pnpm --filter @workstudio/plugin-xlsx typecheck
pnpm --filter @workstudio/plugin-xlsx test     # 需要先 build
pnpm --filter @workstudio/plugin-xlsx verify   # 契约 + 清单 + 编辑器 fork 漂移检查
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

host 还需要一个 C 链接器（build script / proc-macro 要在 host 上链接）：

```bash
# 没有 MSVC 时（本仓开发机的实际路径）：
mise install rust@1.99.1
mise exec rust@1.99.1 -- rustup toolchain install 1.99.1-x86_64-pc-windows-gnu
mise exec rust@1.99.1 -- rustup target add wasm32-wasip1 --toolchain 1.99.1-x86_64-pc-windows-gnu
winget install --scope user --id BrechtSanders.WinLibs.POSIX.UCRT   # mingw-w64（UCRT）

export PATH="<winlibs>/mingw64/bin:$PATH"
export RUSTUP_TOOLCHAIN=1.99.1-x86_64-pc-windows-gnu
node scripts/build-wasm.mjs
node scripts/fetch-wasm.mjs --file dist/xlsx-engine.wasm --update-lock
```

有 MSVC（Visual Studio Build Tools）时不用切 gnu：默认的 `x86_64-pc-windows-msvc` host
直接编 wasm 即可。

> **改 lock 的规矩**：`sha256` / `size` 必须指同一份产物，而且那份产物要么能由仓库源码复现，
> 要么能证明就是发布包里的那一份（`url` + `zipEntry` + 包内 `dist/xlsx-engine.json` 自证）。
>
> 2026-12-13 重锚：pin 升到 `f444c55a`（引擎新增 chunks/filter/formula_dependencies/
> index_scheduler/preload_ranges/shared_strings/valueless_cells），按源码重编为
> `2a36a39c…`（7,359,561 字节）。协议版仍是 1，`smoke.mjs` 与 `verify` 均通过。
> 这份产物还没进发布包，所以 lock 暂时不带 `url`/`zipEntry`：`auto` 先按 sha256 命中
> `.cache/` 缓存，否则回退到 `build-wasm` 从源码编；发布包一旦包含它，再把 url/zipEntry
> 补回来并复核 sha256。

产物：

```text
dist/engine.js                 definePlugin（Node ESM，SDK 与网关已 bundle）
dist/xlsx-engine.wasm          wasm 引擎（open / read_range / recalc_cells）
dist/xlsx-engine.json          产物自证（体积 / sha256 / 导出面）
dist/page/**                   ?ref= 页面
dist/seed.xlsx                 空白工作簿模板
commands.json / api.json / api.d.ts
```

## 限制与已知缺口

完整清单（含其它插件与宿主缺口）：→ [`docs/genoffice-feature-gap.md`](../../docs/genoffice-feature-gap.md)

| 项 | 内容 |
| --- | --- |
| 加密工作簿 | 只能只读打开；保存 / 另存 / `apply` 明确拒绝 |
| 旧版工作簿导入 | `.xls/.xlsb/.ods/.ots` 在首次读/打开时于同目录生成 `.xlsx` 副本；只读命令也会物化副本 |
| CSV 存回原编码的剩余情形 | UTF-16 LE/BE 已按源编码回写；legacy（GB18030 等）仍统一 UTF-8 |
| 超大工作簿 | 排序 / 移动区域不可用，筛选可用；自动填充禁止流式区域 |
| 透视表布局编辑 | 紧凑布局 / 多表头行 / 分组 / 计算字段 / 值在行轴 → 不支持，提示去 Excel 刷新 |
| 合并工作簿 | 插件页没有文件对话框（宿主未提供 `openFile`），目前只能拖拽 |
| CSV 多表 / 格式 / 合并 / 对象 | 不支持：这类 op 整批拒绝并提示另存为 `.xlsx` |
| 页面关闭确认 | 不弹保存确认，依赖自动保存与恢复副本 |
| 注册表发布 | `pnpm pack:plugins` 后由 `scripts/write-registry-entry.mjs` 写条目，归 WorkStudio 安装器管理 |

## 故障排查

| 症状 | 错误码 | 原因 | 处置 |
| --- | --- | --- | --- |
| 助手写入被拒 | `command.page-unavailable` | op 需要页面（如 `objects`）但工作簿没打开 | 先打开文件拿到租约，或改用无页面可执行的 op |
| 页面通道报错 | `lease.missing` / `lease.busy` | 没有租约 / 另一页面持有租约 | 重开页面；同时开两份只会有一个持有租约 |
| 保存报冲突 | `command.stale` | `baseHash` 不一致，文件被外部改过 | 重开工作簿，不要重试 |
| 打开报引擎不可用 | `engine.unavailable` | wasm 没就位且没有回退路径 | `node scripts/ensure-wasm.mjs`；或 `XLSX_ENGINE_WASM=off` 走整份字节 |
| 打开要求口令 | `command.password-required` | 加密工作簿 | 口令只在页面输入，且之后只能只读 |
| op 不支持 | `command.unsupported` | 多表 / 格式 / 合并 / 对象 op 落在 CSV 会话 | 另存为 `.xlsx` 再操作 |
| 超过大小上限 | `command.too-large` | 单文件或一批命令超限 | 见「数据与安全」的上限表 |
| 写超时 | `command.timeout` | 页面 30 s 内没回执 | 检查页面是否卡住 / 是否有遮罩对话框 |

## 依赖与许可

GenOffice 走 `vendor/genoffice` submodule + 构建期物化（`build/sheets/src`）；`src/editor` 只保留
97 个改过的文件（fork 漂移由 `pnpm --filter @workstudio/plugin-xlsx fork:check` 检查）。
wasm 引擎由上游 Rust 源码 + `rust/xlsx-engine/wasm.rs` 覆盖层构建，产物指纹记在 `wasm.lock.json`。
第三方许可证见 `NOTICE` 与 `vendor/genoffice/LICENSE`；插件代码 Apache-2.0。
