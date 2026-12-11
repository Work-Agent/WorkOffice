import { defineStrings } from '@genoffice/i18n'
import { zh } from './ribbon/zh'
import { en } from './ribbon/en'
import { ja } from './ribbon/ja'
import { ko } from './ribbon/ko'
import { fr } from './ribbon/fr'
import { de } from './ribbon/de'
import { es } from './ribbon/es'
import { th } from './ribbon/th'
import { id } from './ribbon/id'
import { ru } from './ribbon/ru'
import { ar } from './ribbon/ar'
import { pt } from './ribbon/pt'
import { it } from './ribbon/it'
import { pl } from './ribbon/pl'
import { cs } from './ribbon/cs'
import { nl } from './ribbon/nl'
import { ms } from './ribbon/ms'
import { he } from './ribbon/he'
import { hi } from './ribbon/hi'
import { zhTW } from './ribbon/zh-TW'
import { vi } from './ribbon/vi'
import { hu } from './ribbon/hu'
import { tr } from './ribbon/tr'

/** 非中文/英文语言缺的键统一回退英文；zh 定义键集，en 保证完整。 */
const withEn = (dict: Record<string, string>): Record<string, string> => ({ ...en, ...dict })

/** Strings for Ribbon / ribbon-tabs / icons */
export const ribbonStrings = defineStrings({
  zh,
  en,
  ja: withEn(ja),
  ko: withEn(ko),
  fr: withEn(fr),
  de: withEn(de),
  es: withEn(es),
  th: withEn(th),
  id: withEn(id),
  ru: withEn(ru),
  ar: withEn(ar),
  pt: withEn(pt),
  it: withEn(it),
  pl: withEn(pl),
  cs: withEn(cs),
  nl: withEn(nl),
  ms: withEn(ms),
  he: withEn(he),
  hi: withEn(hi),
  'zh-TW': withEn(zhTW),
  vi: withEn(vi),
  // 上游新增 tr / hu：fork 未翻译，先映射到 en（宿主只切 zh）
  tr: withEn(tr),
  hu: withEn(hu),
})
