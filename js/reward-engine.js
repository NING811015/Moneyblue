/**
 * Multi-card reward decision & calculation engine (Phase 2B-3.6 Schema 4.1, SPEC 2.5).
 * Pure ES module with zero DOM dependencies.
 */
import {
  DEFAULT_FX_RATES,
  DEFAULT_TW_CALENDAR_OVERRIDES,
  EU_MEMBER_CODES,
  MERCHANT_DISAMBIGUATION,
  MOBILE_PAYMENT_CHANNELS,
  NON_GENERAL_CHANNEL_TAGS,
  PAYMENT_CHANNEL_BANK_RESTRICTIONS,
  RESERVED_AUTO_TOPUP_CHANNELS,
  STANDARD_REGIONS,
  THIRD_PARTY_PAYMENT_CHANNELS,
  TICKET_BRAND_TO_TOPUP_CHANNEL,
  normalizeMerchantText,
  normalizeRegionToken,
} from "./constants.js";
import { resolveBillingCycle } from "./billing.js";
import { projectLedgerState } from "./ledger.js";

const CURRENCY_TO_DEFAULT_REGION = {
  TWD: "TW",
  JPY: "JP",
  KRW: "KR",
  THB: "TH",
  SGD: "SG",
  HKD: "HK_MO",
  VND: "VN",
  CNY: "CN",
  USD: "US",
  EUR: "EEA",
  GBP: "GB",
};

const CATEGORY_TO_CHANNEL_TAG = {
  general: "一般消費",
  insurance: "保費",
  auto_topup: "票證自動加值",
  online_digital: "網購",
  department: "百貨/購物",
  dining: "餐飲/外送",
  transport: "交通/加油",
};

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isPureAsciiToken(str) {
  return /^[\x20-\x7e]+$/.test(str) && /[a-z0-9]/i.test(str);
}

/**
 * Computes the period key for cap accumulation, cumulative threshold tracking, or registration tracking.
 */
export function computePeriodKey(
  cycleType,
  txDate,
  card = null,
  bank = null,
  { postedDate = null, billingCycleOverride = null, effectiveFrom = null, effectiveUntil = null } = {}
) {
  const anchorDate = postedDate || txDate;
  switch (cycleType) {
    case "billing_month": {
      const stmtDay = card?.statement_day ?? bank?.default_statement_day ?? null;
      const dueDay = card?.due_day ?? bank?.default_due_day ?? null;
      return resolveBillingCycle(anchorDate, stmtDay, dueDay, {
        billingCycleOverride,
      }).cycleKey;
    }
    case "calendar_month":
      return String(anchorDate).slice(0, 7);
    case "quarter": {
      const y = Number(String(anchorDate).slice(0, 4));
      const m = Number(String(anchorDate).slice(5, 7));
      return `${y}-Q${Math.ceil(m / 3)}`;
    }
    case "year":
      return String(anchorDate).slice(0, 4);
    case "campaign":
      return `${effectiveFrom || ""}..${effectiveUntil || ""}`;
    case "once":
      return "once";
    case "unlimited":
    default:
      return "unlimited";
  }
}

/**
 * Determines whether txDate (YYYY-MM-DD) is a weekend or national holiday using tw_calendar_overrides.
 * Priority: holidays -> true; makeup_workdays -> false; otherwise Saturday/Sunday.
 */
export function isTaiwanHoliday(dateStr, twCalendarOverrides = DEFAULT_TW_CALENDAR_OVERRIDES) {
  const str = String(dateStr || "").trim();
  const year = str.slice(0, 4);
  const overrides = twCalendarOverrides?.[year];

  const dt = new Date(`${str}T00:00:00Z`);
  const day = dt.getUTCDay();
  const isWeekend = day === 0 || day === 6;

  if (!overrides) {
    return { isHoliday: isWeekend, fallback: true };
  }

  const holidays = Array.isArray(overrides.holidays) ? overrides.holidays : [];
  if (holidays.includes(str)) {
    return { isHoliday: true, fallback: false };
  }
  const makeups = Array.isArray(overrides.makeup_workdays)
    ? overrides.makeup_workdays
    : [];
  if (makeups.includes(str)) {
    return { isHoliday: false, fallback: false };
  }
  return { isHoliday: isWeekend, fallback: false };
}

/**
 * Applies Scheme B1 tier_overrides (bank_vip_tier / card_tier_level) onto effective rule params.
 * Uses the most conservative tier with a warning when user tier is unset (D-14).
 */
export function resolveEffectiveRuleParams(rule, card = null, bank = null) {
  const warnings = [];
  const base = {
    cap_amount: rule.cap_amount ?? null,
    cap_type: rule.cap_type ?? null,
    cap_applies_to: rule.cap_applies_to ?? null,
    base_rate: rule.base_rate ?? 0,
    bonus_rate: rule.bonus_rate ?? 0,
    total_rate: rule.total_rate ?? 0,
    overflow_rate: rule.overflow_rate !== undefined ? rule.overflow_rate : null,
    tier_applied: null,
  };

  if (!rule.tier_source || !rule.tier_overrides) {
    return { params: base, warnings };
  }

  const userTier =
    rule.tier_source === "bank_vip_tier"
      ? bank?.vip_tier ?? null
      : rule.tier_source === "card_tier_level"
      ? card?.card_tier_level ?? null
      : null;

  let selectedOverride = null;
  let selectedTierKey = userTier;

  if (userTier && rule.tier_overrides[userTier]) {
    selectedOverride = rule.tier_overrides[userTier];
  } else {
    const entries = Object.entries(rule.tier_overrides);
    if (entries.length > 0) {
      entries.sort((a, b) => {
        const capA = a[1].cap_amount ?? Infinity;
        const capB = b[1].cap_amount ?? Infinity;
        if (capA !== capB) return capA - capB;
        return (a[1].total_rate ?? 0) - (b[1].total_rate ?? 0);
      });
      selectedTierKey = entries[0][0];
      selectedOverride = entries[0][1];
      warnings.push(
        `尚未設定持有等級，暫採最保守等級（${selectedTierKey}）計算，請至設定確認`
      );
    }
  }

  if (selectedOverride) {
    for (const key of [
      "cap_amount",
      "cap_type",
      "cap_applies_to",
      "base_rate",
      "bonus_rate",
      "total_rate",
      "overflow_rate",
    ]) {
      if (selectedOverride[key] !== undefined) {
        base[key] = selectedOverride[key];
      }
    }
    base.tier_applied = selectedTierKey;
  }

  return { params: base, warnings };
}

/**
 * Evaluates activity registration eligibility across per_card / per_bank / per_user scopes (D-13).
 */
export function evaluateRegistrationStatus(
  rule,
  card,
  txDate,
  ruleRegistrations = [],
  { bank = null, cardsById = null, postedDate = null, estimatedRewardIfRegistered = null } = {}
) {
  const regCfg = rule.registration;
  if (!regCfg || !regCfg.required) {
    return {
      required: false,
      eligible: true,
      periodKey: null,
      countThisYear: 0,
      maxSuccessPerYear: null,
      occupiedByOtherCard: false,
      limitReached: false,
      warning: null,
    };
  }

  const periodKey = computePeriodKey(
    regCfg.cycle || "calendar_month",
    txDate,
    card,
    bank,
    { postedDate, effectiveFrom: rule.effective_from, effectiveUntil: rule.effective_until }
  );
  const targetYear = Number(String(txDate).slice(0, 4));
  const scope = regCfg.scope || "per_card";
  const maxPerYear = regCfg.max_success_per_year ?? null;

  const matchesScope = (rec) => {
    if (!rec || rec.status !== "registered" || rec.rule_id !== rule.rule_id) {
      return false;
    }
    if (scope === "per_card") {
      return rec.card_id === card.card_id;
    }
    if (scope === "per_bank") {
      const recBankId =
        rec.bank_id ?? cardsById?.[rec.card_id]?.bank_id ?? null;
      return recBankId === card.bank_id;
    }
    if (scope === "per_user") {
      return true;
    }
    return rec.card_id === card.card_id;
  };

  const scopedRecords = ruleRegistrations.filter(matchesScope);
  const yearRecords = scopedRecords.filter((r) => Number(r.year) === targetYear);
  const uniqueYearPeriods = new Set(yearRecords.map((r) => r.period_key));
  const countThisYear = uniqueYearPeriods.size;

  const currentPeriodRecords = scopedRecords.filter(
    (r) => r.period_key === periodKey
  );
  const isThisCardRegistered = currentPeriodRecords.some(
    (r) => r.card_id === card.card_id
  );
  const occupiedByOtherCard =
    scope !== "per_card" && currentPeriodRecords.length > 0 && !isThisCardRegistered;

  if (isThisCardRegistered) {
    return {
      required: true,
      eligible: true,
      scope,
      periodKey,
      countThisYear,
      maxSuccessPerYear: maxPerYear,
      occupiedByOtherCard: false,
      limitReached: false,
      warning: null,
    };
  }

  if (occupiedByOtherCard) {
    return {
      required: true,
      eligible: false,
      scope,
      periodKey,
      countThisYear,
      maxSuccessPerYear: maxPerYear,
      occupiedByOtherCard: true,
      limitReached: false,
      warning: "名額已由他卡佔用／額滿",
    };
  }

  if (maxPerYear !== null && countThisYear >= maxPerYear) {
    return {
      required: true,
      eligible: false,
      scope,
      periodKey,
      countThisYear,
      maxSuccessPerYear: maxPerYear,
      occupiedByOtherCard: false,
      limitReached: true,
      warning: `年度登錄上限已滿（${countThisYear}/${maxPerYear}）`,
    };
  }

  const hintSuffix =
    estimatedRewardIfRegistered !== null
      ? `（本月未登錄，登錄後估計 +${estimatedRewardIfRegistered}）`
      : "（本月未登錄）";

  return {
    required: true,
    eligible: false,
    scope,
    periodKey,
    countThisYear,
    maxSuccessPerYear: maxPerYear,
    occupiedByOtherCard: false,
    limitReached: false,
    warning: `需先登錄${hintSuffix}`,
  };
}

/**
 * Schema 4.1: Strict direct-card channel alias ("實體卡" only; "感應支付" removed).
 */
const DIRECT_CARD_CHANNEL_ALIASES = new Set(["實體卡"]);

function normalizeInputRegionCode(region, currency = "TWD") {
  if (!region) {
    return CURRENCY_TO_DEFAULT_REGION[currency] || "TW";
  }
  const upper = String(region).trim().toUpperCase();
  if (STANDARD_REGIONS.some((r) => r.code === upper)) return upper;
  if (EU_MEMBER_CODES.includes(upper)) return "EEA";
  const codes = normalizeRegionToken(region);
  if (codes.some((c) => EU_MEMBER_CODES.includes(c))) return "EEA";
  return codes[0] || upper;
}

function extractExcludedRegionCodesFromExclusions(exclusions = []) {
  const excluded = new Set();
  const regionDefs = STANDARD_REGIONS.filter((r) => r.code !== "OVERSEAS");
  for (const rawEx of exclusions) {
    const lower = String(rawEx || "").trim().toLowerCase();
    if (!lower) continue;

    for (const r of regionDefs) {
      if (r.phraseAliases.some((p) => lower.includes(p))) {
        excluded.add(r.code);
      }
    }

    const segs = lower
      .split(/[/／、,，\s()（）:：]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const r of regionDefs) {
      for (const seg of segs) {
        const cleanedSeg = seg.replace(/\d+%.*$/, "");
        if (r.shortAliases.includes(cleanedSeg)) {
          excluded.add(r.code);
        }
      }
    }
  }
  return excluded;
}

function collectRuleExcludedRegions(rule) {
  const excluded = new Set();
  if (Array.isArray(rule.excluded_regions)) {
    for (const tok of rule.excluded_regions) {
      for (const code of normalizeRegionToken(tok)) {
        if (EU_MEMBER_CODES.includes(code)) {
          excluded.add("EEA");
        } else {
          excluded.add(code);
        }
      }
    }
  }
  // Legacy fallback for un-migrated v2A/v3 rules
  if (Array.isArray(rule.exclusions) && rule.exclusions.length > 0) {
    for (const code of extractExcludedRegionCodesFromExclusions(rule.exclusions)) {
      excluded.add(code);
    }
  }
  return excluded;
}

function isDirectCardChannel(channel) {
  const lower = String(channel || "").trim().toLowerCase();
  return DIRECT_CARD_CHANNEL_ALIASES.has(lower);
}

function extractCanonicalMobileChannels(ruleChannels = []) {
  const matched = [];
  for (const rc of ruleChannels) {
    const rcNorm = String(rc || "").trim();
    const rcLower = rcNorm.toLowerCase();
    if (!rcLower || isDirectCardChannel(rcLower)) continue;
    const canonical = MOBILE_PAYMENT_CHANNELS.find((mc) => {
      const mcLower = mc.toLowerCase();
      return rcLower === mcLower;
    });
    const label = canonical || rcNorm;
    if (label && !matched.includes(label)) {
      matched.push(label);
    }
  }
  return matched;
}

/**
 * Resolves merchant query variants (normalized lowercase string + optional catalog canonical/aliases).
 */
function buildMerchantQueryVariants(
  merchant,
  merchantCatalog = [],
  disambiguationMap = MERCHANT_DISAMBIGUATION
) {
  const norm = normalizeMerchantText(merchant).toLowerCase();
  if (!norm) return { primary: "", variants: [], exactCatalogEntry: null };
  const variants = new Set([norm]);
  let exactCatalogEntry = null;

  if (Array.isArray(merchantCatalog) && merchantCatalog.length > 0) {
    // 1) Exact match against canonical or aliases
    for (const item of merchantCatalog) {
      if (!item?.canonical) continue;
      const canLower = normalizeMerchantText(item.canonical).toLowerCase();
      const aliasesLower = (item.aliases || []).map((a) =>
        normalizeMerchantText(a).toLowerCase()
      );
      if (canLower === norm || aliasesLower.includes(norm)) {
        exactCatalogEntry = item;
        variants.add(canLower);
        for (const al of aliasesLower) {
          if (al) variants.add(al);
        }
        break;
      }
    }

    // 2) Directional contains fallback ONLY (query contains catalog token; never reverse),
    //    protected by merchant_disambiguation, choosing the longest matched token.
    if (!exactCatalogEntry) {
      let bestItem = null;
      let bestLen = 0;
      for (const item of merchantCatalog) {
        if (!item?.canonical) continue;
        const canLower = normalizeMerchantText(item.canonical).toLowerCase();
        const aliasesLower = (item.aliases || [])
          .map((a) => normalizeMerchantText(a).toLowerCase())
          .filter(Boolean);
        for (const tok of [canLower, ...aliasesLower]) {
          if (!tok || tok.length <= bestLen) continue;
          if (isDisambiguatedConflict([norm], tok, disambiguationMap)) continue;
          if (textContainsWord(norm, tok)) {
            bestLen = tok.length;
            bestItem = item;
          }
        }
      }
      if (bestItem) {
        exactCatalogEntry = bestItem;
        const canLower = normalizeMerchantText(bestItem.canonical).toLowerCase();
        if (canLower) variants.add(canLower);
        for (const al of bestItem.aliases || []) {
          const alLower = normalizeMerchantText(al).toLowerCase();
          if (alLower) variants.add(alLower);
        }
      }
    }
  }
  return {
    primary: norm,
    variants: Array.from(variants),
    exactCatalogEntry,
  };
}

function textContainsWord(haystack, needle) {
  if (!haystack || !needle) return false;
  if (haystack === needle) return true;
  if (isPureAsciiToken(needle)) {
    const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(needle)}(?![a-z0-9])`, "i");
    return re.test(haystack);
  }
  return haystack.includes(needle);
}

function isDisambiguatedConflict(queryVariants, kwLower, disambiguationMap = MERCHANT_DISAMBIGUATION) {
  if (!disambiguationMap) return false;
  for (const [rawKey, blockedList] of Object.entries(disambiguationMap)) {
    const keyLower = normalizeMerchantText(rawKey).toLowerCase();
    const blockedNorms = (blockedList || []).map((b) =>
      normalizeMerchantText(b).toLowerCase()
    );
    if (!keyLower || blockedNorms.length === 0) continue;

    // Direction 1: rule keyword is key (e.g. "Uber" / "全聯" / "NET"), query contains blocked (e.g. "Uber Eats" / "大全聯" / "Netflix")
    if (kwLower === keyLower) {
      for (const q of queryVariants) {
        if (blockedNorms.some((b) => textContainsWord(q, b))) {
          return true;
        }
      }
    }

    // Direction 2: query equals key (e.g. "全聯" / "SOGO" / "NET"), rule keyword contains blocked (e.g. "大全聯" / "廣三SOGO" / "Netflix")
    if (queryVariants.some((q) => q === keyLower)) {
      if (blockedNorms.some((b) => textContainsWord(kwLower, b))) {
        return true;
      }
    }
  }
  return false;
}

function matchMerchantKeyword(queryVariants, kwRaw, disambiguationMap) {
  const kwLower = normalizeMerchantText(kwRaw).toLowerCase();
  if (!kwLower || queryVariants.length === 0) return false;

  if (isDisambiguatedConflict(queryVariants, kwLower, disambiguationMap)) {
    return false;
  }

  for (const q of queryVariants) {
    if (q === kwLower) return true;
    // Query contained in keyword (e.g., query "蝦皮" vs keyword "蝦皮購物")
    // Enforce ASCII word boundaries so "net" does NOT match "netflix".
    if (isPureAsciiToken(q)) {
      if (textContainsWord(kwLower, q)) return true;
    } else if (kwLower.includes(q)) {
      return true;
    }

    // Keyword contained in query (e.g., keyword "7-11" vs query "7-11門市")
    if (textContainsWord(q, kwLower)) return true;
  }
  return false;
}

/**
 * Directional merchant exclusion check (SPEC 2.5):
 * ONLY exact match or query contains exclusion (word boundary for ASCII).
 * NEVER exclLower.includes(queryLower) so "全聯" does NOT match excluded "大全聯".
 */
function hitsDirectionalExcludedMerchant(queryVariants, excludedMerchants = [], disambiguationMap = MERCHANT_DISAMBIGUATION) {
  if (!Array.isArray(excludedMerchants) || excludedMerchants.length === 0) {
    return null;
  }
  for (const rawEx of excludedMerchants) {
    const exLower = normalizeMerchantText(rawEx).toLowerCase();
    if (!exLower) continue;
    if (isDisambiguatedConflict(queryVariants, exLower, disambiguationMap)) {
      continue;
    }
    for (const q of queryVariants) {
      if (q === exLower) return rawEx;
      if (textContainsWord(q, exLower)) return rawEx;
    }
  }
  return null;
}

function resolveEffectiveRulesChannelTags(rule) {
  if (Array.isArray(rule.channel_tags) && rule.channel_tags.length > 0) {
    return rule.channel_tags;
  }
  if (rule.category && CATEGORY_TO_CHANNEL_TAG[rule.category]) {
    return [CATEGORY_TO_CHANNEL_TAG[rule.category]];
  }
  return [];
}

/**
 * Checks whether a rule matches transaction metadata criteria (dates, lifecycle, holidays,
 * 4-state currency_scope, 11 regions EEA vs GB, wallet bank restrictions, structured exclusions,
 * catalog/word-boundary/disambiguated merchant matching, channel_tags & whitelist isolation).
 */
export function doesRuleMatchTransaction(
  rule,
  card,
  {
    currency = "TWD",
    region = "TW",
    txDate,
    paymentChannel = null,
    channelMode = "physical",
    isOverseasAcquirer = false,
    category = null,
    channelTag = null,
    merchant = "",
    isAutoTopup = false,
    ticketBrand = null,
    allowMobileFallback = false,
    twCalendarOverrides = DEFAULT_TW_CALENDAR_OVERRIDES,
    merchantCatalog = [],
    merchantDisambiguation = MERCHANT_DISAMBIGUATION,
    paymentChannelBankRestrictions = PAYMENT_CHANNEL_BANK_RESTRICTIONS,
  }
) {
  if (!card || card.status !== "active") return { matched: false, reason: "card_inactive" };
  if (rule.status === "inactive") return { matched: false, reason: "rule_inactive" };
  if (!(rule.card_ids || []).includes(card.card_id)) {
    return { matched: false, reason: "card_mismatch" };
  }

  if (rule.effective_from && txDate < rule.effective_from) {
    return { matched: false, reason: "before_effective_from" };
  }

  let isExpiredPendingRenewal = false;
  if (rule.effective_until && txDate > rule.effective_until) {
    if (rule.lifecycle === "evergreen") {
      isExpiredPendingRenewal = true;
    } else {
      return { matched: false, reason: "expired" };
    }
  }

  let holidayFallback = false;
  if (rule.eligible_days === "weekend_holiday") {
    const h = isTaiwanHoliday(txDate, twCalendarOverrides);
    if (!h.isHoliday) {
      return { matched: false, reason: "not_weekend_holiday" };
    }
    holidayFallback = h.fallback;
  }

  // Dedicated wallet issuer bank restriction check
  if (paymentChannel && paymentChannelBankRestrictions?.[paymentChannel]) {
    const allowedBanks = paymentChannelBankRestrictions[paymentChannel];
    if (!allowedBanks.includes(card.bank_id)) {
      return { matched: false, reason: "wallet_bank_restricted" };
    }
  }

  const normRegion = normalizeInputRegionCode(region, currency);
  const isAnyChannelMode = channelMode === null;
  const normMode = channelMode === "online" ? "online" : "physical";
  const isOverseas =
    normRegion !== "TW" || currency !== "TWD" || Boolean(isOverseasAcquirer);
  const cScope = rule.currency_scope || "all";

  // 4-state currency_scope matrix (Phase 2B-3.8 stricter foreign region + foreign currency isolation)
  if (cScope === "domestic_twd" && !(normRegion === "TW" && currency === "TWD")) {
    return { matched: false, reason: "currency_scope_twd_only" };
  }
  if (cScope === "foreign_all" && !(normRegion !== "TW" && currency !== "TWD")) {
    return { matched: false, reason: "currency_scope_foreign_currency_only" };
  }
  if (
    cScope === "foreign_physical" &&
    !(
      normRegion !== "TW" &&
      currency !== "TWD" &&
      (isAnyChannelMode || normMode === "physical")
    )
  ) {
    return { matched: false, reason: "currency_scope_foreign_physical_only" };
  }
  if (cScope === "foreign_online") {
    if (isAnyChannelMode) {
      const hasMerchantQuery = Boolean(String(merchant || "").trim());
      const hasRuleMerchants =
        Array.isArray(rule.merchant_keywords) && rule.merchant_keywords.length > 0;
      const allowOverseasOnline =
        normRegion !== "TW" ||
        Boolean(isOverseasAcquirer) ||
        (hasMerchantQuery && hasRuleMerchants);
      if (!allowOverseasOnline) {
        return { matched: false, reason: "currency_scope_foreign_online_only" };
      }
    } else if (!((normRegion !== "TW" || Boolean(isOverseasAcquirer)) && normMode === "online")) {
      return { matched: false, reason: "currency_scope_foreign_online_only" };
    }
  }
  if ((cScope === "foreign" || cScope === "foreign_region") && !isOverseas) {
    return { matched: false, reason: "currency_scope_foreign_only" };
  }

  // Region exclusions (EEA vs GB strictly independent)
  if (normRegion !== "TW") {
    const excludedRegions = collectRuleExcludedRegions(rule);
    if (excludedRegions.has(normRegion)) {
      return { matched: false, reason: "excluded_region" };
    }
  }

  // Explicit target region whitelist (query EEA matches EEA or FR/DE/IT; NEVER GB)
  if (Array.isArray(rule.regions) && rule.regions.length > 0 && normRegion) {
    const normalizedRuleRegions = new Set();
    for (const tok of rule.regions) {
      for (const code of normalizeRegionToken(tok)) {
        if (EU_MEMBER_CODES.includes(code)) {
          normalizedRuleRegions.add("EEA");
        } else {
          normalizedRuleRegions.add(code);
        }
      }
    }

    const isMultiDimAllScope =
      cScope === "all" &&
      normRegion === "TW" &&
      (rule.category === "general" ||
        (rule.merchant_keywords || []).length > 0 ||
        (rule.payment_channels || []).length > 0);

    if (!isMultiDimAllScope && normalizedRuleRegions.size > 0) {
      const hitsSpecifiedRegion = normalizedRuleRegions.has("OVERSEAS")
        ? normRegion !== "TW"
        : normalizedRuleRegions.has(normRegion);
      if (!hitsSpecifiedRegion) {
        return { matched: false, reason: "region_mismatch" };
      }
    }
  }

  // Strict auto_topup isolation
  if (isAutoTopup) {
    if (rule.category !== "auto_topup") {
      return { matched: false, reason: "auto_topup_isolated" };
    }
    if (ticketBrand) {
      const reservedChannel = TICKET_BRAND_TO_TOPUP_CHANNEL[ticketBrand];
      const rc = Array.isArray(rule.payment_channels) ? rule.payment_channels : [];
      if (reservedChannel && rc.length > 0 && !rc.includes(reservedChannel)) {
        return { matched: false, reason: "ticket_brand_mismatch" };
      }
    }
  } else if (rule.category === "auto_topup") {
    return { matched: false, reason: "requires_auto_topup" };
  }

  // Channel tags resolution & structured excluded_channel_tags
  const effectiveQueryTag =
    channelTag || (category && CATEGORY_TO_CHANNEL_TAG[category]) || null;
  const ruleTags = resolveEffectiveRulesChannelTags(rule);

  if (effectiveQueryTag && Array.isArray(rule.excluded_channel_tags)) {
    if (rule.excluded_channel_tags.includes(effectiveQueryTag)) {
      return { matched: false, reason: "excluded_channel_tag" };
    }
  }

  // Merchant query normalization & directional exclusion
  const merchantTrimmed = normalizeMerchantText(merchant);
  const merchantLower = merchantTrimmed.toLowerCase();
  const queryInfo = merchantLower
    ? buildMerchantQueryVariants(
        merchantTrimmed,
        merchantCatalog,
        merchantDisambiguation
      )
    : { primary: "", variants: [], exactCatalogEntry: null };
  const queryVariants = queryInfo.variants;
  const catalogEntry = queryInfo.exactCatalogEntry || null;

  const rawSupportedMerchantChannels = Array.isArray(
    catalogEntry?.supported_payment_channels
  )
    ? catalogEntry.supported_payment_channels
        .map((c) => String(c || "").trim().toLowerCase())
        .filter(Boolean)
    : [];
  const supportedMerchantChannelSet =
    rawSupportedMerchantChannels.length > 0
      ? new Set(rawSupportedMerchantChannels)
      : null;
  const isChannelSupportedByMerchant = (ch) =>
    !supportedMerchantChannelSet ||
    supportedMerchantChannelSet.has(String(ch || "").trim().toLowerCase());

  if (queryVariants.length > 0) {
    if (Array.isArray(rule.excluded_merchants) && rule.excluded_merchants.length > 0) {
      const hitExcl = hitsDirectionalExcludedMerchant(
        queryVariants,
        rule.excluded_merchants,
        merchantDisambiguation
      );
      if (hitExcl) {
        return { matched: false, reason: "excluded_merchant" };
      }
    }
    // Legacy fallback if rule.exclusions present on unmigrated mock rules
    if (Array.isArray(rule.exclusions) && rule.exclusions.length > 0) {
      const hitLegacy = hitsDirectionalExcludedMerchant(
        queryVariants,
        rule.exclusions,
        merchantDisambiguation
      );
      if (hitLegacy) {
        return { matched: false, reason: "excluded_merchant" };
      }
    }
  }

  const ruleKeywords = Array.isArray(rule.merchant_keywords)
    ? rule.merchant_keywords
    : [];
  let matchedKeywords = [];
  if (queryVariants.length > 0 && ruleKeywords.length > 0) {
    matchedKeywords = ruleKeywords.filter((kw) =>
      matchMerchantKeyword(queryVariants, kw, merchantDisambiguation)
    );
  }
  const keywordMatched = matchedKeywords.length > 0;

  const allowNonGeneralMatched = Boolean(
    queryVariants.length > 0 &&
      Array.isArray(rule.allow_non_general_merchants) &&
      rule.allow_non_general_merchants.length > 0 &&
      hitsDirectionalExcludedMerchant(
        queryVariants,
        rule.allow_non_general_merchants,
        merchantDisambiguation
      )
  );

  // Payment channel check + merchant supported_payment_channels + excluded_payment_channels
  const ruleChannels = Array.isArray(rule.payment_channels)
    ? rule.payment_channels
    : [];
  const excludedChannels = Array.isArray(rule.excluded_payment_channels)
    ? rule.excluded_payment_channels
    : [];
  const hasExplicitMobileChannel = Boolean(
    paymentChannel && !isDirectCardChannel(paymentChannel)
  );
  let requiredPaymentChannels = [];

  if (hasExplicitMobileChannel) {
    if (!isAutoTopup && !isChannelSupportedByMerchant(paymentChannel)) {
      return { matched: false, reason: "merchant_unsupported_payment_channel" };
    }
    const payLower = String(paymentChannel).trim().toLowerCase();
    const hitsStructuredExcl = excludedChannels.some(
      (ex) => String(ex).trim().toLowerCase() === payLower
    );
    const hitsLegacyThirdPartyExcl =
      Array.isArray(rule.exclusions) &&
      rule.exclusions.some((ex) => String(ex).includes("第三方行動支付")) &&
      THIRD_PARTY_PAYMENT_CHANNELS.some((tp) => tp.toLowerCase() === payLower);

    if (hitsStructuredExcl || hitsLegacyThirdPartyExcl) {
      return { matched: false, reason: "excluded_mobile_pay" };
    }
    if (ruleChannels.length > 0) {
      const ok = ruleChannels.some((pc) => {
        const pcLower = String(pc).trim().toLowerCase();
        return (
          pcLower === payLower ||
          pcLower === "行動支付" ||
          (pcLower === "第三方支付" &&
            THIRD_PARTY_PAYMENT_CHANNELS.some((tp) => tp.toLowerCase() === payLower))
        );
      });
      if (!ok) return { matched: false, reason: "channel_mismatch" };
    }
  } else if (ruleChannels.length > 0 && paymentChannel !== null) {
    const allowsDirect = ruleChannels.some((pc) => isDirectCardChannel(pc));
    if (!allowsDirect) {
      if (merchantLower && (keywordMatched || allowNonGeneralMatched)) {
        const supportedMobile = extractCanonicalMobileChannels(
          ruleChannels
        ).filter((ch) => isChannelSupportedByMerchant(ch));
        if (supportedMobile.length === 0) {
          return {
            matched: false,
            reason: "merchant_unsupported_payment_channel",
          };
        }
        requiredPaymentChannels = supportedMobile;
      } else if (
        allowMobileFallback &&
        merchantLower &&
        !isAutoTopup &&
        rule.category !== "auto_topup"
      ) {
        const mobileCandidates = extractCanonicalMobileChannels(
          ruleChannels
        ).filter(
          (ch) =>
            !RESERVED_AUTO_TOPUP_CHANNELS.includes(ch) &&
            isChannelSupportedByMerchant(ch)
        );
        if (mobileCandidates.length > 0) {
          requiredPaymentChannels = mobileCandidates;
        } else {
          return { matched: false, reason: "channel_mismatch" };
        }
      } else if (isAutoTopup && rule.category === "auto_topup") {
        requiredPaymentChannels = [];
      } else {
        return { matched: false, reason: "channel_mismatch" };
      }
    } else if (!isAutoTopup && !isChannelSupportedByMerchant("實體卡")) {
      const supportedMobile = extractCanonicalMobileChannels(
        ruleChannels
      ).filter((ch) => isChannelSupportedByMerchant(ch));
      if (
        supportedMobile.length > 0 &&
        merchantLower &&
        (keywordMatched || allowNonGeneralMatched || allowMobileFallback)
      ) {
        requiredPaymentChannels = supportedMobile;
      } else {
        return {
          matched: false,
          reason: "merchant_unsupported_payment_channel",
        };
      }
    }
  } else if (
    paymentChannel !== null &&
    !isAutoTopup &&
    !isChannelSupportedByMerchant("實體卡")
  ) {
    return { matched: false, reason: "merchant_unsupported_payment_channel" };
  }

  // Non-general merchant strict gate: blocks general & generic mobile-pay rules unless explicitly whitelisted
  if (catalogEntry?.is_non_general_merchant && !isAutoTopup) {
    if (!keywordMatched && !allowNonGeneralMatched) {
      return {
        matched: false,
        reason: "non_general_merchant_requires_whitelist",
      };
    }
  }

  // Channel tag isolation when query specifies a channelTag or category
  if (effectiveQueryTag) {
    if (NON_GENERAL_CHANNEL_TAGS.includes(effectiveQueryTag)) {
      const hasNonGeneralTag =
        ruleTags.includes(effectiveQueryTag) ||
        (category && rule.category === category);
      if (!hasNonGeneralTag) {
        return { matched: false, reason: "non_general_tag_mismatch" };
      }
    } else {
      const hasMatchingOrGeneralTag =
        ruleTags.includes(effectiveQueryTag) ||
        ruleTags.includes("一般消費") ||
        (category && (rule.category === category || rule.category === "general"));
      if (!hasMatchingOrGeneralTag) {
        return { matched: false, reason: "channel_tag_mismatch" };
      }
    }
  }

  // Whitelist merchant_keywords vs keyword-less non-general rule isolation
  if (ruleKeywords.length > 0) {
    // Whitelist rules ONLY match when merchant is non-empty and hits a keyword
    // (Backward compat: legacy mock tests querying category without channel_tags on a keyword rule)
    if (!keywordMatched) {
      const isLegacyMockCategoryMatch =
        Boolean(category) &&
        !Array.isArray(rule.channel_tags) &&
        rule.category === category &&
        !merchantLower;
      if (!isLegacyMockCategoryMatch) {
        return { matched: false, reason: "merchant_mismatch" };
      }
    }
  } else if (!ruleTags.includes("一般消費") && !isAutoTopup) {
    // Keyword-less rule without "一般消費" (e.g. insurance, keywordless dining):
    // matches ONLY when query brings a matching channelTag / category!
    const matchesTag = Boolean(
      effectiveQueryTag &&
        (ruleTags.includes(effectiveQueryTag) ||
          (category && rule.category === category))
    );
    const matchesExplicitMobile = Boolean(
      hasExplicitMobileChannel && ruleChannels.length > 0 && !effectiveQueryTag
    );
    if (!matchesTag && !matchesExplicitMobile) {
      return { matched: false, reason: "non_general_rule_requires_tag" };
    }
  }

  return {
    matched: true,
    reason: null,
    matchedKeywords,
    keywordMatched,
    requiredPaymentChannels,
    isExpiredPendingRenewal,
    holidayFallback,
  };
}

function doesLedgerTxMatchCumulativeScope(tx, rule) {
  const cScope = rule.currency_scope || "all";
  const txCur = tx.currency || "TWD";
  const txReg = normalizeInputRegionCode(tx.region || CURRENCY_TO_DEFAULT_REGION[txCur] || "TW", txCur);
  const txMode = tx.channel_mode || "physical";

  if (cScope === "domestic_twd" && !(txReg === "TW" && txCur === "TWD")) {
    return false;
  }
  if (cScope === "foreign_all" && !(txReg !== "TW" && txCur !== "TWD")) {
    return false;
  }
  if (
    cScope === "foreign_physical" &&
    !(txReg !== "TW" && txCur !== "TWD" && txMode === "physical")
  ) {
    return false;
  }
  if (
    cScope === "foreign_online" &&
    !((txReg !== "TW" || Boolean(tx.is_overseas_acquirer)) && txMode === "online")
  ) {
    return false;
  }

  if (txReg !== "TW") {
    const excludedRegions = collectRuleExcludedRegions(rule);
    if (excludedRegions.has(txReg)) return false;
  }

  if (Array.isArray(rule.regions) && rule.regions.length > 0) {
    const normalizedRuleRegions = new Set();
    for (const tok of rule.regions) {
      for (const code of normalizeRegionToken(tok)) {
        normalizedRuleRegions.add(EU_MEMBER_CODES.includes(code) ? "EEA" : code);
      }
    }
    if (normalizedRuleRegions.size > 0 && !normalizedRuleRegions.has("OVERSEAS")) {
      if (!normalizedRuleRegions.has(txReg)) return false;
    }
  }

  // Payment channel & excluded payment channel filtering
  const txPayRaw = tx.payment_channel ? String(tx.payment_channel).trim() : "";
  const txPayLower = txPayRaw.toLowerCase();
  const excludedChannels = Array.isArray(rule.excluded_payment_channels)
    ? rule.excluded_payment_channels
    : [];
  const ruleChannels = Array.isArray(rule.payment_channels)
    ? rule.payment_channels
    : [];

  if (txPayLower && excludedChannels.length > 0) {
    if (
      excludedChannels.some(
        (ex) => String(ex).trim().toLowerCase() === txPayLower
      )
    ) {
      return false;
    }
  }
  if (txPayLower && ruleChannels.length > 0) {
    const isDirect = isDirectCardChannel(txPayRaw);
    const matchesChannel = isDirect
      ? ruleChannels.some((pc) => isDirectCardChannel(pc))
      : ruleChannels.some((pc) => {
          const pcLower = String(pc).trim().toLowerCase();
          return (
            pcLower === txPayLower ||
            pcLower === "行動支付" ||
            (pcLower === "第三方支付" &&
              THIRD_PARTY_PAYMENT_CHANNELS.some(
                (tp) => tp.toLowerCase() === txPayLower
              ))
          );
        });
    if (!matchesChannel) return false;
  }

  // Channel tag & excluded channel tag filtering (when tx carries channel_tag)
  if (tx.channel_tag) {
    if (
      Array.isArray(rule.excluded_channel_tags) &&
      rule.excluded_channel_tags.includes(tx.channel_tag)
    ) {
      return false;
    }
    const ruleTags = resolveEffectiveRulesChannelTags(rule);
    if (
      ruleTags.length > 0 &&
      !ruleTags.includes("一般消費") &&
      !ruleTags.includes(tx.channel_tag)
    ) {
      return false;
    }
  }

  // Merchant exclusion (directional) & whitelist keyword filtering
  const txMerchantInfo = tx.merchant ? buildMerchantQueryVariants(tx.merchant, []) : null;
  if (
    txMerchantInfo &&
    Array.isArray(rule.excluded_merchants) &&
    rule.excluded_merchants.length > 0
  ) {
    if (hitsDirectionalExcludedMerchant(txMerchantInfo.variants, rule.excluded_merchants)) {
      return false;
    }
  }
  if (Array.isArray(rule.merchant_keywords) && rule.merchant_keywords.length > 0) {
    if (!txMerchantInfo || txMerchantInfo.variants.length === 0) {
      return false;
    }
    const hitWhitelist = rule.merchant_keywords.some((kw) =>
      matchMerchantKeyword(txMerchantInfo.variants, kw, MERCHANT_DISAMBIGUATION)
    );
    if (!hitWhitelist) return false;
  }

  return true;
}

/**
 * Computes prior spend/reward/qualified-count usage in the rule's bucket and period
 * from active ledger transactions.
 */
export function computeUsedCapFromTransactions({
  rule,
  card,
  bank = null,
  periodKey,
  periodCycleType = null,
  transactions = [],
  cardsById = {},
  fxRates = DEFAULT_FX_RATES,
  filterByRuleScope = false,
  projectedLedger = null,
}) {
  if (
    (!projectedLedger || !Array.isArray(projectedLedger.activeTransactions)) &&
    (!transactions || transactions.length === 0)
  ) {
    return { usedSpendTwd: 0, usedRewardTwd: 0, qualifiedTxCount: 0, usedFixedBonusTwd: 0 };
  }

  const { activeTransactions } =
    projectedLedger && Array.isArray(projectedLedger.activeTransactions)
      ? projectedLedger
      : projectLedgerState(transactions);
  const groupId = rule.cap_group_id || null;
  const cycleToUse = periodCycleType || rule.cap_period || "unlimited";
  const minTx = rule.min_tx_amount ?? 0;
  const fixedBonusPerTx = Number(rule.fixed_bonus_reward || 0);
  const isAutoTopupRule = rule.category === "auto_topup";
  const allowedAutoTopupChannels =
    isAutoTopupRule && Array.isArray(rule.payment_channels)
      ? rule.payment_channels.filter(Boolean)
      : [];
  const resolvedAutoTopupParams = isAutoTopupRule
    ? resolveEffectiveRuleParams(rule, card, bank).params
    : null;
  const autoTopupCapRate = resolvedAutoTopupParams
    ? resolvedAutoTopupParams.cap_applies_to === "bonus_only"
      ? Number(resolvedAutoTopupParams.bonus_rate ?? 0)
      : Number(
          resolvedAutoTopupParams.total_rate ??
            resolvedAutoTopupParams.bonus_rate ??
            0
        )
    : 0;

  let usedSpendTwd = 0;
  let usedRewardTwd = 0;
  let qualifiedTxCount = 0;
  let usedFixedBonusTwd = 0;

  for (const tx of activeTransactions) {
    if (!tx.card_id) continue;
    const kind = tx.transaction_kind;
    if (
      kind !== "purchase" &&
      kind !== "ticket_topup" &&
      kind !== "bill_settlement" &&
      kind !== "refund"
    ) {
      continue;
    }

    if (isAutoTopupRule) {
      if (kind !== "ticket_topup") continue;
      if (
        allowedAutoTopupChannels.length > 0 &&
        (!tx.payment_channel ||
          !allowedAutoTopupChannels.includes(tx.payment_channel))
      ) {
        continue;
      }
    } else if (kind === "ticket_topup") {
      continue;
    }

    const txCard = cardsById[tx.card_id] || (tx.card_id === card.card_id ? card : null);
    if (!txCard) continue;

    const matchesBucket = groupId
      ? (rule.card_ids || []).includes(tx.card_id) ||
        txCard.switch_group_id === groupId ||
        groupId === `tentative_bank:${txCard.bank_id}`
      : tx.card_id === card.card_id;

    if (!matchesBucket) continue;

    const txPeriod = computePeriodKey(cycleToUse, tx.transaction_date, txCard, bank, {
      postedDate: tx.posted_date || null,
      billingCycleOverride: tx.billing_cycle_override || null,
      effectiveFrom: rule.effective_from,
      effectiveUntil: rule.effective_until,
    });

    if (txPeriod !== periodKey) continue;

    if (filterByRuleScope && !doesLedgerTxMatchCumulativeScope(tx, rule)) {
      continue;
    }

    const rate = fxRates?.[tx.currency || "TWD"] ?? 1;
    const txSpendTwd = Number(tx.amount || 0) * rate;
    usedSpendTwd += txSpendTwd;

    // Positive qualifying purchases only count toward fixed_per_tx qualified count
    if (kind !== "refund" && txSpendTwd >= minTx) {
      qualifiedTxCount += 1;
      if (fixedBonusPerTx > 0) {
        usedFixedBonusTwd += fixedBonusPerTx;
      }
    }

    if (isAutoTopupRule) {
      if (typeof tx.recorded_reward_twd === "number") {
        usedRewardTwd += tx.recorded_reward_twd;
      } else if (txSpendTwd >= minTx) {
        if (rule.reward_mode === "fixed_per_tx" && fixedBonusPerTx > 0) {
          usedRewardTwd += fixedBonusPerTx;
        } else if (autoTopupCapRate > 0) {
          const rawTxReward = txSpendTwd * (autoTopupCapRate / 100);
          usedRewardTwd +=
            rule.rounding_mode === "round"
              ? Math.round(rawTxReward)
              : Math.floor(rawTxReward);
        }
      }
    } else if (typeof tx.recorded_reward_twd === "number") {
      usedRewardTwd += tx.recorded_reward_twd;
    }
  }

  return {
    usedSpendTwd: Math.max(0, usedSpendTwd),
    usedRewardTwd: Math.max(0, usedRewardTwd),
    qualifiedTxCount,
    usedFixedBonusTwd,
  };
}

function computeCoreReward({
  amountTwd,
  baseRate,
  bonusRate,
  totalRate,
  overflowRate,
  explicitInstallmentOverflow = false,
  capAmount,
  capType,
  capAppliesTo,
  usedInPeriod = 0,
  excludeBaseRate = false,
  roundingMode = "floor",
}) {
  const warnings = [];

  let effectiveOverflowRate = overflowRate;
  if (explicitInstallmentOverflow && overflowRate !== null && overflowRate !== undefined) {
    effectiveOverflowRate = Number(overflowRate);
  } else if (excludeBaseRate) {
    effectiveOverflowRate = 0;
  } else if (overflowRate === null || overflowRate === undefined) {
    if (baseRate !== null && baseRate !== undefined && Number(baseRate) > 0) {
      effectiveOverflowRate = Number(baseRate);
    } else {
      effectiveOverflowRate = 0;
    }
  } else {
    effectiveOverflowRate = Number(overflowRate);
  }

  let coveredAmount = amountTwd;
  let overflowAmount = 0;

  if (capAmount !== null && capAmount !== undefined && capType) {
    const remainingCap = Math.max(0, Number(capAmount) - Number(usedInPeriod || 0));

    if (capType === "spend") {
      coveredAmount = Math.min(amountTwd, remainingCap);
      overflowAmount = Math.max(0, amountTwd - coveredAmount);
    } else if (capType === "reward") {
      const rateScope = capAppliesTo === "total_rate" ? totalRate : bonusRate;
      if (rateScope > 0) {
        coveredAmount = Math.min(amountTwd, remainingCap / (rateScope / 100));
      } else {
        coveredAmount = amountTwd;
      }
      overflowAmount = Math.max(0, amountTwd - coveredAmount);
    }
  }

  if (
    overflowAmount > 0 &&
    !excludeBaseRate &&
    !explicitInstallmentOverflow &&
    (overflowRate === null || overflowRate === undefined)
  ) {
    if (baseRate !== null && baseRate !== undefined && Number(baseRate) > 0) {
      warnings.push("超額回饋率未查證（暫以基礎回饋率估算）");
    } else {
      warnings.push("超額回饋率未查證（暫以 0% 估算）");
    }
  }

  const exactRewardTwd =
    coveredAmount * (totalRate / 100) +
    overflowAmount * (effectiveOverflowRate / 100);
  const rewardTwd =
    roundingMode === "round"
      ? Math.round(exactRewardTwd)
      : Math.floor(exactRewardTwd);

  return {
    coveredAmount,
    overflowAmount,
    exactRewardTwd,
    rewardTwd,
    effectiveOverflowRate,
    warnings,
  };
}

function getTierRewardAtSpend(tiers = [], spendTwd = 0) {
  const sorted = [...tiers].sort((a, b) => Number(a.min_spend) - Number(b.min_spend));
  let reward = 0;
  let reachedMinSpend = 0;
  for (const t of sorted) {
    if (spendTwd >= Number(t.min_spend)) {
      reward = Number(t.reward || 0);
      reachedMinSpend = Number(t.min_spend);
    }
  }
  const nextTier = sorted.find((t) => Number(t.min_spend) > spendTwd) || null;
  return { reward, reachedMinSpend, nextTier, sorted };
}

/**
 * Calculates exact reward, FX net reward, 3 reward modes + retroactive threshold,
 * monthly_condition gating, installment impacts, registration gating, and warnings
 * for a single (rule, card) evaluation.
 */
export function calculateRuleReward({
  rule,
  card,
  bank = null,
  amount,
  currency = "TWD",
  region = "TW",
  txDate,
  postedDate = null,
  billingCycleOverride = null,
  paymentChannel = null,
  channelMode = "physical",
  isOverseasAcquirer = false,
  category = null,
  channelTag = null,
  merchant = "",
  isAutoTopup = false,
  ticketBrand = null,
  allowMobileFallback = false,
  isInstallment = false,
  installmentPeriods = 1,
  fxRates = DEFAULT_FX_RATES,
  usageByBucket = null,
  transactions = [],
  ruleRegistrations = [],
  monthlyConditions = {},
  twCalendarOverrides = DEFAULT_TW_CALENDAR_OVERRIDES,
  merchantCatalog = [],
  merchantDisambiguation = MERCHANT_DISAMBIGUATION,
  paymentChannelBankRestrictions = PAYMENT_CHANNEL_BANK_RESTRICTIONS,
  cardsById = null,
  roundingMode = "floor",
}) {
  const match = doesRuleMatchTransaction(rule, card, {
    currency,
    region,
    txDate,
    paymentChannel,
    channelMode,
    isOverseasAcquirer,
    category,
    channelTag,
    merchant,
    isAutoTopup,
    ticketBrand,
    allowMobileFallback,
    twCalendarOverrides,
    merchantCatalog,
    merchantDisambiguation,
    paymentChannelBankRestrictions,
  });
  if (!match.matched) {
    return {
      matched: false,
      reason: match.reason,
      reward_twd: 0,
      net_reward_twd: 0,
      warnings: [],
    };
  }

  const effectiveRoundingMode = rule.rounding_mode || roundingMode || "floor";
  const roundReward = (exact) =>
    effectiveRoundingMode === "round" ? Math.round(exact) : Math.floor(exact);

  const isRateOnly =
    amount === null || amount === undefined || amount === "";
  const normRegion = normalizeInputRegionCode(region, currency);
  const isOverseas =
    normRegion !== "TW" || currency !== "TWD" || Boolean(isOverseasAcquirer);
  const fxRate = Number(fxRates?.[currency] ?? 1);
  const amountTwd = isRateOnly ? null : Number(amount) * fxRate;

  const fxWaived =
    (card.fx_fee_waived_currencies || []).includes(currency) ||
    Boolean(rule.fx_fee_waived);
  const estimatedFxFeeRate =
    isOverseas && !fxWaived ? Number(card.fx_fee_rate ?? 1.5) : 0;
  const estimatedFxFeeTwd = isRateOnly
    ? null
    : isOverseas && !fxWaived
    ? Math.round(amountTwd * ((card.fx_fee_rate ?? 1.5) / 100))
    : 0;

  const { params, warnings } = resolveEffectiveRuleParams(rule, card, bank);

  if (match.isExpiredPendingRenewal) {
    warnings.push(`⚠️ 待續約（原效期 ${rule.effective_until}）`);
  }
  if (match.holidayFallback) {
    warnings.push(
      `查無 ${String(txDate).slice(0, 4)} 年假日行事曆，暫依週六日判定`
    );
  }
  if (rule.cap_group_tentative) {
    warnings.push("暫定銀行歸戶群組待查證");
  }
  if (Array.isArray(rule.unmodeled_conditions) && rule.unmodeled_conditions.length > 0) {
    warnings.push(...rule.unmodeled_conditions);
  }
  if (rule.verified_at === null || rule.verified_at === undefined) {
    warnings.push("規則尚未查證，請核對官網條款");
  }

  // Quota exhausted (official announcement ended early, distinct from normal expiry/inactive)
  if (rule.quota_exhausted) {
    const dateSuffix = rule.quota_exhausted_at ? `（${rule.quota_exhausted_at}）` : "";
    warnings.push(`官方公告已額滿${dateSuffix}`);
    return {
      matched: true,
      quota_exhausted: true,
      quota_exhausted_at: rule.quota_exhausted_at ?? null,
      is_rate_only: isRateOnly,
      rule_id: rule.rule_id,
      card_id: card.card_id,
      plan_name: rule.plan_name,
      category: rule.category || "general",
      verified_at: rule.verified_at ?? null,
      source_url: rule.source_url ?? null,
      is_stackable_independent: Boolean(rule.is_stackable_independent),
      matched_keywords: match.matchedKeywords || [],
      keyword_matched: Boolean(match.keywordMatched),
      required_payment_channels: match.requiredPaymentChannels || [],
      effective_total_rate: 0,
      estimated_fx_fee_rate: estimatedFxFeeRate,
      net_rate: Math.round((0 - estimatedFxFeeRate) * 100) / 100,
      min_tx_hint: null,
      rate_only_condition_label: null,
      amount_twd: amountTwd,
      exact_reward_twd: isRateOnly ? null : 0,
      reward_twd: isRateOnly ? null : 0,
      estimated_fx_fee_twd: estimatedFxFeeTwd,
      net_reward_twd: isRateOnly ? null : 0 - estimatedFxFeeTwd,
      warnings,
    };
  }

  // reference_only rules do NOT enter calculation or ranking; attach as reference badge only
  if (rule.reference_only) {
    return {
      matched: true,
      reference_only: true,
      is_rate_only: isRateOnly,
      rule_id: rule.rule_id,
      card_id: card.card_id,
      plan_name: rule.plan_name,
      verified_at: rule.verified_at ?? null,
      source_url: rule.source_url ?? null,
      matched_keywords: match.matchedKeywords || [],
      keyword_matched: Boolean(match.keywordMatched),
      required_payment_channels: match.requiredPaymentChannels || [],
      effective_total_rate: 0,
      estimated_fx_fee_rate: estimatedFxFeeRate,
      net_rate: 0,
      min_tx_hint: null,
      rate_only_condition_label: null,
      amount_twd: amountTwd,
      exact_reward_twd: isRateOnly ? null : 0,
      reward_twd: isRateOnly ? null : 0,
      estimated_fx_fee_twd: estimatedFxFeeTwd,
      net_reward_twd: isRateOnly ? null : 0,
      warnings,
    };
  }

  // Min transaction threshold check: block only in specified-amount mode; attach hint in pure-rate mode (D-25)
  let minTxHint = null;
  if (rule.min_tx_amount !== null && rule.min_tx_amount !== undefined) {
    if (isRateOnly) {
      if (Number(rule.min_tx_amount) > 0) {
        minTxHint = `單筆滿 ${Number(rule.min_tx_amount).toLocaleString("zh-TW")} 元起`;
      }
    } else if (amountTwd < rule.min_tx_amount) {
      warnings.push(`未達單筆最低消費門檻 ${rule.min_tx_amount} 元`);
      return {
        matched: true,
        is_rate_only: false,
        rule_id: rule.rule_id,
        card_id: card.card_id,
        plan_name: rule.plan_name,
        verified_at: rule.verified_at ?? null,
        matched_keywords: match.matchedKeywords || [],
        keyword_matched: Boolean(match.keywordMatched),
        required_payment_channels: match.requiredPaymentChannels || [],
        effective_total_rate: 0,
        estimated_fx_fee_rate: estimatedFxFeeRate,
        net_rate: Math.round((0 - estimatedFxFeeRate) * 100) / 100,
        min_tx_hint: null,
        rate_only_condition_label: null,
        amount_twd: amountTwd,
        exact_reward_twd: 0,
        reward_twd: 0,
        estimated_fx_fee_twd: estimatedFxFeeTwd,
        net_reward_twd: 0 - estimatedFxFeeTwd,
        warnings,
      };
    }
  }

  const periodKey = computePeriodKey(
    rule.cap_period || "unlimited",
    txDate,
    card,
    bank,
    {
      postedDate,
      billingCycleOverride,
      effectiveFrom: rule.effective_from,
      effectiveUntil: rule.effective_until,
    }
  );

  // Determine prior usage in this bucket & period
  const bucketKey = rule.cap_group_id || card.card_id;
  let usedInPeriod = 0;
  let ledgerUsage = null;
  if (usageByBucket) {
    usedInPeriod =
      usageByBucket[`${bucketKey}__${periodKey}`] ??
      usageByBucket[bucketKey] ??
      0;
  } else if (transactions.length > 0 && params.cap_amount !== null) {
    ledgerUsage = computeUsedCapFromTransactions({
      rule,
      card,
      bank,
      periodKey,
      periodCycleType: rule.cap_period || "unlimited",
      transactions,
      cardsById: cardsById || { [card.card_id]: card },
      fxRates,
      filterByRuleScope: Boolean(rule.cap_is_isolated),
    });
    usedInPeriod =
      params.cap_type === "reward"
        ? rule.reward_mode === "fixed_per_tx" && !ledgerUsage.usedRewardTwd
          ? ledgerUsage.usedFixedBonusTwd
          : ledgerUsage.usedRewardTwd
        : ledgerUsage.usedSpendTwd;
  }

  // Monthly variable condition check (stored in app_state.monthly_conditions)
  let effBaseRate = Number(params.base_rate || 0);
  let effBonusRate = Number(params.bonus_rate || 0);
  let effTotalRate = Number(params.total_rate || 0);
  let effOverflowRate = params.overflow_rate;
  let explicitInstallmentOverflow = false;
  let effAmountForCalc = isRateOnly ? 0 : amountTwd;
  let excludeBaseRate = false;
  let recognitionMode = "full";
  let installmentMeta = null;

  if (rule.monthly_condition && rule.monthly_condition.id) {
    const condMonth = String(postedDate || txDate).slice(0, 7);
    const condKey = `${rule.monthly_condition.id}:${condMonth}`;
    const isConditionMet = Boolean(monthlyConditions?.[condKey]);
    if (!isConditionMet) {
      warnings.push(
        `未達成每月條件「${rule.monthly_condition.label}」（加碼 ${effBonusRate}% 不計入）`
      );
      effBonusRate = 0;
      effTotalRate = effBaseRate;
    }
  }

  // Installment 0-interest evaluation (D-18, Schema 4.1 overflow_rate & excluded_merchants)
  if (isInstallment) {
    const pol = rule.installment_policy || {};
    const eligible = pol.eligible ?? null;
    recognitionMode = pol.recognition_mode || "unknown";

    if (eligible === false) {
      warnings.push("此卡分期不計回饋");
      return {
        matched: true,
        is_rate_only: isRateOnly,
        rule_id: rule.rule_id,
        card_id: card.card_id,
        plan_name: rule.plan_name,
        verified_at: rule.verified_at ?? null,
        matched_keywords: match.matchedKeywords || [],
        keyword_matched: Boolean(match.keywordMatched),
        required_payment_channels: match.requiredPaymentChannels || [],
        effective_total_rate: 0,
        estimated_fx_fee_rate: estimatedFxFeeRate,
        net_rate: Math.round((0 - estimatedFxFeeRate) * 100) / 100,
        min_tx_hint: minTxHint,
        rate_only_condition_label: null,
        amount_twd: amountTwd,
        period_key: periodKey,
        exact_reward_twd: isRateOnly ? null : 0,
        reward_twd: isRateOnly ? null : 0,
        estimated_fx_fee_twd: estimatedFxFeeTwd,
        net_reward_twd: isRateOnly ? null : 0 - estimatedFxFeeTwd,
        warnings,
      };
    }

    // Check installment_policy.excluded_merchants directionally
    if (merchant && Array.isArray(pol.excluded_merchants) && pol.excluded_merchants.length > 0) {
      const qInfo = buildMerchantQueryVariants(merchant, merchantCatalog);
      const hitInstExcl = hitsDirectionalExcludedMerchant(
        qInfo.variants,
        pol.excluded_merchants,
        merchantDisambiguation
      );
      if (hitInstExcl) {
        warnings.push(`此特店不適用分期回饋（${hitInstExcl}）`);
        return {
          matched: true,
          is_rate_only: isRateOnly,
          rule_id: rule.rule_id,
          card_id: card.card_id,
          plan_name: rule.plan_name,
          verified_at: rule.verified_at ?? null,
          matched_keywords: match.matchedKeywords || [],
          keyword_matched: Boolean(match.keywordMatched),
          required_payment_channels: match.requiredPaymentChannels || [],
          effective_total_rate: 0,
          estimated_fx_fee_rate: estimatedFxFeeRate,
          net_rate: Math.round((0 - estimatedFxFeeRate) * 100) / 100,
          min_tx_hint: minTxHint,
          rate_only_condition_label: null,
          amount_twd: amountTwd,
          period_key: periodKey,
          exact_reward_twd: isRateOnly ? null : 0,
          reward_twd: isRateOnly ? null : 0,
          estimated_fx_fee_twd: estimatedFxFeeTwd,
          net_reward_twd: isRateOnly ? null : 0 - estimatedFxFeeTwd,
          warnings,
        };
      }
    }

    if (eligible === null) {
      const hypo = isRateOnly
        ? null
        : computeCoreReward({
            amountTwd,
            baseRate: effBaseRate,
            bonusRate: effBonusRate,
            totalRate: effTotalRate,
            overflowRate: effOverflowRate,
            capAmount: params.cap_amount,
            capType: params.cap_type,
            capAppliesTo: params.cap_applies_to,
            usedInPeriod,
            roundingMode: effectiveRoundingMode,
          });
      warnings.push(
        isRateOnly
          ? `分期回饋政策未查證（暫計 0%，原率 ${effTotalRate}%）`
          : `分期回饋政策未查證（暫計 0，若支援原率估約 ${hypo.rewardTwd}）`
      );
      return {
        matched: true,
        is_rate_only: isRateOnly,
        rule_id: rule.rule_id,
        card_id: card.card_id,
        plan_name: rule.plan_name,
        verified_at: rule.verified_at ?? null,
        matched_keywords: match.matchedKeywords || [],
        keyword_matched: Boolean(match.keywordMatched),
        required_payment_channels: match.requiredPaymentChannels || [],
        effective_total_rate: 0,
        estimated_fx_fee_rate: estimatedFxFeeRate,
        net_rate: Math.round((0 - estimatedFxFeeRate) * 100) / 100,
        min_tx_hint: minTxHint,
        rate_only_condition_label: null,
        amount_twd: amountTwd,
        period_key: periodKey,
        hypothetical_reward_twd: hypo ? hypo.rewardTwd : null,
        exact_reward_twd: isRateOnly ? null : 0,
        reward_twd: isRateOnly ? null : 0,
        estimated_fx_fee_twd: estimatedFxFeeTwd,
        net_reward_twd: isRateOnly ? null : 0 - estimatedFxFeeTwd,
        warnings,
      };
    }

    // eligible === true
    if (pol.exclude_base_rate) {
      excludeBaseRate = true;
      effBaseRate = 0;
      const rateInside =
        pol.rate_override !== null && pol.rate_override !== undefined
          ? Number(pol.rate_override)
          : effBonusRate;
      effBonusRate = rateInside;
      effTotalRate = rateInside;
      warnings.push("分期不含基本回饋，僅計加碼");
    } else if (pol.rate_override !== null && pol.rate_override !== undefined) {
      effTotalRate = Number(pol.rate_override);
      effBonusRate = Math.max(0, effTotalRate - effBaseRate);
    }

    // Installment overflow_rate precedence (SPEC 2.5):
    // installment_policy.overflow_rate ?? (exclude_base_rate ? 0 : params.overflow_rate)
    if (pol.overflow_rate !== null && pol.overflow_rate !== undefined) {
      effOverflowRate = Number(pol.overflow_rate);
      explicitInstallmentOverflow = true;
    } else if (excludeBaseRate) {
      effOverflowRate = 0;
      explicitInstallmentOverflow = true;
    }

    if (!isRateOnly && recognitionMode === "per_period" && Number(installmentPeriods) > 1) {
      effAmountForCalc = amountTwd / Number(installmentPeriods);
    }
    installmentMeta = {
      eligible: true,
      recognition_mode: recognitionMode,
      exclude_base_rate: excludeBaseRate,
      rate_override: pol.rate_override ?? null,
      overflow_rate: effOverflowRate ?? null,
    };
  }

  // Reward calculation by reward_mode
  const rewardMode = rule.reward_mode || "rate";
  let core = null;
  let thresholdProgress = null;
  let computedEffectiveRate = effTotalRate;
  let rateOnlyConditionLabel = null;

  if (isRateOnly) {
    if (rewardMode === "fixed_per_tx") {
      computedEffectiveRate = effBaseRate;
      const minTxStr = Number(rule.min_tx_amount || 0).toLocaleString("zh-TW");
      const bonusPtsStr = Number(rule.fixed_bonus_reward || 0).toLocaleString("zh-TW");
      rateOnlyConditionLabel = `單筆滿 ${minTxStr} 贈 ${bonusPtsStr} 點${
        effBaseRate > 0 ? ` + ${effBaseRate}%` : ""
      }`;
    } else if (rewardMode === "cumulative_tiered_fixed") {
      computedEffectiveRate = effBaseRate;
      const tiers = Array.isArray(rule.tiered_fixed_rewards)
        ? rule.tiered_fixed_rewards
        : [];
      if (tiers.length > 0) {
        rateOnlyConditionLabel = [...tiers]
          .sort((a, b) => Number(a.min_spend) - Number(b.min_spend))
          .map(
            (t) =>
              `滿 ${Number(t.min_spend).toLocaleString("zh-TW")} 送 ${Number(
                t.reward
              ).toLocaleString("zh-TW")}`
          )
          .join(" / ");
      }
    } else if (rule.retroactive_on_threshold && rule.min_period_spend > 0) {
      const cumPeriodType = rule.cumulative_period || rule.cap_period || "quarter";
      const cumPeriodKey = computePeriodKey(cumPeriodType, txDate, card, bank, {
        postedDate,
        billingCycleOverride,
        effectiveFrom: rule.effective_from,
        effectiveUntil: rule.effective_until,
      });
      let priorCumSpendTwd = 0;
      if (usageByBucket) {
        priorCumSpendTwd =
          usageByBucket[`${bucketKey}__cum__${cumPeriodKey}`] ??
          usageByBucket[`${bucketKey}__${cumPeriodKey}`] ??
          usageByBucket[bucketKey] ??
          0;
      } else if (transactions.length > 0) {
        priorCumSpendTwd = computeUsedCapFromTransactions({
          rule,
          card,
          bank,
          periodKey: cumPeriodKey,
          periodCycleType: cumPeriodType,
          transactions,
          cardsById: cardsById || { [card.card_id]: card },
          fxRates,
          filterByRuleScope: true,
        }).usedSpendTwd;
      }
      const minSpend = Number(rule.min_period_spend);
      if (priorCumSpendTwd >= minSpend) {
        computedEffectiveRate = effTotalRate;
      } else {
        computedEffectiveRate = 0;
        rateOnlyConditionLabel = `累計滿 ${minSpend.toLocaleString(
          "zh-TW"
        )} 元回溯 +${effTotalRate}%`;
      }
    } else {
      computedEffectiveRate = effTotalRate;
    }

    core = {
      coveredAmount: null,
      overflowAmount: null,
      exactRewardTwd: null,
      rewardTwd: null,
      effectiveOverflowRate: effOverflowRate,
      warnings: [],
    };
  } else if (rewardMode === "fixed_per_tx") {
    const fixedPerTx = Number(rule.fixed_bonus_reward || 0);
    const remainingBonusCap =
      params.cap_amount !== null && params.cap_amount !== undefined
        ? Math.max(0, Number(params.cap_amount) - Number(usedInPeriod || 0))
        : Infinity;
    const bonusReward = Math.min(fixedPerTx, remainingBonusCap);
    const baseReward = effAmountForCalc * (effBaseRate / 100);
    const exactRewardTwd = baseReward + bonusReward;
    const rewardTwd = roundReward(exactRewardTwd);
    computedEffectiveRate =
      effAmountForCalc > 0
        ? Math.round((rewardTwd / effAmountForCalc) * 10000) / 100
        : 0;

    if (remainingBonusCap <= 0 && fixedPerTx > 0) {
      warnings.push(`單筆贈點本月已達上限 ${params.cap_amount}，本筆僅計基本 ${effBaseRate}%`);
    }

    core = {
      coveredAmount: effAmountForCalc,
      overflowAmount: 0,
      exactRewardTwd,
      rewardTwd,
      effectiveOverflowRate: effBaseRate,
      warnings: [],
    };
  } else if (rewardMode === "cumulative_tiered_fixed") {
    const cumPeriodType = rule.cumulative_period || rule.cap_period || "calendar_month";
    const cumPeriodKey = computePeriodKey(cumPeriodType, txDate, card, bank, {
      postedDate,
      billingCycleOverride,
      effectiveFrom: rule.effective_from,
      effectiveUntil: rule.effective_until,
    });

    let priorCumSpendTwd = 0;
    if (usageByBucket) {
      priorCumSpendTwd =
        usageByBucket[`${bucketKey}__cum__${cumPeriodKey}`] ??
        usageByBucket[`${bucketKey}__${cumPeriodKey}`] ??
        usageByBucket[bucketKey] ??
        0;
    } else if (transactions.length > 0) {
      priorCumSpendTwd = computeUsedCapFromTransactions({
        rule,
        card,
        bank,
        periodKey: cumPeriodKey,
        periodCycleType: cumPeriodType,
        transactions,
        cardsById: cardsById || { [card.card_id]: card },
        fxRates,
        filterByRuleScope: true,
      }).usedSpendTwd;
    }

    const totalCumSpend = priorCumSpendTwd + effAmountForCalc;
    const tiers = Array.isArray(rule.tiered_fixed_rewards)
      ? rule.tiered_fixed_rewards
      : [];
    const beforeState = getTierRewardAtSpend(tiers, priorCumSpendTwd);
    const afterState = getTierRewardAtSpend(tiers, totalCumSpend);
    const rawDelta = Math.max(0, afterState.reward - beforeState.reward);

    // Respect cap_period ceiling (e.g. campaign cap vs cumulative monthly)
    let priorCapReward = beforeState.reward;
    if (usageByBucket && usageByBucket[`${bucketKey}__cap__${periodKey}`] !== undefined) {
      priorCapReward = usageByBucket[`${bucketKey}__cap__${periodKey}`];
    }
    const remainingCap =
      params.cap_amount !== null && params.cap_amount !== undefined
        ? Math.max(0, Number(params.cap_amount) - Number(priorCapReward || 0))
        : Infinity;

    const bonusReward = Math.min(rawDelta, remainingCap);
    const baseReward = effAmountForCalc * (effBaseRate / 100);
    const exactRewardTwd = baseReward + bonusReward;
    const rewardTwd = roundReward(exactRewardTwd);
    computedEffectiveRate =
      effAmountForCalc > 0
        ? Math.round((rewardTwd / effAmountForCalc) * 10000) / 100
        : 0;

    if (rawDelta > 0 && bonusReward > 0) {
      warnings.push(`🎯 本筆達標！解鎖階梯回饋 +${bonusReward}`);
    }
    if (afterState.nextTier) {
      const gap = Math.max(0, afterState.nextTier.min_spend - totalCumSpend);
      if (rawDelta === 0) {
        warnings.push(
          `含本筆累計 ${Math.round(totalCumSpend)} / ${afterState.nextTier.min_spend}（差 ${Math.round(gap)} 達標可贈 ${afterState.nextTier.reward}）`
        );
      } else {
        warnings.push(
          `距下一門檻 ${afterState.nextTier.min_spend} 尚差 ${Math.round(gap)}（最高贈 ${afterState.nextTier.reward}）`
        );
      }
      thresholdProgress = {
        current: totalCumSpend,
        target: afterState.nextTier.min_spend,
        gap,
        reached: rawDelta > 0,
      };
    } else if (tiers.length > 0) {
      const topTarget = afterState.sorted[afterState.sorted.length - 1].min_spend;
      thresholdProgress = {
        current: totalCumSpend,
        target: topTarget,
        gap: 0,
        reached: true,
      };
    }

    core = {
      coveredAmount: effAmountForCalc,
      overflowAmount: 0,
      exactRewardTwd,
      rewardTwd,
      effectiveOverflowRate: effBaseRate,
      warnings: [],
    };
  } else if (rule.retroactive_on_threshold && rule.min_period_spend > 0) {
    const cumPeriodType = rule.cumulative_period || rule.cap_period || "quarter";
    const cumPeriodKey = computePeriodKey(cumPeriodType, txDate, card, bank, {
      postedDate,
      billingCycleOverride,
      effectiveFrom: rule.effective_from,
      effectiveUntil: rule.effective_until,
    });

    let priorCumSpendTwd = 0;
    if (usageByBucket) {
      priorCumSpendTwd =
        usageByBucket[`${bucketKey}__cum__${cumPeriodKey}`] ??
        usageByBucket[`${bucketKey}__${cumPeriodKey}`] ??
        usageByBucket[bucketKey] ??
        0;
    } else if (transactions.length > 0) {
      priorCumSpendTwd = computeUsedCapFromTransactions({
        rule,
        card,
        bank,
        periodKey: cumPeriodKey,
        periodCycleType: cumPeriodType,
        transactions,
        cardsById: cardsById || { [card.card_id]: card },
        fxRates,
        filterByRuleScope: true,
      }).usedSpendTwd;
    }

    const totalCumSpend = priorCumSpendTwd + effAmountForCalc;
    const minSpend = Number(rule.min_period_spend);

    if (totalCumSpend < minSpend) {
      const gap = minSpend - totalCumSpend;
      warnings.push(
        `含本筆累計 ${Math.round(totalCumSpend)} / ${minSpend}（差 ${Math.round(gap)} 達標，達檻回溯 +${effTotalRate}%）`
      );
      thresholdProgress = {
        current: totalCumSpend,
        target: minSpend,
        gap,
        reached: false,
      };
      core = {
        coveredAmount: 0,
        overflowAmount: effAmountForCalc,
        exactRewardTwd: 0,
        rewardTwd: 0,
        effectiveOverflowRate: 0,
        warnings: [],
      };
      computedEffectiveRate = 0;
    } else {
      const targetCore = computeCoreReward({
        amountTwd: totalCumSpend,
        baseRate: effBaseRate,
        bonusRate: effBonusRate,
        totalRate: effTotalRate,
        overflowRate: effOverflowRate,
        explicitInstallmentOverflow,
        capAmount: params.cap_amount,
        capType: params.cap_type,
        capAppliesTo: params.cap_applies_to,
        usedInPeriod: 0,
        excludeBaseRate,
        roundingMode: effectiveRoundingMode,
      });
      const priorCredited =
        priorCumSpendTwd >= minSpend
          ? computeCoreReward({
              amountTwd: priorCumSpendTwd,
              baseRate: effBaseRate,
              bonusRate: effBonusRate,
              totalRate: effTotalRate,
              overflowRate: effOverflowRate,
              explicitInstallmentOverflow,
              capAmount: params.cap_amount,
              capType: params.cap_type,
              capAppliesTo: params.cap_applies_to,
              usedInPeriod: 0,
              excludeBaseRate,
              roundingMode: effectiveRoundingMode,
            }).rewardTwd
          : 0;
      const unlocked = Math.max(0, targetCore.rewardTwd - priorCredited);

      if (priorCumSpendTwd < minSpend && unlocked > 0) {
        warnings.push(`🎯 本筆達標！回溯解鎖 +${unlocked}`);
      }
      thresholdProgress = {
        current: totalCumSpend,
        target: minSpend,
        gap: 0,
        reached: true,
      };
      core = {
        coveredAmount: effAmountForCalc,
        overflowAmount: 0,
        exactRewardTwd: unlocked,
        rewardTwd: unlocked,
        effectiveOverflowRate: targetCore.effectiveOverflowRate,
        warnings: targetCore.warnings,
      };
      computedEffectiveRate = effTotalRate;
    }
  } else {
    core = computeCoreReward({
      amountTwd: effAmountForCalc,
      baseRate: effBaseRate,
      bonusRate: effBonusRate,
      totalRate: effTotalRate,
      overflowRate: effOverflowRate,
      explicitInstallmentOverflow,
      capAmount: params.cap_amount,
      capType: params.cap_type,
      capAppliesTo: params.cap_applies_to,
      usedInPeriod,
      excludeBaseRate,
      roundingMode: effectiveRoundingMode,
    });
  }

  warnings.push(...core.warnings);

  // Registration check (compute hypothetical reward for unregistered hint message)
  const regStatus = evaluateRegistrationStatus(rule, card, txDate, ruleRegistrations, {
    bank,
    cardsById,
    postedDate,
    estimatedRewardIfRegistered: isRateOnly ? null : core.rewardTwd,
  });

  if (regStatus.required && !regStatus.eligible) {
    warnings.push(regStatus.warning);
    const unregNetRate = Math.round((0 - estimatedFxFeeRate) * 100) / 100;
    return {
      matched: true,
      is_rate_only: isRateOnly,
      rule_id: rule.rule_id,
      card_id: card.card_id,
      plan_name: rule.plan_name,
      category: rule.category || "general",
      verified_at: rule.verified_at ?? null,
      is_stackable_independent: Boolean(rule.is_stackable_independent),
      matched_keywords: match.matchedKeywords || [],
      keyword_matched: Boolean(match.keywordMatched),
      required_payment_channels: match.requiredPaymentChannels || [],
      effective_total_rate: isRateOnly ? 0 : computedEffectiveRate,
      estimated_fx_fee_rate: estimatedFxFeeRate,
      net_rate: unregNetRate,
      min_tx_hint: minTxHint,
      rate_only_condition_label: rateOnlyConditionLabel,
      threshold_progress: thresholdProgress,
      amount_twd: amountTwd,
      period_key: periodKey,
      registration_status: regStatus,
      hypothetical_reward_twd: isRateOnly ? null : core.rewardTwd,
      exact_reward_twd: isRateOnly ? null : 0,
      reward_twd: isRateOnly ? null : 0,
      estimated_fx_fee_twd: estimatedFxFeeTwd,
      net_reward_twd: isRateOnly ? null : 0 - estimatedFxFeeTwd,
      warnings,
    };
  }

  const rewardTwd = isRateOnly ? null : core.rewardTwd;
  const netRewardTwd = isRateOnly ? null : rewardTwd - estimatedFxFeeTwd;
  const netRate =
    Math.round((computedEffectiveRate - estimatedFxFeeRate) * 100) / 100;

  return {
    matched: true,
    is_rate_only: isRateOnly,
    rule_id: rule.rule_id,
    card_id: card.card_id,
    plan_name: rule.plan_name,
    switch_plan_id: rule.switch_plan_id ?? null,
    switch_plan_name: rule.switch_plan_name ?? null,
    category: rule.category || "general",
    verified_at: rule.verified_at ?? null,
    source_url: rule.source_url ?? null,
    is_stackable_independent: Boolean(rule.is_stackable_independent),
    matched_keywords: match.matchedKeywords || [],
    keyword_matched: Boolean(match.keywordMatched),
    required_payment_channels: match.requiredPaymentChannels || [],
    effective_total_rate: computedEffectiveRate,
    estimated_fx_fee_rate: estimatedFxFeeRate,
    net_rate: netRate,
    min_tx_hint: minTxHint,
    rate_only_condition_label: rateOnlyConditionLabel,
    threshold_progress: thresholdProgress,
    tier_applied: params.tier_applied,
    installment: installmentMeta,
    registration_status: regStatus,
    amount_twd: amountTwd,
    period_key: periodKey,
    covered_amount: core.coveredAmount,
    overflow_amount: core.overflowAmount,
    exact_reward_twd: core.exactRewardTwd,
    reward_twd: rewardTwd,
    estimated_fx_fee_twd: estimatedFxFeeTwd,
    net_reward_twd: netRewardTwd,
    warnings,
  };
}

function resolveSeriesDisplayName(
  item,
  groupedCards,
  rulesById,
  cardSeries,
  cardsById
) {
  if (!cardSeries || Object.keys(cardSeries).length === 0) {
    return item.card_name;
  }
  const groupedIds = groupedCards.map((g) => g.card_id);
  const groupedSet = new Set(groupedIds);
  const primaryRule = item.primary_rule_id ? rulesById?.[item.primary_rule_id] : null;

  for (const series of Object.values(cardSeries)) {
    if (!series || !Array.isArray(series.card_ids)) continue;
    if (!groupedIds.every((id) => series.card_ids.includes(id))) continue;

    const activeSeriesIds = series.card_ids.filter(
      (id) => !cardsById || cardsById[id]?.status === "active"
    );
    const ruleSeriesIds = Array.isArray(primaryRule?.card_ids)
      ? primaryRule.card_ids.filter((id) => series.card_ids.includes(id))
      : groupedIds;

    // 1. Check specific subset labels first when the primary rule only covers a subset (e.g. VISA vs JCB)
    const subsets = Array.isArray(series.subset_labels) ? series.subset_labels : [];
    for (const sub of subsets) {
      const subIds = Array.isArray(sub.card_ids) ? sub.card_ids : [];
      if (subIds.length === 0) continue;
      const allGroupedInSub = groupedIds.every((id) => subIds.includes(id));
      const sameScopeAsSub =
        ruleSeriesIds.length === subIds.length &&
        ruleSeriesIds.every((id) => subIds.includes(id));
      if (allGroupedInSub && (sameScopeAsSub || groupedIds.length === subIds.length)) {
        return sub.label;
      }
    }

    // 2. Otherwise if all active cards or the rule's series scope spans the full series -> unified series name
    const coversAllActive =
      activeSeriesIds.length > 0 &&
      activeSeriesIds.every((id) => groupedSet.has(id));
    const ruleSpansAllActive =
      activeSeriesIds.length > 0 &&
      activeSeriesIds.every((id) => ruleSeriesIds.includes(id));

    if (coversAllActive || ruleSpansAllActive) {
      return series.series_name;
    }
  }

  return item.card_name;
}

function mergeGroupedRecommendations(
  list = [],
  { isRateOnly = false, isAutoTopup = false, cardSeries = {}, rulesById = {}, cardsById = {} } = {}
) {
  const merged = [];
  const groupIndexByKey = new Map();

  for (const item of list) {
    const preventCrossCardMerge =
      Boolean(isAutoTopup) || item.primary_category === "auto_topup";
    const groupId = item.switch_group_id || item.primary_rule_id;
    const scorePart = isRateOnly ? item.net_rate : item.net_reward_twd;
    const mergeKey =
      !preventCrossCardMerge && groupId
        ? `${groupId}__${scorePart}__${item.primary_plan_name || ""}`
        : null;

    if (mergeKey && groupIndexByKey.has(mergeKey)) {
      const existing = merged[groupIndexByKey.get(mergeKey)];
      existing.grouped_cards.push({
        card_id: item.card_id,
        card_name: item.card_name,
      });
      existing.warnings = Array.from(
        new Set([...existing.warnings, ...(item.warnings || [])])
      );
      if (item.min_tx_hints?.length) {
        existing.min_tx_hints = Array.from(
          new Set([...(existing.min_tx_hints || []), ...item.min_tx_hints])
        );
      }
      if (item.rate_only_condition_labels?.length) {
        existing.rate_only_condition_labels = Array.from(
          new Set([
            ...(existing.rate_only_condition_labels || []),
            ...item.rate_only_condition_labels,
          ])
        );
      }
      if (item.reference_rules?.length) {
        const existingRefIds = new Set(existing.reference_rules.map((r) => r.rule_id));
        for (const rr of item.reference_rules) {
          if (!existingRefIds.has(rr.rule_id)) {
            existing.reference_rules.push(rr);
          }
        }
      }
    } else {
      const cloned = {
        ...item,
        grouped_cards: [
          {
            card_id: item.card_id,
            card_name: item.card_name,
          },
        ],
      };
      if (mergeKey) {
        groupIndexByKey.set(mergeKey, merged.length);
      }
      merged.push(cloned);
    }
  }

  for (const entry of merged) {
    if (Boolean(isAutoTopup) || entry.primary_category === "auto_topup") {
      entry.display_name = entry.card_name;
    } else {
      entry.display_name = resolveSeriesDisplayName(
        entry,
        entry.grouped_cards,
        rulesById,
        cardSeries,
        cardsById
      );
    }
  }

  return merged;
}

/**
 * Evaluates all active cards and rules, handling pure-rate vs specified-amount modes,
 * exclusive vs independent stacking, reference_only separation, card_series display names,
 * per_card auto_topup isolation, warning deduplication, and full un-truncated results (D-11 / D-25).
 */
export function evaluateCardRecommendations({
  cards = {},
  banks = {},
  rules = {},
  cardSeries = {},
  switchPlans = {},
  activeSwitchPlans = {},
  allowSwitch = true,
  ruleRegistrations = [],
  transactions = [],
  usageByBucket = null,
  monthlyConditions = {},
  twCalendarOverrides = DEFAULT_TW_CALENDAR_OVERRIDES,
  merchantCatalog = [],
  merchantDisambiguation = MERCHANT_DISAMBIGUATION,
  paymentChannelBankRestrictions = PAYMENT_CHANNEL_BANK_RESTRICTIONS,
  fxRates = DEFAULT_FX_RATES,
  amount = null,
  currency = "TWD",
  region = "TW",
  txDate,
  postedDate = null,
  paymentChannel = null,
  channelMode = "physical",
  isOverseasAcquirer = false,
  category = null,
  channelTag = null,
  merchant = "",
  isAutoTopup = false,
  ticketBrand = null,
  allowMobileFallback = false,
  isInstallment = false,
  installmentPeriods = 1,
  roundingMode = "floor",
}) {
  const verifiedList = [];
  const unverifiedList = [];
  const hasMerchantQuery = Boolean(normalizeMerchantText(merchant));
  const isRateOnly = amount === null || amount === undefined || amount === "";

  const runCardLoop = (useMobileFallback) => {
    for (const card of Object.values(cards)) {
    if (!card || card.status !== "active") continue;
    const bank = banks[card.bank_id] || null;

    const cardRules = Object.values(rules).filter(
      (r) => r && r.status !== "inactive" && (r.card_ids || []).includes(card.card_id)
    );
    if (cardRules.length === 0) continue;

    const activeSwitchKey = card.switch_group_id || card.card_id;
    const currentActivePlan = activeSwitchPlans?.[activeSwitchKey] ?? null;
    const groupSwitchPlans = Array.isArray(switchPlans?.[activeSwitchKey])
      ? switchPlans[activeSwitchKey]
      : [];
    const cardHasSwitchPlanIds = cardRules.some((r) => Boolean(r.switch_plan_id));

    let activePlanId = null;
    let activePlanLabel = currentActivePlan;
    if (currentActivePlan) {
      const metaMatch = groupSwitchPlans.find(
        (p) =>
          p &&
          (p.plan_id === currentActivePlan || p.plan_name === currentActivePlan)
      );
      if (metaMatch) {
        activePlanId = metaMatch.plan_id;
        activePlanLabel = metaMatch.plan_name || metaMatch.plan_id;
      } else {
        const ruleMatch = cardRules.find(
          (r) =>
            r.switch_plan_id === currentActivePlan ||
            r.switch_plan_name === currentActivePlan ||
            r.rule_id === currentActivePlan ||
            r.plan_name === currentActivePlan
        );
        if (ruleMatch) {
          activePlanId = ruleMatch.switch_plan_id || null;
          activePlanLabel =
            ruleMatch.switch_plan_name || ruleMatch.plan_name || currentActivePlan;
        }
      }
    }

    const evaluatePartition = (partitionRules) => {
      if (partitionRules.length === 0) return null;

      const exclusiveResults = [];
      const independentResults = [];
      const referenceRules = [];

      for (const rule of partitionRules) {
        const res = calculateRuleReward({
          rule,
          card,
          bank,
          amount,
          currency,
          region,
          txDate,
          postedDate,
          paymentChannel,
          channelMode,
          isOverseasAcquirer,
          category,
          channelTag,
          merchant,
          isAutoTopup,
          ticketBrand,
          allowMobileFallback: useMobileFallback,
          isInstallment,
          installmentPeriods,
          fxRates,
          usageByBucket,
          transactions,
          ruleRegistrations,
          monthlyConditions,
          twCalendarOverrides,
          merchantCatalog,
          merchantDisambiguation,
          paymentChannelBankRestrictions,
          cardsById: cards,
          roundingMode,
        });
        if (!res.matched) continue;

        if (res.reference_only) {
          referenceRules.push({
            rule_id: rule.rule_id,
            plan_name: rule.plan_name,
            note: rule.raw_excerpt || rule.notes || rule.plan_name,
            unmodeled_conditions: rule.unmodeled_conditions || [],
          });
          continue;
        }

        const isSwitchRule = cardHasSwitchPlanIds
          ? Boolean(rule.switch_plan_id)
          : Boolean(
              card.is_switchable &&
                !rule.is_stackable_independent &&
                rule.category !== "general" &&
                !String(rule.plan_name).includes("基礎")
            );
        const matchesCurrentPlan = currentActivePlan
          ? rule.switch_plan_id
            ? rule.switch_plan_id === currentActivePlan ||
              (activePlanId !== null && rule.switch_plan_id === activePlanId) ||
              rule.switch_plan_name === currentActivePlan ||
              rule.rule_id === currentActivePlan ||
              rule.plan_name === currentActivePlan
            : rule.plan_name === currentActivePlan ||
              rule.rule_id === currentActivePlan
          : false;
        const requiresSwitch = Boolean(
          isSwitchRule && currentActivePlan && !matchesCurrentPlan
        );

        if (requiresSwitch && !allowSwitch) {
          continue;
        }

        const targetPlanLabel = rule.switch_plan_name || rule.plan_name;
        const decorated = {
          ...res,
          requires_switch: requiresSwitch,
          switch_hint: requiresSwitch
            ? `目前為 ${activePlanLabel} → 需改切 ${targetPlanLabel}`
            : null,
        };

        if (rule.is_stackable_independent) {
          independentResults.push(decorated);
        } else {
          exclusiveResults.push(decorated);
        }
      }

      if (exclusiveResults.length === 0 && independentResults.length === 0) {
        return null;
      }

      // Mutually exclusive rules pick highest score (net_reward_twd or net_rate in rate-only mode);
      // on exact tie, prefer plans that do NOT require switching away from the active switch plan.
      exclusiveResults.sort((a, b) => {
        if (isRateOnly) {
          if (b.net_rate !== a.net_rate) {
            return b.net_rate - a.net_rate;
          }
        } else if (b.net_reward_twd !== a.net_reward_twd) {
          return b.net_reward_twd - a.net_reward_twd;
        }
        if (Boolean(a.requires_switch) !== Boolean(b.requires_switch)) {
          return a.requires_switch ? 1 : -1;
        }
        if (hasMerchantQuery && a.keyword_matched !== b.keyword_matched) {
          return a.keyword_matched ? -1 : 1;
        }
        const condA = a.rate_only_condition_label ? 1 : 0;
        const condB = b.rate_only_condition_label ? 1 : 0;
        if (isRateOnly && condB !== condA) {
          return condB - condA;
        }
        return (b.effective_total_rate || 0) - (a.effective_total_rate || 0);
      });
      const bestExclusive = exclusiveResults[0] || null;

      const fxFeeRate = bestExclusive
        ? bestExclusive.estimated_fx_fee_rate ?? 0
        : independentResults[0]?.estimated_fx_fee_rate ?? 0;

      const fxFeeTwd = isRateOnly
        ? null
        : bestExclusive
        ? bestExclusive.estimated_fx_fee_twd
        : independentResults[0]?.estimated_fx_fee_twd ?? 0;

      const totalRewardTwd = isRateOnly
        ? null
        : (bestExclusive ? bestExclusive.reward_twd : 0) +
          independentResults.reduce((acc, item) => acc + item.reward_twd, 0);
      const netRewardTwd = isRateOnly ? null : totalRewardTwd - fxFeeTwd;

      const combinedWarnings = [];
      if (bestExclusive) combinedWarnings.push(...bestExclusive.warnings);
      for (const ind of independentResults) {
        combinedWarnings.push(...ind.warnings);
      }

      const minTxHints = Array.from(
        new Set(
          [
            bestExclusive?.min_tx_hint,
            ...independentResults.map((i) => i.min_tx_hint),
          ].filter(Boolean)
        )
      );
      const rateOnlyConditionLabels = Array.from(
        new Set(
          [
            bestExclusive?.rate_only_condition_label,
            ...independentResults.map((i) => i.rate_only_condition_label),
          ].filter(Boolean)
        )
      );

      const matchedKeywords = Array.from(
        new Set([
          ...(bestExclusive?.matched_keywords || []),
          ...independentResults.flatMap((i) => i.matched_keywords || []),
        ])
      );
      const keywordMatched = Boolean(
        bestExclusive?.keyword_matched ||
          independentResults.some((i) => i.keyword_matched)
      );
      const requiredPaymentChannels =
        bestExclusive?.required_payment_channels?.length > 0
          ? bestExclusive.required_payment_channels
          : independentResults.find((i) => i.required_payment_channels?.length > 0)
              ?.required_payment_channels || [];
      const effectiveTotalRate =
        Math.round(
          ((bestExclusive?.effective_total_rate || 0) +
            independentResults.reduce(
              (acc, item) => acc + (item.effective_total_rate || 0),
              0
            )) *
            100
        ) / 100;
      const netRate =
        Math.round((effectiveTotalRate - fxFeeRate) * 100) / 100;

      const thresholdProgress =
        bestExclusive?.threshold_progress ||
        independentResults.find((i) => i.threshold_progress)?.threshold_progress ||
        null;

      return {
        card_id: card.card_id,
        card_name: card.name,
        display_name: card.name,
        bank_id: card.bank_id,
        bank_short_name: bank?.short_name || bank?.name || "",
        switch_group_id: card.switch_group_id || null,
        switch_plan_id: bestExclusive?.switch_plan_id ?? null,
        switch_plan_name: bestExclusive?.switch_plan_name ?? null,
        primary_rule_id:
          bestExclusive?.rule_id || independentResults[0]?.rule_id || null,
        primary_plan_name:
          bestExclusive?.plan_name || independentResults[0]?.plan_name || null,
        primary_category:
          bestExclusive?.category || independentResults[0]?.category || "general",
        independent_rule_ids: independentResults.map((i) => i.rule_id),
        requires_switch: bestExclusive?.requires_switch || false,
        switch_hint: bestExclusive?.switch_hint || null,
        matched_keywords: matchedKeywords,
        keyword_matched: keywordMatched,
        required_payment_channels: requiredPaymentChannels,
        is_rate_only: isRateOnly,
        effective_total_rate: effectiveTotalRate,
        estimated_fx_fee_rate: fxFeeRate,
        net_rate: netRate,
        min_tx_hints: minTxHints,
        rate_only_condition_labels: rateOnlyConditionLabels,
        threshold_progress: thresholdProgress,
        reference_rules: referenceRules,
        reward_twd: totalRewardTwd,
        estimated_fx_fee_twd: fxFeeTwd,
        net_reward_twd: netRewardTwd,
        warnings: Array.from(new Set(combinedWarnings)),
        breakdown: {
          exclusive: bestExclusive,
          independent: independentResults,
        },
      };
    };

    const verifiedRules = cardRules.filter(
      (r) => r.verified_at !== null && r.verified_at !== undefined
    );
    const unverifiedRules = cardRules.filter(
      (r) => r.verified_at === null || r.verified_at === undefined
    );

    const vRes = evaluatePartition(verifiedRules);
    if (vRes) verifiedList.push(vRes);

    const uRes = evaluatePartition(unverifiedRules);
    if (uRes) unverifiedList.push(uRes);
  }
  };

  runCardLoop(false);
  if (
    allowMobileFallback &&
    verifiedList.length === 0 &&
    hasMerchantQuery &&
    !isAutoTopup &&
    paymentChannel &&
    isDirectCardChannel(paymentChannel)
  ) {
    unverifiedList.length = 0;
    runCardLoop(true);
  }

  // Sort: in rate-only mode -> net_rate desc -> keyword_matched -> effective_total_rate desc
  // In specified-amount mode -> net_reward_twd desc -> keyword_matched -> effective_total_rate desc
  const sortRecommendations = (a, b) => {
    if (isRateOnly) {
      if (b.net_rate !== a.net_rate) {
        return b.net_rate - a.net_rate;
      }
    } else if (b.net_reward_twd !== a.net_reward_twd) {
      return b.net_reward_twd - a.net_reward_twd;
    }
    if (hasMerchantQuery && a.keyword_matched !== b.keyword_matched) {
      return a.keyword_matched ? -1 : 1;
    }
    if (isRateOnly) {
      const ca = a.rate_only_condition_labels?.length ? 1 : 0;
      const cb = b.rate_only_condition_labels?.length ? 1 : 0;
      if (cb !== ca) return cb - ca;
    }
    return (b.effective_total_rate || 0) - (a.effective_total_rate || 0);
  };

  verifiedList.sort(sortRecommendations);
  unverifiedList.sort(sortRecommendations);

  const mergedVerified = mergeGroupedRecommendations(verifiedList, {
    isRateOnly,
    isAutoTopup,
    cardSeries,
    rulesById: rules,
    cardsById: cards,
  });
  const mergedUnverified = mergeGroupedRecommendations(unverifiedList, {
    isRateOnly,
    isAutoTopup,
    cardSeries,
    rulesById: rules,
    cardsById: cards,
  });

  // Cancel Top 3 truncation (D-11 / D-25): return full sorted arrays; keep legacy aliases pointing to full lists
  return {
    is_rate_only: isRateOnly,
    verified: mergedVerified,
    unverified: mergedUnverified,
    verifiedTop3: mergedVerified,
    unverifiedCandidateTop3: mergedUnverified,
    verifiedEmptyMessage:
      mergedVerified.length === 0 ? "尚無已查證規則，請參考下方候選" : null,
    allVerifiedCount: verifiedList.length,
    allUnverifiedCount: unverifiedList.length,
    groupedVerifiedCount: mergedVerified.length,
    groupedUnverifiedCount: mergedUnverified.length,
  };
}

function resolveSwitchPlanSelection(card, cardRules = [], switchPlans = {}, rawSelection = null) {
  if (!card || !rawSelection) {
    return { planId: null, planLabel: rawSelection || null };
  }
  const activeSwitchKey = card.switch_group_id || card.card_id;
  const groupSwitchPlans = Array.isArray(switchPlans?.[activeSwitchKey])
    ? switchPlans[activeSwitchKey]
    : [];
  const metaMatch = groupSwitchPlans.find(
    (p) => p && (p.plan_id === rawSelection || p.plan_name === rawSelection)
  );
  if (metaMatch) {
    return {
      planId: metaMatch.plan_id || rawSelection,
      planLabel: metaMatch.plan_name || metaMatch.plan_id,
    };
  }
  const ruleMatch = cardRules.find(
    (r) =>
      r.switch_plan_id === rawSelection ||
      r.switch_plan_name === rawSelection ||
      r.rule_id === rawSelection ||
      r.plan_name === rawSelection
  );
  if (ruleMatch) {
    return {
      planId: ruleMatch.switch_plan_id || rawSelection,
      planLabel:
        ruleMatch.switch_plan_name || ruleMatch.plan_name || rawSelection,
    };
  }
  return { planId: rawSelection, planLabel: rawSelection };
}

function doesRuleBelongToSwitchPlan(rule, planId, planLabel, cardHasSwitchPlanIds) {
  if (!planId && !planLabel) return false;
  if (cardHasSwitchPlanIds) {
    if (!rule.switch_plan_id) return false;
    return (
      rule.switch_plan_id === planId ||
      (planLabel && rule.switch_plan_name === planLabel)
    );
  }
  return (
    (planId && rule.rule_id === planId) ||
    (planLabel && rule.plan_name === planLabel)
  );
}

/**
 * Resolves the switch-plan, primary matched rule, and estimated TWD reward snapshot
 * at transaction entry or edit time (Phase 2B-3.12, D-35).
 */
export function resolveTransactionRewardSnapshot({
  card,
  bank = null,
  rules = {},
  switchPlans = {},
  activeSwitchPlans = {},
  activeSwitchPlanId = undefined,
  transactions = [],
  ruleRegistrations = [],
  monthlyConditions = {},
  twCalendarOverrides = DEFAULT_TW_CALENDAR_OVERRIDES,
  merchantCatalog = [],
  merchantDisambiguation = MERCHANT_DISAMBIGUATION,
  paymentChannelBankRestrictions = PAYMENT_CHANNEL_BANK_RESTRICTIONS,
  cardsById = {},
  fxRates = DEFAULT_FX_RATES,
  amount,
  currency = "TWD",
  region = null,
  txDate,
  postedDate = null,
  billingCycleOverride = null,
  paymentChannel = "實體卡",
  channelMode = "physical",
  isOverseasAcquirer = false,
  merchant = "",
  isInstallment = false,
  installmentPeriods = 1,
  roundingMode = "floor",
} = {}) {
  const numAmt = Number(amount);
  if (!card || !Number.isFinite(numAmt) || numAmt <= 0 || !txDate) {
    return {
      active_switch_plan_id: null,
      matched_rule_id: null,
      recorded_reward_twd: null,
    };
  }

  const cardRules = Object.values(rules || {}).filter(
    (r) =>
      r &&
      r.status !== "inactive" &&
      r.category !== "auto_topup" &&
      !r.reference_only &&
      (r.card_ids || []).includes(card.card_id)
  );

  const activeSwitchKey = card.switch_group_id || card.card_id;
  const rawPlanSelection =
    activeSwitchPlanId !== undefined
      ? activeSwitchPlanId
      : card.is_switchable
      ? activeSwitchPlans?.[activeSwitchKey] ?? card.card_tier_level ?? null
      : null;
  const { planId, planLabel } = card.is_switchable
    ? resolveSwitchPlanSelection(card, cardRules, switchPlans, rawPlanSelection)
    : { planId: null, planLabel: null };
  const cardHasSwitchPlanIds = cardRules.some((r) => Boolean(r.switch_plan_id));

  const eligibleRules =
    card.is_switchable && planId
      ? cardRules.filter((r) => {
          const isSwitchRule = cardHasSwitchPlanIds
            ? Boolean(r.switch_plan_id)
            : Boolean(
                !r.is_stackable_independent &&
                  r.category !== "general" &&
                  !String(r.plan_name || "").includes("基礎")
              );
          if (!isSwitchRule) return true;
          return doesRuleBelongToSwitchPlan(
            r,
            planId,
            planLabel,
            cardHasSwitchPlanIds
          );
        })
      : cardRules;

  const resolvedRegion =
    region || CURRENCY_TO_DEFAULT_REGION[currency] || "TW";
  const exclusiveMatches = [];
  const independentMatches = [];

  for (const rule of eligibleRules) {
    const res = calculateRuleReward({
      rule,
      card,
      bank,
      amount: numAmt,
      currency,
      region: resolvedRegion,
      txDate,
      postedDate,
      billingCycleOverride,
      paymentChannel,
      channelMode,
      isOverseasAcquirer,
      merchant,
      isAutoTopup: false,
      isInstallment,
      installmentPeriods,
      fxRates,
      transactions,
      ruleRegistrations,
      monthlyConditions,
      twCalendarOverrides,
      merchantCatalog,
      merchantDisambiguation,
      paymentChannelBankRestrictions,
      cardsById,
      roundingMode,
    });
    if (!res.matched || res.reference_only) continue;
    const entry = { rule, res };
    if (rule.is_stackable_independent) independentMatches.push(entry);
    else exclusiveMatches.push(entry);
  }

  exclusiveMatches.sort((a, b) => {
    const rDiff = Number(b.res.reward_twd || 0) - Number(a.res.reward_twd || 0);
    if (rDiff !== 0) return rDiff;
    const rateDiff =
      Number(b.res.effective_total_rate || 0) -
      Number(a.res.effective_total_rate || 0);
    if (rateDiff !== 0) return rateDiff;
    const aSwitch = a.rule.switch_plan_id ? 0 : 1;
    const bSwitch = b.rule.switch_plan_id ? 0 : 1;
    if (aSwitch !== bSwitch) return aSwitch - bSwitch;
    return String(a.rule.rule_id).localeCompare(String(b.rule.rule_id));
  });

  const bestExclusive = exclusiveMatches[0] || null;
  const primary = bestExclusive || independentMatches[0] || null;
  const totalReward =
    (bestExclusive ? Number(bestExclusive.res.reward_twd || 0) : 0) +
    independentMatches.reduce(
      (sum, item) => sum + Number(item.res.reward_twd || 0),
      0
    );

  return {
    active_switch_plan_id: card.is_switchable ? planId ?? null : null,
    matched_rule_id: primary ? primary.rule.rule_id : null,
    recorded_reward_twd: primary ? Math.round(totalReward) : 0,
  };
}

/**
 * Computes Tab 3 per-card breakdown across ALL active non-auto-topup rules
 * (including switch-card plans and unlimited rules), deduplicating shared cap_group_id
 * pools without double-counting legacy or snapshotted transactions across plans (D-35).
 */
export function computeCardRulesBreakdown({
  unitCards = [],
  rules = {},
  banksById = {},
  cardsById = {},
  switchPlans = {},
  activeSwitchPlans = {},
  transactions = [],
  ruleRegistrations = [],
  monthlyConditions = {},
  twCalendarOverrides = DEFAULT_TW_CALENDAR_OVERRIDES,
  merchantCatalog = [],
  merchantDisambiguation = MERCHANT_DISAMBIGUATION,
  paymentChannelBankRestrictions = PAYMENT_CHANNEL_BANK_RESTRICTIONS,
  fxRates = DEFAULT_FX_RATES,
  anchorDate,
  capGroupLabels = {},
  projectedLedger = null,
} = {}) {
  if (!Array.isArray(unitCards) || unitCards.length === 0) {
    return {
      activePlanId: null,
      activePlanLabel: null,
      sharedPools: [],
      ruleItems: [],
    };
  }

  const primaryCard = unitCards[0];
  const memberIdSet = new Set(unitCards.map((c) => c.card_id));
  const unitRules = Object.values(rules || {}).filter(
    (r) =>
      r &&
      r.status !== "inactive" &&
      r.category !== "auto_topup" &&
      (r.card_ids || []).some((cid) => memberIdSet.has(cid))
  );

  const activeSwitchKey = primaryCard.switch_group_id || primaryCard.card_id;
  const rawPlanSelection = primaryCard.is_switchable
    ? activeSwitchPlans?.[activeSwitchKey] ?? primaryCard.card_tier_level ?? null
    : null;
  const { planId: activePlanId, planLabel: activePlanLabel } =
    primaryCard.is_switchable
      ? resolveSwitchPlanSelection(
          primaryCard,
          unitRules,
          switchPlans,
          rawPlanSelection
        )
      : { planId: null, planLabel: null };
  const cardHasSwitchPlanIds = unitRules.some((r) => Boolean(r.switch_plan_id));

  const ruleItems = [];
  const metaById = new Map();
  const cappedGroupCounts = new Map();

  for (const rule of unitRules) {
    const card =
      unitCards.find((c) => (rule.card_ids || []).includes(c.card_id)) ||
      primaryCard;
    const bank = banksById?.[card.bank_id] || null;
    const { params } = resolveEffectiveRuleParams(rule, card, bank);
    const hasCap =
      params.cap_amount !== null && params.cap_amount !== undefined;
    const capPeriod = rule.cap_period || rule.reset_cycle || "unlimited";
    const periodKey = computePeriodKey(capPeriod, anchorDate, card, bank, {
      effectiveFrom: rule.effective_from,
      effectiveUntil: rule.effective_until,
    });
    const capGroupId = hasCap && rule.cap_group_id ? rule.cap_group_id : null;
    if (capGroupId) {
      cappedGroupCounts.set(
        capGroupId,
        (cappedGroupCounts.get(capGroupId) || 0) + 1
      );
    }

    const isCurrentSwitchPlan = Boolean(
      activePlanId &&
        doesRuleBelongToSwitchPlan(
          rule,
          activePlanId,
          activePlanLabel,
          cardHasSwitchPlanIds
        )
    );

    const item = {
      rule,
      card,
      bank,
      params,
      title: rule.plan_name || rule.rule_id,
      capPeriod,
      periodKey,
      isUnlimited: !hasCap,
      capAmount: hasCap ? Number(params.cap_amount) : null,
      capGroupId,
      sharedPoolKey: null,
      isSharedPool: false,
      isCurrentSwitchPlan,
      usedSpendTwd: 0,
      usedRewardTwd: 0,
      used: 0,
      pct: 0,
    };
    ruleItems.push(item);
    metaById.set(rule.rule_id, item);
  }

  const sharedPoolsByKey = new Map();
  for (const item of ruleItems) {
    if (!item.capGroupId) continue;
    if ((cappedGroupCounts.get(item.capGroupId) || 0) < 2) continue;
    item.sharedPoolKey = item.capGroupId;
    item.isSharedPool = true;
    if (!sharedPoolsByKey.has(item.capGroupId)) {
      sharedPoolsByKey.set(item.capGroupId, {
        poolKey: item.capGroupId,
        title: capGroupLabels?.[item.capGroupId] || item.rule.plan_name,
        rule: item.rule,
        card: item.card,
        bank: item.bank,
        params: item.params,
        capPeriod: item.capPeriod,
        periodKey: item.periodKey,
        capAmount: item.capAmount,
        capType: item.params.cap_type || "spend",
        usedSpendTwd: 0,
        usedRewardTwd: 0,
        used: 0,
        pct: 0,
      });
    }
  }

  const { activeTransactions } =
    projectedLedger && Array.isArray(projectedLedger.activeTransactions)
      ? projectedLedger
      : projectLedgerState(transactions || []);
  for (const tx of activeTransactions) {
    if (!tx || !memberIdSet.has(tx.card_id)) continue;
    const kind = tx.transaction_kind;
    if (
      kind !== "purchase" &&
      kind !== "refund" &&
      kind !== "ticket_topup" &&
      kind !== "bill_settlement"
    ) {
      continue;
    }
    const txCard = cardsById?.[tx.card_id] || unitCards.find((c) => c.card_id === tx.card_id) || primaryCard;
    const txBank = banksById?.[txCard.bank_id] || null;
    const isRefund = kind === "refund";
    const fxRate = Number(fxRates?.[tx.currency || "TWD"] ?? 1);
    const txSpendTwd = Number(tx.amount || 0) * fxRate;

    let attributedMeta = null;
    let txRewardTwd = 0;

    if (tx.matched_rule_id && metaById.has(tx.matched_rule_id)) {
      attributedMeta = metaById.get(tx.matched_rule_id);
      if (
        typeof tx.recorded_reward_twd === "number" &&
        Number.isFinite(tx.recorded_reward_twd)
      ) {
        txRewardTwd = tx.recorded_reward_twd;
      } else {
        const rate = Number(
          attributedMeta.params.total_rate ?? attributedMeta.rule.total_rate ?? 0
        );
        const est = Math.floor((Math.abs(txSpendTwd) * rate) / 100);
        txRewardTwd = isRefund ? -est : est;
      }
    } else if (kind !== "ticket_topup") {
      // Legacy transaction without matched_rule_id: infer at most ONE best matching rule
      const absAmt = Math.abs(Number(tx.amount || 0));
      const txCur = tx.currency || "TWD";
      const txReg = tx.region || CURRENCY_TO_DEFAULT_REGION[txCur] || "TW";
      const candidates = [];

      for (const meta of ruleItems) {
        if (meta.rule.reference_only) continue;
        if (!(meta.rule.card_ids || []).includes(tx.card_id)) continue;
        if (
          tx.active_switch_plan_id &&
          meta.rule.switch_plan_id &&
          meta.rule.switch_plan_id !== tx.active_switch_plan_id
        ) {
          continue;
        }
        const res = calculateRuleReward({
          rule: meta.rule,
          card: txCard,
          bank: txBank,
          amount: absAmt > 0 ? absAmt : 0,
          currency: txCur,
          region: txReg,
          txDate: tx.transaction_date,
          postedDate: tx.posted_date || null,
          billingCycleOverride: tx.billing_cycle_override || null,
          paymentChannel: tx.payment_channel || "實體卡",
          channelMode: tx.channel_mode || "physical",
          isOverseasAcquirer: Boolean(tx.is_overseas_acquirer),
          merchant: tx.merchant || "",
          isAutoTopup: false,
          fxRates,
          transactions: [],
          ruleRegistrations,
          monthlyConditions,
          twCalendarOverrides,
          merchantCatalog,
          merchantDisambiguation,
          paymentChannelBankRestrictions,
          cardsById,
        });
        if (!res.matched || res.reference_only) continue;
        candidates.push({ meta, res });
      }

      if (candidates.length > 0) {
        candidates.sort((a, b) => {
          const exclA = a.meta.rule.is_stackable_independent ? 1 : 0;
          const exclB = b.meta.rule.is_stackable_independent ? 1 : 0;
          if (exclA !== exclB) return exclA - exclB;
          const rDiff =
            Number(b.res.reward_twd || 0) - Number(a.res.reward_twd || 0);
          if (rDiff !== 0) return rDiff;
          const rateDiff =
            Number(b.res.effective_total_rate || 0) -
            Number(a.res.effective_total_rate || 0);
          if (rateDiff !== 0) return rateDiff;
          if (a.meta.isCurrentSwitchPlan !== b.meta.isCurrentSwitchPlan) {
            return a.meta.isCurrentSwitchPlan ? -1 : 1;
          }
          const nonSwA = a.meta.rule.switch_plan_id ? 1 : 0;
          const nonSwB = b.meta.rule.switch_plan_id ? 1 : 0;
          if (nonSwA !== nonSwB) return nonSwA - nonSwB;
          return String(a.meta.rule.rule_id).localeCompare(
            String(b.meta.rule.rule_id)
          );
        });
        attributedMeta = candidates[0].meta;
        const bestReward = Number(candidates[0].res.reward_twd || 0);
        txRewardTwd = isRefund ? -Math.abs(bestReward) : bestReward;
      }
    }

    if (!attributedMeta) continue;

    const txMetaPeriod = computePeriodKey(
      attributedMeta.capPeriod,
      tx.transaction_date,
      txCard,
      txBank,
      {
        postedDate: tx.posted_date || null,
        billingCycleOverride: tx.billing_cycle_override || null,
        effectiveFrom: attributedMeta.rule.effective_from,
        effectiveUntil: attributedMeta.rule.effective_until,
      }
    );
    if (txMetaPeriod === attributedMeta.periodKey) {
      attributedMeta.usedSpendTwd += txSpendTwd;
      attributedMeta.usedRewardTwd += txRewardTwd;
    }

    if (attributedMeta.sharedPoolKey) {
      const pool = sharedPoolsByKey.get(attributedMeta.sharedPoolKey);
      if (pool) {
        const txPoolPeriod = computePeriodKey(
          pool.capPeriod,
          tx.transaction_date,
          txCard,
          txBank,
          {
            postedDate: tx.posted_date || null,
            billingCycleOverride: tx.billing_cycle_override || null,
            effectiveFrom: pool.rule.effective_from,
            effectiveUntil: pool.rule.effective_until,
          }
        );
        if (txPoolPeriod === pool.periodKey) {
          pool.usedSpendTwd += txSpendTwd;
          pool.usedRewardTwd += txRewardTwd;
        }
      }
    }
  }

  const finalizeBucket = (entry) => {
    entry.usedSpendTwd = Math.max(0, Math.round(entry.usedSpendTwd));
    entry.usedRewardTwd = Math.max(0, Math.round(entry.usedRewardTwd));
    const isRewardCap =
      entry.params?.cap_type === "reward" ||
      entry.rule?.reward_mode === "fixed_per_tx";
    entry.used = isRewardCap ? entry.usedRewardTwd : entry.usedSpendTwd;
    entry.pct =
      entry.capAmount && entry.capAmount > 0
        ? Math.min(100, Math.round((entry.used / entry.capAmount) * 100))
        : 0;
  };

  for (const item of ruleItems) finalizeBucket(item);
  const sharedPools = Array.from(sharedPoolsByKey.values());
  for (const pool of sharedPools) finalizeBucket(pool);

  return {
    activePlanId,
    activePlanLabel,
    sharedPools,
    ruleItems,
  };
}
