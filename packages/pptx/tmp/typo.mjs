// src/shared/typography.ts
var UNITS = [
  "\u4E2A\u767E\u5206\u70B9",
  "\u767E\u5206\u70B9",
  "\u5E73\u65B9\u7C73",
  "\u767E\u4E07\u5143",
  "\u4E07\u5143",
  "\u4EBF\u5143",
  "\u4E07\u5355",
  "\u5343\u5143",
  "\u5C0F\u65F6",
  "\u5206\u949F",
  "\u5B63\u5EA6",
  "\u516C\u91CC",
  "\u5343\u7C73",
  "\u516C\u65A4",
  "\u5343\u514B",
  "\u6BEB\u5347",
  "\u5E73\u7C73",
  "\u4E2A\u6708",
  "\u5468\u5C81",
  "\u767E\u4E07",
  "\u5343\u4E07",
  "\u4E07\u5143",
  "\u4E07",
  "\u4EBF",
  "\u5143",
  "\u4EBA",
  "\u540D",
  "\u4F4D",
  "\u4E2A",
  "\u5BB6",
  "\u5E97",
  "\u5355",
  "\u7B14",
  "\u4EF6",
  "\u53F0",
  "\u5957",
  "\u5F20",
  "\u6761",
  "\u9879",
  "\u4EFD",
  "\u9875",
  "\u6B21",
  "\u5929",
  "\u65E5",
  "\u5468",
  "\u6708",
  "\u5E74",
  "\u7C73",
  "\u514B",
  "\u5428",
  "\u5347",
  "\u5C81",
  "\u5C42",
  "\u697C",
  "\u53F7",
  "\u7248",
  "\u671F",
  "\u6B3E",
  "\u7C7B",
  "\u79CD",
  "\u53EA",
  "\u8F86",
  "\u67B6",
  "\u8258",
  "\u6279",
  "\u7EC4",
  "\u8F6E",
  "\u5C4A",
  "\u6298",
  "\u6210",
  "\u500D"
].sort((a, b) => b.length - a.length);
var UNIT_ALT = UNITS.join("|");
var NUMBER_ALT = String.raw`[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)`;
var RANGE_SEP = "[\u2013\u2014~\\-\u81F3\u5230]";
var PROTECT_RE = new RegExp(
  [
    "`[^`\\n]*`",
    String.raw`(?:https?:\/\/|file:\/\/|www\.)[^\s]+`,
    String.raw`[\w.+-]+@[\w.-]+\.\w+`,
    String.raw`[A-Za-z]:\\[^\s]+`,
    String.raw`\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T ]\d{1,2}:\d{2}(?::\d{2})?)?\b`,
    String.raw`\b\d{1,2}:\d{2}(?::\d{2})?\b`,
    String.raw`#[0-9A-Fa-f]{6}(?:[0-9A-Fa-f]{2})?\b`,
    String.raw`\b[A-Za-z]+[-_]?\d+[A-Za-z0-9_-]*\b`,
    String.raw`\b\d+[A-Za-z]+[A-Za-z0-9_-]*\b`
  ].join("|"),
  "g"
);
function maskProtected(text) {
  const tokens = [];
  const masked = text.replace(PROTECT_RE, (token) => {
    const index = tokens.length;
    tokens.push(token);
    return `\0${index}\0`;
  });
  return { masked, tokens };
}
function unmaskProtected(text, tokens) {
  return text.replace(/\u0000(\d+)\u0000/g, (_, index) => tokens[Number(index)] ?? "");
}
function groupNumber(raw, allowGroup) {
  if (!allowGroup) return raw;
  const sign = /^[+-]/.test(raw) ? raw[0] : "";
  const body = sign ? raw.slice(1) : raw;
  const [intPart = "", frac] = body.replace(/,/g, "").split(".");
  const grouped = intPart.length >= 4 ? intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",") : intPart;
  return `${sign}${grouped}${frac !== void 0 ? `.${frac}` : ""}`;
}
function formatNumberWithUnit(number, unit, range) {
  const isPercent = unit === "%" || unit === "\uFF05";
  const isYear = unit === "\u5E74";
  const allowGroup = !isPercent && !isYear;
  const first = groupNumber(number, allowGroup);
  const body = range ? `${first}${range.sep}${groupNumber(range.end, allowGroup)}` : first;
  if (isPercent) return `${body}${unit}`;
  return `${body} ${unit}`;
}
function normalizeNumbersAndUnits(text) {
  let out = text.replace(/第(?=\d)/g, "\u7B2C ");
  const re = new RegExp(
    `(${NUMBER_ALT})(?:\\s*(${RANGE_SEP})\\s*(${NUMBER_ALT}))?(\\s*)(${UNIT_ALT}|[%\uFF05])`,
    "g"
  );
  out = out.replace(re, (match, num, sep, end, _space, unit) => {
    if (sep !== void 0 && end === void 0) return match;
    return formatNumberWithUnit(num, unit, sep !== void 0 && end !== void 0 ? { sep, end } : void 0);
  });
  return out;
}
function normalizeTypography(input) {
  if (!input || !/[0-9A-Za-z\u4e00-\u9fff]/.test(input)) return input;
  const { masked, tokens } = maskProtected(input);
  let text = normalizeNumbersAndUnits(masked);
  text = text.replace(/([\u4e00-\u9fff])([A-Za-z])/g, "$1 $2");
  text = text.replace(/([A-Za-z])([\u4e00-\u9fff])/g, "$1 $2");
  return unmaskProtected(text, tokens);
}
function typographyChangeOf(text) {
  if (typeof text !== "string" || !text) return null;
  const after = normalizeTypography(text);
  return after === text ? null : { before: text, after };
}
function typographyPageFindings(page) {
  const out = [];
  const visit = (value, path) => {
    if (typeof value === "string") {
      const change = typographyChangeOf(value);
      if (change)
        out.push({
          path: path || "text",
          before: change.before,
          after: change.after,
          message: `\u6587\u672C\u6392\u7248\u672A\u89C4\u8303\u5316\uFF1A${change.before} \u2192 ${change.after}`
        });
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`));
      return;
    }
    if (!value || typeof value !== "object") return;
    const obj = value;
    for (const [key, child] of Object.entries(obj)) {
      if (key === "elements" && Array.isArray(child)) {
        if (path === "") visitElements(child);
        continue;
      }
      if (NON_TEXT_KEYS.has(key)) continue;
      visit(child, path ? `${path}.${key}` : key);
    }
  };
  const visitElements = (elements) => {
    elements.forEach((element, elementIndex) => {
      if (!element || typeof element !== "object") return;
      const el = element;
      if (el["type"] !== "text") return;
      const paragraphs = el["paragraphs"];
      if (!Array.isArray(paragraphs)) return;
      paragraphs.forEach((paragraph, pIndex) => {
        if (!paragraph || typeof paragraph !== "object") return;
        const runs = paragraph["runs"];
        if (!Array.isArray(runs)) return;
        runs.forEach((run, rIndex) => {
          if (!run || typeof run !== "object") return;
          const text = run["text"];
          if (typeof text === "string") {
            const change = typographyChangeOf(text);
            if (change)
              out.push({
                path: `elements[${elementIndex}].paragraphs[${pIndex}].runs[${rIndex}].text`,
                before: change.before,
                after: change.after,
                message: `\u6587\u672C\u6392\u7248\u672A\u89C4\u8303\u5316\uFF1A${change.before} \u2192 ${change.after}`
              });
          }
        });
      });
    });
  };
  visit(page, "");
  return out;
}
var NON_TEXT_KEYS = /* @__PURE__ */ new Set([
  "layout",
  "type",
  "style",
  "tone",
  "density",
  "decor",
  "align",
  "imageRatio",
  "imageTint",
  "imageStyle",
  "background",
  "image",
  "images",
  "imageQueries",
  "logo",
  "productImages",
  "nativeChart",
  "nativeTable"
]);
function collectPageTextStrings(page) {
  const out = [];
  const visit = (value, path) => {
    if (typeof value === "string") {
      if (path) out.push(value);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`));
      return;
    }
    if (!value || typeof value !== "object") return;
    const obj = value;
    if (Array.isArray(obj["elements"])) {
      for (const element of obj["elements"]) {
        if (!element || typeof element !== "object") continue;
        const el = element;
        if (el["type"] !== "text" || !Array.isArray(el["paragraphs"])) continue;
        for (const paragraph of el["paragraphs"]) {
          if (!paragraph || typeof paragraph !== "object") continue;
          const runs = paragraph["runs"];
          if (!Array.isArray(runs)) continue;
          for (const run of runs) {
            if (!run || typeof run !== "object") continue;
            const text = run["text"];
            if (typeof text === "string") out.push(text);
          }
        }
      }
    }
    for (const [key, child] of Object.entries(obj)) {
      if (key === "elements" || NON_TEXT_KEYS.has(key)) continue;
      visit(child, path ? `${path}.${key}` : key);
    }
  };
  visit(page, "");
  return out;
}
function normalizeElementsTypography(elements) {
  const changes = [];
  const normalizeText = (text) => {
    const after = normalizeTypography(text);
    if (after !== text) changes.push({ before: text, after });
    return after;
  };
  const walk = (value) => {
    if (Array.isArray(value)) return value.map((item) => walk(item));
    if (!value || typeof value !== "object") return value;
    const obj = value;
    if (Array.isArray(obj["runs"])) {
      return {
        ...obj,
        runs: obj["runs"].map((run) => {
          if (!run || typeof run !== "object") return run;
          const item = run;
          return typeof item["text"] === "string" ? { ...item, text: normalizeText(item["text"]) } : run;
        })
      };
    }
    const next = {};
    for (const [key, child] of Object.entries(obj)) next[key] = walk(child);
    return next;
  };
  const normalized = elements.map((element) => walk(element));
  return { elements: normalized, changes };
}
function normalizeParagraphsTypography(paragraphs) {
  if (!Array.isArray(paragraphs)) return { paragraphs: [], changes: [] };
  const changes = [];
  const out = paragraphs.map((paragraph) => {
    if (!paragraph || typeof paragraph !== "object") return paragraph;
    const obj = paragraph;
    if (!Array.isArray(obj["runs"])) return paragraph;
    return {
      ...obj,
      runs: obj["runs"].map((run) => {
        if (!run || typeof run !== "object") return run;
        const item = run;
        if (typeof item["text"] !== "string") return run;
        const after = normalizeTypography(item["text"]);
        if (after !== item["text"]) changes.push({ before: item["text"], after });
        return { ...item, text: after };
      })
    };
  });
  return { paragraphs: out, changes };
}
function summarizeTypographyChanges(changes, max = 2) {
  const examples = changes.slice(0, max).map((change) => `${change.before} \u2192 ${change.after}`);
  return examples.join("\uFF1B") + (changes.length > max ? `\uFF1B\u2026\u5171 ${changes.length} \u5904` : "");
}
export {
  collectPageTextStrings,
  normalizeElementsTypography,
  normalizeParagraphsTypography,
  normalizeTypography,
  summarizeTypographyChanges,
  typographyChangeOf,
  typographyPageFindings
};
