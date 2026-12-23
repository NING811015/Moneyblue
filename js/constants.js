/**
 * Domain constants & standard region mappings for Moneyblue PWA (Phase 2B-3.6, Schema 4.1).
 */
export const APP_VERSION = "2B-3.20.0";

export const TX_CATEGORY_MAJOR_ORDER = Object.freeze([
  "日常",
  "娛樂",
  "醫療",
  "旅遊",
  "車",
  "其他",
]);

export const TX_CATEGORY_PINNED_SUBS = Object.freeze({
  日常: Object.freeze(["食物", "飲料"]),
  車: Object.freeze(["汽油", "停車費"]),
});

/**
 * Sorts a transaction category tree map using fixed UI display weights
 * without mutating or losing any existing subcategories (D-34).
 */
export function sortTxCategoriesMap(rawMap) {
  const src =
    rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)
      ? rawMap
      : DEFAULT_TX_CATEGORIES;
  const majors = Object.keys(src).filter(
    (k) => k && Array.isArray(src[k]) && src[k].length > 0
  );
  majors.sort((a, b) => {
    const ia = TX_CATEGORY_MAJOR_ORDER.indexOf(a);
    const ib = TX_CATEGORY_MAJOR_ORDER.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b, "zh-Hant");
  });

  const sorted = {};
  for (const major of majors) {
    const rawSubs = src[major] || [];
    const pinned = TX_CATEGORY_PINNED_SUBS[major] || [];
    const pinnedPresent = pinned.filter((s) => rawSubs.includes(s));
    const rest = rawSubs.filter((s) => !pinnedPresent.includes(s));
    sorted[major] = [...pinnedPresent, ...rest];
  }
  return sorted;
}

/**
 * Default transaction category tree matching seed.json `meta.tx_categories` (6 majors, 36 subs).
 */
export const DEFAULT_TX_CATEGORIES = Object.freeze({
  其他: Object.freeze(["先墊", "其他"]),
  娛樂: Object.freeze(["娛樂", "賭博", "電影"]),
  旅遊: Object.freeze(["交通", "住宿", "團費", "話費", "門票"]),
  日常: Object.freeze([
    "保險",
    "保養品",
    "健身房",
    "剪毛",
    "化妝品",
    "學費",
    "捐款",
    "禮物",
    "給家裡",
    "衣物",
    "隱眼",
    "電話費",
    "食物",
    "飲料",
  ]),
  車: Object.freeze(["保養", "停車費", "汽油", "稅金", "維修", "車險"]),
  醫療: Object.freeze(["健檢", "按摩", "掛號", "治療", "藥品", "醫美"]),
});

/**
 * Allowed record provenance tags for Scheme C maintenance & seed re-import protection (D-28).
 */
export const RECORD_SOURCES = Object.freeze(["seed", "manual", "patch"]);

/**
 * Two-state e-ticket balance tracking states (D-23; "untracked" removed in 2B-3.8).
 */
export const TICKET_BALANCE_TRACKING_STATES = Object.freeze([
  "uninitialized",
  "tracked",
]);

/**
 * 16 standard consumer payment channels: direct physical card swipe + 15 mobile payments.
 */
export const PAYMENT_CHANNELS = Object.freeze([
  "實體卡",
  "LINE Pay",
  "Samsung Pay",
  "Google Pay",
  "街口支付",
  "全支付",
  "Famipay",
  "iCASH PAY",
  "Paypay",
  "Wechat pay",
  "台新pay",
  "台灣Pay",
  "和泰Pay",
  "悠遊付",
  "支付寶",
  "玉山wallet",
]);

/**
 * 15 mobile payment channels (excluding direct physical card swipe "實體卡").
 */
export const MOBILE_PAYMENT_CHANNELS = Object.freeze(
  PAYMENT_CHANNELS.filter((ch) => ch !== "實體卡")
);

/**
 * 13 third-party mobile payment channels (mobile payments excluding OEM Pay: Samsung Pay & Google Pay).
 */
export const THIRD_PARTY_PAYMENT_CHANNELS = Object.freeze(
  MOBILE_PAYMENT_CHANNELS.filter(
    (ch) => ch !== "Samsung Pay" && ch !== "Google Pay"
  )
);

/**
 * 3 system-reserved auto-topup channels (never shown in normal Tab 1/2 mobile channel picker).
 */
export const RESERVED_AUTO_TOPUP_CHANNELS = Object.freeze([
  "悠遊卡自動加值",
  "一卡通自動加值",
  "icash自動加值",
]);

export const TICKET_BRAND_TO_TOPUP_CHANNEL = Object.freeze({
  悠遊卡: "悠遊卡自動加值",
  一卡通: "一卡通自動加值",
  iCASH: "icash自動加值",
});

/**
 * Dedicated wallet issuer bank restrictions.
 */
export const PAYMENT_CHANNEL_BANK_RESTRICTIONS = Object.freeze({
  台新pay: Object.freeze(["bank_812"]),
  玉山wallet: Object.freeze(["bank_808"]),
  Paypay: Object.freeze(["bank_808"]),
});

export const DEFAULT_TOP_MOBILE_CHANNELS = Object.freeze([
  "LINE Pay",
  "Samsung Pay",
  "街口支付",
  "全支付",
]);

/**
 * 11 supported currencies (TWD + 10 foreign currencies including CNY, ordered consistently across site).
 */
export const CURRENCIES = Object.freeze([
  "TWD",
  "JPY",
  "KRW",
  "USD",
  "EUR",
  "CNY",
  "HKD",
  "THB",
  "VND",
  "SGD",
  "GBP",
]);

/**
 * Chinese + code labels for the 10 supported foreign currencies (D-31, D-34).
 */
export const FOREIGN_CURRENCY_LABELS = Object.freeze({
  JPY: "日圓(JPY)",
  KRW: "韓元(KRW)",
  USD: "美元(USD)",
  EUR: "歐元(EUR)",
  CNY: "人民幣(CNY)",
  HKD: "港幣(HKD)",
  THB: "泰銖(THB)",
  VND: "越南盾(VND)",
  SGD: "新加坡幣(SGD)",
  GBP: "英鎊(GBP)",
});

export const CURRENCY_LABELS = Object.freeze({
  TWD: "台幣(TWD)",
  ...FOREIGN_CURRENCY_LABELS,
});

export function getCurrencyLabel(code) {
  return CURRENCY_LABELS[code] || code;
}

export const CURRENCY_SYMBOLS = Object.freeze({
  TWD: "NT$",
  JPY: "￥",
  KRW: "₩",
  USD: "$",
  EUR: "€",
  CNY: "CN¥",
  HKD: "HK$",
  THB: "฿",
  VND: "₫",
  SGD: "S$",
  GBP: "£",
});

export function getCurrencySymbol(code) {
  return CURRENCY_SYMBOLS[code] || `${code || ""} `;
}

export function formatCurrencyAmount(
  amount,
  currency = "TWD",
  { plusSign = false } = {}
) {
  const num = Number(amount || 0);
  const absFormatted = Math.abs(num).toLocaleString("zh-TW", {
    maximumFractionDigits: 2,
  });
  const sym = getCurrencySymbol(currency);
  if (plusSign) return `+${sym}${absFormatted}`;
  if (num < 0) return `-${sym}${absFormatted}`;
  return `${sym}${absFormatted}`;
}

/**
 * Application default exchange rates for offline estimation.
 * Users can adjust rates in settings; never treated as settled bank FX rates.
 */
export const DEFAULT_FX_RATES = Object.freeze({
  TWD: 1,
  JPY: 0.215,
  KRW: 0.023,
  USD: 32.5,
  EUR: 34.5,
  CNY: 4.5,
  THB: 0.95,
  VND: 0.0013,
  SGD: 24.2,
  HKD: 4.18,
  GBP: 41.0,
  policy_source: "app_default",
});

/**
 * 14 structured rule channel tags (added "繳費稅" and "儲值/禮券" in Schema 4.1).
 */
export const CHANNEL_TAGS = Object.freeze([
  "一般消費",
  "網購",
  "百貨/購物",
  "餐飲/外送",
  "超商/量販",
  "交通/加油",
  "航空/訂房/旅遊",
  "數位影音/AI",
  "藥妝/運動",
  "保費",
  "票證自動加值",
  "特約/限時活動",
  "繳費稅",
  "儲值/禮券",
]);

/**
 * Tab 2 consumer channel tags (13 items; excludes "票證自動加值" handled by dedicated toggle).
 */
export const DECIDE_CHANNEL_TAGS = Object.freeze(
  CHANNEL_TAGS.filter((t) => t !== "票證自動加值")
);

/**
 * Localized cycle labels for activity registration board.
 */
export const REGISTRATION_CYCLE_LABELS = Object.freeze({
  calendar_month: "每月",
  billing_month: "每帳單月",
  quarter: "每季",
  year: "每年",
  campaign: "活動全期",
  once: "單次",
});

export function getRegistrationCycleLabel(cycle) {
  return REGISTRATION_CYCLE_LABELS[cycle] || cycle || "每月";
}

/**
 * Standard e-ticket brand display order for Tab 3 & Tab 4.
 */
export const TICKET_BRAND_ORDER = Object.freeze(["悠遊卡", "iCASH", "一卡通"]);

/**
 * Sorts e-ticket sub-accounts by brand order ("悠遊卡" -> "iCASH" -> "一卡通"),
 * then alphabetically by name within each brand.
 */
export function sortTicketsByBrandAndName(
  tickets = [],
  brandOrder = TICKET_BRAND_ORDER
) {
  const rankMap = new Map((brandOrder || TICKET_BRAND_ORDER).map((b, i) => [b, i]));
  return [...tickets].sort((a, b) => {
    const ra = rankMap.has(a?.ticket_brand) ? rankMap.get(a.ticket_brand) : 99;
    const rb = rankMap.has(b?.ticket_brand) ? rankMap.get(b.ticket_brand) : 99;
    if (ra !== rb) return ra - rb;
    return String(a?.name || "").localeCompare(String(b?.name || ""), "zh-Hant");
  });
}

/**
 * Non-general tags: when queried, rules with only "一般消費" must NOT match.
 */
export const NON_GENERAL_CHANNEL_TAGS = Object.freeze([
  "保費",
  "票證自動加值",
  "繳費稅",
  "儲值/禮券",
]);

export const TICKET_BRANDS = Object.freeze([
  { key: "悠遊卡", label: "悠遊卡" },
  { key: "一卡通", label: "一卡通" },
  { key: "iCASH", label: "愛金卡 (iCASH)" },
]);

export const TICKET_BRAND_LIMITS = Object.freeze({
  悠遊卡: Object.freeze({
    max_balance: 10000,
    daily_auto_topup_limit: 3000,
    single_general_limit: 1500,
    single_fee_transit_limit: 3000,
  }),
  一卡通: Object.freeze({
    max_balance: 10000,
    daily_auto_topup_limit: 3000,
    single_general_limit: 1500,
    single_fee_transit_limit: 3000,
  }),
  iCASH: Object.freeze({
    max_balance: 10000,
    daily_auto_topup_limit: 3000,
    single_general_limit: 1500,
    single_fee_transit_limit: 3000,
  }),
});

/**
 * Known TWD-settled overseas acquirer merchants (excludes domestic Uber Eats / Foodpanda).
 */
export const OVERSEAS_ACQUIRER_MERCHANTS = Object.freeze([
  "Netflix",
  "Spotify",
  "Disney+",
  "YouTube Premium",
  "Apple媒體服務",
  "Google Play",
  "Steam",
  "PlayStation",
  "Agoda",
  "Booking.com",
  "Airbnb",
  "Hotels.com",
  "Expedia",
  "ChatGPT",
  "Claude",
  "Notion",
  "Canva",
]);

/**
 * Cross-brand negative disambiguation pairs: when matching key, reject if query contains blocked phrases.
 */
export const MERCHANT_DISAMBIGUATION = Object.freeze({
  Uber: Object.freeze(["Uber Eats"]),
  SOGO: Object.freeze(["廣三SOGO"]),
  NET: Object.freeze(["Netflix"]),
  全聯: Object.freeze(["大全聯"]),
  全國加油: Object.freeze(["全國特急電"]),
  台灣中油: Object.freeze(["台亞加油站"]),
});

/**
 * Pre-populated 2026-2027 Taiwan national holidays & makeup workdays.
 */
export const DEFAULT_TW_CALENDAR_OVERRIDES = Object.freeze({
  "2026": Object.freeze({
    holidays: Object.freeze([
      "2026-01-01",
      "2026-02-15",
      "2026-02-16",
      "2026-02-17",
      "2026-02-18",
      "2026-02-19",
      "2026-02-20",
      "2026-02-27",
      "2026-02-28",
      "2026-04-03",
      "2026-04-04",
      "2026-04-05",
      "2026-04-06",
      "2026-05-01",
      "2026-06-19",
      "2026-09-25",
      "2026-09-28",
      "2026-10-09",
      "2026-10-10",
      "2026-10-25",
      "2026-10-26",
      "2026-12-25",
    ]),
    makeup_workdays: Object.freeze([]),
  }),
  "2027": Object.freeze({
    holidays: Object.freeze([
      "2027-01-01",
      "2027-02-05",
      "2027-02-06",
      "2027-02-07",
      "2027-02-08",
      "2027-02-09",
      "2027-02-10",
      "2027-02-28",
      "2027-03-01",
      "2027-04-04",
      "2027-04-05",
      "2027-04-06",
      "2027-04-30",
      "2027-05-01",
      "2027-06-09",
      "2027-09-15",
      "2027-09-28",
      "2027-10-10",
      "2027-10-11",
      "2027-10-25",
      "2027-12-24",
      "2027-12-25",
    ]),
    makeup_workdays: Object.freeze([]),
  }),
});

/**
 * EU member codes included under EEA region matching (excludes GB).
 */
export const EU_MEMBER_CODES = Object.freeze([
  "AT",
  "BE",
  "BG",
  "HR",
  "CY",
  "CZ",
  "DK",
  "EE",
  "FI",
  "FR",
  "DE",
  "GR",
  "HU",
  "IE",
  "IT",
  "LV",
  "LT",
  "LU",
  "MT",
  "NL",
  "PL",
  "PT",
  "RO",
  "SK",
  "SI",
  "ES",
  "SE",
]);

/**
 * 12 standard consumption regions (EEA and GB strictly separated in Schema 4.1; CN added in D-34).
 */
export const STANDARD_REGIONS = Object.freeze([
  {
    code: "TW",
    label: "台灣 (TW)",
    defaultCurrency: "TWD",
    shortAliases: ["tw", "台", "臺"],
    phraseAliases: ["台灣", "臺灣", "國內"],
  },
  {
    code: "JP",
    label: "日本 (JP)",
    defaultCurrency: "JPY",
    shortAliases: ["jp", "日"],
    phraseAliases: ["日本", "日幣"],
  },
  {
    code: "KR",
    label: "韓國 (KR)",
    defaultCurrency: "KRW",
    shortAliases: ["kr", "韓"],
    phraseAliases: ["韓國", "南韓", "韓元"],
  },
  {
    code: "TH",
    label: "泰國 (TH)",
    defaultCurrency: "THB",
    shortAliases: ["th", "泰"],
    phraseAliases: ["泰國", "泰銖"],
  },
  {
    code: "SG",
    label: "新加坡 (SG)",
    defaultCurrency: "SGD",
    shortAliases: ["sg", "新"],
    phraseAliases: ["新加坡", "星國"],
  },
  {
    code: "HK_MO",
    label: "香港/澳門 (HK/MO)",
    defaultCurrency: "HKD",
    shortAliases: ["hk", "mo", "hk_mo", "港", "澳"],
    phraseAliases: ["香港", "澳門", "港澳"],
  },
  {
    code: "VN",
    label: "越南 (VN)",
    defaultCurrency: "VND",
    shortAliases: ["vn", "越"],
    phraseAliases: ["越南"],
  },
  {
    code: "CN",
    label: "中國大陸 (CN)",
    defaultCurrency: "CNY",
    shortAliases: ["cn"],
    phraseAliases: ["中國大陸", "中國", "人民幣"],
  },
  {
    code: "US",
    label: "美國 (US)",
    defaultCurrency: "USD",
    shortAliases: ["us", "美"],
    phraseAliases: ["美國"],
  },
  {
    code: "EEA",
    label: "歐盟／歐洲經濟區 (EEA)",
    defaultCurrency: "EUR",
    shortAliases: [
      "eea",
      "eu",
      "at",
      "be",
      "bg",
      "hr",
      "cy",
      "cz",
      "dk",
      "ee",
      "fi",
      "fr",
      "de",
      "gr",
      "hu",
      "ie",
      "it",
      "lv",
      "lt",
      "lu",
      "mt",
      "nl",
      "pl",
      "pt",
      "ro",
      "sk",
      "si",
      "es",
      "se",
      "歐",
      "法",
      "德",
      "義",
    ],
    phraseAliases: ["歐盟", "歐洲", "冰島", "歐元區", "法國", "德國", "義大利"],
  },
  {
    code: "GB",
    label: "英國 (GB)",
    defaultCurrency: "GBP",
    shortAliases: ["gb", "uk", "英"],
    phraseAliases: ["英國", "英鎊"],
  },
  {
    code: "OVERSEAS",
    label: "其他海外 (OVERSEAS)",
    defaultCurrency: "USD",
    shortAliases: ["overseas"],
    phraseAliases: ["其他海外", "全球海外", "全球國外", "海外", "國外"],
  },
]);

const REGION_BY_CODE = Object.fromEntries(
  STANDARD_REGIONS.map((r) => [r.code, r])
);

export function getRegionDefaultCurrency(regionCode) {
  return REGION_BY_CODE[regionCode]?.defaultCurrency || "TWD";
}

/**
 * Normalizes a rule/input region token into standard region codes.
 * Single-character aliases (e.g. "日", "韓", "新") only match exact or delimited
 * segments so merchant words like "新光" or "假日" are never misclassified.
 *
 * @param {string} rawToken
 * @returns {string[]}
 */
export function normalizeRegionToken(rawToken) {
  const cleaned = String(rawToken || "")
    .trim()
    .toLowerCase();
  if (!cleaned) return [];

  const upper = cleaned.toUpperCase();
  if (REGION_BY_CODE[upper]) {
    return [upper];
  }
  if (EU_MEMBER_CODES.includes(upper)) {
    return [upper];
  }

  const matched = new Set();

  const parts = cleaned
    .split(/[/／、,，\s()（）:：]+/)
    .map((p) => p.trim())
    .filter(Boolean);

  for (const r of STANDARD_REGIONS) {
    for (const part of parts) {
      if (r.shortAliases.includes(part) || r.phraseAliases.includes(part)) {
        matched.add(r.code);
      }
    }
    for (const phrase of r.phraseAliases) {
      if (cleaned.includes(phrase)) {
        matched.add(r.code);
      }
    }
  }

  return Array.from(matched);
}

/**
 * Normalizes merchant / keyword text before matching:
 * trims ends, collapses multi-spaces, and removes spaces between CJK and Latin/digit characters
 * (e.g. "Apple 媒體服務" -> "Apple媒體服務", while keeping "Uber Eats" intact).
 *
 * @param {string} raw
 * @returns {string}
 */
export function normalizeMerchantText(raw) {
  return String(raw || "")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/([\u4e00-\u9fff])\s+([A-Za-z0-9])/g, "$1$2")
    .replace(/([A-Za-z0-9])\s+([\u4e00-\u9fff])/g, "$1$2");
}

export const RULE_REGION_GROUP_ORDER = Object.freeze(["國內", "國外", "其他"]);

const RULE_DETAIL_FOREIGN_KW =
  /海外|國外|外幣|日本|韓國|泰國|新加坡|歐洲|歐盟|英國|美國|中國|人民幣|日韓|航空|訂房|旅遊|免稅|PayPay|Suica|ICOCA|PASMO|跨境|國際/i;
const RULE_DETAIL_DOMESTIC_KW =
  /國內|台灣|台幣|超商|全聯|家樂福|大潤發|好市多|Costco|捷運|高鐵|台鐵|加油|中油|台塑|停車|自動加值|悠遊卡|一卡通|icash|繳費|保費|水電|電信|餐廳|餐飲|外送|百貨|網購|蝦皮|momo|PChome|行動支付|LINE Pay|街口|全支付|台灣Pay|台新Pay|玉山Wallet|Famipay|一般消費|指定通路|超值|大戶|運動|健身|藥妝|康是美|屈臣氏|電影|7-11|全家|萊爾富/i;

/**
 * Classifies a reward rule into "國內" | "國外" | "其他" for Tab 2 detail & Tab 3 breakdown sorting.
 */
export function classifyRuleRegionGroup(r) {
  const scope = String(r?.currency_scope || "");
  if (scope === "domestic_twd") return "國內";
  if (
    scope === "foreign_all" ||
    scope === "foreign_physical" ||
    scope === "foreign_online"
  ) {
    return "國外";
  }
  const regs = Array.isArray(r?.regions)
    ? r.regions.map((x) => String(x).trim().toUpperCase()).filter(Boolean)
    : [];
  if (regs.length > 0) {
    const onlyTW = regs.every((c) => c === "TW" || c === "台灣");
    const hasNonTW = regs.some((c) => c !== "TW" && c !== "台灣");
    if (onlyTW) return "國內";
    if (hasNonTW && !regs.includes("TW")) return "國外";
  }
  const text = [
    r?.plan_name || "",
    r?.switch_plan_name || "",
    r?.condition_summary || "",
    ...(Array.isArray(r?.channel_tags) ? r.channel_tags : []),
    r?.category || "",
  ].join(" ");
  const hitForeign = RULE_DETAIL_FOREIGN_KW.test(text);
  const hitDomestic = RULE_DETAIL_DOMESTIC_KW.test(text);
  if (hitForeign && !hitDomestic) return "國外";
  if (hitDomestic && !hitForeign) return "國內";
  return "其他";
}

/**
 * Returns max fixed rate (%) for sorting, or -1 for non-fixed / formula reward rules.
 */
export function getRuleMaxFixedRate(r, params) {
  if (r?.reward_mode && r.reward_mode !== "rate") return -1;
  if (
    r?.tier_overrides &&
    typeof r.tier_overrides === "object" &&
    !Array.isArray(r.tier_overrides) &&
    !params?.tier_applied
  ) {
    const tierRates = Object.values(r.tier_overrides)
      .map((t) => Number(t?.total_rate))
      .filter((n) => Number.isFinite(n));
    if (tierRates.length > 0) return Math.max(...tierRates);
  }
  const rate = params?.total_rate ?? r?.total_rate;
  return rate !== undefined && rate !== null && Number.isFinite(Number(rate))
    ? Number(rate)
    : -1;
}
