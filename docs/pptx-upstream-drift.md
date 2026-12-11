# PPTX 上游漂移清单（自动生成）

> 生成命令：`node packages/pptx/scripts/audit-upstream-drift.mjs`
> 基准：`vendor/genoffice @ f6c2358c`
>
> 只列「上游新增、本地没有」的代码行，已排除 AI / 宿主适配噪声。
> 每条结论请写进下表最右列（移植 / 有意不跟 + 原因）。

| 文件 | 上游新增行 | 样例 | 处置 |
| --- | ---: | --- | --- |
| `App.tsx` | 376 | `import { mergeBroadcastUpdate, mergeSlideUpdate, setDeckRefresh } from`<br>`import {`<br>`type AnchorRect,`<br>`import {` | 宿主（共享会话/AI 入口）；其余已对齐 |
| `styles.css` | 206 | `/* Pen slots stack a 28px glyph over the stroke bar: 58px in a 40px ba`<br>`.ribbon-compact .ink-pen-slot {`<br>`flex-direction: row;`<br>`width: auto;` | 部分：最近色/笔槽已移植；余为紧凑 Ribbon 样式，待分诊 |
| `components/Ribbon.tsx` | 85 | `import {`<br>`defaultNewSlideSize,`<br>`isPortrait,`<br>`matchSlideSizePreset,` | AI 入口 + 最近色会话（会话已移植） |
| `image-loader.ts` | 45 | `/** Slide media is cross-origin: without CORS a canvas that draws it i`<br>`const LAZY_METAFILE_RE = /^genoffice-slide-media:.*[?&]mime=image%2F(?`<br>`const lazy = LAZY_METAFILE_RE.exec(url)`<br>`if (!m && !lazy) return null` | 不做（宿主用 data URL，无懒加载 metafile） |
| `file-actions.ts` | 42 | `import { modelSaveAsName } from './file-naming'`<br>`import {`<br>`exportVideo,`<br>`type VideoExportOptions,` | 视频导出已移植；余为 AI 命名（宿主） |
| `components/RibbonHomeTab.tsx` | 36 | `IconAiBeautify,`<br>`IconAiFactCheck,`<br>`IconAiImage,`<br>`onAiPreset,` | AI 入口 + 字体滚动窗口（已移植） |
| `components/FindReplaceDialog.tsx` | 26 | `* changed slides refresh.`<br>`import React, { useEffect, useRef, useState } from 'react'`<br>`import type { SlideUpdate } from '../../shared/ipc'`<br>`/**` | 宿主（共享会话 SlideUpdate） |
| `components/AudienceView.tsx` | 17 | `import { mergeBroadcastUpdate } from '../../shared/slide-update'`<br>`import { setImageSource } from '../image-loader'`<br>`setImageSource(img, u)`<br>`window.slidesApi.onDeckChanged?.(({ slides: all, order }) => {` | 宿主（共享会话） |
| `konva-adapter.ts` | 14 | `'\u534e\u6587\u6977\u4f53': "STKaiti, 'Kaiti SC', KaiTi, serif",`<br>`'\u534e\u6587\u5b8b\u4f53': "STSong, 'Songti SC', SimSun, serif",`<br>`'\u534e\u6587\u4e2d\u5b8b': "STZhongsong, STSong, 'Songti SC', SimSun,`<br>`'\u534e\u6587\u884c\u6977': "STXingkai, 'Xingkai SC', KaiTi, serif",` | 已移植（JPEG 容差 16、华文系字体） |
| `zoom-actions.ts` | 14 | `import { tryMergeSlideUpdate } from '../shared/slide-update'`<br>`import type { GetLayoutsResult, SectionInfo, SlideUpdate } from '../sh`<br>`/** The deck after a reply; refetched whole when the reply names a sli`<br>`async function mergedDeck(current: RenderSlide[], update: SlideUpdate)` | 宿主（共享会话） |
| `slide-actions.ts` | 12 | `import { mergeSlideUpdate } from '../shared/slide-update'`<br>`ctx.setSlides((slides) => mergeSlideUpdate(slides, r))`<br>`ctx.setSlides((slides) => mergeSlideUpdate(slides, r))`<br>`ctx.setSlides((slides) => mergeSlideUpdate(slides, r))` | 宿主（共享会话） |
| `components/ribbon-shared.tsx` | 10 | `/** Ask the model for a name, then open Save As with it prefilled */`<br>`onNameWithAi: () => void`<br>`/** Export as images (one JPG per page, hidden slides skipped) */`<br>`/** Export as video (MP4 of the show, hidden slides skipped) */` | 视频/JPG 已移植；余为 AI 命名（宿主） |
| `index.html` | 7 | `<!-- script-src 'wasm-unsafe-eval': harfbuzzjs text shaping; media-src`<br>`<meta`<br>`http-equiv="Content-Security-Policy"`<br>`content="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; sty` | 不做（无 harfbuzz；CSP 由宿主负责） |
| `keyboard-actions.ts` | 6 | `if (mod && !e.altKey && !e.shiftKey && (e.key === 'k' \|\| e.key === '`<br>`if (editing \|\| inField \|\| selectedIds.length === 0) return`<br>`e.preventDefault()`<br>`ctx.openAskPopover()` | AI（Ctrl+K Ask）不做 |
| `components/CutoutDialog.tsx` | 5 | `import { useEscOverlay } from '../esc-overlay'`<br>`import { setImageSource } from '../image-loader'`<br>`useEscOverlay(true)`<br>`setImageSource(img, dataUrl)` | 已移植（useModalDialog 无障碍）。 |
| `placeholder-nav.ts` | 5 | `import { mergeSlideUpdate } from '../shared/slide-update'`<br>`const first = firstPlaceholderId(`<br>`r.slides.find((s) => s.partPath === r.order[r.index])?.nodes ?? [],`<br>`)` | 宿主（共享会话） |
| `components/ExportVideoDialog.tsx` | 4 | `import { useEscOverlay } from '../esc-overlay'`<br>`useEscOverlay(true)`<br>`<div className="modal export-video-dialog" onClick={(e) => e.stopPropa`<br>`<h2>{t('appExportVideoTitle')}</h2>` | 已移植（无障碍 transform） |
| `components/PrintDialog.tsx` | 3 | `if (alive) setPrinters(list)`<br>`.catch(() => undefined)`<br>`printDevice === PRINT_SYSTEM_DIALOG` | 已移植（4/9、顺序、宿主能力探测） |
| `components/SlideShowView.tsx` | 3 | `const snapped = window.slidesApi.setShowFullScreen?.(true) ?? Promise.`<br>`void snapped`<br>`.catch(() => {})` | 部分：全屏走宿主；自动第二屏见 host plan |
| `export-render.tsx` | 3 | `* Reuse a single offscreen root page by page, grabbing each page as it`<br>`* deck never sits in memory at once.`<br>`* Render each page to base64 (without the data: prefix), in the reques` | 已移植（PNG/JPG） |
| `clipboard-actions.ts` | 2 | `import { mergeSlideUpdate } from '../shared/slide-update'`<br>`ctx.setSlides((slides) => mergeSlideUpdate(slides, r))` | 宿主（共享会话） |
| `show-actions.ts` | 2 | `import { mergeSlideUpdate } from '../shared/slide-update'`<br>`ctx.setSlides((current) => mergeSlideUpdate(current, r))` | 宿主（共享会话） |
| `style-actions.ts` | 2 | `import { mergeSlideUpdate } from '../shared/slide-update'`<br>`ctx.setSlides((current) => mergeSlideUpdate(current, r))` | 宿主（共享会话） |
| `action-context.ts` | 1 | `openAskPopover: () => void` | AI（AskPopover）不做 |
| `app-constants.ts` | 1 | `export const FIT_WIDTH = 1280` | 已对齐 |
| `components/gallery-previews.tsx` | 1 | `} from '../../../../../packages/pptx-engine/src/smartart-layout'` | 不做（上游用 monorepo 相对路径，我们用包导出） |
| `insert-presets.ts` | 1 | `import type { SmartArtLayout } from '../../../../packages/pptx-engine/` | 不做（上游用 monorepo 相对路径，我们用包导出） |
| `text-warp.ts` | 1 | `mctx.fontKerning = 'normal'` | 已移植（编辑态 fontKerning） |

共 28 个文件、930 行待分诊。
