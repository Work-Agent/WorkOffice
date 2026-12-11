import { defineStrings } from '@genoffice/i18n'
import { zh } from './ribbon/zh'
import { en } from './ribbon/en'
import { hu } from './ribbon/hu'
import { tr } from './ribbon/tr'
import { withFallback } from './fallback'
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

/** Copy for Ribbon / InsertDialogs / insert-presets / icons */
export const ribbonStrings = defineStrings({
  zh,
  en,
  ja,
  ko,
  fr,
  de,
  es,
  th,
  id,
  ru,
  ar,
  pt,
  it,
  pl,
  cs,
  nl,
  ms,
  he,
  hi,
  'zh-TW': zhTW,
  vi,
  // 上游 tr / hu 翻译：fork 缺的键回退 en
  tr: withFallback(tr, en),
  hu: withFallback(hu, en),
})
