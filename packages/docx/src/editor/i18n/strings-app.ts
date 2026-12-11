import { defineStrings } from '@genoffice/i18n'
import { zh } from './app/zh'
import { en } from './app/en'
import { ja } from './app/ja'
import { ko } from './app/ko'
import { fr } from './app/fr'
import { de } from './app/de'
import { es } from './app/es'
import { th } from './app/th'
import { id } from './app/id'
import { ru } from './app/ru'
import { ar } from './app/ar'
import { pt } from './app/pt'
import { it } from './app/it'
import { pl } from './app/pl'
import { cs } from './app/cs'
import { nl } from './app/nl'
import { ms } from './app/ms'
import { he } from './app/he'
import { hi } from './app/hi'
import { zhTW } from './app/zh-TW'
import { vi } from './app/vi'
import { hu } from './app/hu'
import { tr } from './app/tr'

/** 非中文/英文语言缺的键统一回退英文；zh 定义键集，en 保证完整。 */
const withEn = (dict: Record<string, string>): Record<string, string> => ({ ...en, ...dict })

/** Strings for App.tsx / SettingsModal / non-Ribbon components (keys use the app prefix to mark the area) */
export const appStrings = defineStrings({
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
