#!/usr/bin/env node
// PDF 上游覆盖审计：本地 packages/pdf 到底接了 vendor/genoffice/apps/pdf 的多少。
//
//   node packages/pdf/scripts/audit-upstream-coverage.mjs          # 打印摘要
//   node packages/pdf/scripts/audit-upstream-coverage.mjs --write  # 另写 .tmp-docs/pdf-upstream-coverage.md
//
// 判定口径（只看文件，不看印象）：
//   - 上游 renderer 每个文件：本地有没有**同名文件**（允许换目录）；
//   - 上游 main / preload：宿主进程能力，本地只有 page/engine 两层，一律视为未覆盖；
//   - 同名即视为"已接"，因为本地是重写而非 fork，文件名保持是刻意的。
//
// 输出的是"覆盖缺口"，不是结论：每一条要么补、要么在 docs 里写明"不做 + 原因"。

import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const UP = resolve(root, 'vendor/genoffice/apps/pdf/src')
const LOCAL = resolve(root, 'packages/pdf/src')
const WRITE = process.argv.includes('--write')
const OUT = resolve(root, '.tmp-docs/pdf-upstream-coverage.md')

if (!existsSync(UP)) {
  console.error('缺少 vendor/genoffice/apps/pdf；先跑 pnpm setup。')
  process.exit(1)
}

const walk = (dir, base = dir, out = []) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, base, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(relative(base, p).replaceAll('\\', '/'))
  }
  return out
}

const localFiles = walk(LOCAL)
const localNames = new Map()
for (const f of localFiles) localNames.set(basename(f), f)

/** 功能分组：先看路径，再看文件名。顺序即优先级。 */
const GROUPS = [
  ['ai', /^(renderer\/ai\/|renderer\/AiAskPopover\.|main\/ocr\.ts$)/, 'GenOffice AI 面板/工具'],
  ['view', /^(renderer\/(PdfPage|PdfThumb|OutlinePanel|LinkLayer|PasswordDialog|print|search|view-config|view-state|spread|keyNav|modal-dialog|icons|control)\.tsx?|renderer\/(heading-outline|date-format|file-bytes|open-document|page-probe)\.ts)$/, '查看器核心（本地已有对应实现）'],
  ['annot', /renderer\/(annotation-catalog|annotations|CommentsPanel|note-threads|note-margin-layout|NoteMargin|color-presets|color-runs|ColorPicker|DrawLayer|cutout|StampDialog|stamps|measure|MeasureScaleDialog)\b|renderer\/edit-ops\//, '标注 / 评论 / 墨迹 / 印章 / 测量'],
  ['form', /renderer\/(form-|FormLayer|FormDesignLayer|static-form-fill)/, '表单填写与设计'],
  ['sign', /renderer\/(CertSignDialog|cert-appearance|SignatureDialog|SignaturesDialog|signature-field|SignDropOverlay)|main\/(pdf-sign|pdf-signatures|signature-store|system-certificates|forge-native)/, '签名 / 证书'],
  ['redact', /renderer\/(redact-patterns|RedactionLayer|ProtectionDialog|protection-gate)|main\/(redaction|pdf-crypt)/, '脱敏 / 保护 / 加密'],
  ['textedit', /renderer\/(text-edit-preview|text-block|text-line|text-wrap|edit-state|doc-font)|main\/(text-edit|font-cmap|font-locate|font-subset)/, '文本编辑 / 原生字体子集'],
  ['write', /renderer\/(useAutosave|usePrintJob|PrintDialog|LinkDialog|AttachmentsPanel|bates|BatesDialog|compare-text|ComparePanel|PropertiesDialog|image-bake|ImageDialogs|ImageEditLayer|ocr-bake|ocr-layer|paper-sample)|^preload\/|main\/(save-pdf|atomic-write|export-images|pdf-shrink|blank-pdf|annot-delete|generated-output|pdf-attachments|form-text|image-edit|read-text|wasm-path|index|pdf-main)/, '写盘 / 导出 / 附件 / 对比 / 其它'],
]

function groupOf(file) {
  for (const [id, re, label] of GROUPS) if (re.test(file)) return { group: id, label }
  return { group: 'other', label: '未归类' }
}

const rows = []
for (const f of walk(UP)) {
  const name = basename(f)
  const local = localNames.get(name)
  const g = groupOf(f)
  rows.push({ upstream: f, name, local: local ?? null, ...g })
}

const byGroup = new Map()
for (const r of rows) {
  if (!byGroup.has(r.group)) byGroup.set(r.group, { label: r.label, total: 0, missing: [] })
  const e = byGroup.get(r.group)
  e.total++
  if (!r.local) e.missing.push(r.upstream)
}

const missingAll = rows.filter((r) => !r.local)
const lines = []
lines.push('# PDF 上游覆盖审计（自动生成）')
lines.push('')
lines.push('> 生成：`node packages/pdf/scripts/audit-upstream-coverage.mjs --write`')
lines.push('> 口径：上游文件在本地有没有**同名实现**（允许换目录）；`main/` `preload/` 属宿主进程，本地没有对应层。')
lines.push('')
lines.push(`上游 TS 文件 ${rows.length} · 本地已接 ${rows.length - missingAll.length} · 未覆盖 ${missingAll.length}`)
lines.push('')
lines.push('| 组 | 上游文件 | 未覆盖 | 说明 |')
lines.push('| --- | ---: | ---: | --- |')
for (const [id, e] of [...byGroup].sort((a, b) => b[1].missing.length - a[1].missing.length))
  lines.push(`| \`${id}\` | ${e.total} | ${e.missing.length} | ${e.label} |`)
lines.push('')
for (const [id, e] of [...byGroup].sort((a, b) => b[1].missing.length - a[1].missing.length)) {
  if (!e.missing.length) continue
  lines.push(`## ${id} · 未覆盖 ${e.missing.length}/${e.total}`)
  lines.push('')
  for (const f of e.missing.sort()) lines.push(`- \`${f}\``)
  lines.push('')
}

const text = lines.join('\n') + '\n'
process.stdout.write(text)
if (WRITE) {
  mkdirSync(dirname(OUT), { recursive: true })
  writeFileSync(OUT, text)
  console.error(`\nwrote ${relative(root, OUT)}`)
}
