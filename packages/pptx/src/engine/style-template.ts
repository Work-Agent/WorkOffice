// ─── engine.style-template：解析 style: { template: <ref> }（P2-C） ────
//
// 引擎侧 I/O：读模板字节 → openPptx → collectTemplateEvidence（读取层事实）→
// extractStyleFromEvidence（纯函数角色推断）→ 返回内部 marker 对象，交给
// shared style-adapters / design.ts 的同步管线（provenance/extraction/校验）。
// 页面侧（同步 runCheck）收到的是已经预处理好的 marker（纯 JSON）。

import { openPptx } from '@genoffice/pptx-engine'
import { coded, messageOf } from './abi'
import { collectTemplateEvidence } from '../shared/style-extract-collect'
import { extractStyleFromEvidence } from '../shared/style-extract'
import {
  STYLE_TEMPLATE_MARKER,
  TEMPLATE_STYLE_MARKER,
  type StyleTemplatePayload,
  type TemplateStylePayload,
} from '../shared/style-adapters'
import { findStyleTemplate, parseStyleTemplateStore } from '../shared/style-templates'
import { validateStyleSpec } from '../shared/style-spec'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** 是否是未解析的 `style: { template: "<ref>" }` 输入（允许夹带其它键，记 ignored）。 */
export function isTemplateStyleRequest(input: unknown): input is Record<string, unknown> {
  return (
    isRecord(input) &&
    typeof input['template'] === 'string' &&
    input['template'].trim().length > 0 &&
    !(TEMPLATE_STYLE_MARKER in input) &&
    !('palette' in input) &&
    !('v' in input) &&
    !('preset' in input) &&
    !('name' in input)
  )
}

/**
 * 把 `{ template: ref }` 预处理成内部 marker `{ $templateStyle: payload }`；
 * 其他输入原样返回（不改变既有行为）。
 */
export async function resolveTemplateStyleInput(
  styleInput: unknown,
  readBytes: (ref: string) => Promise<Uint8Array>,
): Promise<unknown> {
  if (!isTemplateStyleRequest(styleInput)) return styleInput
  const templateRef = String(styleInput['template']).trim()
  let bytes: Uint8Array
  try {
    bytes = await readBytes(templateRef)
  } catch (error) {
    throw coded(
      'command.invalid',
      `模板风格提取失败：读取不到模板 ${templateRef} — ${messageOf(error)}`,
    )
  }
  let opened
  try {
    opened = await openPptx(bytes)
  } catch (error) {
    throw coded(
      'command.invalid',
      `模板风格提取失败：模板无法解析 ${templateRef} — ${messageOf(error)}`,
    )
  }
  const evidence = collectTemplateEvidence(opened)
  const extracted = extractStyleFromEvidence(evidence, { templateRef })
  const ignored = Object.keys(styleInput)
    .filter((key) => key !== 'template')
    .map((path) => ({ layer: 'template', path, reason: 'unknown field' }))
  const payload: TemplateStylePayload = {
    templateRef,
    spec: extracted.spec,
    confidence: extracted.confidence,
    inferenceNotes: extracted.inferenceNotes,
    record: extracted.record,
    ...(ignored.length > 0 ? { ignored } : {}),
  }
  return { [TEMPLATE_STYLE_MARKER]: payload }
}


/**
 * 解析 create/check 的 `style_template` 参数：从宿主设置读取 styleTemplates →
 * 按 id/name 解析（重名歧义/缺失/校验失败都报错，不静默回退）→ 返回内部 marker。
 */
export async function resolveStyleTemplateStyleInput(
  styleTemplateRef: string,
  styleInput: unknown,
  deps: { readBytes: (ref: string) => Promise<Uint8Array>; readTemplates: () => unknown },
): Promise<{ [STYLE_TEMPLATE_MARKER]: StyleTemplatePayload }> {
  const parsed = parseStyleTemplateStore(deps.readTemplates())
  const found = findStyleTemplate(parsed, styleTemplateRef)
  if (found.error) throw coded('command.invalid', found.error.message)
  const template = found.template!
  const validation = validateStyleSpec(template.style)
  if (validation.errors.length > 0)
    throw coded(
      'command.invalid',
      `style_template「${template.name}」校验失败：${validation.errors
        .map((issue) => `${issue.path}: ${issue.message}`)
        .join('；')}`,
    )
  if (isTemplateStyleRequest(styleInput))
    throw coded('command.invalid', 'style_template 与 style: { template } 不能同时使用')
  const notes: string[] = []
  if (found.migrated)
    notes.push(`风格模板「${template.name}」由旧 IPC styleSkill 只读迁移生成（原数据保留）`)
  const payload: StyleTemplatePayload = {
    template,
    ...(styleInput !== undefined ? { styleInput } : {}),
    ...(notes.length > 0 ? { notes } : {}),
  }
  return { [STYLE_TEMPLATE_MARKER]: payload }
}
