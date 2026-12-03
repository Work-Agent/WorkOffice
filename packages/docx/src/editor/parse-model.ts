// 解析入口：引擎 parse + 我们自己的展示期修补（都是一次性的、可回退的小改动）。
//
//   - `repairHfVmlCanvasPictures`：页眉/页脚 VML 画布（v:group）里的图片与
//     文本框按画布坐标修正（上游 hfImages() 把无单位长度当 pt）；
//   - `repairBodyVmlTextboxInsets`：正文 VML 文本框的 `v:textbox inset`
//     （上游正文路径没读，退回默认内边距会把标题挤折行、挤出固定框）；
//   - `repairVmlCharAnchoredIndent`：字符锚点（`mso-position-horizontal-relative:char`）
//     的图形要跟着宿主段落的首行缩进平移（上游只给了组内坐标）。
//   - `withWpsNormalSpacing`：插件设置 `normalSpacing: 'wps'` 时，把缺
//     `w:pPrDefault` 的 styles.xml 补成"声明过默认段落间距"，不再套 Word 内置
//     Normal（段后 8pt / 1.15），与 WPS 的排版一致。
//
// 两个修补都只在解析期生效：样式补丁只动 styles.xml，`document.xml` 未变，
// 所以 `internal.originalBytes` 换回原始字节后，保存/校验的偏移完全一致。

import { parseDocx } from '@genoffice/docx-engine'
import { repairHfVmlCanvasPictures } from './hf-vml-canvas'
import { repairBodyVmlTextboxInsets } from './vml-txbx-insets'
import { repairVmlCharAnchoredIndent } from './vml-anchor-indent'
import { withWpsNormalSpacing } from './wps-normal-spacing'

export type ParsedDocxModel = Awaited<ReturnType<typeof parseDocx>>

export interface ParseModelOptions {
  /** 缺 `w:pPrDefault` 的文档按 WPS 的段落默认值排版（插件设置 normalSpacing） */
  wpsNormalSpacing?: boolean
}

export async function parseDocxModel(
  bytes: Uint8Array,
  options: ParseModelOptions = {},
): Promise<ParsedDocxModel> {
  const repacked = options.wpsNormalSpacing ? withWpsNormalSpacing(bytes) : null
  const parsed = await parseDocx(repacked ?? bytes)
  // 样式补丁不能跟着保存写回文件：原字节只改了 styles.xml，document.xml 的
  // 索引位置不变，换回原始字节不影响 patch-save
  if (repacked) parsed.internal.originalBytes = bytes
  repairHfVmlCanvasPictures(parsed, bytes)
  repairBodyVmlTextboxInsets(parsed)
  repairVmlCharAnchoredIndent(parsed)
  return parsed
}
