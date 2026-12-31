/**
 * Single source of truth for IndexedDB schema, version migrations,
 * seed.json normalization (Schema 4.1 + backward compatibility), backup validation, and CSV export.
 */
import {
  CHANNEL_TAGS,
  DEFAULT_TX_CATEGORIES,
  DEFAULT_TW_CALENDAR_OVERRIDES,
  MERCHANT_DISAMBIGUATION,
  OVERSEAS_ACQUIRER_MERCHANTS,
  PAYMENT_CHANNELS,
  PAYMENT_CHANNEL_BANK_RESTRICTIONS,
  RECORD_SOURCES,
  RESERVED_AUTO_TOPUP_CHANNELS,
  THIRD_PARTY_PAYMENT_CHANNELS,
  TICKET_BALANCE_TRACKING_STATES,
  TICKET_BRAND_LIMITS,
  TICKET_BRAND_ORDER,
} from "./constants.js";

export const DB_NAME = "moneyblue_db";
export const DB_VERSION = 4;

export const STORE_NAMES = Object.freeze([
  "banks",
  "cards",
  "rules",
  "sub_accounts",
  "projects",
  "transactions",
  "installment_plans",
  "installment_events",
  "rule_registrations",
  "app_state",
  "sync_queue",
]);

export const DEFAULT_TICKET_LIMITS = Object.freeze({
  auto_topup_amount: 500,
  max_balance: 10000,
  daily_auto_topup_limit: 3000,
  single_general_limit: 1500,
  single_fee_transit_limit: 3000,
  // Legacy aliases retained for existing DB v4 callers
  max_topup_per_tx_general: 1500,
  max_topup_per_tx_special: 3000,
  max_topup_per_day: 3000,
});

function isValidTxCategoriesMap(val) {
  return (
    isPlainRecordMap(val) &&
    Object.entries(val).some(
      ([major, subs]) => major && Array.isArray(subs) && subs.length > 0
    )
  );
}

function ensureStore(db, name, options) {
  if (!db.objectStoreNames.contains(name)) {
    return db.createObjectStore(name, options);
  }
  return null;
}

function ensureIndex(store, indexName, keyPath, options = {}) {
  if (store && !store.indexNames.contains(indexName)) {
    store.createIndex(indexName, keyPath, options);
  }
}

/**
 * Incremental IndexedDB schema migration from oldVersion to targetVersion.
 * Preserves all existing records across upgrades and enforces upper-bound checks
 * so creating an older version (e.g. v1) does not pre-create future stores.
 *
 * @param {IDBDatabase} db
 * @param {number} oldVersion
 * @param {number} newVersion
 * @param {IDBTransaction} tx
 */
export function applyMigrations(db, oldVersion, newVersion, tx) {
  const targetVersion =
    typeof newVersion === "number" && newVersion > 0 ? newVersion : DB_VERSION;

  if (oldVersion < 1 && targetVersion >= 1) {
    ensureStore(db, "banks", { keyPath: "bank_id" });

    const cards = ensureStore(db, "cards", { keyPath: "card_id" });
    ensureIndex(cards, "by_bank_id", "bank_id");
    ensureIndex(cards, "by_status", "status");
    ensureIndex(cards, "by_switch_group_id", "switch_group_id");

    const rules = ensureStore(db, "rules", { keyPath: "rule_id" });
    ensureIndex(rules, "by_cap_group_id", "cap_group_id");
    ensureIndex(rules, "by_needs_review", "needs_review");
    ensureIndex(rules, "by_effective_until", "effective_until");

    const subs = ensureStore(db, "sub_accounts", { keyPath: "sub_account_id" });
    ensureIndex(subs, "by_type", "type");
    ensureIndex(subs, "by_parent_card_id", "parent_card_id");
    ensureIndex(subs, "by_is_pinned", "is_pinned");

    const projects = ensureStore(db, "projects", { keyPath: "project_id" });
    ensureIndex(projects, "by_is_archived", "is_archived");

    const txs = ensureStore(db, "transactions", { keyPath: "tx_id" });
    ensureIndex(txs, "by_batch_id", "batch_id");
    ensureIndex(txs, "by_transaction_date", "transaction_date");
    ensureIndex(txs, "by_card_id", "card_id");
    ensureIndex(txs, "by_account_id", "account_id");
    ensureIndex(txs, "by_kind", "transaction_kind");

    const plans = ensureStore(db, "installment_plans", { keyPath: "plan_id" });
    ensureIndex(plans, "by_tx_id", "tx_id");
    ensureIndex(plans, "by_card_id", "card_id");
    ensureIndex(plans, "by_status", "status");

    ensureStore(db, "app_state", { keyPath: "key" });

    const queue = ensureStore(db, "sync_queue", { keyPath: "op_id" });
    ensureIndex(queue, "by_status", "status");
    ensureIndex(queue, "by_created_at", "created_at");
  }

  if (oldVersion < 2 && targetVersion >= 2) {
    const events = ensureStore(db, "installment_events", { keyPath: "event_id" });
    ensureIndex(events, "by_plan_id", "plan_id");
    ensureIndex(events, "by_event_date", "event_date");

    if (tx && db.objectStoreNames.contains("transactions")) {
      const txs = tx.objectStore("transactions");
      ensureIndex(txs, "by_posted_date", "posted_date");
      if (targetVersion === 2) {
        ensureIndex(txs, "by_op_id", "op_id", { unique: true });
      }
    }
  }

  if (oldVersion < 3 && targetVersion >= 3) {
    if (tx && db.objectStoreNames.contains("transactions")) {
      const txs = tx.objectStore("transactions");
      if (txs.indexNames.contains("by_op_id")) {
        txs.deleteIndex("by_op_id");
      }
      ensureIndex(txs, "by_batch_id", "batch_id", { unique: false });
      ensureIndex(txs, "by_source_op_id", "source_op_id", { unique: false });

      const cursorReq = txs.openCursor();
      cursorReq.onsuccess = (ev) => {
        const cursor = ev.target.result;
        if (!cursor) return;
        const rec = cursor.value;
        if (rec && Object.prototype.hasOwnProperty.call(rec, "op_id")) {
          if (rec.source_op_id === undefined) {
            rec.source_op_id = rec.op_id;
          }
          delete rec.op_id;
          cursor.update(rec);
        }
        cursor.continue();
      };
    }
  }

  if (oldVersion < 4 && targetVersion >= 4) {
    const regs = ensureStore(db, "rule_registrations", { keyPath: "reg_id" });
    ensureIndex(regs, "by_rule_id", "rule_id");
    ensureIndex(regs, "by_card_id", "card_id");
    ensureIndex(regs, "by_year", "year");

    if (tx && db.objectStoreNames.contains("sub_accounts")) {
      const subs = tx.objectStore("sub_accounts");
      const cursorReq = subs.openCursor();
      cursorReq.onsuccess = (ev) => {
        const cursor = ev.target.result;
        if (!cursor) return;
        const rec = cursor.value;
        if (rec && rec.type === "e_ticket") {
          let changed = false;
          for (const [k, v] of Object.entries(DEFAULT_TICKET_LIMITS)) {
            if (rec[k] === undefined || rec[k] === null) {
              rec[k] = v;
              changed = true;
            }
          }
          if (changed) {
            cursor.update(rec);
          }
        }
        cursor.continue();
      };
    }
  }
}

function appendReason(existing, addition) {
  if (!existing) return addition;
  if (existing.includes(addition)) return existing;
  return `${existing}；${addition}`;
}

function isPlainRecordMap(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function normalizeStringArray(val) {
  return Array.isArray(val) ? [...val] : [];
}

function normalizeSubAccountRecord(sa, migratedAt) {
  const maxBalance = sa.max_balance ?? DEFAULT_TICKET_LIMITS.max_balance;
  const dailyLimit =
    sa.daily_auto_topup_limit ??
    sa.max_topup_per_day ??
    DEFAULT_TICKET_LIMITS.daily_auto_topup_limit;
  const singleGen =
    sa.single_general_limit ??
    sa.max_topup_per_tx_general ??
    DEFAULT_TICKET_LIMITS.single_general_limit;
  const singleSpc =
    sa.single_fee_transit_limit ??
    sa.max_topup_per_tx_special ??
    DEFAULT_TICKET_LIMITS.single_fee_transit_limit;

  let balanceTracking = sa.balance_tracking ?? null;
  let balance = sa.balance !== undefined ? sa.balance : null;
  // Phase 2B-3.8: converge to 2 states ("uninitialized" | "tracked"), migrating legacy "untracked"
  if (
    !balanceTracking ||
    balanceTracking === "untracked" ||
    !TICKET_BALANCE_TRACKING_STATES.includes(balanceTracking)
  ) {
    if (typeof balance === "number" && Number.isFinite(balance)) {
      balanceTracking = "tracked";
    } else {
      balance = null;
      balanceTracking = "uninitialized";
    }
  } else if (balanceTracking === "uninitialized") {
    balance = null;
  }

  return {
    ...sa,
    status: sa.status ?? "active",
    is_enabled: sa.is_enabled !== undefined ? Boolean(sa.is_enabled) : false,
    balance,
    balance_tracking: balanceTracking,
    auto_topup_amount: sa.auto_topup_amount ?? DEFAULT_TICKET_LIMITS.auto_topup_amount,
    allow_multi_topup:
      sa.allow_multi_topup !== undefined ? Boolean(sa.allow_multi_topup) : true,
    max_balance: maxBalance,
    daily_auto_topup_limit: dailyLimit,
    single_general_limit: singleGen,
    single_fee_transit_limit: singleSpc,
    // Keep legacy limit aliases synchronized for UI/ledger compatibility
    max_topup_per_day: dailyLimit,
    max_topup_per_tx_general: singleGen,
    max_topup_per_tx_special: singleSpc,
    policy_source: sa.policy_source || "app_default",
    revision: sa.revision ?? 1,
    updated_at: sa.updated_at ?? null,
    schema_migrated_at: migratedAt,
  };
}

function normalizeRuleRecord(ruleId, rule, cards, migratedAt, collectors = {}) {
  const capScope = rule.cap_scope ?? null;
  const rawCapGroupId =
    typeof rule.cap_group_id === "string" && rule.cap_group_id.trim()
      ? rule.cap_group_id.trim()
      : null;
  const hasExplicitCapGroup =
    Boolean(rawCapGroupId) && !rawCapGroupId.startsWith("tentative_bank:");
  let capGroupId = rawCapGroupId;
  let capGroupTentative = hasExplicitCapGroup
    ? false
    : Boolean(rule.cap_group_tentative);
  let needsReview = Boolean(rule.needs_review);
  let reviewReason = rule.review_reason || null;

  if (!hasExplicitCapGroup) {
    if (capScope === "per_card") {
      capGroupId = null;
      capGroupTentative = false;
    } else if (capScope === "per_group") {
      if (rule.switch_group_id) {
        capGroupId = rule.switch_group_id;
        capGroupTentative = false;
      } else {
        capGroupId = null;
        needsReview = true;
        reviewReason = appendReason(
          reviewReason,
          "cap_scope 為 per_group 但缺少已確認的 switch_group_id，無法自動映射共用群組"
        );
      }
    } else if (capScope === "per_bank") {
      const bankIds = Array.from(
        new Set(
          (rule.card_ids || [])
            .map((cid) => cards[cid]?.bank_id)
            .filter(Boolean)
        )
      );
      const bankKey = bankIds.length === 1 ? bankIds[0] : "multi";
      capGroupId = `tentative_bank:${bankKey}`;
      capGroupTentative = true;
      needsReview = true;
      reviewReason = appendReason(
        reviewReason,
        `依 cap_scope=per_bank 建立暫定群組 ${capGroupId}，尚未查證是否確為銀行歸戶共用`
      );
      collectors.tentativeBankGroups?.push({
        rule_id: ruleId,
        plan_name: rule.plan_name,
        cap_group_id: capGroupId,
        card_ids: rule.card_ids || [],
      });
    }
  }

  const existingVerifiedAt = rule.verified_at ?? null;

  const excerpt = String(rule.raw_excerpt || "");
  const hasCapVsSpendContradiction =
    !existingVerifiedAt &&
    (ruleId === "rule_jcb_easycard_autotopup_10pct" ||
      (rule.cap_type === "spend" &&
        Number(rule.total_rate) >= 10 &&
        /上限\s*\d+\s*元/.test(excerpt) &&
        /(限\d+次|每年)/.test(excerpt)));

  if (hasCapVsSpendContradiction) {
    needsReview = true;
    const warnMsg =
      "資料品質警示：原始描述「上限500元」搭配10%回饋與次數限制，500元究竟是消費額度(spend)或回饋金額(reward)存在矛盾，保留原 cap_type='spend' 待人工確認後才可用於正式試算";
    reviewReason = appendReason(reviewReason, warnMsg);
    collectors.dataQualityWarnings?.push({
      rule_id: ruleId,
      plan_name: rule.plan_name,
      cap_amount: rule.cap_amount,
      cap_type_preserved: rule.cap_type,
      total_rate: rule.total_rate,
      raw_excerpt: excerpt,
      warning: warnMsg,
    });
  }

  const paymentChannels = Array.isArray(rule.payment_channels)
    ? [...rule.payment_channels]
    : Array.isArray(rule.payment_methods)
    ? [...rule.payment_methods]
    : [];

  const rawPolicy = rule.installment_policy || {};
  const recRaw = rawPolicy.recognition_mode || rawPolicy.recognition || null;
  const normalizedInstallmentPolicy = {
    eligible: rawPolicy.eligible !== undefined ? rawPolicy.eligible : null,
    recognition_mode: recRaw === "first_period_total" ? "first_period_full" : recRaw,
    rate_override: rawPolicy.rate_override !== undefined ? rawPolicy.rate_override : null,
    exclude_base_rate: Boolean(rawPolicy.exclude_base_rate),
    overflow_rate:
      rawPolicy.overflow_rate !== undefined ? rawPolicy.overflow_rate : null,
    excluded_merchants: normalizeStringArray(rawPolicy.excluded_merchants),
    note: rawPolicy.note ?? null,
  };

  // Migrate legacy rule.exclusions into exclusion_notes when structured fields absent
  const legacyExclusions = normalizeStringArray(rule.exclusions);
  const exclusionNotes = normalizeStringArray(rule.exclusion_notes);
  for (const item of legacyExclusions) {
    if (!exclusionNotes.includes(item)) {
      exclusionNotes.push(item);
    }
  }

  const normalizedRule = {
    ...rule,
    status: rule.status ?? "active",
    cap_period: rule.cap_period ?? rule.reset_cycle ?? "unlimited",
    cap_group_id: capGroupId,
    cap_group_tentative: capGroupTentative,
    effective_from: rule.effective_from ?? rule.valid_from ?? null,
    effective_until: rule.effective_until ?? rule.valid_until ?? null,
    overflow_rate: rule.overflow_rate !== undefined ? rule.overflow_rate : null,
    cap_is_isolated: Boolean(rule.cap_is_isolated),
    quota_exhausted: Boolean(rule.quota_exhausted),
    quota_exhausted_at: rule.quota_exhausted_at ?? null,
    fx_fee_waived: Boolean(rule.fx_fee_waived),
    reference_only: Boolean(rule.reference_only),
    rounding_mode: rule.rounding_mode || "floor",
    reward_mode: rule.reward_mode || "rate",
    fixed_bonus_reward:
      rule.fixed_bonus_reward !== undefined ? rule.fixed_bonus_reward : null,
    min_period_spend:
      rule.min_period_spend !== undefined ? rule.min_period_spend : null,
    cumulative_period: rule.cumulative_period ?? null,
    tiered_fixed_rewards: Array.isArray(rule.tiered_fixed_rewards)
      ? structuredClone(rule.tiered_fixed_rewards)
      : null,
    retroactive_on_threshold: Boolean(rule.retroactive_on_threshold),
    lifecycle: rule.lifecycle || "evergreen",
    annual_review_month: rule.annual_review_month ?? null,
    annual_review_note: rule.annual_review_note ?? null,
    eligible_days: rule.eligible_days ?? null,
    monthly_condition: rule.monthly_condition
      ? { ...rule.monthly_condition }
      : null,
    channel_tags: normalizeStringArray(rule.channel_tags),
    excluded_payment_channels: normalizeStringArray(rule.excluded_payment_channels),
    excluded_merchants: normalizeStringArray(rule.excluded_merchants),
    excluded_channel_tags: normalizeStringArray(rule.excluded_channel_tags),
    excluded_regions: normalizeStringArray(rule.excluded_regions),
    exclusion_notes: exclusionNotes,
    installment_policy: normalizedInstallmentPolicy,
    is_stackable_independent: Boolean(rule.is_stackable_independent),
    unmodeled_conditions: normalizeStringArray(rule.unmodeled_conditions),
    registration: rule.registration ? { ...rule.registration } : null,
    tier_source: rule.tier_source ?? null,
    tier_overrides: rule.tier_overrides ? structuredClone(rule.tier_overrides) : null,
    date_basis: rule.date_basis || "transaction_date",
    reward_base: rule.reward_base || "eligible_amount",
    policy_source: rule.policy_source || "app_default",
    payment_channels: paymentChannels,
    verified_at: existingVerifiedAt,
    source_url: rule.source_url ?? null,
    rule_source: rule.rule_source || "notion_export_261204",
    switch_plan_id: rule.switch_plan_id ?? null,
    switch_plan_name: rule.switch_plan_name ?? null,
    source: RECORD_SOURCES.includes(rule.source) ? rule.source : "seed",
    needs_review: needsReview,
    review_reason: reviewReason,
    revision: rule.revision ?? 1,
    updated_at: rule.updated_at ?? null,
    schema_migrated_at: migratedAt,
  };

  // Remove redundant legacy fields on normalized Schema 4.1 record
  delete normalizedRule.valid_from;
  delete normalizedRule.valid_until;
  delete normalizedRule.reset_cycle;
  delete normalizedRule.payment_methods;

  return normalizedRule;
}

/**
 * Migrates raw seed.json (Schema 4.1 or legacy v2A) into normalized records
 * without fabricating historical transactions, projects, installment plans, or verification timestamps.
 *
 * @param {Record<string, any>} rawSeed
 */
export function migrateSeedV2A(rawSeed) {
  if (!isPlainRecordMap(rawSeed)) {
    throw new Error("無效的 seed.json：根節點必須為 JSON 物件。");
  }
  for (const requiredKey of ["banks", "cards", "rules", "sub_accounts"]) {
    if (!isPlainRecordMap(rawSeed[requiredKey])) {
      throw new Error(`無效的 seed.json：缺少或格式錯誤的 "${requiredKey}" 物件。`);
    }
  }

  const migratedAt = new Date().toISOString();
  const dataQualityWarnings = [];
  const tentativeBankGroups = [];
  const rulesNeedingReview = [];
  const cardsNeedingExpiryUpdate = [];
  const subAccountsPendingTopupLimit = [];

  // 0. Meta (preserve Schema 4.1 tables with constant fallbacks)
  const rawMeta = isPlainRecordMap(rawSeed.meta) ? rawSeed.meta : {};
  const meta = {
    schema_version: String(rawMeta.schema_version ?? "4.1"),
    reference_date: rawMeta.reference_date ?? null,
    source_scope: rawMeta.source_scope ?? null,
    channel_tags: Array.isArray(rawMeta.channel_tags)
      ? [...rawMeta.channel_tags]
      : [...CHANNEL_TAGS],
    tx_categories: isValidTxCategoriesMap(rawMeta.tx_categories)
      ? structuredClone(rawMeta.tx_categories)
      : structuredClone(DEFAULT_TX_CATEGORIES),
    payment_channels: Array.isArray(rawMeta.payment_channels)
      ? [...rawMeta.payment_channels]
      : [...PAYMENT_CHANNELS],
    reserved_auto_topup_channels: Array.isArray(rawMeta.reserved_auto_topup_channels)
      ? [...rawMeta.reserved_auto_topup_channels]
      : [...RESERVED_AUTO_TOPUP_CHANNELS],
    third_party_payment_channels: Array.isArray(rawMeta.third_party_payment_channels)
      ? [...rawMeta.third_party_payment_channels]
      : [...THIRD_PARTY_PAYMENT_CHANNELS],
    standard_regions: Array.isArray(rawMeta.standard_regions)
      ? structuredClone(rawMeta.standard_regions)
      : [],
    ticket_brand_limits: isPlainRecordMap(rawMeta.ticket_brand_limits)
      ? structuredClone(rawMeta.ticket_brand_limits)
      : structuredClone(TICKET_BRAND_LIMITS),
    payment_channel_bank_restrictions: isPlainRecordMap(
      rawMeta.payment_channel_bank_restrictions
    )
      ? structuredClone(rawMeta.payment_channel_bank_restrictions)
      : structuredClone(PAYMENT_CHANNEL_BANK_RESTRICTIONS),
    overseas_acquirer_merchants: Array.isArray(rawMeta.overseas_acquirer_merchants)
      ? [...rawMeta.overseas_acquirer_merchants]
      : [...OVERSEAS_ACQUIRER_MERCHANTS],
    merchant_disambiguation: isPlainRecordMap(rawMeta.merchant_disambiguation)
      ? structuredClone(rawMeta.merchant_disambiguation)
      : structuredClone(MERCHANT_DISAMBIGUATION),
    tw_calendar_overrides: isPlainRecordMap(rawMeta.tw_calendar_overrides)
      ? structuredClone(rawMeta.tw_calendar_overrides)
      : structuredClone(DEFAULT_TW_CALENDAR_OVERRIDES),
    merchant_catalog: Array.isArray(rawMeta.merchant_catalog)
      ? structuredClone(rawMeta.merchant_catalog)
      : [],
    ticket_brand_order: Array.isArray(rawMeta.ticket_brand_order)
      ? [...rawMeta.ticket_brand_order]
      : [...TICKET_BRAND_ORDER],
    card_series: isPlainRecordMap(rawMeta.card_series)
      ? structuredClone(rawMeta.card_series)
      : {},
    cap_group_labels: isPlainRecordMap(rawMeta.cap_group_labels)
      ? structuredClone(rawMeta.cap_group_labels)
      : {},
    switch_plans: isPlainRecordMap(rawMeta.switch_plans)
      ? structuredClone(rawMeta.switch_plans)
      : {},
  };

  // 1. Banks
  const banks = {};
  for (const [bankId, bank] of Object.entries(rawSeed.banks)) {
    banks[bankId] = {
      ...bank,
      bank_code: bank.bank_code != null ? String(bank.bank_code) : null,
      short_name: bank.short_name ?? bank.name ?? null,
      source: RECORD_SOURCES.includes(bank.source) ? bank.source : "seed",
      vip_tier: bank.vip_tier ?? null,
      revision: bank.revision ?? 1,
      updated_at: bank.updated_at ?? null,
      schema_migrated_at: migratedAt,
    };
  }

  // 2. Cards (preserve fx_fee_rate / fx_refund_fee_back / currencies; do NOT infer waived currencies)
  const cards = {};
  for (const [cardId, card] of Object.entries(rawSeed.cards)) {
    const normalizedCard = {
      ...card,
      card_tier_level: card.card_tier_level ?? null,
      closed_date: card.closed_date ?? null,
      source: RECORD_SOURCES.includes(card.source) ? card.source : "seed",
      fx_fee_waived_currencies: Array.isArray(card.fx_fee_waived_currencies)
        ? [...card.fx_fee_waived_currencies]
        : [],
      revision: card.revision ?? 1,
      updated_at: card.updated_at ?? null,
      schema_migrated_at: migratedAt,
    };
    cards[cardId] = normalizedCard;

    if (normalizedCard.status === "active" && normalizedCard.needs_expiry_update) {
      cardsNeedingExpiryUpdate.push({
        card_id: cardId,
        name: normalizedCard.name,
        expiry_date: normalizedCard.expiry_date ?? null,
      });
    }
  }

  // 3. Sub-accounts
  const sub_accounts = {};
  for (const [subId, sa] of Object.entries(rawSeed.sub_accounts)) {
    const normalizedSub = normalizeSubAccountRecord(sa, migratedAt);
    sub_accounts[subId] = normalizedSub;

    if (sa.max_balance === undefined) {
      subAccountsPendingTopupLimit.push({
        sub_account_id: subId,
        name: normalizedSub.name,
        auto_topup_amount: normalizedSub.auto_topup_amount,
      });
    }
  }

  // 4. Rules
  const rules = {};
  for (const [ruleId, rule] of Object.entries(rawSeed.rules)) {
    const normalizedRule = normalizeRuleRecord(ruleId, rule, cards, migratedAt, {
      tentativeBankGroups,
      dataQualityWarnings,
    });
    rules[ruleId] = normalizedRule;

    if (normalizedRule.needs_review) {
      rulesNeedingReview.push({
        rule_id: ruleId,
        plan_name: normalizedRule.plan_name,
        card_ids: normalizedRule.card_ids || [],
        review_reason: normalizedRule.review_reason,
      });
    }
  }

  const normalized = {
    meta,
    banks,
    cards,
    rules,
    sub_accounts,
  };

  const migrationReport = {
    migrated_at: migratedAt,
    source_schema_version: meta.schema_version,
    target_db_version: DB_VERSION,
    counts: {
      banks: Object.keys(banks).length,
      cards: Object.keys(cards).length,
      rules: Object.keys(rules).length,
      sub_accounts: Object.keys(sub_accounts).length,
      projects: 0,
      transactions: 0,
      installment_plans: 0,
      installment_events: 0,
      rule_registrations: 0,
    },
    field_mapping_summary: [
      "rules 統一使用 cap_period / effective_from / effective_until / payment_channels（清除重複舊欄並相容舊匯入）",
      "rules 完整保留 Schema 4.1 四欄結構化排除、reward_mode 三態、lifecycle、eligible_days、monthly_condition 與 reference_only",
      "meta 完整保留專用錢包銀行限制、海外收單特店、商店目錄與消歧表、2026-2027 台灣假日曆與票證預設模板",
      "sub_accounts 保留 status 與兩態 balance_tracking (uninitialized/tracked)，不強制 null 轉 0",
    ],
    data_quality_warnings: dataQualityWarnings,
    tentative_bank_groups: tentativeBankGroups,
    rules_needing_review: rulesNeedingReview,
    cards_needing_expiry_update: cardsNeedingExpiryUpdate,
    sub_accounts_pending_topup_limit: subAccountsPendingTopupLimit,
  };

  return { normalized, migrationReport };
}

/**
 * Validates a full backup JSON payload exported by exportFullBackup().
 * Supports restoring v2/v3 backups into v4 seamlessly.
 * @param {Record<string, any>} payload
 */
export function validateBackupPayload(payload) {
  if (!isPlainRecordMap(payload) || !isPlainRecordMap(payload.stores)) {
    throw new Error("無效的備份檔：缺少 stores 結構。");
  }
  if (!payload.meta || typeof payload.meta.db_version !== "number") {
    throw new Error("無效的備份檔：缺少 meta.db_version。");
  }
  const requiredStores =
    payload.meta.db_version >= 4
      ? STORE_NAMES
      : STORE_NAMES.filter((s) => s !== "rule_registrations");
  for (const storeName of requiredStores) {
    if (!Array.isArray(payload.stores[storeName])) {
      throw new Error(`無效的備份檔：stores.${storeName} 必須為陣列。`);
    }
  }
  return true;
}

/**
 * Upgrades legacy v2/v3/4.0 backup records in-memory to Schema 4.1 shape before restore.
 * Preserves transactions, installment tables, rule_registrations, and app_state.
 *
 * @param {Record<string, any>} payload
 */
export function migrateLegacyBackupPayload(payload) {
  validateBackupPayload(payload);
  const migratedAt = new Date().toISOString();
  const cloned = structuredClone(payload);

  const cardsMap = {};
  for (const c of cloned.stores.cards || []) {
    if (c?.card_id) cardsMap[c.card_id] = c;
  }

  if (Array.isArray(cloned.stores.banks)) {
    cloned.stores.banks = cloned.stores.banks.map((b) => ({
      ...b,
      short_name: b.short_name ?? b.name ?? null,
      source: RECORD_SOURCES.includes(b.source) ? b.source : "seed",
    }));
  }

  if (Array.isArray(cloned.stores.cards)) {
    cloned.stores.cards = cloned.stores.cards.map((c) => ({
      ...c,
      closed_date: c.closed_date ?? null,
      source: RECORD_SOURCES.includes(c.source) ? c.source : "seed",
    }));
  }

  if (Array.isArray(cloned.stores.sub_accounts)) {
    cloned.stores.sub_accounts = cloned.stores.sub_accounts.map((sa) =>
      normalizeSubAccountRecord(sa, migratedAt)
    );
  }

  if (Array.isArray(cloned.stores.rules)) {
    cloned.stores.rules = cloned.stores.rules.map((r) =>
      normalizeRuleRecord(r.rule_id, r, cardsMap, migratedAt)
    );
  }

  if (Array.isArray(cloned.stores.transactions)) {
    cloned.stores.transactions = cloned.stores.transactions.map((tx) => ({
      ...tx,
      channel_mode: tx.channel_mode || "physical",
      is_overseas_acquirer: Boolean(tx.is_overseas_acquirer),
      card_variant_currency: tx.card_variant_currency ?? null,
      active_switch_plan_id: tx.active_switch_plan_id ?? null,
      matched_rule_id: tx.matched_rule_id ?? null,
      recorded_reward_twd:
        typeof tx.recorded_reward_twd === "number" &&
        Number.isFinite(tx.recorded_reward_twd)
          ? tx.recorded_reward_twd
          : null,
      refunds_tx_id: tx.refunds_tx_id ?? null,
    }));
  }

  if (!Array.isArray(cloned.stores.app_state)) {
    cloned.stores.app_state = [];
  }

  if (!Array.isArray(cloned.stores.rule_registrations)) {
    cloned.stores.rule_registrations = [];
  }

  return cloned;
}

function toRecordMap(collection, idField) {
  if (!collection) return {};
  if (Array.isArray(collection)) {
    const map = {};
    for (const item of collection) {
      if (item && item[idField] !== undefined) {
        map[item[idField]] = structuredClone(item);
      }
    }
    return map;
  }
  if (isPlainRecordMap(collection)) {
    return structuredClone(collection);
  }
  return {};
}

function normalizePatchEntries(sectionVal, idField, sectionName, errors) {
  if (sectionVal === undefined) return [];
  const list = [];
  if (Array.isArray(sectionVal)) {
    for (let idx = 0; idx < sectionVal.length; idx++) {
      const rec = sectionVal[idx];
      if (!isPlainRecordMap(rec)) {
        errors.push(`${sectionName}[${idx}] 必須為物件`);
        continue;
      }
      const id = rec[idField];
      if (typeof id !== "string" || !id.trim()) {
        errors.push(`${sectionName}[${idx}] 缺少有效的字串主鍵 ${idField}`);
        continue;
      }
      list.push([id.trim(), structuredClone(rec)]);
    }
    return list;
  }
  if (!isPlainRecordMap(sectionVal)) {
    errors.push(`補丁欄位 "${sectionName}" 必須為物件或陣列`);
    return list;
  }
  for (const [key, rec] of Object.entries(sectionVal)) {
    if (!isPlainRecordMap(rec)) {
      errors.push(`${sectionName}.${key} 必須為物件`);
      continue;
    }
    const id = rec[idField] ?? key;
    if (typeof id !== "string" || !id.trim()) {
      errors.push(`${sectionName}.${key} 缺少有效的 ${idField}`);
      continue;
    }
    if (rec[idField] !== undefined && rec[idField] !== key) {
      errors.push(`${sectionName}.${key} 的 ${idField}（${rec[idField]}）與鍵名不一致`);
      continue;
    }
    list.push([id.trim(), { ...structuredClone(rec), [idField]: id.trim() }]);
  }
  return list;
}

/**
 * Scheme C helper: Validates a partial JSON patch payload against existing stores
 * and computes a non-mutating structured diff (added / updated / errors).
 * Stamps touched records with `source: "patch"`.
 *
 * @param {{ banks?: any, cards?: any, rules?: any, sub_accounts?: any, meta?: any }} existingData
 * @param {Record<string, any>} patchPayload
 */
export function validateAndBuildPatchDiff(existingData = {}, patchPayload) {
  const errors = [];
  const added = { banks: [], cards: [], rules: [], sub_accounts: [], meta: [] };
  const updated = { banks: [], cards: [], rules: [], sub_accounts: [], meta: [] };

  const merged = {
    banks: toRecordMap(existingData?.banks, "bank_id"),
    cards: toRecordMap(existingData?.cards, "card_id"),
    rules: toRecordMap(existingData?.rules, "rule_id"),
    sub_accounts: toRecordMap(existingData?.sub_accounts, "sub_account_id"),
    meta: isPlainRecordMap(existingData?.meta)
      ? structuredClone(existingData.meta)
      : {},
  };

  if (!isPlainRecordMap(patchPayload)) {
    errors.push("補丁根節點必須為 JSON 物件");
    return { valid: false, errors, added, updated, merged };
  }

  const allowedKeys = new Set([
    "banks",
    "cards",
    "rules",
    "sub_accounts",
    "meta",
    "description",
    "note",
    "patch_version",
    "created_at",
  ]);
  for (const k of Object.keys(patchPayload)) {
    if (!allowedKeys.has(k)) {
      errors.push(`不允許的補丁頂層欄位："${k}"`);
    }
  }

  const patchableKeys = ["banks", "cards", "rules", "sub_accounts", "meta"];
  if (!patchableKeys.some((k) => patchPayload[k] !== undefined)) {
    errors.push("補丁必須至少包含 banks、cards、rules、sub_accounts 或 meta 之一");
  }

  const nowIso = new Date().toISOString();

  // 1. Validate & stage banks
  const bankEntries = normalizePatchEntries(patchPayload.banks, "bank_id", "banks", errors);
  for (const [bankId, patchRec] of bankEntries) {
    const prev = merged.banks[bankId] || null;
    if (!prev && (typeof patchRec.name !== "string" || !patchRec.name.trim())) {
      errors.push(`新增銀行 ${bankId} 缺少必填名稱 name`);
      continue;
    }
    if (
      patchRec.credit_limit !== undefined &&
      patchRec.credit_limit !== null &&
      !Number.isFinite(Number(patchRec.credit_limit))
    ) {
      errors.push(`銀行 ${bankId} 的 credit_limit 必須為有效數字或 null`);
      continue;
    }
    const nextRec = {
      ...(prev || {}),
      ...patchRec,
      bank_id: bankId,
      bank_code:
        patchRec.bank_code !== undefined
          ? patchRec.bank_code != null
            ? String(patchRec.bank_code)
            : null
          : prev?.bank_code ?? null,
      short_name:
        patchRec.short_name ?? prev?.short_name ?? patchRec.name ?? prev?.name ?? null,
      source: "patch",
      revision: (prev?.revision || 0) + 1,
      updated_at: nowIso,
    };
    merged.banks[bankId] = nextRec;
    (prev ? updated.banks : added.banks).push({
      id: bankId,
      label: nextRec.name || bankId,
      record: nextRec,
    });
  }

  // 2. Validate & stage cards
  const cardEntries = normalizePatchEntries(patchPayload.cards, "card_id", "cards", errors);
  for (const [cardId, patchRec] of cardEntries) {
    const prev = merged.cards[cardId] || null;
    if (!prev) {
      if (typeof patchRec.name !== "string" || !patchRec.name.trim()) {
        errors.push(`新增卡片 ${cardId} 缺少必填名稱 name`);
        continue;
      }
      if (!patchRec.bank_id || !merged.banks[patchRec.bank_id]) {
        errors.push(`新增卡片 ${cardId} 指向不存在的 bank_id "${patchRec.bank_id || ""}"`);
        continue;
      }
    } else if (patchRec.bank_id !== undefined && !merged.banks[patchRec.bank_id]) {
      errors.push(`卡片 ${cardId} 指向不存在的 bank_id "${patchRec.bank_id}"`);
      continue;
    }
    if (
      patchRec.status !== undefined &&
      patchRec.status !== "active" &&
      patchRec.status !== "closed"
    ) {
      errors.push(`卡片 ${cardId} 的 status 僅允許 "active" 或 "closed"`);
      continue;
    }
    if (
      patchRec.closed_date !== undefined &&
      patchRec.closed_date !== null &&
      !/^\d{4}-\d{2}-\d{2}$/.test(String(patchRec.closed_date))
    ) {
      errors.push(`卡片 ${cardId} 的 closed_date 格式須為 YYYY-MM-DD`);
      continue;
    }

    const nextRec = {
      ...(prev || { status: "active", card_type: "credit", fx_fee_waived_currencies: [] }),
      ...patchRec,
      card_id: cardId,
      closed_date:
        patchRec.closed_date !== undefined ? patchRec.closed_date : prev?.closed_date ?? null,
      source: "patch",
      revision: (prev?.revision || 0) + 1,
      updated_at: nowIso,
    };

    // Protect existing non-empty personal card fields from being wiped to null by patches
    if (prev) {
      const protectedPersonalFields = [
        "expiry_date",
        "statement_day",
        "due_day",
        "card_tier_level",
        "is_pinned",
        "closed_date",
      ];
      for (const field of protectedPersonalFields) {
        const hasPrevVal =
          prev[field] !== undefined && prev[field] !== null && prev[field] !== "";
        const patchVal = patchRec[field];
        if (hasPrevVal && (patchVal === undefined || patchVal === null)) {
          nextRec[field] = prev[field];
        }
      }
      if (
        prev.expiry_date !== undefined &&
        prev.expiry_date !== null &&
        prev.expiry_date !== "" &&
        (patchRec.expiry_date === undefined || patchRec.expiry_date === null)
      ) {
        nextRec.needs_expiry_update = false;
      }
    }

    merged.cards[cardId] = nextRec;
    (prev ? updated.cards : added.cards).push({
      id: cardId,
      label: nextRec.name || cardId,
      record: nextRec,
    });
  }

  // 3. Validate & stage rules
  const ruleEntries = normalizePatchEntries(patchPayload.rules, "rule_id", "rules", errors);
  for (const [ruleId, patchRec] of ruleEntries) {
    const prev = merged.rules[ruleId] || null;
    if (!prev) {
      if (typeof patchRec.plan_name !== "string" || !patchRec.plan_name.trim()) {
        errors.push(`新增規則 ${ruleId} 缺少必填方案名稱 plan_name`);
        continue;
      }
      if (!Array.isArray(patchRec.card_ids) || patchRec.card_ids.length === 0) {
        errors.push(`新增規則 ${ruleId} 缺少非空的 card_ids 陣列`);
        continue;
      }
    }
    const targetCardIds = patchRec.card_ids ?? prev?.card_ids ?? [];
    if (!Array.isArray(targetCardIds) || targetCardIds.length === 0) {
      errors.push(`規則 ${ruleId} 的 card_ids 不可為空`);
      continue;
    }
    const missingCards = targetCardIds.filter((cid) => !merged.cards[cid]);
    if (missingCards.length > 0) {
      errors.push(`規則 ${ruleId} 包含不存在的卡片：${missingCards.join(", ")}`);
      continue;
    }
    if (
      patchRec.total_rate !== undefined &&
      patchRec.total_rate !== null &&
      !Number.isFinite(Number(patchRec.total_rate))
    ) {
      errors.push(`規則 ${ruleId} 的 total_rate 必須為數字`);
      continue;
    }

    const combinedRaw = {
      ...(prev || {}),
      ...patchRec,
      rule_id: ruleId,
      source: "patch",
    };
    const nextRec = {
      ...normalizeRuleRecord(ruleId, combinedRaw, merged.cards, nowIso),
      source: "patch",
      revision: (prev?.revision || 0) + 1,
      updated_at: nowIso,
    };
    merged.rules[ruleId] = nextRec;
    (prev ? updated.rules : added.rules).push({
      id: ruleId,
      label: nextRec.plan_name || ruleId,
      record: nextRec,
    });
  }

  // 4. Validate & stage sub_accounts
  const subEntries = normalizePatchEntries(
    patchPayload.sub_accounts,
    "sub_account_id",
    "sub_accounts",
    errors
  );
  for (const [subId, patchRec] of subEntries) {
    const prev = merged.sub_accounts[subId] || null;
    if (!prev) {
      if (typeof patchRec.name !== "string" || !patchRec.name.trim()) {
        errors.push(`新增子帳戶 ${subId} 缺少必填名稱 name`);
        continue;
      }
      if (typeof patchRec.type !== "string" || !patchRec.type.trim()) {
        errors.push(`新增子帳戶 ${subId} 缺少必填型態 type`);
        continue;
      }
    }
    if (
      patchRec.balance_tracking !== undefined &&
      !TICKET_BALANCE_TRACKING_STATES.includes(patchRec.balance_tracking)
    ) {
      errors.push(
        `子帳戶 ${subId} 的 balance_tracking 僅支援 ${TICKET_BALANCE_TRACKING_STATES.join(" / ")}`
      );
      continue;
    }
    const nextRec = {
      ...normalizeSubAccountRecord({ ...(prev || {}), ...patchRec, sub_account_id: subId }, nowIso),
      source: "patch",
      revision: (prev?.revision || 0) + 1,
      updated_at: nowIso,
    };
    merged.sub_accounts[subId] = nextRec;
    (prev ? updated.sub_accounts : added.sub_accounts).push({
      id: subId,
      label: nextRec.name || subId,
      record: nextRec,
    });
  }

  // 5. Validate & stage meta
  if (patchPayload.meta !== undefined) {
    if (!isPlainRecordMap(patchPayload.meta)) {
      errors.push("補丁欄位 meta 必須為物件");
    } else {
      for (const [mk, mv] of Object.entries(patchPayload.meta)) {
        const hadKey = Object.prototype.hasOwnProperty.call(merged.meta, mk);
        merged.meta[mk] = structuredClone(mv);
        (hadKey ? updated.meta : added.meta).push({
          id: mk,
          label: mk,
          record: merged.meta[mk],
        });
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    added,
    updated,
    merged,
  };
}

/**
 * Merges incoming normalized seed data with existing local tables while strictly preserving
 * all `source === "manual"` or `source === "patch"` records, user-closed card states
 * (`closed_date` + `status: "closed"`), custom e-ticket tracking/enablement/limits, and
 * user-created pass-through accounts (D-06, D-28). Neither input object is mutated.
 *
 * @param {{ banks?: any, cards?: any, rules?: any, sub_accounts?: any, meta?: any }} existingData
 * @param {{ banks: object, cards: object, rules: object, sub_accounts: object, meta?: object }} incomingSeed
 */
export function mergeSeedPreservingCustom(existingData = {}, incomingSeed = {}) {
  const existingBanks = toRecordMap(existingData?.banks, "bank_id");
  const existingCards = toRecordMap(existingData?.cards, "card_id");
  const existingRules = toRecordMap(existingData?.rules, "rule_id");
  const existingSubs = toRecordMap(existingData?.sub_accounts, "sub_account_id");
  const existingMeta = isPlainRecordMap(existingData?.meta)
    ? structuredClone(existingData.meta)
    : {};

  const nextBanks = toRecordMap(incomingSeed?.banks, "bank_id");
  const nextCards = toRecordMap(incomingSeed?.cards, "card_id");
  const nextRules = toRecordMap(incomingSeed?.rules, "rule_id");
  const nextSubs = toRecordMap(incomingSeed?.sub_accounts, "sub_account_id");
  const nextMeta = isPlainRecordMap(incomingSeed?.meta)
    ? structuredClone(incomingSeed.meta)
    : {};

  const preserved = {
    manualIds: [],
    patchIds: [],
    closedCardIds: [],
  };

  // Preserve custom banks ("manual" | "patch")
  for (const [bankId, prev] of Object.entries(existingBanks)) {
    if (prev?.source === "manual" || prev?.source === "patch") {
      nextBanks[bankId] = structuredClone(prev);
      (prev.source === "manual" ? preserved.manualIds : preserved.patchIds).push(bankId);
    }
  }

  // Preserve custom cards ("manual" | "patch") AND user-marked closed cards ("closed_date")
  for (const [cardId, prev] of Object.entries(existingCards)) {
    if (prev?.source === "manual" || prev?.source === "patch") {
      nextCards[cardId] = structuredClone(prev);
      (prev.source === "manual" ? preserved.manualIds : preserved.patchIds).push(cardId);
      if (prev.status === "closed" && prev.closed_date) {
        preserved.closedCardIds.push(cardId);
      }
      continue;
    }
    if (prev?.status === "closed" && prev?.closed_date) {
      const target = nextCards[cardId] || structuredClone(prev);
      nextCards[cardId] = {
        ...target,
        status: "closed",
        closed_date: prev.closed_date,
        needs_expiry_update: false,
        revision: (prev.revision || 1) + 1,
        updated_at: prev.updated_at || new Date().toISOString(),
      };
      preserved.closedCardIds.push(cardId);
    }
  }

  // Preserve custom rules ("manual" | "patch")
  for (const [ruleId, prev] of Object.entries(existingRules)) {
    if (prev?.source === "manual" || prev?.source === "patch") {
      nextRules[ruleId] = structuredClone(prev);
      (prev.source === "manual" ? preserved.manualIds : preserved.patchIds).push(ruleId);
    }
  }

  // Preserve custom sub_accounts, pass_through_bill, runtime ticket state & enforce closed parent cards
  for (const [subId, prev] of Object.entries(existingSubs)) {
    if (!prev) continue;
    if (prev.source === "manual" || prev.source === "patch") {
      nextSubs[subId] = structuredClone(prev);
      (prev.source === "manual" ? preserved.manualIds : preserved.patchIds).push(subId);
      continue;
    }
    if (prev.type === "pass_through_bill" && !nextSubs[subId]) {
      nextSubs[subId] = structuredClone(prev);
      continue;
    }
    if (nextSubs[subId] && prev.type === "e_ticket") {
      const normalizedPrev = normalizeSubAccountRecord(prev, new Date().toISOString());
      const customLimits =
        prev.policy_source === "user_custom"
          ? {
              max_balance: prev.max_balance,
              daily_auto_topup_limit: prev.daily_auto_topup_limit,
              single_general_limit: prev.single_general_limit,
              single_fee_transit_limit: prev.single_fee_transit_limit,
              max_topup_per_day: prev.daily_auto_topup_limit,
              max_topup_per_tx_general: prev.single_general_limit,
              max_topup_per_tx_special: prev.single_fee_transit_limit,
              policy_source: "user_custom",
            }
          : {};
      const nowIso = new Date().toISOString();
      nextSubs[subId] = {
        ...nextSubs[subId],
        is_enabled: Boolean(prev.is_enabled),
        is_pinned: Boolean(prev.is_pinned),
        balance: normalizedPrev.balance,
        balance_tracking: normalizedPrev.balance_tracking,
        ...customLimits,
        revision: (prev.revision || 1) + 1,
        updated_at: prev.updated_at || nowIso,
      };
    }
  }

  for (const sub of Object.values(nextSubs)) {
    if (sub?.type === "e_ticket" && sub.parent_card_id) {
      if (nextCards[sub.parent_card_id]?.status === "closed") {
        const prevSub = existingSubs[sub.sub_account_id];
        sub.status = "closed";
        sub.is_enabled = false;
        sub.revision = Math.max(
          Number(sub.revision || 1),
          (prevSub?.revision || 1) + 1
        );
        sub.updated_at =
          sub.updated_at || prevSub?.updated_at || new Date().toISOString();
      }
    }
  }

  const mergedMeta = {
    ...existingMeta,
    ...nextMeta,
    tx_categories: isValidTxCategoriesMap(nextMeta.tx_categories)
      ? structuredClone(nextMeta.tx_categories)
      : isValidTxCategoriesMap(existingMeta.tx_categories)
      ? structuredClone(existingMeta.tx_categories)
      : structuredClone(DEFAULT_TX_CATEGORIES),
  };

  return {
    banks: nextBanks,
    cards: nextCards,
    rules: nextRules,
    sub_accounts: nextSubs,
    meta: mergedMeta,
    preserved,
  };
}

/**
 * Serializes records into an RFC 4180 CSV string with UTF-8 BOM.
 * @param {Array<Record<string, any>>} rows
 * @param {string[]} columns
 * @returns {string}
 */
export function toCsv(rows, columns) {
  const escapeCell = (val) => {
    if (val === null || val === undefined) return "";
    const str =
      typeof val === "object" ? JSON.stringify(val) : String(val);
    if (/[",\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const lines = [columns.map(escapeCell).join(",")];
  for (const row of rows) {
    lines.push(columns.map((col) => escapeCell(row?.[col])).join(","));
  }
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}
