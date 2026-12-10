// 与 GenOffice PDF/search 共用同一份大小写折叠：长度保持，命中偏移可直接回贴
// 到原文。上游实现见 vendor/genoffice/packages/ui/src/find-text.ts。
export { foldCase, isWordChar } from '@genoffice/ui/find-text'
