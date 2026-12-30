# 素材、图片与视觉评审交付

## 素材计划

写 pages 之前先列每页需要什么素材；每页至少写：

- `role`：hero / support / background / icon / chart / table / none；
- `aspect`：1:1 / 4:3 / 16:9 / full-bleed；
- `source`：brand / local / search / generate / none；
- `mustHave`：缺了这张图，这页还成不成立；
- `fallback`：none 时改用什么构图（大数字/色块/引用/纯排版）。

规则：品牌资产、本地文件优先，其次生成/公开素材；没有真图就不要放图，改用排版/色块/图形/大数字，不要用灰块或无关 stock photo 凑数；图片必须与页面结论相关；记录来源与许可，品牌/客户素材不跨用户复用。

`ws pptx/pptx assets <ref> --pages ... --style ...` 返回每页 `requiresImage / images / missing / hasCaption / queries / warnings`；`queries` 来自页面 `imageQueries`（camelCase，与 `image` 同级）。`missing: true` 且有 queries 时按顺序找图：

```text
web_search({ query })                 # 1. 先找文章页（topic 类主题用 site 限定权威站）
browser_open / browser_extract        # 2. 从文章抽图：alt 当图注，pageUrl 当来源
web_image_search({ query, site })     # 3. 文章抽不到才用图片搜索
read(<候选缩略图>)                    # 4. 先看候选，选定后看全尺寸
```

带 `★` 的偏好站点优先；没有 `★` 也可用，图注写清站点。三种方式都拿不到就改用无图版式，不要带缺图 create，更不要编 URL。

## 图片规则

`image` 四种来源：本地文件（相对 deck 目录/`file://`/绝对路径）、网络图片（≤20MB，插件下载带 SSRF 限制）、内联 `data:image/...`（小图标可以，大图别用）、没有真图就不放图（版式自动退回无图变体，如 `cover_split_image` → `cover_split_color`，不画灰块）。`image_grid` 用 `images` 数组（2–4 个），`items[].title` 作图注；其他版式用单张 `image`。有图时补 `imageCaption`/`footnote`，否则 check 报素材 warning。图片按 cover 居中裁剪、永不拉伸；裁掉超过一半会 warning。

硬规则：

1. 图片 URL 只能来自两处：图片搜索/浏览器抽取的候选，或用户明确给的路径；不得凭记忆写图库 URL。
2. 有图页必须真的看过：先看候选缩略图选图，再看全尺寸确认水印/模糊/裁切；`visionAvailable=false` 时不得把候选放进有图页，直接改无图版式并说明。
3. 看图用 `read`，不要用文字猜；markdown/alt 只能当筛选线索。
4. `check --audit` 通过不等于视觉检查通过；没 render/没看图只能说“已完成，未做视觉核对”。
5. 图注必须带来源（`图源：<站点>《标题》`）；网图只适用于内部使用。

## 插入/替换图片（已打开 deck）

```text
ws pptx/pptx insertImage file:///w/a.pptx --slide 0 --image "https://…/a.jpg" \
  --box '{"x":"0px","y":"0px","cx":"1280px","cy":"480px"}' --fit contain
ws pptx/pptx replaceImage file:///w/a.pptx --slide 2 --element e_ab12 --image "assets/p02.jpg"
```

- `image` 接受 URL / `file://` / 相对 deck 目录路径 / data URL；网络图由插件下载（SSRF 与 20MB 限制）。
- `box` 数字是 EMU，也可写 `"640px"`/`"5cm"`；不传就居中占画布 80%；`fit:"contain"`（默认）按比例内接不拉伸，`fit:"fill"` 填满可能变形。
- 元素 id 用 `read --what slides` 取；插入后微调用 `apply`（`setTransform`/`setPictureSrcRect`）。不要用 `addPicture` op 塞 base64。

## 先 check 再 create / 四个卡口

```text
check --plan ... --pages ... --style ... --quality true
check --pages ... --style ... --length "12"
create --ref <新文件> --plan ... --pages ... --style ... --length "12"
open <ref> → render <ref> → read <返回的 page.ref>
check --audit
review --verdicts '[...]' → apply（有阻断项时）→ 重新 render + review
check --deliver true
```

- `visual` 未定 + 有图版式 → create 记 warning；`strictAssets:true` 时拒绝；
- `visual` 为 `web`/`stock` 时，页面图片必须来自 `assets --pick`，否则 `asset.unverified`；
- `pick` 里 `visionApproved` 不是 `true` → `asset.unconfirmed`；
- 未 render 就 review → `visual.not-rendered`；apply 后未重评就 deliver → `visual.stale-review`。

`pick` 每项带 `source`（local/brand/web/stock/generated/graphic/provided，缺省按 visual 与图片地址推断）与 `license`（如 `CC BY 4.0`/`internal only`）；`web`/`stock` 图必须有 `domain` + `pageUrl`。`length` 可传 `"12"`、`"10-14"`、`"15分钟"` 或 `{mode:"pages",targetPages:12}`；用户指定页数时必须传，create 会拒绝与契约不符的页数；未给时按场景默认并在回复说明。

渲染产物默认落工作区隐藏目录 `.workstudio/tmp/pptx/<8位hash>/pNN.png`（`out:"beside"` 才写 deck 旁 `-render/`）；这些文件不进资源树，不要用 open 打开；`read` PNG 得到图像本身，用返回的 `pages[].ref`，不要拼路径。

## 视觉评审（非像素 diff）

1. `render` 出 PNG，至少看封面、一页正文、一页数据、结尾；
2. 按 6 条评审：标题是观点不是主题；一页只有一个结论；文字密度不过高；有明确视觉焦点（图/图表/大数字/色块）；图片/图表与结论相关且裁切合理；版式有节奏不连续复制；
3. 用 `review` 提交问题清单（`page` 0-based，覆盖本次渲染每一页；`severity`: `ok`/`polish`/`blocking`）：

```json
{ "round": 1, "verdicts": [
  { "page": 2, "severity": "blocking", "issue": "三栏卡片数字和说明挤在一起", "fix": { "kind": "geometry", "op": "setTransform" } },
  { "page": 0, "severity": "ok" }
] }
```

回执绑定当前 deck 版本：`apply` 后字节变了必须重新 render+review；`deliver` 拒绝无回执/回执过期/仍有 blocking/渲染页未覆盖/网络素材缺出处，并返回 `images` 清单——回复里的图注按它写（`图源：<站点>《标题》`），不要自行重述来源。

`fix.kind`：`geometry`/`text`/`color` 用 apply 微调；`structure` 回 outline/pages 重写该页，不要硬用 apply 堆形状。机械规则：只有 blocking 触发 apply；`warning` 是建议不触发重写；最多两轮，两轮后仍有 blocking 就停止报告。不要为“让 diff 通过”改页面，也不要因“看起来没变”跳过评审。
