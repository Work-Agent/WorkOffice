# WorkStudio Office 插件

四个 WorkStudio SDK 文档页插件 `docx` / `xlsx` / `pptx` / `pdf`，加一个不认领扩展名的搜索插件 `search`。
页面层复用 GenOffice
的 renderer、engine 与操作层，宿主侧只接 `window.workStudio.command` / `subscribe` /
`onUpdate`：写一律是命令，页面不在场就不写。

## 怎么读这份文档

| 你想…… | 去这里 |
| --- | --- |
| 装插件 / 打包 / 发版 | 本文件的「开发」「打包 / 安装」「发布」 |
| 看某个插件能做什么、不做什么 | 各包 README（下表）——「定位与边界」「限制与已知缺口」 |
| 排障：某个错误码是什么意思 | 各包 README 的「故障排查」 |
| 接宿主 / 写新插件 | 各包 README 的「安装与启用」（manifest 契约）+ [`docs/architecture.md`](./docs/architecture.md) |
| 改架构 / fork 策略 / 迁移顺序 | [`docs/architecture.md`](./docs/architecture.md) 与各插件 design 文档 |

整体架构、GenOffice 源码分层、Office 功能解构与封装方式：

→ [`docs/architecture.md`](./docs/architecture.md)

各包 README 统一骨架：定位与边界 / 安装与启用 / 命令（含通道）/ 数据与安全 / 构建 / 限制 /
故障排查 / 依赖与许可。

各插件的实现方案（范围 / 契约映射 / 通讯 / 页面接缝 / 验收）：

| 插件 | 包 README | 方案 |
| --- | --- | --- |
| docx | [`packages/docx`](./packages/docx/README.md) | [`docs/docx-runtime.md`](./docs/docx-runtime.md) · [`docs/docx-comm-protocol.md`](./docs/docx-comm-protocol.md) |
| xlsx | [`packages/xlsx`](./packages/xlsx/README.md) | [`docs/xlsx/xlsx-design.md`](./docs/xlsx/xlsx-design.md) |
| pptx | [`packages/pptx`](./packages/pptx/README.md) | [`docs/pptx-design.md`](./docs/pptx-design.md) |
| pdf  | [`packages/pdf`](./packages/pdf/README.md) | [`docs/pdf-design.md`](./docs/pdf-design.md) |
| search | [`packages/search`](./packages/search/README.md) | —（复用各插件解析代码） |

**功能缺口**（对照上游：哪些功能根本还没有入口，卡在哪，要不要等宿主）→
[`docs/genoffice-feature-gap.md`](./docs/genoffice-feature-gap.md)（docx §3 / pptx §4 / xlsx §5 / pdf §6 / 宿主壳 §7）

**SDK / 宿主阻塞清单**（哪些确实做不了、哪些可以用替代路径、哪些是文档口径过期）→
[`docs/host-sdk-blockers.md`](./docs/host-sdk-blockers.md)

**优化方案**（分插件缺口明细 + 优化流程 SOP + 批次排期 + 闸门 + 度量 + 工作单模板）→
[`docs/genoffice-optimization-plan.md`](./docs/genoffice-optimization-plan.md)

## 插件

| 包 | id | 页面 | 说明 |
| --- | --- | --- | --- |
| `@workstudio/plugin-docx` | `docx` | GenOffice Docs 编辑器 fork | 完整编辑器 + 块命令引擎：12 个命令（`guide` / `read` / `locate` / `create` / `apply` / `load` / `save` + 租约 `attach` / `pending` / `report` / `detach` / `ack`）、54 条 op（含批注 / 脚注 / 页眉页脚 / 页面设置 / 样式 / 水印）；有页面走编辑器事务，无页面走块级 XML 切片；打开 `.doc/.dot` / `.odt/.ott` / `.hwp/.hwpx` 时分别经 `doc2docx` / `odf2ooxml` / `hwp2docx` 转为同名 `.docx` 副本，编辑只写副本 |
| `@workstudio/plugin-xlsx` | `xlsx` | GenOffice Sheets 页面层 + `__xlsxPlus` 桥 | 单工作簿、命令 + 租约令牌；wasm 流式打开，保存/另存/自动保存/恢复副本，agent 读与写；`.xls/.xlsb/.ods/.ots` 经 wasm `convert_workbook` 导入为同名 `.xlsx` 副本 |
| `@workstudio/plugin-pptx` | `pptx` | GenOffice Slides 编辑器 fork | 20 个命令（11 助手 + 8 页面通道 + 1 广播）、63 条 op（7 组，上游 75 条注册里暴露 62 条 + `editChart`）；打开一次 `load`（>8 MB 走分片）、保存一次 `save`，助手写经页面队列（无页面即拒，只 `create` 例外）；`.ppt` / `.odp/.otp` 经 `ppt2pptx` / `odf2ooxml` 导入为 `.pptx` 副本；`assets → create → render → review` 构成"先看再修"状态机 |
| `@workstudio/plugin-pdf` | `pdf` | PDF.js 查看器 + GenOffice 版面重建 + 页面侧编辑 | `pdf.read`（context / outline / pages / text / blocks / tables / forms / find，可选 `ocr:true`）、`pdf.convert`（PDF → docx / pptx / xlsx，pdf2docx 管线）、`pdf.apply`（页操作 / 表单 / Bates / 属性）、`pdf.load` / `pdf.chunk` / `pdf.saveCopy`；标注 / 表单 / 页操作 / 属性 / 脱敏编辑并另存副本；渲染、大纲、搜索、打印、文本导出；查看器内置中英文离线 OCR |

> 四个插件都用 `claims` 认领扩展名并设 `priority: 100`：`docx/docm/dotx/doc/dot/odt/ott/hwp/hwpx`、
> `xlsx/xlsm/xltx/xls/xlsb/ods/ots`（另有一条 priority 90 的 `csv/tsv`）、`pptx/pptm/potx/ppt/odp/otp`、`pdf`。同一扩展名只能有一个插件生效。

配套的 `search` 插件通过 WorkStudio 的「搜索文件内容」检索普通文本和四种 Office 格式。
首次搜索构建本地内存索引，后续只重新读取变化的文件。结果使用已保存内容，点击可定位原文。
扫描 PDF 的 OCR 由 PDF 插件按需执行。助手启用 `search` 技能后共用同一索引
（[`packages/search/README.md`](./packages/search/README.md)）。

> 插件入口统一是 `definePlugin`（`export const workstudio = ...`），不注册 codec / presenter /
> sidecar，也没有 `ura.page` / `window.extension`。旧 URA 代际与历史 `*-pro` 包已删除，
> 历史文档已随代际删除。

## 仓库结构

```text
packages/
├─ docx/                      # id: docx
│  └─ src/{engine,page,plugin,shared,editor,tools}
├─ xlsx/                      # id: xlsx
│  └─ src/{engine,page,shared,editor,editor-shared,tools}
├─ pptx/                      # id: pptx
│  └─ src/{engine,page,shared,editor,tools}
├─ pdf/                       # id: pdf
│  └─ src/{engine,page,shared,viewer}
├─ vendor/genoffice/          # submodule：sparse checkout 的 GenOffice 源码
scripts/
├─ setup-genoffice.mjs        # 拉取 / 稀疏化 GenOffice
├─ install.mjs                # 装到 WorkStudio 插件目录
├─ pack.mjs                   # 产出 release/<id>-<version>.zip + sha256
└─ write-registry-entry.mjs   # 写 PluginRegistry 的 plugins/<id>.json
docs/                         # 架构与各插件方案（architecture / docx-* / xlsx-design / pptx-design / pdf-design）
```

`workstudio.id` 与目录名一致（`docx` / `xlsx` / `pptx` / `pdf`）；每个包的
`skills/<id>/SKILL.md` 随 zip 分发。XLSX / PPTX 的 `src/editor` 是从 GenOffice 对应
renderer fork 的页面层，`workstudio-host.ts` 是唯一的宿主适配层。

## 开发

```bash
pnpm setup          # sparse checkout GenOffice + 安装依赖
pnpm typecheck      # 四个文档插件和搜索插件
pnpm build          # 插件的 engine + 页面 bundle
pnpm test           # 各包 tests/
pnpm verify         # 清单 / 产物 / 静态命令 / 旧面残留
pnpm verify:readme  # 各包 README 与 commands.json / package.json 不漂移
pnpm gates          # 上面五步按 CI 的顺序连跑（推 main / PR 跑的就是这五步）
```

单独构建、验证与测试：

```bash
pnpm build:docx && pnpm verify:docx && pnpm test:docx
pnpm build:xlsx && pnpm verify:xlsx && pnpm test:xlsx
pnpm build:pptx && pnpm verify:pptx && pnpm test:pptx
pnpm build:pdf  && pnpm verify:pdf  && pnpm test:pdf
```

打包 / 安装：

```bash
# 生成四个可安装 zip（release/<id>-<version>.zip + .sha256 + .manifest.json）
pnpm pack:plugins
pnpm pack:docx                     # 只打一个（--only docx）

# 开发用：直接安装到当前用户的插件目录
pnpm install:plugins               # 只有一个运行档时自动选；有两个会要求 --profile
pnpm install:dev                   # 明确装进开发档（WorkStudio Dev）

# 随 WorkStudio 源码构建的内置插件目录（仅开发/内置分发）
pnpm install:builtin

# 一致性体检：源码 → dist → 各运行档的安装副本 → release 包
pnpm doctor
```

WorkStudio 新插件机制：

- **zip**：一个 zip 只装一个插件；WorkStudio 负责下载、校验 sha256 并安装。
- **本地目录**：在 WorkStudio 设置 → 插件中填绝对路径，原地加载，不复制；
  适合开发。
- zip / 本地目录安装后都需要**重启 WorkStudio**才会装载。
- zip 自包含，不执行 `npm install`；构建产物只包含 `package.json` 与 `dist/`。
- `pnpm install:plugins` 直接复制到 `installed/` 是开发快捷方式；需要来源、卸载和安装状态时，用 WorkStudio 设置 → 插件添加本地目录或 zip。
- 运行档（profile）有两份且互不可见：正式档 `WorkStudio`、开发档 `WorkStudio Dev`。
  WorkStudio 开发档里跑的是另一份安装副本 —— 装到正式档里看着成功，应用里却还是旧副本，所以
  `install.mjs` 现在会打印目标路径，两个档都在时必须显式 `--profile`。

### 产物指纹与版本

`dist/` 与 `release/` 都在 `.gitignore` 里，光看文件名、chunk 名或版本号都**不能**
判断应用里跑的是哪份代码（入口 chunk 名随 `rollupOptions.input` 变，比如
`index-*.js` → `content-*.js`，那只是改名）。唯一口径是每个插件构建时写下的
`dist/build.json`：

```json
{ "version": "<package.json 的 version>", "repoCommit": "<本仓库 HEAD>", "dirty": false,
  "vendorCommit": "…", "vendorUsed": false,
  "distHash": "<dist 内容 sha256>", "builtAt": "…" }
```

- 只有**全量构建**写 `build.json`；`--engine-only` / `--shared-only`（测试入口）不写，
  否则跑一次测试就把“这份 dist 是哪份源码”的答案改掉了。
- `pnpm pack:*` 会拒绝版本不一致、脏树（`--allow-dirty` 可放行本地包）、
  `distHash` 对不上的产物，并写 `release/<id>-<version>.manifest.json` 记录 zip 的 sha256 与指纹。
- `pnpm doctor` 一次比对四处指纹，任一不一致退出码非 0。

## 发布

四个文档插件和 `search` 共用**同一个版本**和**同一个 tag**：
所有 `packages/*/package.json` 的 `version` 必须与根 `package.json` 一致，也要与 tag 一致
（`v<version>` 或 `<version>`，短 tag `0.3` 也接受）。

```bash
git tag v0.3.18
git push origin v0.3.18
```

`.github/workflows/release.yml` 会：

1. 校验 tag 与所有插件版本一致；
2. 拉取 `vendor/genoffice`，`pnpm install --frozen-lockfile`，装 `wasm32-wasip1`；
3. typecheck / build / test / verify；
4. 生成 `release/<id>-<version>.zip` 与 `.sha256`，逐个校验 zip 内容（入口、页面、技能、最小清单）；
5. 把 zip 与 sha256 挂到 GitHub Release；
6. 用 PluginRegistry App token 写入 `plugins/{docx,xlsx,pptx,pdf}.json`，
   `npm run validate` 后开 PR（`release/office-plugins-<version>`）。

需要的仓库配置：`REGISTRY_APP_PRIVATE_KEY`（secret）与 `REGISTRY_APP_CLIENT_ID`
（secret 或 variable），GitHub App 需对 `Work-Agent/PluginRegistry` 有 contents / pull_requests 写权限。

本地生成注册表条目（预演）：

```bash
REGISTRY_DIR=../PluginRegistry \
REPO_URL=https://github.com/Work-Agent/WorkOffice \
RELEASE_BASE_URL=https://github.com/Work-Agent/WorkOffice/releases/download/v<version> \
node scripts/write-registry-entry.mjs            # 可加 --only docx,xlsx
```

安装入口归 WorkStudio 管理；本仓库只负责产出自包含的插件 zip、校验值与注册表条目。

仓库只有一条 workflow（`.github/workflows/release.yml`）：

- 推 `main` / PR / 手动触发：只跑闸门（typecheck / build / verify / verify:readme / test），
  环境和发版是同一条 `ubuntu-latest`，环境问题在合并前就暴露，不再等到打 tag 才发现；
- 推 tag：闸门跑过之后再校验 tag、打包、发 Release、写 PluginRegistry。

本地提交前请自行跑 `pnpm gates`（和 CI 同序），需要发布包时再加 `pnpm pack:plugins`。

### CI 环境约定

CI 跑在 `ubuntu-latest`，本机开发大概率是 Windows/macOS —— 两边差异（系统字体、
路径形态、盘符、本机工具）是本仓库最常见的“本地绿、CI 红”。所以：

- 测试不要隐式依赖宿主的资源。需要字体/外部工具的用例先探测环境，有能力时做严格断言，
  没有时报明确的 skip 原因（例：`packages/pdf/tests/engine.test.mjs` 的文本插入用例，
  要嵌入一个覆盖插入文字的字体，PDF 插件在运行期解析系统字体）。
- 确实需要装东西才能覆盖的（现在是 DejaVu + Noto CJK 字体，给 PDF 文本插入测试用），
  就写进 workflow 的安装步骤，不要只靠 runner 镜像自带。
- 不要在测试/脚本里写死本机绝对路径；路径一律用 `node:path` / `pathToFileURL` 拼，
  不要用字符串前缀猜 `file://` 的形态（Windows 的盘符 URL 和 POSIX 不同）。
- 改完等 `main` 上的 CI 绿了再打 tag。上一次发版的失败（v0.3.11 的 Windows 绝对路径，
  v0.3.14 的 PDF 字体）都是这一类，最终都靠“CI 上也跑一遍”才被抓住。

## 运行时约束

- 页面字节只由页面命令写回（`<id>.save`）；宿主与 agent 都不直接写字节；
- 模型修改必须走 GenOffice 的操作层（PPTX `runTxn`、XLSX gateway/Univer mutation、DOCX transaction）；
- XLSX 保存使用完整 `planCellEditsToXlsx` 参数，不能调用会丢字段的旧包装；
- PPTX 保存后重新 `openPptx(bytes)`，刷新元素 id 与字节锚点；
- 页面不依赖 AI 包；XLSX / PPTX 的 AI 代码已删除。
- 插件清单用 `exports['./workstudio']` + `workstudio.id` / `pages.content` / `pages.settings` / `claims`；
  一个 zip 只包含一个 `package.json`，且不携带依赖。

## 插件设置页

四个文档插件都声明 `workstudio.pages.settings`（`dist/page/settings/index.html`），
宿主在「设置 → 插件」里给出配置入口，页面地址是 `plugin://<id>/settings`：

| 插件 | 入口 | 设置项 |
| --- | --- | --- |
| docx | `plugin://docx/settings` | 自动保存与间隔、拼写检查、批注作者名、新建纸张/方向/页边距、度量单位、纸张配色、界面语言 |
| xlsx | `plugin://xlsx/settings` | 自动保存与间隔、计算模式、界面与公式语言 |
| pptx | `plugin://pptx/settings` | 自动保存与间隔、新建幻灯片尺寸、界面语言 |
| pdf | `plugin://pdf/settings` | 默认缩放/侧栏、按文件自动保存阅读状态、界面语言 |

约定：

- 值落在宿主 `plugins/<id>/settings.json`，页面通过 `<id>/settings` 资源的 `set` 命令写入（浅合并）；
- 默认值与归一化写在插件自己的 `src/shared/settings.ts`，设置页与编辑器共用，脏值在读取时收敛；
- 编辑器里的开关（AutoSave pill、度量单位、计算模式等）会写回同一份设置，两个入口不漂移；
- 主题 / AI 凭证 / 代理等宿主级配置不进插件设置页。

## 已知边界

- DOCX 仍需定期同步 GenOffice Docs 上游，并补齐部分 WorkStudio 系统命令；
- DOCX 旧版 `.doc/.dot`、ODF `.odt/.ott`、HWP `.hwp/.hwpx` 是导入而不是直接编辑：打开时转换到源文件旁的 `.docx` 副本
  （同名副本已存在则直接使用；被占用时改名为 `名称.imported.docx`），后续保存只写副本，
  原文件永不被覆盖；也没有 `.docx → .doc` 导出；
- PPTX 观众窗口是独立的 Document PiP 窗口，可手动拖到第二显示器；自动全屏/交换显示器需要宿主提供 screen API；
- XLSX：`xlsx` 走 wasm 流式打开（`meta + range`），无 wasm 时回退整份字节（≤64 MB）；页面关闭不弹保存确认，依赖自动保存与恢复副本。
  认领 `xlsx / xlsm / xltx / xls / xlsb / ods / ots`（旧格式导入为同目录 `.xlsx` 副本），以及独立一条 priority 90 的 `csv / tsv`：`.csv` 可双击打开、编辑、保存回同一个文件
  （引擎把 CSV 物化成临时 XLSX 基线，保存时按源方言写回文本：分隔符 / 行尾 / BOM 原样保留）；
  不支持多表、格式、合并、对象——这类 op 整批拒绝并提示另存为 `.xlsx`。
- PDF：查看器和助手均支持离线 OCR。`pdf.read {ocr:true, what:"find"}` 返回可打开并高亮的原文位置；
  `pdf.convert` 把 PDF 导出为 docx / pptx / xlsx（本地 pdf2docx 管线）。

## 文档维护

- 各包 README 是**该插件的唯一权威说明**：主 README 只留总览与跨插件约定，不再重复命令细节。
- 新增 / 改名命令先跑 `pnpm gen:commands`（或各包的 `gen:commands`），再改 README。
- README 里的数字必须来自源码常量，并在括号里写上常量名，便于失效时定位。
- `pnpm verify:readme` 会断言 README 与代码不漂移：命令名存在于 `commands.json`、包名存在、
  `claims` 扩展名齐全、版本号与 `package.json` 一致、`pnpm --filter` 调用的脚本真实存在。
  发布前与本文件一起跑。

## 许可

插件代码 Apache-2.0；GenOffice 源码与引擎遵循其 Apache-2.0 许可，见
`NOTICE` 与 `vendor/genoffice/LICENSE`。
