import { addMonthsToYearMonth } from "./billing.js";
import {
  APP_VERSION,
  CURRENCIES,
  DEFAULT_FX_RATES,
  DEFAULT_TW_CALENDAR_OVERRIDES,
  DEFAULT_TX_CATEGORIES,
  TICKET_BRANDS,
  formatCurrencyAmount,
  getCurrencyLabel,
  getRegistrationCycleLabel,
  sortTicketsByBrandAndName,
  sortTxCategoriesMap,
} from "./constants.js";
import {
  applyValidatedPatch,
  bulkPut,
  deleteById,
  exportFullBackup,
  getAll,
  importMigratedSeed,
  put,
  restoreFullBackup,
  setAppState,
} from "./db.js";
import { isFirebaseConfigured } from "./firebase-config.js";
import {
  buildBalanceAdjustmentBatch,
  commitLedgerBatch,
  formatRecurringFrequencyLabel,
  generateId,
  initializeTicketTracking,
} from "./ledger.js";
import { computePeriodKey, evaluateRegistrationStatus } from "./reward-engine.js";
import {
  DEFAULT_TICKET_LIMITS,
  STORE_NAMES,
  mergeSeedPreservingCustom,
  migrateLegacyBackupPayload,
  migrateSeedV2A,
  toCsv,
  validateAndBuildPatchDiff,
  validateBackupPayload,
} from "./schema.js";

const settingsState = {
  // Strictly only ① and ② open by default; ③~⑩ collapsed
  openAccordions: new Set(["switch", "reg"]),
  openRegGroups: new Set(),
  auditOpen: false,
  cardMgmtFilter: "all", // "all" | "needs_expiry" | "needs_review"
  cardMgmtSearch: "",
  calYear: "",
  newProjCur: "JPY",
};

let lastBoardRegGroups = new Map();

function extractTierNames(rule) {
  const names = [];
  const pushName = (val) => {
    const name = String(val || "").trim();
    if (name && !names.includes(name)) names.push(name);
  };
  const pushFromSource = (src) => {
    if (!src) return;
    if (Array.isArray(src)) {
      for (const item of src) {
        if (typeof item === "string") pushName(item);
        else if (item && typeof item === "object") {
          pushName(item.tier_name || item.tier_level || item.name);
        }
      }
    } else if (typeof src === "object") {
      for (const key of Object.keys(src)) pushName(key);
    }
  };
  pushFromSource(rule?.tier_overrides);
  if (names.length === 0) pushFromSource(rule?.tiers);
  return names;
}

function renderSafeSection(ctx, label, renderFn) {
  try {
    return renderFn();
  } catch (err) {
    console.error(`[Moneyblue] Settings section error (${label}):`, err);
    return `<div class="callout callout-danger">「${ctx.escapeHtml(
      label
    )}」區塊載入失敗：${ctx.escapeHtml(err?.message || String(err))}</div>`;
  }
}

const STORE_LABELS = {
  banks: "銀行 banks",
  cards: "卡片 cards",
  rules: "規則 rules",
  sub_accounts: "票證/子帳戶",
  projects: "專案 projects",
  transactions: "交易流水",
  installment_plans: "分期計畫",
  installment_events: "分期事件",
  rule_registrations: "活動登錄狀態",
  app_state: "系統狀態",
  sync_queue: "同步佇列",
};

const CSV_COLUMNS = {
  banks: [
    "bank_id",
    "name",
    "short_name",
    "bank_code",
    "credit_limit",
    "vip_tier",
    "autopay_bank_id",
    "autopay_mode",
    "autopay_group_name",
    "default_statement_day",
    "default_due_day",
    "source",
    "revision",
  ],
  cards: [
    "card_id",
    "bank_id",
    "name",
    "card_type",
    "network",
    "card_tier_level",
    "statement_day",
    "due_day",
    "fx_fee_rate",
    "fx_fee_waived_currencies",
    "fx_refund_fee_back",
    "is_switchable",
    "switch_group_id",
    "has_supplementary",
    "expiry_date",
    "needs_expiry_update",
    "status",
    "closed_date",
    "linked_ticket_id",
    "source",
    "revision",
  ],
  rules: [
    "rule_id",
    "card_ids",
    "plan_name",
    "switch_plan_id",
    "switch_plan_name",
    "category",
    "currency_scope",
    "base_rate",
    "bonus_rate",
    "total_rate",
    "overflow_rate",
    "cap_amount",
    "cap_type",
    "cap_applies_to",
    "cap_scope",
    "cap_period",
    "cap_group_id",
    "cap_group_tentative",
    "effective_from",
    "effective_until",
    "verified_at",
    "needs_review",
    "review_reason",
    "source",
    "revision",
  ],
  sub_accounts: [
    "sub_account_id",
    "type",
    "name",
    "parent_card_id",
    "ticket_brand",
    "status",
    "balance",
    "balance_tracking",
    "auto_topup_amount",
    "max_balance",
    "daily_auto_topup_limit",
    "single_general_limit",
    "single_fee_transit_limit",
    "allow_multi_topup",
    "policy_source",
    "is_enabled",
    "is_pinned",
    "revision",
  ],
  transactions: [
    "tx_id",
    "source_op_id",
    "batch_id",
    "transaction_kind",
    "payment_channel",
    "channel_mode",
    "is_overseas_acquirer",
    "payment_instrument_type",
    "card_id",
    "card_variant_currency",
    "card_holder_type",
    "account_id",
    "expense_category",
    "amount",
    "currency",
    "transaction_date",
    "posted_date",
    "billing_cycle_override",
    "project_id",
    "merchant",
    "note",
    "refunds_tx_id",
    "reverses_tx_id",
    "reverses_batch_id",
    "created_at",
  ],
};

function stripTransientFields(record) {
  const copy = { ...record };
  delete copy.schema_migrated_at;
  delete copy.revision;
  delete copy.updated_at;
  return copy;
}

function computeSeedDiff(existingById, nextById, labelField) {
  const added = [];
  const modified = [];
  const removed = [];

  for (const [id, nextRec] of Object.entries(nextById)) {
    const prevRec = existingById[id];
    if (!prevRec) {
      added.push(nextRec[labelField] || id);
    } else if (
      JSON.stringify(stripTransientFields(prevRec)) !==
      JSON.stringify(stripTransientFields(nextRec))
    ) {
      modified.push(nextRec[labelField] || id);
    }
  }
  for (const [id, prevRec] of Object.entries(existingById)) {
    if (!nextById[id]) {
      removed.push(prevRec[labelField] || id);
    }
  }
  return { added, modified, removed };
}

function getPreviousPeriodKey(cycle, todayIso, card, bank, rule) {
  const opts = {
    effectiveFrom: rule.effective_from,
    effectiveUntil: rule.effective_until,
  };
  const curKey = computePeriodKey(cycle || "calendar_month", todayIso, card, bank, opts);
  if (cycle === "calendar_month" || cycle === "billing_month") {
    const m = /^(\d{4})-(\d{2})$/.exec(curKey);
    if (!m) return null;
    const prev = addMonthsToYearMonth(Number(m[1]), Number(m[2]), -1);
    return `${String(prev.year).padStart(4, "0")}-${String(prev.month).padStart(2, "0")}`;
  }
  if (cycle === "quarter") {
    const m = /^(\d{4})-Q(\d)$/.exec(curKey);
    if (!m) return null;
    let y = Number(m[1]);
    let q = Number(m[2]) - 1;
    if (q < 1) {
      q = 4;
      y -= 1;
    }
    return `${y}-Q${q}`;
  }
  if (cycle === "year") {
    const y = Number(curKey);
    return Number.isFinite(y) ? String(y - 1) : null;
  }
  return null;
}

function resolveMergedSeriesCardLabel(ctx, cards) {
  if (!cards || cards.length === 0) return "";
  if (cards.length === 1) {
    return ctx.formatCardWithBank(
      cards[0].card_id,
      ctx.getCardSeriesDisplayName(cards[0].card_id)
    );
  }
  const firstSeries = ctx.getCardSeriesForCard(cards[0].card_id);
  if (
    firstSeries &&
    cards.every((c) => firstSeries.card_ids.includes(c.card_id))
  ) {
    const cids = cards.map((c) => c.card_id);
    for (const sub of firstSeries.subset_labels || []) {
      const sIds = sub.card_ids || [];
      if (sIds.length === cids.length && cids.every((id) => sIds.includes(id))) {
        return ctx.formatCardWithBank(cards[0].card_id, sub.label);
      }
    }
    return ctx.formatCardWithBank(cards[0].card_id, firstSeries.series_name);
  }
  const bankIds = Array.from(new Set(cards.map((c) => c.bank_id)));
  if (bankIds.length === 1) {
    const bShort = ctx.getBankShortName(bankIds[0]) || bankIds[0];
    return `${bShort}｜共 ${cards.length} 卡共用`;
  }
  return Array.from(
    new Set(
      cards.map((c) =>
        ctx.formatCardWithBank(c.card_id, ctx.getCardSeriesDisplayName(c.card_id))
      )
    )
  ).join(" / ");
}

function formatClosedDateText(closedDate) {
  if (!closedDate) return "已停卡";
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(String(closedDate));
  if (m) {
    return `${m[1]}/${m[2].padStart(2, "0")}/${m[3].padStart(2, "0")}停卡`;
  }
  return `${closedDate}停卡`;
}

function formatLocalDateTime(isoStr) {
  if (!isoStr) return "--";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${y}/${m}/${day} ${hh}:${mm}`;
}

function resolveTentativeBankTag(ctx, item) {
  const capId = String(item?.cap_group_id || "");
  if (capId.startsWith("tentative_bank:")) {
    const bid = capId.slice("tentative_bank:".length);
    const short = ctx.getBankShortName(bid);
    if (short) return `${short}歸戶暫定`;
  }
  const firstCid = item?.card_ids?.[0];
  const card = firstCid ? ctx.cardsById[firstCid] : null;
  if (card?.bank_id) {
    const short = ctx.getBankShortName(card.bank_id);
    if (short) return `${short}歸戶暫定`;
  }
  return "銀行歸戶暫定";
}

function renderMigrationReportHtml(ctx, report, importedAt) {
  if (!report) {
    return `<div class="muted" style="font-size:12px;">尚未匯入 <code>seed.json</code>。</div>`;
  }
  const warnList = Array.isArray(report.data_quality_warnings)
    ? report.data_quality_warnings
    : [];
  const tentativeList = Array.isArray(report.tentative_bank_groups)
    ? report.tentative_bank_groups
    : [];
  // Strictly limit expiry update audit to status === "active" cards
  const activeExpiryCards = Object.values(ctx.cardsById).filter(
    (c) => c && c.status === "active" && c.needs_expiry_update
  );
  const localTime = formatLocalDateTime(importedAt || report.migrated_at);
  const hasAnySection =
    warnList.length > 0 ||
    tentativeList.length > 0 ||
    activeExpiryCards.length > 0;

  return `
    <div class="muted" style="font-size:11px;margin-bottom:6px;">
      最近匯入：${ctx.escapeHtml(localTime)}（Schema ${ctx.escapeHtml(
    report.source_schema_version
  )}）
    </div>
    ${
      !hasAnySection
        ? `<div class="muted" style="font-size:12px;">目前無待處理項目。</div>`
        : ""
    }
    ${
      warnList.length > 0
        ? `<div class="sys-audit-group danger">
            <div class="sys-audit-group-title">資料警示（${warnList.length} 筆）</div>
            <div class="sys-audit-rows">
              ${warnList
                .map(
                  (w) => `
                <div class="sys-audit-row">
                  <span class="sys-audit-row-main"><strong>${ctx.escapeHtml(
                    w.plan_name || "資料警示"
                  )}</strong>：${ctx.escapeHtml(w.warning || "")}</span>
                </div>`
                )
                .join("")}
            </div>
          </div>`
        : ""
    }
    ${
      tentativeList.length > 0
        ? `<div class="sys-audit-group warn">
            <div class="sys-audit-group-title">per_bank 暫定群組（${tentativeList.length} 條）</div>
            <div class="sys-audit-rows">
              ${tentativeList
                .map((g) => {
                  const planTitle =
                    g.plan_name ||
                    ctx.rulesById[g.rule_id]?.plan_name ||
                    "未命名方案";
                  const tagText = resolveTentativeBankTag(ctx, g);
                  return `
                <div class="sys-audit-row">
                  <span class="sys-audit-row-main">${ctx.escapeHtml(planTitle)}</span>
                  <span class="pill pill-warn" style="flex-shrink:0;">${ctx.escapeHtml(
                    tagText
                  )}</span>
                </div>`;
                })
                .join("")}
            </div>
          </div>`
        : ""
    }
    ${
      activeExpiryCards.length > 0
        ? `<div class="sys-audit-group warn">
            <div class="sys-audit-group-title">待更新到期日有效卡（${activeExpiryCards.length} 張）</div>
            <div class="sys-audit-rows">
              ${activeExpiryCards
                .map(
                  (c) => `
                <div class="sys-audit-row">
                  <span class="sys-audit-row-main">${ctx.escapeHtml(
                    ctx.formatCardWithBank(c.card_id)
                  )}</span>
                </div>`
                )
                .join("")}
            </div>
          </div>`
        : ""
    }
  `;
}

function collectMonthlyConditionEntries(ctx) {
  const today = ctx.todayIso();
  const monthKey = today.slice(0, 7);
  const condMap = new Map();
  for (const r of Object.values(ctx.rulesById)) {
    if (!r || r.status === "inactive" || !r.monthly_condition?.id) continue;
    if (!condMap.has(r.monthly_condition.id)) {
      condMap.set(r.monthly_condition.id, {
        id: r.monthly_condition.id,
        label: r.monthly_condition.label || r.monthly_condition.id,
        cards: new Map(),
      });
    }
    const bucket = condMap.get(r.monthly_condition.id);
    for (const cid of r.card_ids || []) {
      const card = ctx.cardsById[cid];
      if (card?.status === "active") {
        bucket.cards.set(card.card_id, card);
      }
    }
  }
  return Array.from(condMap.values()).map((cond) => {
    const cardsArr = Array.from(cond.cards.values());
    const dedupLabels = Array.from(
      new Set(cardsArr.map((c) => ctx.formatCardWithBank(c.card_id)))
    );
    const checked = Boolean(ctx.monthlyConditions[`${cond.id}:${monthKey}`]);
    return {
      kind: "monthly_condition",
      condId: cond.id,
      monthKey,
      checked,
      tier: checked ? 2 : 0,
      cardLabel: dedupLabels.join("、") || "每月條件",
      actionTitle: cond.label,
      metaText: `每月條件 · ${monthKey}`,
    };
  });
}

function renderRegistrationBoard(ctx) {
  lastBoardRegGroups = new Map();
  const today = ctx.todayIso();
  const activeRegRules = Object.values(ctx.rulesById).filter((r) => {
    if (!r || r.status === "inactive" || !r.registration?.required) return false;
    if (r.effective_from && today < r.effective_from) return false;
    if (r.effective_until && today > r.effective_until) return false;
    return true;
  });

  const monthlyCondItems = collectMonthlyConditionEntries(ctx);
  if (activeRegRules.length === 0 && monthlyCondItems.length === 0) {
    return `<div class="muted">目前無當期需登錄活動或每月前提條件。</div>`;
  }

  const regs = ctx.rawStores.rule_registrations || [];
  const entries = [];

  for (const rule of activeRegRules) {
    const activeRuleCards = (rule.card_ids || [])
      .map((cid) => ctx.cardsById[cid])
      .filter((c) => c && c.status === "active");
    if (activeRuleCards.length === 0) continue;

    const cycle = rule.registration.cycle || "calendar_month";
    const scope =
      rule.category === "auto_topup"
        ? "per_card"
        : rule.registration.scope || "per_card";
    const isPerCard = scope === "per_card";
    const isNewRule =
      Array.isArray(ctx.knownRegRuleIds) &&
      !ctx.knownRegRuleIds.includes(rule.rule_id);

    if (!isPerCard) {
      const cardStates = activeRuleCards.map((card) => {
        const bank = ctx.banksById[card.bank_id] || null;
        return {
          card,
          bank,
          status: evaluateRegistrationStatus(rule, card, today, regs, {
            bank,
            cardsById: ctx.cardsById,
          }),
        };
      });
      const registeredEntry = cardStates.find((x) => x.status.eligible);
      const targetEntry = registeredEntry || cardStates[0];
      const prevKey = getPreviousPeriodKey(
        cycle,
        today,
        targetEntry.card,
        targetEntry.bank,
        rule
      );
      const wasPrevRegistered = Boolean(
        prevKey &&
          regs.some(
            (reg) =>
              reg &&
              reg.rule_id === rule.rule_id &&
              reg.period_key === prevKey &&
              reg.status === "registered"
          )
      );
      const tier = wasPrevRegistered ? 0 : isNewRule ? 1 : 2;
      entries.push({
        kind: "reg_rule",
        tier,
        isNewRule,
        rule,
        cycle,
        scope,
        cardLabel: resolveMergedSeriesCardLabel(ctx, activeRuleCards),
        targetCard: targetEntry.card,
        status: targetEntry.status,
      });
    } else {
      for (const card of activeRuleCards) {
        const bank = ctx.banksById[card.bank_id] || null;
        const status = evaluateRegistrationStatus(rule, card, today, regs, {
          bank,
          cardsById: ctx.cardsById,
        });
        const prevKey = getPreviousPeriodKey(cycle, today, card, bank, rule);
        const wasPrevRegistered = Boolean(
          prevKey &&
            regs.some(
              (reg) =>
                reg &&
                reg.rule_id === rule.rule_id &&
                reg.card_id === card.card_id &&
                reg.period_key === prevKey &&
                reg.status === "registered"
            )
        );
        const tier = wasPrevRegistered ? 0 : isNewRule ? 1 : 2;
        entries.push({
          kind: "reg_rule",
          tier,
          isNewRule,
          rule,
          cycle,
          scope,
          cardLabel: ctx.formatCardWithBank(card.card_id),
          targetCard: card,
          status,
        });
      }
    }
  }

  const ignoredSet = new Set(ctx.ignoredRegRuleIds || []);
  const visibleEntries = [];
  const ignoredEntries = [];
  for (const entry of entries) {
    if (ignoredSet.has(entry.rule.rule_id)) ignoredEntries.push(entry);
    else visibleEntries.push(entry);
  }

  if (
    visibleEntries.length === 0 &&
    monthlyCondItems.length === 0 &&
    ignoredEntries.length === 0
  ) {
    return `<div class="muted">目前無有效卡片對應之需登錄活動。</div>`;
  }

  const groupedMap = new Map();
  const ungroupedEntries = [];
  for (const entry of visibleEntries) {
    const groupName = String(entry.rule.registration?.group_name || "").trim();
    if (!groupName) {
      ungroupedEntries.push(entry);
      continue;
    }
    const key = `${entry.cardLabel}::${groupName}`;
    if (!groupedMap.has(key)) {
      groupedMap.set(key, {
        groupName,
        cardLabel: entry.cardLabel,
        items: [],
      });
    }
    groupedMap.get(key).items.push(entry);
  }

  const displayEntries = [...ungroupedEntries];
  for (const grp of groupedMap.values()) {
    if (grp.items.length >= 2) {
      displayEntries.push({
        kind: "reg_group",
        tier: Math.min(...grp.items.map((i) => i.tier)),
        isNewRule: grp.items.some((i) => i.isNewRule),
        cardLabel: grp.cardLabel,
        groupName: grp.groupName,
        items: grp.items,
      });
    } else {
      displayEntries.push(grp.items[0]);
    }
  }

  const allItems = [...displayEntries, ...monthlyCondItems];

  const getSortName = (it) =>
    it.kind === "monthly_condition"
      ? it.actionTitle
      : it.kind === "reg_group"
      ? it.groupName
      : it.rule.plan_name;

  const isPendingItem = (it) => {
    if (it.kind === "monthly_condition") return !it.checked;
    if (it.kind === "reg_group") {
      return it.items.some(
        (x) =>
          !x.status?.eligible &&
          !x.status?.limitReached &&
          !x.status?.occupiedByOtherCard
      );
    }
    return (
      !it.status?.eligible &&
      !it.status?.limitReached &&
      !it.status?.occupiedByOtherCard
    );
  };

  // Completed bucket priority: 0 = completed (已登錄 / 已達成 / 全滿群組), 1 = blocked (上限已滿 / 他卡已登)
  const getCompletedRank = (it) => {
    if (it.kind === "monthly_condition") return it.checked ? 0 : 1;
    if (it.kind === "reg_group") {
      return it.items.some((x) => Boolean(x.status?.eligible)) ? 0 : 1;
    }
    return Boolean(it.status?.eligible) ? 0 : 1;
  };

  // Group child priority: 0 = 未登錄, 1 = 已登錄, 2 = 上限已滿 / 他卡已登
  const getChildRank = (child) => {
    if (child.status?.eligible) return 1;
    if (child.status?.limitReached || child.status?.occupiedByOtherCard) return 2;
    return 0;
  };

  const pendingItems = [];
  const completedItems = [];
  for (const it of allItems) {
    if (isPendingItem(it)) pendingItems.push(it);
    else completedItems.push(it);
  }

  pendingItems.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    return String(getSortName(a)).localeCompare(String(getSortName(b)), "zh-Hant");
  });

  completedItems.sort((a, b) => {
    const rA = getCompletedRank(a);
    const rB = getCompletedRank(b);
    if (rA !== rB) return rA - rB;
    return String(getSortName(a)).localeCompare(String(getSortName(b)), "zh-Hant");
  });

  const renderRegStatusPill = (status) => {
    if (Boolean(status?.eligible)) {
      return '<span class="pill pill-ok">已登錄</span>';
    }
    if (status?.occupiedByOtherCard) {
      return '<span class="pill">他卡已登</span>';
    }
    if (status?.limitReached) {
      return '<span class="pill">上限已滿</span>';
    }
    return '<span class="pill pill-warn">未登錄</span>';
  };

  const buildRegMetaParts = (entry) => {
    const { status, cycle, scope } = entry;
    const cycleLabel = getRegistrationCycleLabel(cycle);
    const scopeLabel =
      scope === "per_bank"
        ? "同銀行共用"
        : scope === "per_user"
        ? "歸戶共用"
        : "各卡獨立";
    const yearInfo =
      status.maxSuccessPerYear !== null
        ? `年度 ${status.countThisYear}/${status.maxSuccessPerYear}`
        : `年度 ${status.countThisYear} 次`;
    return [cycleLabel, scopeLabel, yearInfo];
  };

  const newRuleIds = Array.from(
    new Set(
      visibleEntries.filter((e) => e.isNewRule).map((e) => e.rule.rule_id)
    )
  );

  const renderBoardItem = (item) => {
    if (item.kind === "monthly_condition") {
      const done = item.checked;
      return `
        <div class="reg-row-3line ${done ? "dimmed" : ""}">
          <div class="reg-3line-body">
            <div class="reg-3line-card">${ctx.escapeHtml(item.cardLabel)}</div>
            <div class="reg-3line-act">${ctx.escapeHtml(item.actionTitle)}</div>
            <div class="reg-3line-meta">${ctx.escapeHtml(item.metaText)}</div>
          </div>
          <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
            <span class="pill ${done ? "pill-ok" : "pill-warn"}">${
        done ? "已達成" : "未達成"
      }</span>
            <button type="button" class="btn btn-xs" data-monthly-cond-btn="${ctx.escapeHtml(
              item.condId
            )}" aria-label="維護 ${ctx.escapeHtml(item.actionTitle)}">✏️</button>
          </div>
        </div>`;
    }

    if (item.kind === "reg_group") {
      const groupKey = `${item.cardLabel}::${item.groupName}`;
      lastBoardRegGroups.set(groupKey, item);
      const isGroupOpen = settingsState.openRegGroups.has(groupKey);
      const doneCount = item.items.filter((x) => Boolean(x.status?.eligible)).length;
      const allDone = doneCount === item.items.length;
      const isGroupDimmed = !isPendingItem(item);
      const registrableCount = item.items.filter(
        (x) =>
          !x.status?.eligible &&
          !x.status?.occupiedByOtherCard &&
          !x.status?.limitReached &&
          Boolean(x.status?.periodKey)
      ).length;
      const sortedChildren = [...item.items].sort((a, b) => {
        const rA = getChildRank(a);
        const rB = getChildRank(b);
        if (rA !== rB) return rA - rB;
        return String(a.rule.plan_name).localeCompare(
          String(b.rule.plan_name),
          "zh-Hant"
        );
      });
      return `
        <details class="reg-group-row ${
          isGroupDimmed ? "dimmed" : ""
        }" data-reg-group-key="${ctx.escapeHtml(groupKey)}" ${
        isGroupOpen ? "open" : ""
      }>
          <summary class="reg-group-summary">
            <div class="reg-3line-body">
              <div class="reg-3line-card">
                <span>${ctx.escapeHtml(item.cardLabel)}</span>
                ${item.isNewRule ? '<span class="badge-new">NEW</span>' : ""}
              </div>
              <div class="reg-3line-act">${ctx.escapeHtml(item.groupName)}</div>
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
              <span class="pill ${allDone ? "pill-ok" : "pill-warn"}">已登 ${doneCount}/${
        item.items.length
      }</span>
              <span class="reg-group-caret muted">▾</span>
            </div>
          </summary>
          <div class="reg-group-children">
            ${
              registrableCount > 0
                ? `<div class="btn-row-right" style="margin-bottom:6px;">
                    <button type="button" class="btn btn-xs btn-soft" data-reg-group-bulk-key="${ctx.escapeHtml(
                      groupKey
                    )}">當期全登錄（${registrableCount} 項）</button>
                  </div>`
                : ""
            }
            ${sortedChildren
              .map((child) => {
                const { rule, targetCard, status } = child;
                const done = Boolean(status.eligible);
                const blocked = Boolean(
                  status.occupiedByOtherCard || status.limitReached
                );
                const metaParts = buildRegMetaParts(child);
                return `
                  <div class="reg-row-3line ${done || blocked ? "dimmed" : ""}">
                    <div class="reg-3line-body">
                      <div class="reg-3line-act">${ctx.escapeHtml(rule.plan_name)}</div>
                      <div class="reg-3line-meta">${ctx.escapeHtml(
                        metaParts.join(" · ")
                      )}</div>
                    </div>
                    <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                      ${renderRegStatusPill(status)}
                      <button type="button" class="btn btn-xs" data-board-reg-rule="${ctx.escapeHtml(
                        rule.rule_id
                      )}" data-board-reg-card="${ctx.escapeHtml(
                  targetCard.card_id
                )}" aria-label="維護 ${ctx.escapeHtml(rule.plan_name)}">✏️</button>
                    </div>
                  </div>`;
              })
              .join("")}
          </div>
        </details>`;
    }

    const { rule, targetCard, status, cardLabel, isNewRule } = item;
    const done = Boolean(status.eligible);
    const blocked = Boolean(status.occupiedByOtherCard || status.limitReached);
    const metaParts = buildRegMetaParts(item);

    return `
      <div class="reg-row-3line ${done || blocked ? "dimmed" : ""}">
        <div class="reg-3line-body">
          <div class="reg-3line-card">
            <span>${ctx.escapeHtml(cardLabel)}</span>
            ${isNewRule ? '<span class="badge-new">NEW</span>' : ""}
          </div>
          <div class="reg-3line-act">${ctx.escapeHtml(rule.plan_name)}</div>
          <div class="reg-3line-meta">${ctx.escapeHtml(metaParts.join(" · "))}</div>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
          ${renderRegStatusPill(status)}
          <button type="button" class="btn btn-xs" data-board-reg-rule="${ctx.escapeHtml(
            rule.rule_id
          )}" data-board-reg-card="${ctx.escapeHtml(
      targetCard.card_id
    )}" aria-label="維護 ${ctx.escapeHtml(rule.plan_name)}">✏️</button>
        </div>
      </div>`;
  };

  let html = `
    <div class="section-title" style="margin-top:4px;">
      <span>待處理${pendingItems.length > 0 ? `（${pendingItems.length} 項）` : ""}</span>
      ${
        newRuleIds.length > 0
          ? `<button type="button" class="btn btn-xs" id="btn-ack-new-regs">全部標記已閱</button>`
          : ""
      }
    </div>
    ${
      pendingItems.length > 0
        ? `<div>${pendingItems.map(renderBoardItem).join("")}</div>`
        : `<div class="muted" style="padding:4px 0 8px;">本期需登錄活動皆已完成。</div>`
    }
  `;

  if (completedItems.length > 0) {
    const isCompletedOpen = settingsState.openRegGroups.has("__completed__");
    html += `
      <details class="reg-group" data-reg-group-key="__completed__" ${
      isCompletedOpen ? "open" : ""
    } style="margin-top:10px;">
        <summary class="reg-group-summary">
          <span>已完成／上限已滿（${completedItems.length} 項）</span>
          <span class="reg-group-caret muted">▾</span>
        </summary>
        <div class="reg-group-children">
          ${completedItems.map(renderBoardItem).join("")}
        </div>
      </details>`;
  }

  if (ignoredEntries.length > 0) {
    const isIgnoredOpen = settingsState.openRegGroups.has("__ignored__");
    html += `
      <details class="reg-group" data-reg-group-key="__ignored__" ${
      isIgnoredOpen ? "open" : ""
    } style="margin-top:10px;">
        <summary class="reg-group-summary">
          <span>已隱藏活動（${ignoredEntries.length} 項）</span>
          <span class="reg-group-caret muted">▾</span>
        </summary>
        <div class="reg-group-children">
          ${ignoredEntries
            .map(
              (entry) => `
            <div class="reg-row-3line dimmed">
              <div class="reg-3line-body">
                <div class="reg-3line-card">${ctx.escapeHtml(entry.cardLabel)}</div>
                <div class="reg-3line-act">${ctx.escapeHtml(entry.rule.plan_name)}</div>
              </div>
              <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                <button type="button" class="btn btn-xs" data-board-reg-rule="${ctx.escapeHtml(
                  entry.rule.rule_id
                )}" data-board-reg-card="${ctx.escapeHtml(
                entry.targetCard.card_id
              )}" aria-label="維護 ${ctx.escapeHtml(entry.rule.plan_name)}">✏️</button>
              </div>
            </div>`
            )
            .join("")}
        </div>
      </details>`;
  }

  return html;
}

function buildRulePeriodSlots(cycle, effectiveFrom, effectiveUntil, card, bank, todayIso) {
  const curYear = Number(String(todayIso || "2026-01-01").slice(0, 4));
  const fromStr = effectiveFrom || `${curYear}-01-01`;
  const untilStr = effectiveUntil || `${curYear}-12-31`;
  const startY = Number(fromStr.slice(0, 4)) || curYear;
  const startM = Number(fromStr.slice(5, 7)) || 1;
  const endY = Number(untilStr.slice(0, 4)) || curYear;
  const endM = Number(untilStr.slice(5, 7)) || 12;
  const opts = {
    effectiveFrom: effectiveFrom || null,
    effectiveUntil: effectiveUntil || null,
  };

  if (cycle === "campaign" || cycle === "once") {
    const key = computePeriodKey(cycle, fromStr, card, bank, opts);
    return [
      {
        key,
        year: startY,
        label:
          cycle === "once"
            ? "單次登錄"
            : effectiveFrom && effectiveUntil
            ? `全期 (${effectiveFrom.slice(5)}~${effectiveUntil.slice(5)})`
            : "全期登錄",
      },
    ];
  }

  if (cycle === "year") {
    const slots = [];
    for (let y = startY; y <= endY; y++) {
      const key = computePeriodKey("year", `${y}-01-01`, card, bank, opts);
      slots.push({ key, year: y, label: `${y}年` });
    }
    return slots;
  }

  const seen = new Set();
  const slots = [];
  let y = startY;
  let m = startM;
  while (y < endY || (y === endY && m <= endM)) {
    const anchor = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-15`;
    const key = computePeriodKey(cycle, anchor, card, bank, opts);
    if (!seen.has(key)) {
      seen.add(key);
      const slotYear = Number(String(key).slice(0, 4)) || y;
      let label = key;
      if (cycle === "calendar_month" || cycle === "billing_month") {
        label = startY === endY ? `${Number(String(key).slice(5, 7))}月` : key;
      }
      slots.push({ key, year: slotYear, label });
    }
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return slots;
}

function openRegPeriodModal(ctx, rule, targetCard) {
  const today = ctx.todayIso();
  const bank = ctx.banksById[targetCard.bank_id] || null;
  const cycle = rule.registration?.cycle || "calendar_month";
  const scope =
    rule.category === "auto_topup"
      ? "per_card"
      : rule.registration?.scope || "per_card";
  const maxPerYear = rule.registration?.max_success_per_year ?? null;
  const slots = buildRulePeriodSlots(
    cycle,
    rule.effective_from,
    rule.effective_until,
    targetCard,
    bank,
    today
  );

  const matchesScope = (rec) => {
    if (!rec || rec.status !== "registered" || rec.rule_id !== rule.rule_id) {
      return false;
    }
    if (scope === "per_card") return rec.card_id === targetCard.card_id;
    if (scope === "per_bank") {
      const recBankId =
        rec.bank_id ?? ctx.cardsById[rec.card_id]?.bank_id ?? null;
      return recBankId === targetCard.bank_id;
    }
    if (scope === "per_user") return true;
    return rec.card_id === targetCard.card_id;
  };

  const allRegs = ctx.rawStores.rule_registrations || [];
  const scopedRegs = allRegs.filter(matchesScope);
  const initialChecked = new Set(scopedRegs.map((r) => r.period_key));
  const draftChecked = new Set(initialChecked);

  const cycleLabel = getRegistrationCycleLabel(cycle);
  const scopeLabel =
    scope === "per_bank"
      ? "同銀行共用"
      : scope === "per_user"
      ? "歸戶共用"
      : "各卡獨立";
  const rangeText =
    rule.effective_from || rule.effective_until
      ? `${rule.effective_from || "不限"} ~ ${rule.effective_until || "不限"}`
      : "常駐（顯示當年度）";

  const cardLabel =
    scope === "per_card"
      ? ctx.formatCardWithBank(targetCard.card_id)
      : resolveMergedSeriesCardLabel(
          ctx,
          (rule.card_ids || [])
            .map((cid) => ctx.cardsById[cid])
            .filter((c) => c && c.status === "active")
        ) || ctx.formatCardWithBank(targetCard.card_id);

  const isIgnored = (ctx.ignoredRegRuleIds || []).includes(rule.rule_id);

  ctx.openModal({
    title: `活動登錄維護`,
    bodyHtml: `
      <div style="margin-bottom:8px;">
        <div style="font-weight:700;font-size:13px;">${ctx.escapeHtml(cardLabel)}</div>
        <div style="font-weight:700;color:var(--accent-hover);margin-top:2px;">${ctx.escapeHtml(
          rule.plan_name
        )}</div>
        <div class="muted" style="margin-top:4px;">
          檔期：${ctx.escapeHtml(rangeText)} · ${ctx.escapeHtml(cycleLabel)} · ${ctx.escapeHtml(
      scopeLabel
    )}${maxPerYear !== null ? ` · 年度上限 ${maxPerYear} 次` : ""}
        </div>
        ${
          rule.registration?.note
            ? `<div class="muted" style="margin-top:4px;">${ctx.escapeHtml(
                rule.registration.note
              )}</div>`
            : ""
        }
        ${
          rule.condition_summary
            ? `<div class="muted" style="margin-top:3px;">${ctx.escapeHtml(
                rule.condition_summary
              )}</div>`
            : ""
        }
      </div>
      <div class="section-title" style="margin-top:6px;">
        <span>檔期登錄勾選</span>
        <span class="muted" id="reg-modal-count-summary"></span>
      </div>
      <div class="reg-period-grid" id="reg-period-grid">
        ${slots
          .map((s) => {
            const checked = draftChecked.has(s.key);
            return `
              <label class="reg-period-item ${checked ? "is-checked" : ""}" data-reg-slot-wrap="${ctx.escapeHtml(
              s.key
            )}">
                <input type="checkbox" data-reg-slot="${ctx.escapeHtml(
                  s.key
                )}" data-reg-year="${s.year}" ${checked ? "checked" : ""} />
                <span>${ctx.escapeHtml(s.label)}</span>
              </label>`;
          })
          .join("")}
      </div>
    `,
    actions: [
      {
        label: isIgnored ? "恢復顯示" : "隱藏活動",
        className: "btn modal-act-left",
        onClick: async () => {
          const cur = Array.isArray(ctx.ignoredRegRuleIds)
            ? ctx.ignoredRegRuleIds
            : [];
          const nextIds = isIgnored
            ? cur.filter((id) => id !== rule.rule_id)
            : Array.from(new Set([...cur, rule.rule_id]));
          await setAppState(ctx.db, "ignored_reg_rule_ids", nextIds);
          ctx.closeModal();
          await ctx.reloadState();
          ctx.renderActiveTab();
          ctx.showToast(
            isIgnored
              ? `已恢復顯示「${rule.plan_name}」`
              : `已隱藏「${rule.plan_name}」`
          );
        },
      },
      { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
      {
        label: "儲存",
        className: "btn btn-primary",
        onClick: async () => {
          const nowIso = new Date().toISOString();
          for (const slot of slots) {
            const wasChecked = initialChecked.has(slot.key);
            const nowChecked = draftChecked.has(slot.key);
            if (nowChecked && !wasChecked) {
              const regId = `${rule.rule_id}__${targetCard.card_id}__${slot.key}`;
              await put(ctx.db, "rule_registrations", {
                reg_id: regId,
                rule_id: rule.rule_id,
                card_id: targetCard.card_id,
                bank_id: targetCard.bank_id,
                period_key: slot.key,
                year: slot.year,
                status: "registered",
                updated_at: nowIso,
              });
            } else if (!nowChecked && wasChecked) {
              const toDelete = scopedRegs.filter(
                (r) => r.period_key === slot.key
              );
              for (const rec of toDelete) {
                await deleteById(ctx.db, "rule_registrations", rec.reg_id);
              }
            }
          }
          if (
            Array.isArray(ctx.knownRegRuleIds) &&
            !ctx.knownRegRuleIds.includes(rule.rule_id)
          ) {
            await setAppState(ctx.db, "known_reg_rule_ids", [
              ...ctx.knownRegRuleIds,
              rule.rule_id,
            ]);
          }
          ctx.closeModal();
          await ctx.reloadState();
          ctx.renderActiveTab();
          ctx.showToast(`已儲存「${rule.plan_name}」登錄進度`);
        },
      },
    ],
    onMount: (bodyEl) => {
      const syncLocks = () => {
        const countByYear = {};
        for (const s of slots) {
          if (draftChecked.has(s.key)) {
            countByYear[s.year] = (countByYear[s.year] || 0) + 1;
          }
        }
        // Also include any checked records outside visible slots in the same year
        for (const rec of scopedRegs) {
          if (
            !slots.some((s) => s.key === rec.period_key) &&
            initialChecked.has(rec.period_key)
          ) {
            const yr = Number(rec.year);
            if (yr) countByYear[yr] = (countByYear[yr] || 0) + 1;
          }
        }

        bodyEl.querySelectorAll("[data-reg-slot]").forEach((cb) => {
          const key = cb.getAttribute("data-reg-slot");
          const yr = Number(cb.getAttribute("data-reg-year"));
          const checked = draftChecked.has(key);
          const yrCount = countByYear[yr] || 0;
          const locked = !checked && maxPerYear !== null && yrCount >= maxPerYear;
          cb.checked = checked;
          cb.disabled = locked;
          const wrap = cb.closest?.(".reg-period-item");
          wrap?.classList?.toggle("is-checked", checked);
          wrap?.classList?.toggle("is-disabled", locked);
        });

        const sumEl = bodyEl.querySelector("#reg-modal-count-summary");
        if (sumEl) {
          const years = Array.from(new Set(slots.map((s) => s.year)));
          sumEl.textContent = years
            .map((yr) =>
              maxPerYear !== null
                ? `${yr}年 ${countByYear[yr] || 0}/${maxPerYear}`
                : `${yr}年 ${countByYear[yr] || 0} 期`
            )
            .join(" · ");
        }
      };

      bodyEl.querySelectorAll("[data-reg-slot]").forEach((cb) => {
        cb.addEventListener("change", () => {
          const key = cb.getAttribute("data-reg-slot");
          if (cb.checked) draftChecked.add(key);
          else draftChecked.delete(key);
          syncLocks();
        });
      });

      syncLocks();
    },
  });
}

function openMonthlyCondPeriodModal(ctx, condId) {
  const today = ctx.todayIso();
  const matchingRules = Object.values(ctx.rulesById).filter(
    (r) => r && r.status !== "inactive" && r.monthly_condition?.id === condId
  );
  const label = matchingRules[0]?.monthly_condition?.label || condId;
  const fromDates = matchingRules
    .map((r) => r.effective_from)
    .filter(Boolean)
    .sort();
  const untilDates = matchingRules
    .map((r) => r.effective_until)
    .filter(Boolean)
    .sort();
  const effectiveFrom = fromDates[0] || null;
  const effectiveUntil = untilDates[untilDates.length - 1] || null;

  const slots = buildRulePeriodSlots(
    "calendar_month",
    effectiveFrom,
    effectiveUntil,
    null,
    null,
    today
  );
  const condMap = ctx.appState.monthly_conditions || {};
  const draftChecked = new Set(
    slots.filter((s) => Boolean(condMap[`${condId}:${s.key}`])).map((s) => s.key)
  );
  const cardNames = Array.from(
    new Set(
      matchingRules.flatMap((r) =>
        (r.card_ids || [])
          .filter((cid) => ctx.cardsById[cid]?.status === "active")
          .map((cid) => ctx.formatCardWithBank(cid))
      )
    )
  ).join(" / ");

  ctx.openModal({
    title: "待辦條件維護",
    bodyHtml: `
      <div style="margin-bottom:8px;">
        <div style="font-weight:700;font-size:13px;">${ctx.escapeHtml(cardNames)}</div>
        <div style="font-weight:700;color:var(--accent-hover);margin-top:2px;">${ctx.escapeHtml(
          label
        )}</div>
        <div class="muted" style="margin-top:4px;">
          涵蓋 ${matchingRules.length} 條加碼規則 · 檔期 ${ctx.escapeHtml(
      effectiveFrom || "不限"
    )} ~ ${ctx.escapeHtml(effectiveUntil || "不限")}
        </div>
      </div>
      <div class="section-title" style="margin-top:6px;">
        <span>各月達成狀態</span>
        <span class="muted">勾選代表已達成</span>
      </div>
      <div class="reg-period-grid">
        ${slots
          .map((s) => {
            const checked = draftChecked.has(s.key);
            return `
              <label class="reg-period-item ${checked ? "is-checked" : ""}">
                <input type="checkbox" data-mc-slot="${ctx.escapeHtml(
                  s.key
                )}" ${checked ? "checked" : ""} />
                <span>${ctx.escapeHtml(s.label)}</span>
              </label>`;
          })
          .join("")}
      </div>
    `,
    actions: [
      { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
      {
        label: "儲存",
        className: "btn btn-primary",
        onClick: async () => {
          const nextMap = { ...(ctx.appState.monthly_conditions || {}) };
          for (const slot of slots) {
            nextMap[`${condId}:${slot.key}`] = draftChecked.has(slot.key);
          }
          await setAppState(ctx.db, "monthly_conditions", nextMap);
          ctx.closeModal();
          await ctx.reloadState();
          ctx.renderActiveTab();
          ctx.showToast(`已儲存「${label}」達成狀態`);
        },
      },
    ],
    onMount: (bodyEl) => {
      bodyEl.querySelectorAll("[data-mc-slot]").forEach((cb) => {
        cb.addEventListener("change", () => {
          const key = cb.getAttribute("data-mc-slot");
          if (cb.checked) draftChecked.add(key);
          else draftChecked.delete(key);
          cb.closest?.(".reg-period-item")?.classList?.toggle(
            "is-checked",
            cb.checked
          );
        });
      });
    },
  });
}

function getSwitchGroupMeta(ctx, grp) {
  const switchPlansList = ctx.switchPlans?.[grp.key];
  if (Array.isArray(switchPlansList) && switchPlansList.length > 0) {
    return {
      mode: "plan",
      options: switchPlansList.map((p) => ({
        value: p.plan_id,
        label: p.plan_name,
      })),
    };
  }

  const cardIds = new Set(grp.cards.map((c) => c.card_id));
  const relatedRules = Object.values(ctx.rulesById).filter(
    (r) =>
      r &&
      r.status !== "inactive" &&
      (r.card_ids || []).some((id) => cardIds.has(id))
  );

  // Check if card uses card_tier_level (e.g. esun_unicard: 簡單選 / 任意選 / UP選)
  const tierOpts = [];
  for (const r of relatedRules) {
    if (r.tier_source === "card_tier_level") {
      for (const tName of extractTierNames(r)) {
        if (!tierOpts.some((o) => o.value === tName)) {
          tierOpts.push({ value: tName, label: tName });
        }
      }
    }
  }
  if (tierOpts.length > 0) {
    return { mode: "tier", options: tierOpts };
  }

  // Fallback to rule plan_name / switch_plan_id
  const fallbackOpts = [];
  for (const r of relatedRules) {
    if (
      r.is_stackable_independent ||
      r.category === "general" ||
      String(r.plan_name || "").includes("基礎")
    ) {
      continue;
    }
    const val = r.switch_plan_id || r.plan_name;
    const lbl = r.switch_plan_name || r.plan_name;
    if (val && !fallbackOpts.some((o) => o.value === val)) {
      fallbackOpts.push({ value: val, label: lbl });
    }
  }
  return { mode: "plan", options: fallbackOpts };
}

function renderSwitchGroupsHtml(ctx) {
  const switchCards = Object.values(ctx.cardsById).filter(
    (c) => c && c.status === "active" && c.is_switchable
  );
  if (switchCards.length === 0) {
    return `<div class="muted">目前無啟用之權益切換卡。</div>`;
  }

  const groups = {};
  for (const c of switchCards) {
    const key = c.switch_group_id || c.card_id;
    if (!groups[key]) groups[key] = { key, cards: [] };
    groups[key].cards.push(c);
  }

  const activePlans = ctx.appState.active_switch_plans || {};
  return Object.values(groups)
    .map((grp, idx) => {
      const { mode, options } = getSwitchGroupMeta(ctx, grp);
      let current = activePlans[grp.key] || "";
      if (!current && mode === "tier") {
        current = grp.cards[0]?.card_tier_level || "";
      }
      // Support legacy stored plan_name matching plan_id option
      if (
        current &&
        !options.some((o) => o.value === current) &&
        options.some((o) => o.label === current)
      ) {
        current = options.find((o) => o.label === current).value;
      }
      const selId = `sw-grp-${idx}`;
      const seriesLabel = ctx.getSwitchGroupDisplayName(grp.key, grp.cards);
      const currentLabel =
        options.find((o) => o.value === current)?.label ||
        current ||
        "（未指定方案）";
      return `
        <div class="list-row">
          <div style="min-width:0;">
            <span style="font-weight:700;display:block;">${ctx.escapeHtml(
        seriesLabel
      )}</span>
          </div>
          <button type="button" id="${selId}" class="picker-trigger picker-trigger-sm switch-plan-trigger" data-switch-group-btn="${ctx.escapeHtml(
        grp.key
      )}" data-switch-mode="${mode}" data-current="${ctx.escapeHtml(
        current
      )}">
            <span>${ctx.escapeHtml(currentLabel)}</span>
            <span class="picker-caret">▾</span>
          </button>
        </div>`;
    })
    .join("");
}

function openSettingsTicketMaintainModal(ctx, ticket) {
  const hasHistory = (ctx.rawStores.transactions || []).some(
    (tx) => tx && tx.account_id === ticket.sub_account_id
  );
  const projectedBal = ctx.ledger.subAccountBalances[ticket.sub_account_id];
  const wasTracked =
    ticket.balance_tracking === "tracked" &&
    projectedBal !== null &&
    projectedBal !== undefined;
  const currentNum = wasTracked ? Number(projectedBal) : 0;

  // State 1: Disabled & fresh (no history, not tracked)
  if (!ticket.is_enabled && !hasHistory && !wasTracked) {
    ctx.openModal({
      title: `電子票證維護：${ticket.name}`,
      bodyHtml: `
        <div class="muted" style="margin-bottom:8px;">
          請輸入目前票證實際餘額以啟用記帳與餘額追蹤（留空視為 0）。
        </div>
        <div class="field">
          <label for="tm-bal">目前實際餘額（元）</label>
          <input id="tm-bal" name="tm_bal" type="number" min="0" step="1" class="input" value="" placeholder="0" />
        </div>
      `,
      actions: [
        { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
        {
          label: "確認啟用",
          className: "btn btn-primary",
          onClick: async () => {
            const rawTrim =
              document.getElementById("tm-bal")?.value?.trim() || "";
            const initBal = rawTrim === "" ? 0 : Number(rawTrim);
            if (!Number.isFinite(initBal) || initBal < 0) {
              ctx.showToast("請輸入大於或等於 0 的實際餘額");
              return;
            }
            const updatedSub = {
              ...initializeTicketTracking(ticket, "tracked", {
                initialBalance: initBal,
              }),
              is_enabled: true,
              updated_at: new Date().toISOString(),
            };
            await put(ctx.db, "sub_accounts", updatedSub);
            ctx.closeModal();
            await ctx.reloadState();
            ctx.renderActiveTab();
            ctx.showToast(`已啟用「${ticket.name}」（餘額 NT$ ${ctx.fmtNum(initBal)}）`);
          },
        },
      ],
    });
    return;
  }

  // State 2: Disabled & has prior history or tracking
  if (!ticket.is_enabled) {
    ctx.openModal({
      title: `電子票證維護：${ticket.name}`,
      bodyHtml: `
        <div class="muted" style="margin-bottom:8px;">
          目前帳面餘額：<strong>NT$ ${ctx.fmtNum(
            currentNum
          )}</strong>。留空將直接維持原餘額並啟用；若有出入請填入最新實際餘額。
        </div>
        <div class="field">
          <label for="tm-bal">更新實際餘額（元）</label>
          <input id="tm-bal" name="tm_bal" type="number" step="1" class="input" value="" placeholder="留空維持原餘額" />
        </div>
      `,
      actions: [
        { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
        {
          label: "確認啟用",
          className: "btn btn-primary",
          onClick: async () => {
            const rawTrim =
              document.getElementById("tm-bal")?.value?.trim() || "";
            if (rawTrim === "") {
              await put(ctx.db, "sub_accounts", {
                ...ticket,
                is_enabled: true,
                revision: (ticket.revision || 1) + 1,
                updated_at: new Date().toISOString(),
              });
              ctx.closeModal();
              await ctx.reloadState();
              ctx.renderActiveTab();
              ctx.showToast(
                `已重新啟用「${ticket.name}」（維持餘額 NT$ ${ctx.fmtNum(currentNum)}）`
              );
              return;
            }
            const actualBal = Number(rawTrim);
            if (!Number.isFinite(actualBal)) {
              ctx.showToast("請輸入有效的實際餘額");
              return;
            }
            if (wasTracked) {
              if (actualBal !== currentNum) {
                const batch = buildBalanceAdjustmentBatch({
                  subAccountId: ticket.sub_account_id,
                  actualBalance: actualBal,
                  currentBalance: currentNum,
                  transactionDate: ctx.todayIso(),
                  note: "重新啟用校正餘額",
                });
                await commitLedgerBatch(ctx.db, batch);
              }
              await put(ctx.db, "sub_accounts", {
                ...ticket,
                is_enabled: true,
                revision: (ticket.revision || 1) + 1,
                updated_at: new Date().toISOString(),
              });
            } else {
              if (actualBal < 0) {
                ctx.showToast("初始實際餘額不可小於 0");
                return;
              }
              const updatedSub = {
                ...initializeTicketTracking(ticket, "tracked", {
                  initialBalance: actualBal,
                }),
                is_enabled: true,
                updated_at: new Date().toISOString(),
              };
              await put(ctx.db, "sub_accounts", updatedSub);
            }
            ctx.closeModal();
            await ctx.reloadState();
            ctx.renderActiveTab();
            ctx.showToast(`已啟用「${ticket.name}」（餘額 NT$ ${ctx.fmtNum(actualBal)}）`);
          },
        },
      ],
    });
    return;
  }

  // State 3: Enabled ticket (update balance or disable)
  ctx.openModal({
    title: `電子票證維護：${ticket.name}`,
    bodyHtml: `
      <div class="muted" style="margin-bottom:8px;">
        目前帳面餘額：<strong>NT$ ${ctx.fmtNum(currentNum)}</strong>
      </div>
      <div class="form-row-2">
        <div class="field">
          <label for="tm-bal">更新實際餘額（元）</label>
          <input id="tm-bal" name="tm_bal" type="number" step="1" class="input" value="" placeholder="0" />
        </div>
        <div class="field">
          <label for="tm-note">備註</label>
          <input id="tm-note" name="tm_note" type="text" class="input" value="手動校正餘額" />
        </div>
      </div>
    `,
    onMount: (bodyEl) => {
      const balInput = bodyEl.querySelector("#tm-bal");
      const saveBtn = document.querySelector("#modal-actions .btn-primary");
      const syncSaveDisabled = () => {
        if (saveBtn) {
          saveBtn.disabled = (balInput?.value?.trim() || "") === "";
        }
      };
      balInput?.addEventListener("input", syncSaveDisabled);
      syncSaveDisabled();
    },
    actions: [
      {
        label: "停用此票證",
        className: "btn btn-danger modal-act-left",
        onClick: async () => {
          await put(ctx.db, "sub_accounts", {
            ...ticket,
            is_enabled: false,
            is_pinned: false,
            revision: (ticket.revision || 1) + 1,
            updated_at: new Date().toISOString(),
          });
          ctx.closeModal();
          await ctx.reloadState();
          ctx.renderActiveTab();
          ctx.showToast(`已停用「${ticket.name}」（原餘額與歷史紀錄已保留）`);
        },
      },
      { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
      {
        label: "儲存餘額",
        className: "btn btn-primary",
        onClick: async () => {
          const rawTrim =
            document.getElementById("tm-bal")?.value?.trim() || "";
          if (rawTrim === "") {
            ctx.showToast("請輸入更新後的實際餘額（欲歸零請輸入 0）");
            return;
          }
          const actualBal = Number(rawTrim);
          if (!Number.isFinite(actualBal)) {
            ctx.showToast("請輸入有效的實際餘額");
            return;
          }
          if (!wasTracked) {
            if (actualBal < 0) {
              ctx.showToast("初始實際餘額不可小於 0");
              return;
            }
            const updatedSub = {
              ...initializeTicketTracking(ticket, "tracked", {
                initialBalance: actualBal,
              }),
              updated_at: new Date().toISOString(),
            };
            await put(ctx.db, "sub_accounts", updatedSub);
            ctx.closeModal();
            await ctx.reloadState();
            ctx.renderActiveTab();
            ctx.showToast(`已更新「${ticket.name}」餘額（NT$ ${ctx.fmtNum(actualBal)}）`);
            return;
          }
          const note =
            document.getElementById("tm-note")?.value?.trim() || "手動校正餘額";
          const batch = buildBalanceAdjustmentBatch({
            subAccountId: ticket.sub_account_id,
            actualBalance: actualBal,
            currentBalance: currentNum,
            transactionDate: ctx.todayIso(),
            note,
          });
          await commitLedgerBatch(ctx.db, batch);
          ctx.closeModal();
          await ctx.reloadState();
          ctx.renderActiveTab();
          ctx.showToast(
            `已儲存餘額（差額 ${batch.delta >= 0 ? "+" : ""}${ctx.fmtNum(
              batch.delta
            )} 元）`
          );
        },
      },
    ],
  });
}

function openRuleEditModal(
  ctx,
  rule,
  onAfterSave = null,
  defaultCardId = null
) {
  const isNew = !rule;
  const baseRule = rule || {
    rule_id: generateId("rule"),
    card_ids: defaultCardId ? [defaultCardId] : [],
    plan_name: "",
    category: "general",
    currency_scope: "domestic_twd",
    base_rate: 0,
    bonus_rate: 0,
    total_rate: 0,
    overflow_rate: null,
    cap_amount: null,
    cap_type: "reward",
    cap_period: "calendar_month",
    effective_from: ctx.todayIso(),
    effective_until: null,
    verified_at: ctx.todayIso(),
    status: "active",
    needs_review: false,
    payment_channels: [],
    merchant_keywords: [],
    condition_summary: "",
  };
  const catOptions = [
    ["general", "一般消費"],
    ["overseas", "海外消費"],
    ["online", "網購線上"],
    ["mobile_pay", "行動支付"],
    ["dining", "餐飲美食"],
    ["transport", "交通旅遊"],
    ["department_store", "百貨購物"],
    ["auto_topup", "票證自動加值"],
  ];
  const scopeOptions = [
    ["domestic_twd", "國內台幣"],
    ["foreign_all", "外幣消費"],
    ["foreign_physical", "海外實體"],
    ["foreign_online", "海外／外幣線上"],
    ["all", "全幣別不限"],
  ];
  const capPeriods = [
    ["calendar_month", "每月(日曆月)"],
    ["billing_month", "每期(帳單月)"],
    ["quarter", "每季"],
    ["year", "每年"],
    ["unlimited", "無期限"],
  ];

  let selStatus = baseRule.status === "inactive" ? "inactive" : "active";
  let selCat = baseRule.category || "general";
  let selScope = baseRule.currency_scope || "domestic_twd";
  let selCapType = baseRule.cap_type || "reward";
  let selCapPeriod = baseRule.cap_period || "calendar_month";

  const statusPickerOpts = [
    { value: "active", label: "active（啟用）" },
    { value: "inactive", label: "inactive（停用）" },
  ];
  const catPickerOpts = [
    ...catOptions.map(([v, lbl]) => ({ value: v, label: lbl })),
    ...(!catOptions.some(([v]) => v === selCat) && selCat
      ? [{ value: selCat, label: selCat }]
      : []),
  ];
  const scopePickerOpts = [
    ...scopeOptions.map(([v, lbl]) => ({ value: v, label: lbl })),
    ...(!scopeOptions.some(([v]) => v === selScope) && selScope
      ? [{ value: selScope, label: selScope }]
      : []),
  ];
  const capTypePickerOpts = [
    { value: "reward", label: "回饋上限 (reward)" },
    { value: "spend", label: "消費金額上限 (spend)" },
  ];
  const capPeriodPickerOpts = [
    ...capPeriods.map(([v, lbl]) => ({ value: v, label: lbl })),
    ...(!capPeriods.some(([v]) => v === selCapPeriod) && selCapPeriod
      ? [{ value: selCapPeriod, label: selCapPeriod }]
      : []),
  ];
  const getPickerLabel = (list, val) =>
    list.find((o) => o.value === val)?.label || String(val || "");

  ctx.openModal({
    title: isNew
      ? "新增回饋規則"
      : `編輯規則：${baseRule.plan_name || baseRule.rule_id}`,
    bodyHtml: `
      ${
        isNew
          ? ""
          : `<div class="muted" style="margin-bottom:8px;">ID：<code>${ctx.escapeHtml(
              baseRule.rule_id
            )}</code></div>`
      }
      <div class="form-row-2">
        <div class="field">
          <label for="re-plan-name">方案／規則名稱</label>
          <input id="re-plan-name" name="re_plan_name" type="text" class="input input-sm" value="${ctx.escapeHtml(
            baseRule.plan_name || ""
          )}" />
        </div>
        <div class="field">
          <span class="field-label">規則狀態</span>
          <button type="button" id="btn-re-status" class="picker-trigger picker-trigger-sm">
            <span>${ctx.escapeHtml(getPickerLabel(statusPickerOpts, selStatus))}</span>
            <span class="picker-caret">▾</span>
          </button>
        </div>
        <div class="field">
          <span class="field-label">消費類別</span>
          <button type="button" id="btn-re-cat" class="picker-trigger picker-trigger-sm">
            <span>${ctx.escapeHtml(getPickerLabel(catPickerOpts, selCat))}</span>
            <span class="picker-caret">▾</span>
          </button>
        </div>
        <div class="field">
          <span class="field-label">幣別與地區範圍</span>
          <button type="button" id="btn-re-scope" class="picker-trigger picker-trigger-sm">
            <span>${ctx.escapeHtml(getPickerLabel(scopePickerOpts, selScope))}</span>
            <span class="picker-caret">▾</span>
          </button>
        </div>
        <div class="field">
          <label for="re-base-rate">基本回饋率 (%)</label>
          <input id="re-base-rate" name="re_base_rate" type="number" step="any" class="input input-sm" value="${
            baseRule.base_rate ?? 0
          }" />
        </div>
        <div class="field">
          <label for="re-bonus-rate">加碼回饋率 (%)</label>
          <input id="re-bonus-rate" name="re_bonus_rate" type="number" step="any" class="input input-sm" value="${
            baseRule.bonus_rate ?? 0
          }" />
        </div>
        <div class="field">
          <label for="re-total-rate">總回饋率 (%)</label>
          <input id="re-total-rate" name="re_total_rate" type="number" step="any" class="input input-sm" value="${
            baseRule.total_rate ?? 0
          }" />
        </div>
        <div class="field">
          <label for="re-overflow">超額率 % (空白=null)</label>
          <input id="re-overflow" name="re_overflow" type="number" step="any" class="input input-sm" value="${
            baseRule.overflow_rate !== null && baseRule.overflow_rate !== undefined
              ? baseRule.overflow_rate
              : ""
          }" />
        </div>
        <div class="field">
          <label for="re-cap">上限金額 (空白=無)</label>
          <input id="re-cap" name="re_cap" type="number" class="input input-sm" value="${
            baseRule.cap_amount ?? ""
          }" />
        </div>
        <div class="field">
          <span class="field-label">上限計算基準</span>
          <button type="button" id="btn-re-cap-type" class="picker-trigger picker-trigger-sm">
            <span>${ctx.escapeHtml(getPickerLabel(capTypePickerOpts, selCapType))}</span>
            <span class="picker-caret">▾</span>
          </button>
        </div>
        <div class="field">
          <span class="field-label">上限週期</span>
          <button type="button" id="btn-re-cap-period" class="picker-trigger picker-trigger-sm">
            <span>${ctx.escapeHtml(getPickerLabel(capPeriodPickerOpts, selCapPeriod))}</span>
            <span class="picker-caret">▾</span>
          </button>
        </div>
        <div class="field">
          <label for="re-verified">查證日期 verified_at</label>
          <input id="re-verified" name="re_verified" type="date" class="input input-sm" value="${ctx.escapeHtml(
            baseRule.verified_at || ""
          )}" />
        </div>
        <div class="field">
          <label for="re-eff-from">生效起始日</label>
          <input id="re-eff-from" name="re_eff_from" type="date" class="input input-sm" value="${ctx.escapeHtml(
            baseRule.effective_from || ""
          )}" />
        </div>
        <div class="field">
          <label for="re-eff-until">生效截止日</label>
          <input id="re-eff-until" name="re_eff_until" type="date" class="input input-sm" value="${ctx.escapeHtml(
            baseRule.effective_until || ""
          )}" />
        </div>
      </div>
      <div class="form-row-2" style="margin-top:6px;">
        <div class="field">
          <label for="re-channels">限定支付載具 (逗號分隔，留空=不限)</label>
          <input id="re-channels" name="re_channels" type="text" class="input input-sm" value="${ctx.escapeHtml(
            Array.isArray(baseRule.payment_channels)
              ? baseRule.payment_channels.join(", ")
              : ""
          )}" />
        </div>
        <div class="field">
          <label for="re-keywords">指定商店關鍵字 (逗號分隔)</label>
          <input id="re-keywords" name="re_keywords" type="text" class="input input-sm" value="${ctx.escapeHtml(
            Array.isArray(baseRule.merchant_keywords)
              ? baseRule.merchant_keywords.join(", ")
              : ""
          )}" />
        </div>
      </div>
      ${
        baseRule.registration?.required
          ? `<div class="field" style="margin-top:6px;">
              <label for="re-reg-group">登錄群組名稱（選填，同卡同名將折疊）</label>
              <input id="re-reg-group" name="re_reg_group" type="text" class="input input-sm" value="${ctx.escapeHtml(
                baseRule.registration?.group_name || ""
              )}" />
            </div>`
          : ""
      }
      <div class="field" style="margin-top:6px;">
        <label for="re-summary">規則條件備忘</label>
        <input id="re-summary" name="re_summary" type="text" class="input input-sm" value="${ctx.escapeHtml(
          baseRule.condition_summary || ""
        )}" />
      </div>
      <div class="toggle-row">
        <label class="switch-pill" for="re-needs-review">
          <input id="re-needs-review" name="re_needs_review" type="checkbox" ${
            baseRule.needs_review ? "checked" : ""
          } />
          <span>標記待複核 (needs_review)</span>
        </label>
        <button type="button" class="btn btn-xs btn-soft" id="btn-fill-today-verified">帶入今日查證</button>
      </div>
    `,
    actions: [
      {
        label: "返回",
        className: "btn",
        onClick: () => (onAfterSave ? onAfterSave(false) : ctx.closeModal()),
      },
      {
        label: isNew ? "新增規則" : "儲存規則",
        className: "btn btn-primary",
        onClick: async () => {
          const planName =
            document.getElementById("re-plan-name")?.value?.trim() || "";
          if (!planName) {
            ctx.showToast("請輸入方案／規則名稱");
            return;
          }
          const capRaw = document.getElementById("re-cap")?.value?.trim();
          const ovRaw = document.getElementById("re-overflow")?.value?.trim();
          const verRaw = document.getElementById("re-verified")?.value?.trim();
          const effFrom = document.getElementById("re-eff-from")?.value?.trim();
          const effUntil = document.getElementById("re-eff-until")?.value?.trim();
          const chRaw = document.getElementById("re-channels")?.value || "";
          const kwRaw = document.getElementById("re-keywords")?.value || "";
          const channels = chRaw
            .split(/[,，、]+/)
            .map((s) => s.trim())
            .filter(Boolean);
          const keywords = kwRaw
            .split(/[,，、]+/)
            .map((s) => s.trim())
            .filter(Boolean);

          const baseRate = Number(
            document.getElementById("re-base-rate")?.value || 0
          );
          const bonusRate = Number(
            document.getElementById("re-bonus-rate")?.value || 0
          );
          const totalRate = Number(
            document.getElementById("re-total-rate")?.value || 0
          );

          const regGroupRaw =
            document.getElementById("re-reg-group")?.value?.trim() || "";

          const updated = {
            ...baseRule,
            ...(baseRule.registration?.required
              ? {
                  registration: {
                    ...baseRule.registration,
                    group_name: regGroupRaw || null,
                  },
                }
              : {}),
            plan_name: planName,
            status: selStatus || "active",
            category: selCat || "general",
            currency_scope: selScope || "domestic_twd",
            base_rate: Number.isFinite(baseRate) ? baseRate : 0,
            bonus_rate: Number.isFinite(bonusRate) ? bonusRate : 0,
            total_rate: Number.isFinite(totalRate) ? totalRate : 0,
            overflow_rate: ovRaw === "" ? null : Number(ovRaw),
            cap_amount: capRaw === "" ? null : Number(capRaw),
            cap_type: selCapType || "reward",
            cap_period: selCapPeriod || "calendar_month",
            effective_from: effFrom || null,
            effective_until: effUntil || null,
            verified_at: verRaw || null,
            payment_channels: channels,
            merchant_keywords: keywords,
            condition_summary:
              document.getElementById("re-summary")?.value?.trim() || "",
            needs_review: Boolean(
              document.getElementById("re-needs-review")?.checked
            ),
            source: isNew
              ? "manual"
              : baseRule.source === "manual"
              ? "manual"
              : "patch",
            revision: (baseRule.revision || 0) + 1,
            updated_at: new Date().toISOString(),
          };
          await put(ctx.db, "rules", updated);
          await ctx.reloadState();
          ctx.showToast(isNew ? "已新增規則" : "已更新規則");
          if (onAfterSave) onAfterSave(true);
          else {
            ctx.closeModal();
            ctx.renderActiveTab();
          }
        },
      },
    ],
    onMount: (bodyEl) => {
      const wirePicker = (btnId, title, options, getVal, setVal) => {
        const btn = bodyEl.querySelector(btnId);
        btn?.addEventListener("click", () => {
          ctx.openPickerModal({
            title,
            options,
            selectedValue: getVal(),
            onSelect: (val, opt) => {
              setVal(val);
              const span = btn.querySelector("span");
              if (span) span.textContent = opt?.label || val;
            },
          });
        });
      };
      wirePicker("#btn-re-status", "規則狀態", statusPickerOpts, () => selStatus, (v) => {
        selStatus = v;
      });
      wirePicker("#btn-re-cat", "消費類別", catPickerOpts, () => selCat, (v) => {
        selCat = v;
      });
      wirePicker("#btn-re-scope", "幣別與地區範圍", scopePickerOpts, () => selScope, (v) => {
        selScope = v;
      });
      wirePicker("#btn-re-cap-type", "上限計算基準", capTypePickerOpts, () => selCapType, (v) => {
        selCapType = v;
      });
      wirePicker("#btn-re-cap-period", "上限週期", capPeriodPickerOpts, () => selCapPeriod, (v) => {
        selCapPeriod = v;
      });

      bodyEl
        .querySelector("#btn-fill-today-verified")
        ?.addEventListener("click", () => {
          const inp = bodyEl.querySelector("#re-verified");
          if (inp) inp.value = ctx.todayIso();
          const chk = bodyEl.querySelector("#re-needs-review");
          if (chk) chk.checked = false;
        });
    },
  });
}

const CARD_NETWORK_OPTIONS = Object.freeze(["VISA", "MasterCard", "JCB", "AE"]);

function normalizeCardNetwork(raw) {
  const s = String(raw || "").trim();
  if (!s) return "VISA";
  const lower = s.toLowerCase();
  const matched = CARD_NETWORK_OPTIONS.find((opt) => opt.toLowerCase() === lower);
  if (matched) return matched;
  if (lower === "amex" || lower === "american express") return "AE";
  return s;
}

function openAddCardModal(ctx) {
  const banksList = Object.values(ctx.banksById).sort((a, b) =>
    String(a.bank_code || "").localeCompare(String(b.bank_code || ""))
  );
  if (banksList.length === 0) {
    ctx.showToast("請先至「⑥ 銀行管理」新增銀行");
    return;
  }
  let selBankId = banksList[0]?.bank_id || "";
  let selType = "credit";
  let selNetwork = "VISA";
  const bankPickerOpts = banksList.map((b) => ({
    value: b.bank_id,
    label: b.name,
    sublabel: b.bank_code || "",
  }));
  const typePickerOpts = [
    { value: "credit", label: "信用卡 (credit)" },
    { value: "debit", label: "簽帳金融卡 (debit)" },
  ];
  const networkPickerOpts = CARD_NETWORK_OPTIONS.map((n) => ({
    value: n,
    label: n,
  }));

  const renderBankInheritHtml = (bankId, cardType) => {
    const bank = ctx.banksById[bankId] || null;
    if (!bank) {
      return `<div class="muted">請先選擇所屬銀行（若無該銀行請先至「⑥ 銀行管理」新增）。</div>`;
    }
    if (cardType === "debit") {
      return `
        <div class="bank-inherit-row"><span class="muted">結帳日</span><strong>每月 ${
          bank.default_statement_day ?? 31
        } 日</strong></div>
        <div class="bank-inherit-row"><span class="muted">繳款截止日</span><strong>即時扣款（無繳款日）</strong></div>
        <div class="bank-inherit-row"><span class="muted">共用信用額度</span><strong>免額度檢核</strong></div>
      `;
    }
    const missingDates = !bank.default_statement_day || !bank.default_due_day;
    return `
      <div class="bank-inherit-row"><span class="muted">結帳日</span><strong>${
        bank.default_statement_day ? `每月 ${bank.default_statement_day} 日` : "未設定"
      }</strong></div>
      <div class="bank-inherit-row"><span class="muted">繳款截止日</span><strong>${
        bank.default_due_day ? `每月 ${bank.default_due_day} 日` : "未設定"
      }</strong></div>
      <div class="bank-inherit-row"><span class="muted">共用信用額度</span><strong>${
        bank.credit_limit !== null && bank.credit_limit !== undefined
          ? `NT$ ${ctx.fmtNum(bank.credit_limit)}`
          : "未設定"
      }</strong></div>
      ${
        missingDates
          ? `<div style="color:var(--danger);font-size:11px;margin-top:2px;">此銀行尚未設定結帳日或繳款日，請先至「⑥ 銀行管理」補齊後再新增信用卡。</div>`
          : ""
      }
    `;
  };

  ctx.openModal({
    title: "新增卡片",
    bodyHtml: `
      <div class="form-row-2">
        <div class="field">
          <span class="field-label">所屬銀行 *</span>
          <button type="button" id="btn-ac-bank" class="picker-trigger picker-trigger-sm">
            <span>${ctx.escapeHtml(banksList[0]?.name || "請選擇銀行")}</span>
            <span class="picker-caret">▾</span>
          </button>
        </div>
        <div class="field">
          <label for="ac-name">卡片名稱（純卡名，免加銀行前綴）</label>
          <input id="ac-name" name="ac_name" type="text" class="input input-sm" />
        </div>
        <div class="field">
          <span class="field-label">卡片類型</span>
          <button type="button" id="btn-ac-type" class="picker-trigger picker-trigger-sm">
            <span>信用卡 (credit)</span>
            <span class="picker-caret">▾</span>
          </button>
        </div>
        <div class="field">
          <span class="field-label">發卡組織</span>
          <button type="button" id="btn-ac-network" class="picker-trigger picker-trigger-sm">
            <span>VISA</span>
            <span class="picker-caret">▾</span>
          </button>
        </div>
        <div class="field">
          <label for="ac-exp">到期日 (YYYY-MM-DD)</label>
          <input id="ac-exp" name="ac_exp" type="date" class="input input-sm" />
        </div>
        <div class="field" style="display:flex;align-items:flex-end;">
          <label class="switch-pill" for="ac-fx-back">
            <input id="ac-fx-back" name="ac_fx_back" type="checkbox" checked />
            <span>海外刷退退回 1.5% 手續費</span>
          </label>
        </div>
      </div>
      <div class="bank-inherit-box" id="ac-bank-inherit">
        ${renderBankInheritHtml(selBankId, selType)}
      </div>
    `,
    actions: [
      { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
      {
        label: "新增卡片",
        className: "btn btn-primary",
        onClick: async () => {
          const bankId = selBankId || "";
          const name = document.getElementById("ac-name")?.value?.trim() || "";
          if (!bankId || !name) {
            ctx.showToast("請選擇銀行並輸入卡片名稱");
            return;
          }
          const bank = ctx.banksById[bankId] || null;
          if (!bank) {
            ctx.showToast("找不到所屬銀行，請先至「⑥ 銀行管理」新增");
            return;
          }
          const cardType = selType || "credit";
          if (
            cardType === "credit" &&
            (!bank.default_statement_day || !bank.default_due_day)
          ) {
            ctx.showToast("此銀行尚未設定結帳日或繳款日，請先至「⑥ 銀行管理」補齊");
            return;
          }
          const expRaw = document.getElementById("ac-exp")?.value?.trim() || null;
          const newCard = {
            card_id: generateId("card"),
            bank_id: bankId,
            name,
            card_type: cardType,
            network: selNetwork || "VISA",
            statement_day:
              cardType === "debit"
                ? bank.default_statement_day ?? 31
                : bank.default_statement_day,
            due_day: cardType === "debit" ? null : bank.default_due_day,
            fx_fee_rate: 1.5,
            fx_fee_waived_currencies: [],
            fx_refund_fee_back: Boolean(
              document.getElementById("ac-fx-back")?.checked
            ),
            is_switchable: false,
            has_supplementary: false,
            expiry_date: expRaw,
            needs_expiry_update: !expRaw,
            status: "active",
            closed_date: null,
            source: "manual",
            revision: 1,
            updated_at: new Date().toISOString(),
          };
          await put(ctx.db, "cards", newCard);
          ctx.closeModal();
          await ctx.reloadState();
          ctx.renderActiveTab();
          ctx.showToast(`已新增「${ctx.formatCardWithBank(newCard.card_id)}」`);
        },
      },
    ],
    onMount: (bodyEl) => {
      const refreshInherit = () => {
        const box = bodyEl.querySelector("#ac-bank-inherit");
        if (box) box.innerHTML = renderBankInheritHtml(selBankId, selType);
      };
      const wirePicker = (btnId, title, options, getVal, setVal) => {
        const btn = bodyEl.querySelector(btnId);
        btn?.addEventListener("click", () => {
          ctx.openPickerModal({
            title,
            options,
            selectedValue: getVal(),
            onSelect: (val, opt) => {
              setVal(val);
              const span = btn.querySelector("span");
              if (span) span.textContent = opt?.label || val;
              refreshInherit();
            },
          });
        });
      };
      wirePicker("#btn-ac-bank", "選擇銀行", bankPickerOpts, () => selBankId, (v) => {
        selBankId = v;
      });
      wirePicker("#btn-ac-type", "卡片類型", typePickerOpts, () => selType, (v) => {
        selType = v;
      });
      wirePicker("#btn-ac-network", "發卡組織", networkPickerOpts, () => selNetwork, (v) => {
        selNetwork = v;
      });
    },
  });
}

function openPastePatchModal(ctx) {
  let latestMerged = null;

  const runPreview = () => {
    const box = document.getElementById("patch-preview-box");
    const rawText =
      document.getElementById("patch-json-input")?.value?.trim() || "";
    if (!rawText) {
      if (box)
        box.innerHTML = `<div class="callout callout-warn">請先貼上補丁 JSON 內容或選擇檔案。</div>`;
      latestMerged = null;
      return;
    }
    try {
      const payload = JSON.parse(rawText);
      const existingData = {
        banks: ctx.banksById,
        cards: ctx.cardsById,
        rules: ctx.rulesById,
        sub_accounts: ctx.subAccountsById,
        meta: ctx.seedMeta,
      };
      const diff = validateAndBuildPatchDiff(existingData, payload);
      if (!diff.valid) {
        latestMerged = null;
        if (box) {
          box.innerHTML = `<div class="callout callout-danger">${diff.errors
            .map((err) => `<div>• ${ctx.escapeHtml(err)}</div>`)
            .join("")}</div>`;
        }
        return;
      }
      latestMerged = diff.merged;
      const tableNames = ["banks", "cards", "rules", "sub_accounts"];
      const rowsHtml = tableNames
        .map((t) => {
          const addItems = diff.added[t] || [];
          const updItems = diff.updated[t] || [];
          if (addItems.length === 0 && updItems.length === 0) return "";
          const addNames = addItems.map((x) => x.label).join("、");
          const updNames = updItems.map((x) => x.label).join("、");
          return `
                  <li class="audit-item">
                    <strong>${ctx.escapeHtml(STORE_LABELS[t] || t)}</strong>
                    <div>新增 ${addItems.length}${
            addNames ? `（${ctx.escapeHtml(addNames)}）` : ""
          }｜更新 ${updItems.length}${
            updNames ? `（${ctx.escapeHtml(updNames)}）` : ""
          }</div>
                  </li>`;
        })
        .filter(Boolean)
        .join("");

      if (box) {
        box.innerHTML = rowsHtml
          ? `<div class="callout callout-info" style="margin-top:0;">驗證通過！可點擊「套用補丁」寫入本機資料庫。</div><ul class="audit-list">${rowsHtml}</ul>`
          : `<div class="callout callout-warn">無新增或異動項目（或僅包含 meta 異動）。</div>`;
      }
    } catch (err) {
      latestMerged = null;
      if (box) {
        box.innerHTML = `<div class="callout callout-danger">JSON 解析失敗：${ctx.escapeHtml(
          err.message
        )}</div>`;
      }
    }
  };

  ctx.openModal({
    title: "貼上規則補丁 (JSON)",
    bodyHtml: `
      <div class="muted" style="margin-bottom:6px;">
        上傳或貼上局部 JSON 補丁（可含 <code>banks</code>、<code>cards</code>、<code>rules</code>、<code>sub_accounts</code>、<code>meta</code>），系統將先預覽新增與更新清單再套用。
      </div>
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap;">
        <label class="btn btn-sm" for="patch-json-file">選擇 JSON 檔</label>
        <input id="patch-json-file" type="file" accept=".json,application/json" style="display:none;" />
        <span id="patch-json-file-name" class="muted" style="font-size:12px;"></span>
      </div>
      <div class="field">
        <label for="patch-json-input">補丁 JSON 內容</label>
        <textarea id="patch-json-input" name="patch_json_input" rows="8" class="input textarea-sm" placeholder='{"rules":[...]}'></textarea>
      </div>
      <div id="patch-preview-box" style="margin-top:8px;"></div>
    `,
    actions: [
      { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
      {
        label: "預覽差異",
        className: "btn",
        onClick: runPreview,
      },
      {
        label: "套用補丁",
        className: "btn btn-primary",
        onClick: async () => {
          if (!latestMerged) {
            ctx.showToast("請先按「預覽差異」並確認驗證通過");
            return;
          }
          await applyValidatedPatch(ctx.db, latestMerged);
          ctx.closeModal();
          await ctx.reloadState();
          ctx.renderActiveTab();
          ctx.showToast("已成功套用局部規則補丁");
        },
      },
    ],
  });

  const fileInput = document.getElementById("patch-json-file");
  const fileNameEl = document.getElementById("patch-json-file-name");
  fileInput?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (fileNameEl) fileNameEl.textContent = file.name;
    try {
      const text = await file.text();
      const ta = document.getElementById("patch-json-input");
      if (ta) ta.value = text;
      runPreview();
    } catch (err) {
      latestMerged = null;
      const box = document.getElementById("patch-preview-box");
      if (box) {
        box.innerHTML = `<div class="callout callout-danger">讀取檔案失敗：${ctx.escapeHtml(
          err.message
        )}</div>`;
      }
    } finally {
      e.target.value = "";
    }
  });
}

function openCardDetailModal(ctx, cardId) {
  const card = ctx.cardsById[cardId];
  if (!card) return;
  const bank = ctx.banksById[card.bank_id] || null;
  const isClosed = card.status !== "active";
  const cardRules = Object.values(ctx.rulesById).filter(
    (r) => r && (r.card_ids || []).includes(card.card_id)
  );

  const bankShort = bank?.short_name || bank?.name || "";
  let selNetwork = normalizeCardNetwork(card.network);
  let fxRefundDirty = false;
  const initialFxRefund = card.fx_refund_fee_back === true;
  const networkPickerOpts = CARD_NETWORK_OPTIONS.map((n) => ({
    value: n,
    label: n,
  }));

  ctx.openModal({
    title: `${bankShort ? `${bankShort}｜` : ""}卡片維護`,
    bodyHtml: `
      ${
        isClosed
          ? `<div class="callout callout-warn" style="margin-top:0;margin-bottom:8px;">
              此卡目前為停卡狀態（${ctx.escapeHtml(
                formatClosedDateText(card.closed_date)
              )}）。
            </div>`
          : ""
      }
      <div class="card-maint-row1">
        <div class="field">
          <label for="mc-name">卡片名稱</label>
          <input id="mc-name" name="mc_name" type="text" class="input input-sm" value="${ctx.escapeHtml(
            card.name || ""
          )}" />
        </div>
        <div class="field">
          <span class="field-label">發卡組織</span>
          <button type="button" id="btn-mc-network" class="picker-trigger picker-trigger-sm" aria-label="選擇發卡組織">
            <span id="mc-network-label">${ctx.escapeHtml(selNetwork)}</span>
            <span class="muted">▾</span>
          </button>
        </div>
      </div>
      <div class="card-maint-row2">
        <div class="field">
          <label for="mc-exp">卡片到期日</label>
          <input id="mc-exp" name="mc_exp" type="text" class="input input-sm" value="${ctx.escapeHtml(
            card.expiry_date || ""
          )}" placeholder="YYYY-MM-DD" />
        </div>
        <label class="card-maint-chk" for="mc-fx-refund-back">
          <input id="mc-fx-refund-back" name="mc_fx_refund_back" type="checkbox" ${
            initialFxRefund ? "checked" : ""
          } />
          <span>退1.5%手續費</span>
        </label>
        <button type="button" class="btn btn-sm btn-primary" id="btn-save-mc-settings">儲存</button>
      </div>

      <div class="section-title">
        <span>所屬回饋規則（${cardRules.length} 條）</span>
        <button type="button" class="btn btn-xs btn-soft" id="btn-add-rule-for-card">+ 新增規則</button>
      </div>
      ${
        cardRules.length === 0
          ? `<div class="muted">此卡尚無對應規則。</div>`
          : cardRules
              .map((r) => {
                const isShared = Boolean(
                  r.switch_group_id || (r.card_ids || []).length > 1
                );
                const sharedNames = (r.card_ids || [])
                  .map((id) => ctx.cardsById[id]?.name || id)
                  .join("、");
                return `
                  <div class="list-row">
                    <div style="min-width:0;">
                      <div>
                        <strong>${ctx.escapeHtml(r.plan_name)}</strong>
                        ${
                          r.verified_at
                            ? ""
                            : '<span class="pill pill-warn">未查證</span>'
                        }
                        ${
                          r.status === "inactive"
                            ? '<span class="pill pill-danger">停用</span>'
                            : ""
                        }
                      </div>
                      <div class="muted">
                        總 ${r.total_rate ?? 0}% · 超額 ${r.overflow_rate ?? "null"}% · 上限 ${
                  r.cap_amount ?? "無"
                }
                      </div>
                      ${
                        isShared
                          ? `<div class="muted" style="color:var(--accent-hover);">
                              🔗 共用群組 ${ctx.escapeHtml(
                                r.switch_group_id || "跨卡"
                              )}（涵蓋：${ctx.escapeHtml(sharedNames)}）
                            </div>`
                          : ""
                      }
                    </div>
                    <button type="button" class="btn btn-xs" data-mc-edit-rule="${ctx.escapeHtml(
                      r.rule_id
                    )}" aria-label="編輯規則 ${ctx.escapeHtml(r.plan_name)}">✏️</button>
                  </div>`;
              })
              .join("")
      }
    `,
    actions: [
      isClosed
        ? {
            label: "恢復啟用",
            className: "btn btn-soft modal-act-left",
            onClick: async () => {
              await put(ctx.db, "cards", {
                ...card,
                status: "active",
                closed_date: null,
                revision: (card.revision || 1) + 1,
                updated_at: new Date().toISOString(),
              });
              const linkedTickets = Object.values(ctx.subAccountsById).filter(
                (s) =>
                  s &&
                  s.type === "e_ticket" &&
                  (s.parent_card_id === card.card_id ||
                    s.sub_account_id === card.linked_ticket_id)
              );
              if (linkedTickets.length > 0) {
                await bulkPut(
                  ctx.db,
                  "sub_accounts",
                  linkedTickets.map((t) => ({
                    ...t,
                    status: "active",
                    revision: (t.revision || 1) + 1,
                    updated_at: new Date().toISOString(),
                  }))
                );
              }
              await ctx.reloadState();
              ctx.renderActiveTab();
              ctx.showToast(`已恢復啟用「${card.name}」`);
              openCardDetailModal(ctx, cardId);
            },
          }
        : {
            label: "標記停卡",
            className: "btn btn-danger modal-act-left",
            onClick: async () => {
              const today = ctx.todayIso();
              await put(ctx.db, "cards", {
                ...card,
                status: "closed",
                closed_date: card.closed_date || today,
                needs_expiry_update: false,
                revision: (card.revision || 1) + 1,
                updated_at: new Date().toISOString(),
              });
              const linkedTickets = Object.values(ctx.subAccountsById).filter(
                (s) =>
                  s &&
                  s.type === "e_ticket" &&
                  (s.parent_card_id === card.card_id ||
                    s.sub_account_id === card.linked_ticket_id)
              );
              if (linkedTickets.length > 0) {
                await bulkPut(
                  ctx.db,
                  "sub_accounts",
                  linkedTickets.map((t) => ({
                    ...t,
                    status: "closed",
                    is_enabled: false,
                    is_pinned: false,
                    revision: (t.revision || 1) + 1,
                    updated_at: new Date().toISOString(),
                  }))
                );
              }
              await ctx.reloadState();
              ctx.renderActiveTab();
              ctx.showToast(`已將「${card.name}」標記停卡`);
              openCardDetailModal(ctx, cardId);
            },
          },
      { label: "關閉", className: "btn", onClick: () => ctx.closeModal() },
    ],
    onMount: (bodyEl) => {
      bodyEl
        .querySelector("#btn-mc-network")
        ?.addEventListener("click", () => {
          ctx.openPickerModal({
            title: "發卡組織",
            options: networkPickerOpts,
            selectedValue: selNetwork,
            onSelect: (val) => {
              selNetwork = normalizeCardNetwork(val);
              const lbl = bodyEl.querySelector("#mc-network-label");
              if (lbl) lbl.textContent = selNetwork;
            },
          });
        });

      bodyEl
        .querySelector("#mc-fx-refund-back")
        ?.addEventListener("change", () => {
          fxRefundDirty = true;
        });

      bodyEl
        .querySelector("#btn-save-mc-settings")
        ?.addEventListener("click", async () => {
          const newName =
            bodyEl.querySelector("#mc-name")?.value?.trim() || "";
          if (!newName) {
            ctx.showToast("卡片名稱不可為空");
            return;
          }
          const exp = bodyEl.querySelector("#mc-exp")?.value?.trim() || null;
          const oldName = String(card.name || "");
          const nameChanged = newName !== oldName;
          const nextFxRefundFeeBack = fxRefundDirty
            ? Boolean(bodyEl.querySelector("#mc-fx-refund-back")?.checked)
            : card.fx_refund_fee_back;
          const nowIso = new Date().toISOString();

          await put(ctx.db, "cards", {
            ...card,
            name: newName,
            network: selNetwork,
            expiry_date: exp,
            needs_expiry_update: !exp,
            fx_refund_fee_back: nextFxRefundFeeBack,
            source: "manual",
            revision: (card.revision || 1) + 1,
            updated_at: nowIso,
          });

          if (nameChanged && oldName) {
            const linkedTicketsToRename = Object.values(
              ctx.subAccountsById
            ).filter(
              (s) =>
                s &&
                s.type === "e_ticket" &&
                (s.parent_card_id === card.card_id ||
                  s.sub_account_id === card.linked_ticket_id) &&
                typeof s.name === "string" &&
                s.name.includes(oldName)
            );
            if (linkedTicketsToRename.length > 0) {
              await bulkPut(
                ctx.db,
                "sub_accounts",
                linkedTicketsToRename.map((t) => ({
                  ...t,
                  name: t.name.replaceAll(oldName, newName),
                  source: "manual",
                  revision: (t.revision || 1) + 1,
                  updated_at: nowIso,
                }))
              );
            }
          }

          await ctx.reloadState();
          ctx.renderActiveTab();
          ctx.showToast(`已儲存「${newName}」卡片設定`);
          openCardDetailModal(ctx, cardId);
        });

      bodyEl
        .querySelector("#btn-add-rule-for-card")
        ?.addEventListener("click", () => {
          openRuleEditModal(
            ctx,
            null,
            (saved) => {
              if (saved) ctx.renderActiveTab();
              openCardDetailModal(ctx, cardId);
            },
            card.card_id
          );
        });

      bodyEl.querySelectorAll("[data-mc-edit-rule]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const rule = ctx.rulesById[btn.getAttribute("data-mc-edit-rule")];
          if (rule) {
            openRuleEditModal(ctx, rule, (saved) => {
              if (saved) ctx.renderActiveTab();
              openCardDetailModal(ctx, cardId);
            });
          }
        });
      });
    },
  });
}

function renderCardCentricManagement(ctx) {
  const allCards = Object.values(ctx.cardsById).filter(Boolean);
  const activeCards = allCards.filter((c) => c.status === "active");
  const closedCards = allCards
    .filter((c) => c.status !== "active")
    .sort((a, b) =>
      String(a.closed_date || "9999-99-99").localeCompare(
        String(b.closed_date || "9999-99-99")
      )
    );
  const pinnedIds = new Set(
    Array.isArray(ctx.appState.pinned_card_ids) ? ctx.appState.pinned_card_ids : []
  );
  const q = settingsState.cardMgmtSearch.trim().toLowerCase();

  const cardRows = activeCards
    .map((card) => {
      const bank = ctx.banksById[card.bank_id] || null;
      const rules = Object.values(ctx.rulesById).filter(
        (r) => r && (r.card_ids || []).includes(card.card_id)
      );
      const unverifiedCount = rules.filter((r) => !r.verified_at).length;
      return { card, bank, unverifiedCount };
    })
    .filter(({ card, bank, unverifiedCount }) => {
      if (
        settingsState.cardMgmtFilter === "needs_expiry" &&
        !card.needs_expiry_update
      ) {
        return false;
      }
      if (
        settingsState.cardMgmtFilter === "needs_review" &&
        unverifiedCount === 0
      ) {
        return false;
      }
      if (!q) return true;
      return (
        String(card.name).toLowerCase().includes(q) ||
        String(bank?.name || "").toLowerCase().includes(q) ||
        String(bank?.short_name || "").toLowerCase().includes(q)
      );
    });

  // Group active cards by bank, sort cards by expiry ASC (missing expiry first),
  // and sort banks by active card count DESC
  const groupedByBank = new Map();
  for (const row of cardRows) {
    const bid = row.card.bank_id || "unknown";
    if (!groupedByBank.has(bid)) {
      groupedByBank.set(bid, {
        bankId: bid,
        bankName: row.bank?.name || bid,
        bankCode: row.bank?.bank_code || bid,
        rows: [],
      });
    }
    groupedByBank.get(bid).rows.push(row);
  }
  const bankGroups = Array.from(groupedByBank.values())
    .map((grp) => {
      grp.rows.sort((a, b) => {
        const expA = a.card.expiry_date ? String(a.card.expiry_date) : "";
        const expB = b.card.expiry_date ? String(b.card.expiry_date) : "";
        if (!expA && expB) return -1;
        if (expA && !expB) return 1;
        if (expA !== expB) return expA.localeCompare(expB);
        return String(a.card.name).localeCompare(String(b.card.name), "zh-Hant");
      });
      return grp;
    })
    .sort((a, b) => {
      if (b.rows.length !== a.rows.length) return b.rows.length - a.rows.length;
      return String(a.bankCode).localeCompare(String(b.bankCode));
    });

  return `
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px;">
      <input
        id="mgmt-card-search"
        name="mgmt_card_search"
        type="search"
        aria-label="搜尋卡片或銀行"
        class="input input-sm"
        style="flex:1;min-width:130px;"
        placeholder="搜尋卡片或銀行名稱…"
        value="${ctx.escapeHtml(settingsState.cardMgmtSearch)}"
      />
      <div style="display:flex;gap:4px;">
        <button type="button" class="chip ${
          settingsState.cardMgmtFilter === "all" ? "active" : ""
        }" data-mc-filter="all">全部</button>
        <button type="button" class="chip ${
          settingsState.cardMgmtFilter === "needs_expiry" ? "active" : ""
        }" data-mc-filter="needs_expiry">到期日需更新</button>
        <button type="button" class="chip ${
          settingsState.cardMgmtFilter === "needs_review" ? "active" : ""
        }" data-mc-filter="needs_review">含待查規則</button>
      </div>
    </div>
    <div class="btn-row-right" style="margin-bottom:8px;">
      <button type="button" class="btn btn-xs btn-soft" id="btn-add-card-modal">+ 新增卡片</button>
      <button type="button" class="btn btn-xs" id="btn-paste-patch-modal">貼上規則補丁</button>
    </div>
    ${
      bankGroups.length === 0
        ? `<div class="muted">無符合條件的有效卡片。</div>`
        : bankGroups
            .map(
              (grp) => `
            <div class="section-title" style="margin-top:8px;">
              <span>${ctx.escapeHtml(grp.bankName)}</span>
              <span class="muted">${grp.rows.length} 張</span>
            </div>
            ${grp.rows
              .map(({ card, unverifiedCount }) => {
                const isPinned = pinnedIds.has(card.card_id);
                const expPill = card.needs_expiry_update
                  ? `<span class="pill pill-warn">缺/過期</span>`
                  : `<span class="pill">${ctx.escapeHtml(card.expiry_date || "OK")}</span>`;
                const rulePill =
                  unverifiedCount > 0
                    ? `<span class="pill pill-warn">${unverifiedCount} 條待查</span>`
                    : "";
                return `
                  <div class="list-row">
                    <div style="display:flex;align-items:center;gap:6px;min-width:0;">
                      <button
                        type="button"
                        class="btn btn-xs ${isPinned ? "btn-primary" : ""}"
                        data-toggle-card-pin="${ctx.escapeHtml(card.card_id)}"
                        aria-label="釘選 ${ctx.escapeHtml(card.name)}"
                      >📌</button>
                      <strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${ctx.escapeHtml(
                        card.name
                      )}</strong>
                    </div>
                    <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
                      ${expPill}
                      ${rulePill}
                      <button type="button" class="btn btn-xs" data-open-card="${ctx.escapeHtml(
                        card.card_id
                      )}" aria-label="維護 ${ctx.escapeHtml(card.name)}">✏️</button>
                    </div>
                  </div>`;
              })
              .join("")}`
            )
            .join("")
    }
    ${
      closedCards.length > 0
        ? `<details class="reg-group" style="margin-top:10px;">
            <summary style="cursor:pointer;font-size:12px;font-weight:700;color:var(--muted);">
              已停卡(${closedCards.length}張)
            </summary>
            <div style="margin-top:6px;">
              ${closedCards
                .map(
                  (c) => `
                    <div class="list-row" style="padding:4px 0;">
                      <span class="muted">${ctx.escapeHtml(
                        ctx.formatCardWithBank(c.card_id)
                      )}</span>
                      <div style="display:flex;align-items:center;gap:6px;">
                        <span class="pill pill-danger">${ctx.escapeHtml(
                          formatClosedDateText(c.closed_date)
                        )}</span>
                        <button type="button" class="btn btn-xs" data-open-card="${ctx.escapeHtml(
                          c.card_id
                        )}" aria-label="維護 ${ctx.escapeHtml(c.name)}">✏️</button>
                      </div>
                    </div>`
                )
                .join("")}
            </div>
          </details>`
        : ""
    }
  `;
}

function renderAnnualReviewBanner(ctx) {
  const curMonthNum = Number(ctx.todayIso().slice(5, 7));
  const hitRules = Object.values(ctx.rulesById).filter(
    (r) =>
      r &&
      r.status === "inactive" &&
      Number(r.annual_review_month) === curMonthNum
  );
  if (hitRules.length === 0) return "";
  return `
    <div class="callout callout-info" style="margin-top:0;margin-bottom:8px;">
      <strong>📅 本月（${curMonthNum} 月）年度方案檢視提醒</strong>
      ${hitRules
        .map((r) => {
          const firstCardId = r.card_ids?.[0] || "";
          return `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:4px;flex-wrap:wrap;">
              <span>
                <strong>${ctx.escapeHtml(r.plan_name)}</strong>
                ${
                  r.annual_review_note
                    ? `<span class="muted"> · ${ctx.escapeHtml(r.annual_review_note)}</span>`
                    : ""
                }
              </span>
              ${
                firstCardId
                  ? `<button type="button" class="btn btn-xs btn-soft" data-open-card="${ctx.escapeHtml(
                      firstCardId
                    )}">前往卡片檢視</button>`
                  : ""
              }
            </div>`;
        })
        .join("")}
    </div>`;
}

function openBankEditModal(ctx, bank, vipOpts = []) {
  const curVip = bank.vip_tier || "";
  let selVip = curVip;
  const vipPickerOpts = [
    { value: "", label: "一般/未設" },
    ...(curVip && !vipOpts.includes(curVip)
      ? [{ value: curVip, label: curVip }]
      : []),
    ...vipOpts.map((opt) => ({ value: opt, label: opt })),
  ];
  ctx.openModal({
    title: `編輯銀行：${bank.name}`,
    bodyHtml: `
      <div class="form-row-2">
        <div class="field">
          <label for="be-short">銀行簡稱 (short_name)</label>
          <input id="be-short" name="be_short" type="text" class="input input-sm" value="${ctx.escapeHtml(
            bank.short_name || ""
          )}" />
        </div>
        <div class="field">
          <label for="be-limit">共用信用額度 (TWD，空白=無卡帳戶)</label>
          <input id="be-limit" name="be_limit" type="number" min="0" step="1000" class="input input-sm" value="${
            bank.credit_limit ?? ""
          }" />
        </div>
        <div class="field">
          <label for="be-stmt">預設結帳日 (1-31)</label>
          <input id="be-stmt" name="be_stmt" type="number" min="1" max="31" class="input input-sm" value="${
            bank.default_statement_day ?? ""
          }" />
        </div>
        <div class="field">
          <label for="be-due">預設繳款日 (1-31)</label>
          <input id="be-due" name="be_due" type="number" min="1" max="31" class="input input-sm" value="${
            bank.default_due_day ?? ""
          }" />
        </div>
      </div>
      ${
        vipOpts.length > 0
          ? `<div class="field" style="margin-top:6px;">
              <span class="field-label">VIP 等級</span>
              <button type="button" id="btn-be-vip" class="picker-trigger picker-trigger-sm">
                <span>${ctx.escapeHtml(selVip || "一般/未設")}</span>
                <span class="picker-caret">▾</span>
              </button>
            </div>`
          : `<div class="field" style="margin-top:6px;">
              <label for="be-vip">VIP 等級（選填）</label>
              <input id="be-vip" name="be_vip" type="text" class="input input-sm" value="${ctx.escapeHtml(
                curVip
              )}" />
            </div>`
      }
    `,
    actions: [
      { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
      {
        label: "儲存",
        className: "btn btn-primary",
        onClick: async () => {
          const shortRaw =
            document.getElementById("be-short")?.value?.trim() || null;
          const limRaw = document.getElementById("be-limit")?.value?.trim() || "";
          const stmtRaw = document.getElementById("be-stmt")?.value?.trim() || "";
          const dueRaw = document.getElementById("be-due")?.value?.trim() || "";
          const vipRaw =
            vipOpts.length > 0
              ? selVip || null
              : document.getElementById("be-vip")?.value?.trim() || null;
          const creditLimit = limRaw === "" ? null : Number(limRaw);
          if (limRaw !== "" && (!Number.isFinite(creditLimit) || creditLimit < 0)) {
            ctx.showToast("信用額度格式無效");
            return;
          }
          const stmtDay = stmtRaw === "" ? null : Number(stmtRaw);
          const dueDay = dueRaw === "" ? null : Number(dueRaw);
          if (
            (stmtDay !== null && (!Number.isInteger(stmtDay) || stmtDay < 1 || stmtDay > 31)) ||
            (dueDay !== null && (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31))
          ) {
            ctx.showToast("結帳日與繳款日須為 1~31 之整數");
            return;
          }
          const activeCreditCards = Object.values(ctx.cardsById).filter(
            (c) =>
              c &&
              c.bank_id === bank.bank_id &&
              c.status === "active" &&
              c.card_type === "credit"
          );
          if (activeCreditCards.length > 0 && (stmtDay === null || dueDay === null)) {
            ctx.showToast("此銀行尚有有效信用卡，結帳日與繳款日不可留空");
            return;
          }
          const nowIso = new Date().toISOString();
          await put(ctx.db, "banks", {
            ...bank,
            short_name: shortRaw || bank.short_name || null,
            credit_limit: creditLimit,
            default_statement_day: stmtDay,
            default_due_day: dueDay,
            vip_tier: vipRaw,
            source: "manual",
            revision: (bank.revision || 1) + 1,
            updated_at: nowIso,
          });
          if (
            stmtDay !== bank.default_statement_day ||
            dueDay !== bank.default_due_day
          ) {
            const allCreditCards = Object.values(ctx.cardsById).filter(
              (c) => c && c.bank_id === bank.bank_id && c.card_type === "credit"
            );
            if (allCreditCards.length > 0) {
              await bulkPut(
                ctx.db,
                "cards",
                allCreditCards.map((c) => ({
                  ...c,
                  statement_day: stmtDay,
                  due_day: dueDay,
                  source: "manual",
                  revision: (c.revision || 1) + 1,
                  updated_at: nowIso,
                }))
              );
            }
          }
          ctx.closeModal();
          await ctx.reloadState();
          ctx.renderActiveTab();
          ctx.showToast(`已更新「${bank.name}」設定`);
        },
      },
    ],
    onMount: (bodyEl) => {
      const btnVip = bodyEl.querySelector("#btn-be-vip");
      btnVip?.addEventListener("click", () => {
        ctx.openPickerModal({
          title: "選擇 VIP 等級",
          options: vipPickerOpts,
          selectedValue: selVip,
          onSelect: (val, opt) => {
            selVip = val;
            const span = btnVip.querySelector("span");
            if (span) span.textContent = opt?.label || val || "一般/未設";
          },
        });
      });
    },
  });
}

function openAddBankModal(ctx) {
  ctx.openModal({
    title: "新增銀行",
    bodyHtml: `
      <div class="form-row-2">
        <div class="field">
          <label for="ab-code">銀行代碼 (例: 822)</label>
          <input id="ab-code" name="ab_code" type="text" class="input input-sm" />
        </div>
        <div class="field">
          <label for="ab-name">銀行全名</label>
          <input id="ab-name" name="ab_name" type="text" class="input input-sm" />
        </div>
        <div class="field">
          <label for="ab-short">銀行簡稱</label>
          <input id="ab-short" name="ab_short" type="text" class="input input-sm" />
        </div>
        <div class="field">
          <label for="ab-limit">共用信用額度 (TWD，空白=無卡帳戶)</label>
          <input id="ab-limit" name="ab_limit" type="number" min="0" step="1000" class="input input-sm" />
        </div>
        <div class="field">
          <label for="ab-stmt">預設結帳日 (1-31)</label>
          <input id="ab-stmt" name="ab_stmt" type="number" min="1" max="31" class="input input-sm" />
        </div>
        <div class="field">
          <label for="ab-due">預設繳款日 (1-31)</label>
          <input id="ab-due" name="ab_due" type="number" min="1" max="31" class="input input-sm" />
        </div>
      </div>
    `,
    actions: [
      { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
      {
        label: "新增銀行",
        className: "btn btn-primary",
        onClick: async () => {
          const code = document.getElementById("ab-code")?.value?.trim() || "";
          const name = document.getElementById("ab-name")?.value?.trim() || "";
          const shortName =
            document.getElementById("ab-short")?.value?.trim() ||
            name.replace(/(?:商業)?銀行$/u, "");
          const limRaw = document.getElementById("ab-limit")?.value?.trim() || "";
          const stmtRaw = document.getElementById("ab-stmt")?.value?.trim() || "";
          const dueRaw = document.getElementById("ab-due")?.value?.trim() || "";
          if (!name) {
            ctx.showToast("請輸入銀行名稱");
            return;
          }
          const creditLimit = limRaw === "" ? null : Number(limRaw);
          if (limRaw !== "" && (!Number.isFinite(creditLimit) || creditLimit < 0)) {
            ctx.showToast("信用額度格式無效");
            return;
          }
          const bankId =
            code && !ctx.banksById[`bank_${code}`]
              ? `bank_${code}`
              : generateId("bank");
          await put(ctx.db, "banks", {
            bank_id: bankId,
            bank_code: code || null,
            name,
            short_name: shortName || name,
            credit_limit: creditLimit,
            vip_tier: null,
            autopay_mode: "manual",
            default_statement_day: stmtRaw ? Number(stmtRaw) : null,
            default_due_day: dueRaw ? Number(dueRaw) : null,
            source: "manual",
            revision: 1,
            updated_at: new Date().toISOString(),
          });
          ctx.closeModal();
          await ctx.reloadState();
          ctx.renderActiveTab();
          ctx.showToast(`已新增銀行「${name}」`);
        },
      },
    ],
  });
}

function collectVipOptionsByBank(ctx) {
  const map = {};
  for (const r of Object.values(ctx.rulesById)) {
    if (!r || r.status === "inactive" || r.tier_source !== "bank_vip_tier") {
      continue;
    }
    const tierNames = extractTierNames(r);
    if (tierNames.length === 0) continue;
    for (const cid of r.card_ids || []) {
      const bankId = ctx.cardsById[cid]?.bank_id;
      if (!bankId) continue;
      if (!map[bankId]) map[bankId] = [];
      for (const tn of tierNames) {
        if (!map[bankId].includes(tn)) map[bankId].push(tn);
      }
    }
  }
  return map;
}

function getRecurringRulesList(ctx) {
  const raw = Array.isArray(ctx.recurringRules)
    ? ctx.recurringRules
    : Array.isArray(ctx.appState?.recurring_rules)
    ? ctx.appState.recurring_rules
    : [];
  const statusRank = { active: 0, paused: 1, completed: 2 };
  return [...raw]
    .filter((r) => r && r.rule_id)
    .sort((a, b) => {
      const ra = statusRank[a.status] ?? 9;
      const rb = statusRank[b.status] ?? 9;
      if (ra !== rb) return ra - rb;
      return String(a.next_run_date || "9999-99-99").localeCompare(
        String(b.next_run_date || "9999-99-99")
      );
    });
}

function getSettingsCategoryPickerOptions(ctx) {
  const rawMap =
    ctx.txCategories && typeof ctx.txCategories === "object" && !Array.isArray(ctx.txCategories)
      ? ctx.txCategories
      : DEFAULT_TX_CATEGORIES;
  const sorted = sortTxCategoriesMap(rawMap);
  const opts = [];
  for (const [major, subs] of Object.entries(sorted)) {
    for (const sub of subs || []) {
      const val = `${major} / ${sub}`;
      opts.push({ value: val, label: sub, group: major });
    }
  }
  return opts;
}

function renderRecurringManagement(ctx) {
  const rules = getRecurringRulesList(ctx);
  if (rules.length === 0) {
    return `<div class="muted">尚無定期消費排程。可於「記帳」頁的「分期/重複」建立。</div>`;
  }
  return rules
    .map((r) => {
      const freqLabel = formatRecurringFrequencyLabel(r.freq_unit, r.freq_interval);
      const card = r.card_id ? ctx.cardsById[r.card_id] || null : null;
      const isCardClosed = Boolean(card && card.status !== "active");
      const instText = card ? ctx.formatCardWithBank(card.card_id) : "現金";
      const amtText = formatCurrencyAmount(r.amount, r.currency || "TWD");
      const nextText =
        r.status === "completed"
          ? "已完成"
          : r.next_run_date
          ? `下次 ${r.next_run_date}`
          : "未排程";
      const occText =
        r.total_occurrences !== null &&
        r.total_occurrences !== undefined &&
        Number(r.total_occurrences) > 0
          ? ` · ${r.executed_count || 0}/${r.total_occurrences} 次`
          : "";
      return `
        <div class="list-row">
          <div style="min-width:0;flex:1;">
            <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
              <strong>${ctx.escapeHtml(r.merchant || r.expense_category || "定期消費")}</strong>
              <span class="pill pill-accent">${ctx.escapeHtml(freqLabel)}</span>
              ${
                r.status === "paused"
                  ? `<span class="pill">已暫停</span>`
                  : r.status === "completed"
                  ? `<span class="pill pill-ok">已完成</span>`
                  : ""
              }
              ${
                isCardClosed
                  ? `<span class="pill pill-warn">卡片已停卡</span>`
                  : ""
              }
            </div>
            <div class="muted" style="font-size:11px;margin-top:2px;">
              ${ctx.escapeHtml(instText)} · ${ctx.escapeHtml(amtText)} · ${ctx.escapeHtml(
        nextText
      )}${ctx.escapeHtml(occText)}
            </div>
          </div>
          <button type="button" class="btn btn-xs" data-edit-recurring="${ctx.escapeHtml(
            r.rule_id
          )}" aria-label="編輯定期消費 ${ctx.escapeHtml(r.merchant || "")}">✏️</button>
        </div>`;
    })
    .join("");
}

function openRecurringEditModal(ctx, ruleId) {
  const allRules = getRecurringRulesList(ctx);
  const rule = allRules.find((r) => r.rule_id === ruleId);
  if (!rule) return;

  let selCategory = rule.expense_category || "日常 / 食物";
  let selCurrency = rule.currency || "TWD";
  let selCardId = rule.card_id || "__CASH__";
  let selUnit = rule.freq_unit || "month";
  const isPaused = rule.status === "paused";

  const unitLabelMap = { day: "每天", week: "每週", month: "每月", year: "每年" };
  const intervalLabelMap = {
    day: "每幾天",
    week: "每幾週",
    month: "每幾月",
    year: "每幾年",
  };

  const activeCards = Object.values(ctx.cardsById)
    .filter((c) => c && c.status === "active")
    .sort((a, b) =>
      ctx
        .formatCardWithBank(a.card_id)
        .localeCompare(ctx.formatCardWithBank(b.card_id), "zh-Hant")
    );
  const instPickerOpts = [
    { value: "__CASH__", label: "現金" },
    ...activeCards.map((c) => ({
      value: c.card_id,
      label: ctx.formatCardWithBank(c.card_id),
    })),
  ];
  if (
    selCardId !== "__CASH__" &&
    !instPickerOpts.some((o) => o.value === selCardId)
  ) {
    instPickerOpts.push({
      value: selCardId,
      label: `${ctx.formatCardWithBank(selCardId)}（已停卡）`,
    });
  }
  const getInstDisplay = (cid) =>
    cid === "__CASH__" ? "現金" : ctx.formatCardWithBank(cid);

  ctx.openModal({
    title: "編輯定期消費",
    bodyHtml: `
      <div class="form-row-2">
        <div class="field">
          <label for="rec-merchant">商家名稱</label>
          <input id="rec-merchant" name="rec_merchant" type="text" class="input input-sm" value="${ctx.escapeHtml(
            rule.merchant || ""
          )}" />
        </div>
        <div class="field">
          <span class="field-label">消費分類</span>
          <button type="button" id="btn-rec-category" class="picker-trigger picker-trigger-sm">
            <span id="rec-category-label">${ctx.escapeHtml(selCategory)}</span>
            <span class="muted">▾</span>
          </button>
        </div>
      </div>
      <div class="form-row-2" style="margin-top:8px;">
        <div class="field">
          <label for="rec-amount">金額</label>
          <input id="rec-amount" name="rec_amount" type="number" inputmode="decimal" min="0" step="any" class="input input-sm" value="${ctx.escapeHtml(
            rule.amount ?? ""
          )}" />
        </div>
        <div class="field">
          <span class="field-label">幣別</span>
          <button type="button" id="btn-rec-currency" class="picker-trigger picker-trigger-sm">
            <span id="rec-currency-label">${ctx.escapeHtml(
              getCurrencyLabel(selCurrency)
            )}</span>
            <span class="muted">▾</span>
          </button>
        </div>
      </div>
      <div class="field" style="margin-top:8px;">
        <span class="field-label">支付工具</span>
        <button type="button" id="btn-rec-inst" class="picker-trigger picker-trigger-sm">
          <span id="rec-inst-label">${ctx.escapeHtml(getInstDisplay(selCardId))}</span>
          <span class="muted">▾</span>
        </button>
      </div>
      <div class="form-row-2" style="margin-top:8px;">
        <div class="field">
          <span class="field-label">重複頻率</span>
          <button type="button" id="btn-rec-unit" class="picker-trigger picker-trigger-sm">
            <span id="rec-unit-label">${ctx.escapeHtml(
              unitLabelMap[selUnit] || "每月"
            )}</span>
            <span class="muted">▾</span>
          </button>
        </div>
        <div class="field">
          <label for="rec-interval" id="rec-interval-label">${ctx.escapeHtml(
            intervalLabelMap[selUnit] || "每幾月"
          )}</label>
          <input id="rec-interval" name="rec_interval" type="number" inputmode="numeric" min="1" step="1" class="input input-sm" value="${ctx.escapeHtml(
            rule.freq_interval ?? 1
          )}" />
        </div>
      </div>
      <div class="form-row-2" style="margin-top:8px;">
        <div class="field">
          <label for="rec-next-date">下次執行日</label>
          <input id="rec-next-date" name="rec_next_date" type="date" class="input input-sm" value="${ctx.escapeHtml(
            rule.next_run_date || ctx.todayIso()
          )}" />
        </div>
        <div class="field">
          <label for="rec-total-count">重複次數</label>
          <input id="rec-total-count" name="rec_total_count" type="number" inputmode="numeric" min="1" step="1" class="input input-sm" placeholder="持續" value="${ctx.escapeHtml(
            rule.total_occurrences ?? ""
          )}" />
        </div>
      </div>
      <div class="field" style="margin-top:8px;">
        <label for="rec-note">備註</label>
        <input id="rec-note" name="rec_note" type="text" class="input input-sm" value="${ctx.escapeHtml(
          rule.note || ""
        )}" />
      </div>
      <div class="edit-tx-secondary-bar">
        <button type="button" id="btn-rec-delete" class="btn btn-xs btn-danger">刪除排程</button>
        <button type="button" id="btn-rec-toggle-status" class="btn btn-xs">${
          isPaused ? "恢復" : "暫停"
        }</button>
      </div>
    `,
    onMount: (bodyEl) => {
      bodyEl
        .querySelector("#btn-rec-category")
        ?.addEventListener("click", () => {
          ctx.openPickerModal({
            title: "選擇消費分類",
            options: getSettingsCategoryPickerOptions(ctx),
            selectedValue: selCategory,
            layout: "grid4",
            onSelect: (val) => {
              selCategory = val;
              const el = bodyEl.querySelector("#rec-category-label");
              if (el) el.textContent = val;
            },
          });
        });

      bodyEl
        .querySelector("#btn-rec-currency")
        ?.addEventListener("click", () => {
          ctx.openPickerModal({
            title: "選擇幣別",
            options: CURRENCIES.map((c) => ({
              value: c,
              label: getCurrencyLabel(c),
            })),
            selectedValue: selCurrency,
            onSelect: (val) => {
              selCurrency = val;
              const el = bodyEl.querySelector("#rec-currency-label");
              if (el) el.textContent = getCurrencyLabel(val);
            },
          });
        });

      bodyEl.querySelector("#btn-rec-inst")?.addEventListener("click", () => {
        ctx.openPickerModal({
          title: "選擇支付工具",
          options: instPickerOpts,
          selectedValue: selCardId,
          onSelect: (val) => {
            selCardId = val;
            const el = bodyEl.querySelector("#rec-inst-label");
            if (el) el.textContent = getInstDisplay(val);
          },
        });
      });

      bodyEl.querySelector("#btn-rec-unit")?.addEventListener("click", () => {
        ctx.openPickerModal({
          title: "重複頻率",
          options: [
            { value: "day", label: "每天" },
            { value: "week", label: "每週" },
            { value: "month", label: "每月" },
            { value: "year", label: "每年" },
          ],
          selectedValue: selUnit,
          onSelect: (val) => {
            selUnit = val;
            const uEl = bodyEl.querySelector("#rec-unit-label");
            if (uEl) uEl.textContent = unitLabelMap[val] || "每月";
            const iEl = bodyEl.querySelector("#rec-interval-label");
            if (iEl) iEl.textContent = intervalLabelMap[val] || "每幾月";
          },
        });
      });

      bodyEl
        .querySelector("#btn-rec-delete")
        ?.addEventListener("click", async () => {
          const nextList = getRecurringRulesList(ctx).filter(
            (r) => r.rule_id !== rule.rule_id
          );
          await setAppState(ctx.db, "recurring_rules", nextList);
          ctx.closeModal();
          await ctx.reloadState();
          ctx.renderActiveTab();
          ctx.showToast("已刪除定期排程（保留已記歷史交易）");
        });

      bodyEl
        .querySelector("#btn-rec-toggle-status")
        ?.addEventListener("click", async () => {
          const nextStatus = rule.status === "paused" ? "active" : "paused";
          const nextList = getRecurringRulesList(ctx).map((r) =>
            r.rule_id === rule.rule_id
              ? { ...r, status: nextStatus, updated_at: new Date().toISOString() }
              : r
          );
          await setAppState(ctx.db, "recurring_rules", nextList);
          ctx.closeModal();
          await ctx.reloadState();
          ctx.renderActiveTab();
          ctx.showToast(
            nextStatus === "paused" ? "已暫停定期排程" : "已恢復定期排程"
          );
        });
    },
    actions: [
      { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
      {
        label: "儲存",
        className: "btn btn-primary",
        onClick: async () => {
          const merchant =
            document.getElementById("rec-merchant")?.value?.trim() || "";
          const amount = Number(document.getElementById("rec-amount")?.value);
          if (!(amount > 0)) {
            ctx.showToast("金額必須大於 0");
            return;
          }
          const interval = Math.max(
            1,
            Math.floor(Number(document.getElementById("rec-interval")?.value) || 1)
          );
          const nextDate =
            document.getElementById("rec-next-date")?.value?.trim() ||
            rule.next_run_date ||
            ctx.todayIso();
          const rawTotal =
            document.getElementById("rec-total-count")?.value?.trim() || "";
          const totalOcc =
            rawTotal !== "" ? Math.max(1, Math.floor(Number(rawTotal) || 1)) : null;
          const note =
            document.getElementById("rec-note")?.value?.trim() || null;

          const isCash = selCardId === "__CASH__";
          const nextCard = isCash ? null : ctx.cardsById[selCardId] || null;
          const scheduleChanged =
            nextDate !== rule.next_run_date ||
            selUnit !== rule.freq_unit ||
            interval !== (rule.freq_interval || 1);

          const nextStatus =
            rule.status === "completed" &&
            (totalOcc === null || (rule.executed_count || 0) < totalOcc)
              ? "active"
              : rule.status;

          const updatedRule = {
            ...rule,
            status: nextStatus,
            merchant,
            expense_category: selCategory,
            amount,
            currency: selCurrency,
            payment_instrument_type: isCash
              ? "cash"
              : nextCard?.card_type === "debit"
              ? "debit_card"
              : "credit_card",
            card_id: isCash ? null : selCardId,
            payment_channel: isCash ? "現金" : rule.payment_channel || "實體卡",
            freq_unit: selUnit,
            freq_interval: interval,
            next_run_date: nextDate,
            anchor_date: scheduleChanged ? nextDate : rule.anchor_date || nextDate,
            anchor_step: scheduleChanged ? 0 : rule.anchor_step ?? rule.executed_count ?? 0,
            total_occurrences: totalOcc,
            note,
            updated_at: new Date().toISOString(),
          };
          const nextList = getRecurringRulesList(ctx).map((r) =>
            r.rule_id === rule.rule_id ? updatedRule : r
          );
          await setAppState(ctx.db, "recurring_rules", nextList);
          ctx.closeModal();
          await ctx.reloadState();
          ctx.renderActiveTab();
          ctx.showToast("已更新定期消費排程");
        },
      },
    ],
  });
}

export function renderSettingsTab(container, ctx) {
  const today = ctx.todayIso();
  const curYear = today.slice(0, 4);
  const curMonth = today.slice(5, 7);
  const report = ctx.appState.last_migration_report || null;
  const importedAt = ctx.appState.last_seed_import_at || null;
  const counts = Object.fromEntries(
    STORE_NAMES.map((name) => [name, (ctx.rawStores[name] || []).length])
  );

  const banksList = Object.values(ctx.banksById);
  const creditBanks = banksList
    .filter((b) => b && Number(b.credit_limit) > 0)
    .sort((a, b) => Number(b.credit_limit) - Number(a.credit_limit));
  const noCardBanks = banksList
    .filter((b) => b && !(Number(b.credit_limit) > 0))
    .sort((a, b) =>
      String(a.bank_code || "").localeCompare(String(b.bank_code || ""))
    );
  const totalLimitTwd = creditBanks.reduce(
    (sum, b) => sum + Number(b.credit_limit || 0),
    0
  );
  const totalWan = Math.round((totalLimitTwd / 10000) * 10) / 10;
  const vipOptionsByBank = collectVipOptionsByBank(ctx);

  const eTickets = Object.values(ctx.subAccountsById).filter(
    (s) => s && s.type === "e_ticket"
  );
  const activeTickets = sortTicketsByBrandAndName(
    eTickets.filter((t) => t.status !== "closed"),
    ctx.ticketBrandOrder
  );
  const closedTickets = sortTicketsByBrandAndName(
    eTickets.filter((t) => t.status === "closed"),
    ctx.ticketBrandOrder
  );
  const passthroughs = Object.values(ctx.subAccountsById).filter(
    (s) => s && s.type === "pass_through_bill"
  );
  const projects = Object.values(ctx.projectsById);
  const activeProjects = projects.filter((p) => p && !p.is_archived);
  const travelLock = ctx.appState.travel_project_lock || {
    enabled: false,
    project_id: "",
  };
  const activeCards = Object.values(ctx.cardsById).filter(
    (c) => c && c.status === "active"
  );

  const calYears = Array.from(
    new Set([...Object.keys(ctx.twCalendarOverrides || {}), curYear])
  ).sort();
  if (!settingsState.calYear || !calYears.includes(settingsState.calYear)) {
    settingsState.calYear = calYears.includes(curYear)
      ? curYear
      : calYears[0] || "2026";
  }
  const activeCalEntry = ctx.twCalendarOverrides?.[settingsState.calYear] || {
    holidays: [],
    makeup_workdays: [],
  };

  const isAccOpen = (key) => (settingsState.openAccordions.has(key) ? "open" : "");
  const reviewCount = report?.rules_needing_review?.length || 0;
  const warnCount = report?.data_quality_warnings?.length || 0;
  const hasCalDefaultForYear = Boolean(
    DEFAULT_TW_CALENDAR_OVERRIDES[settingsState.calYear]
  );
  const travelLockPid = travelLock.enabled ? travelLock.project_id || "" : "";
  const travelLockProj = travelLockPid ? ctx.projectsById[travelLockPid] : null;
  const travelLockLabel = travelLockProj
    ? `${travelLockProj.name}（${travelLockProj.default_currency}）`
    : "（不鎖定／一般日常記帳）";
  const foreignCurrencies = CURRENCIES.filter((c) => c !== "TWD");
  if (!foreignCurrencies.includes(settingsState.newProjCur)) {
    settingsState.newProjCur = foreignCurrencies[0] || "JPY";
  }

  container.innerHTML = `
    ${renderSafeSection(ctx, "年度檢視提醒", () => renderAnnualReviewBanner(ctx))}

    <!-- ① 切換卡今日方案（預設展開） -->
    <details class="accordion card" data-acc="switch" ${isAccOpen("switch")}>
      <summary class="acc-summary">
        <span>① 切換卡今日方案</span>
      </summary>
      <div class="acc-body">
        ${renderSafeSection(ctx, "① 切換卡今日方案", () => renderSwitchGroupsHtml(ctx))}
      </div>
    </details>

    <!-- ② YYYY年MM月 活動登錄看板（預設展開） -->
    <details class="accordion card" data-acc="reg" ${isAccOpen("reg")}>
      <summary class="acc-summary">
        <span>② ${ctx.escapeHtml(curYear)}年${ctx.escapeHtml(curMonth)}月 活動登錄看板</span>
      </summary>
      <div class="acc-body">
        ${renderSafeSection(ctx, "② 活動登錄看板", () => renderRegistrationBoard(ctx))}
      </div>
    </details>

    <!-- ③ 定期消費管理（預設收合） -->
    <details class="accordion card" data-acc="recurring" ${isAccOpen("recurring")}>
      <summary class="acc-summary">
        <span>③ 定期消費管理（${getRecurringRulesList(ctx).length} 項）</span>
      </summary>
      <div class="acc-body">
        ${renderSafeSection(ctx, "③ 定期消費管理", () => renderRecurringManagement(ctx))}
      </div>
    </details>

    <!-- ④ 卡片管理（預設收合） -->
    <details class="accordion card" data-acc="cards_rules" ${isAccOpen("cards_rules")}>
      <summary class="acc-summary">
        <span>④ 卡片管理（${activeCards.length} 張）</span>
      </summary>
      <div class="acc-body">
        ${renderSafeSection(ctx, "④ 卡片管理", () => renderCardCentricManagement(ctx))}
      </div>
    </details>

    <!-- ⑤ 電子票證管理（2 態：uninitialized | tracked，依悠遊卡→iCASH→一卡通排序，預設收合） -->
    <details class="accordion card" data-acc="tickets" ${isAccOpen("tickets")}>
      <summary class="acc-summary">
        <span>⑤ 電子票證管理（${activeTickets.filter((t) => t.is_enabled).length}/${activeTickets.length} 已啟用）</span>
      </summary>
      <div class="acc-body">
        ${renderSafeSection(ctx, "⑤ 電子票證管理", () => `
        ${
          activeTickets.length === 0
            ? `<div class="muted">尚無有效電子票證。</div>`
            : activeTickets
                .map((t) => {
                  const idSafe = ctx.escapeHtml(t.sub_account_id);
                  const bal = ctx.ledger.subAccountBalances[t.sub_account_id];
                  const balText =
                    bal !== null && bal !== undefined
                      ? `NT$ ${ctx.fmtNum(bal)}`
                      : "尚未設定";
                  const pinSlotHtml = t.is_enabled
                    ? `<span class="ticket-pin-slot">
                        <button type="button" class="btn btn-xs ${
                          t.is_pinned ? "btn-primary" : ""
                        }" data-toggle-ticket-pin="${idSafe}" aria-label="釘選 ${ctx.escapeHtml(
                        t.name
                      )}">📌</button>
                      </span>`
                    : `<span class="ticket-pin-slot" aria-hidden="true"></span>`;
                  return `
                    <div class="list-row" style="padding:5px 0;">
                      <div style="display:flex;align-items:center;gap:6px;min-width:0;">
                        ${pinSlotHtml}
                        <strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${ctx.escapeHtml(
                          t.name
                        )}</strong>
                      </div>
                      <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                        ${
                          t.is_enabled
                            ? `<span style="font-size:12px;font-weight:700;white-space:nowrap;">${balText}</span>`
                            : ""
                        }
                        <button type="button" class="btn btn-xs" data-maintain-ticket="${idSafe}" aria-label="維護 ${ctx.escapeHtml(
                    t.name
                  )}">✏️</button>
                      </div>
                    </div>`;
                })
                .join("")
        }
        ${
          closedTickets.length > 0
            ? `<details class="reg-group" style="margin-top:8px;">
                <summary style="cursor:pointer;font-size:12px;font-weight:700;color:var(--muted);">
                  停用票證（母卡已停卡，${closedTickets.length} 張）
                </summary>
                <div style="margin-top:6px;">
                  ${closedTickets
                    .map(
                      (t) =>
                        `<div class="list-row" style="padding:4px 0;"><span class="muted">${ctx.escapeHtml(
                          t.name
                        )}</span><span class="pill pill-danger">已停卡</span></div>`
                    )
                    .join("")}
                </div>
              </details>`
            : ""
        }
        <details class="reg-group" style="margin-top:8px;">
          <summary style="cursor:pointer;font-size:12px;font-weight:700;color:var(--text);">
            票證加值規則設定
          </summary>
          <div style="margin-top:8px;">
            ${TICKET_BRANDS.map((brand) => {
              const sample =
                activeTickets.find((t) => t.ticket_brand === brand.key) ||
                eTickets.find((t) => t.ticket_brand === brand.key) ||
                DEFAULT_TICKET_LIMITS;
              const bSlug = brand.key.replace(/[^a-zA-Z0-9]/g, "_");
              return `
                <div class="reg-group">
                  <div class="card-header" style="margin-bottom:4px;">
                    <strong>${ctx.escapeHtml(brand.label)}</strong>
                    <button type="button" class="btn btn-xs btn-soft" data-save-brand="${ctx.escapeHtml(
                      brand.key
                    )}">套用至同品牌</button>
                  </div>
                  <div class="form-row-2">
                    <div class="field">
                      <label for="br-max-${bSlug}">儲值餘額上限</label>
                      <input id="br-max-${bSlug}" name="br_max_${bSlug}" type="number" class="input input-sm" value="${
                sample.max_balance ?? DEFAULT_TICKET_LIMITS.max_balance
              }" />
                    </div>
                    <div class="field">
                      <label for="br-day-${bSlug}">每日加值上限</label>
                      <input id="br-day-${bSlug}" name="br_day_${bSlug}" type="number" class="input input-sm" value="${
                sample.daily_auto_topup_limit ??
                sample.max_topup_per_day ??
                DEFAULT_TICKET_LIMITS.daily_auto_topup_limit
              }" />
                    </div>
                    <div class="field">
                      <label for="br-gen-${bSlug}">單次一般上限</label>
                      <input id="br-gen-${bSlug}" name="br_gen_${bSlug}" type="number" class="input input-sm" value="${
                sample.single_general_limit ??
                sample.max_topup_per_tx_general ??
                DEFAULT_TICKET_LIMITS.single_general_limit
              }" />
                    </div>
                    <div class="field">
                      <label for="br-spc-${bSlug}">單次規費/運輸上限</label>
                      <input id="br-spc-${bSlug}" name="br_spc_${bSlug}" type="number" class="input input-sm" value="${
                sample.single_fee_transit_limit ??
                sample.max_topup_per_tx_special ??
                DEFAULT_TICKET_LIMITS.single_fee_transit_limit
              }" />
                    </div>
                  </div>
                </div>`;
            }).join("")}
          </div>
        </details>
        `)}
      </div>
    </details>

    <!-- ⑥ 銀行管理（移至電子票證管理下方，預設收合） -->
    <details class="accordion card" data-acc="banks" ${isAccOpen("banks")}>
      <summary class="acc-summary">
        <span>⑥ 銀行管理（${creditBanks.length}家，額度共${ctx.fmtNum(
    totalWan
  )}萬）</span>
      </summary>
      <div class="acc-body">
        ${renderSafeSection(ctx, "⑥ 銀行管理", () => `
        <div class="btn-row-right" style="margin-bottom:6px;">
          <button type="button" class="btn btn-xs btn-soft" id="btn-add-bank-modal">+ 新增銀行</button>
        </div>
        ${
          creditBanks.length === 0
            ? `<div class="muted">尚無已設信用卡額度之銀行。</div>`
            : creditBanks
                .map(
                  (b) => `
                <div class="list-row">
                  <div style="min-width:0;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    <strong>${ctx.escapeHtml(b.name)}</strong>
                    ${
                      b.vip_tier
                        ? `<span class="pill pill-accent">${ctx.escapeHtml(
                            b.vip_tier
                          )}</span>`
                        : ""
                    }
                  </div>
                  <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                    <span>NT$ ${ctx.fmtNum(b.credit_limit)}</span>
                    <button type="button" class="btn btn-xs" data-edit-bank="${ctx.escapeHtml(
                      b.bank_id
                    )}" aria-label="編輯 ${ctx.escapeHtml(b.name)}">✏️</button>
                  </div>
                </div>`
                )
                .join("")
        }
        ${
          noCardBanks.length > 0
            ? `<details class="reg-group" style="margin-top:10px;">
                <summary style="cursor:pointer;font-size:12px;font-weight:700;color:var(--muted);">
                  無卡帳戶（${noCardBanks.length}家）
                </summary>
                <div style="margin-top:6px;">
                  ${noCardBanks
                    .map(
                      (b) => `
                    <div class="list-row" style="padding:4px 0;">
                      <span class="muted">${ctx.escapeHtml(b.name)}</span>
                      <button type="button" class="btn btn-xs" data-edit-bank="${ctx.escapeHtml(
                        b.bank_id
                      )}" aria-label="編輯 ${ctx.escapeHtml(b.name)}">✏️</button>
                    </div>`
                    )
                    .join("")}
                </div>
              </details>`
            : ""
        }
        `)}
      </div>
    </details>

    <!-- ⑦ 旅遊專案與外幣匯率（預設收合） -->
    <details class="accordion card" data-acc="fx_proj" ${isAccOpen("fx_proj")}>
      <summary class="acc-summary">
        <span>⑦ 旅遊專案與外幣匯率</span>
      </summary>
      <div class="acc-body">
        ${renderSafeSection(ctx, "⑦ 旅遊專案與外幣匯率", () => `
        <div class="section-title" style="margin-top:0;">
          <span>✈️ 旅遊專案鎖定</span>
        </div>
        <div style="display:flex;gap:6px;align-items:center;margin-bottom:8px;">
          <button type="button" id="btn-settings-travel-lock" class="picker-trigger picker-trigger-sm" style="flex:1;" data-value="${ctx.escapeHtml(
            travelLockPid
          )}">
            <span>${ctx.escapeHtml(travelLockLabel)}</span>
            <span class="picker-caret">▾</span>
          </button>
          <button type="button" class="btn btn-xs btn-primary" id="btn-save-travel-lock">套用鎖定</button>
          ${
            travelLock.enabled
              ? `<button type="button" class="btn btn-xs" id="btn-clear-travel-lock">解除</button>`
              : ""
          }
        </div>
        <div class="form-row-2">
          <div class="field">
            <label for="new-proj-name">新增專案</label>
            <input id="new-proj-name" name="new_proj_name" type="text" class="input input-sm" placeholder="例：2030復活島" />
          </div>
          <div class="field">
            <span class="field-label">預設外幣</span>
            <button type="button" id="btn-new-proj-cur" class="picker-trigger picker-trigger-sm">
              <span>${ctx.escapeHtml(getCurrencyLabel(settingsState.newProjCur))}</span>
              <span class="picker-caret">▾</span>
            </button>
          </div>
        </div>
        <div class="btn-row-right" style="margin-top:8px;">
          <button type="button" class="btn btn-xs btn-soft" id="btn-add-project">建立專案</button>
        </div>
        ${projects
          .map(
            (p) => `
          <div class="list-row">
            <span><strong>${ctx.escapeHtml(p.name)}</strong> <span class="pill">${ctx.escapeHtml(
              p.default_currency
            )}</span></span>
            <button type="button" class="btn btn-xs" data-archive-proj="${ctx.escapeHtml(
              p.project_id
            )}">${p.is_archived ? "解除封存" : "封存"}</button>
          </div>`
          )
          .join("")}

        <div class="section-title" style="border-top:1px solid var(--border);padding-top:8px;">
          <span>外幣匯率</span>
        </div>
        <div class="fx-grid-3">
          ${CURRENCIES.filter((c) => c !== "TWD")
            .map(
              (cur) => `
            <div class="field">
              <label for="fx-${cur}">${ctx.escapeHtml(getCurrencyLabel(cur))}</label>
              <input id="fx-${cur}" name="fx_${cur}" type="number" step="0.0001" class="input input-sm" value="${
                ctx.fxRates[cur] ?? DEFAULT_FX_RATES[cur] ?? 1
              }" />
            </div>`
            )
            .join("")}
        </div>
        <div class="btn-row-right" style="margin-top:8px;">
          <button type="button" class="btn btn-primary btn-xs" id="btn-save-fx">儲存匯率</button>
        </div>
        `)}
      </div>
    </details>

    <!-- ⑧ 過渡用帳戶（預設收合） -->
    <details class="accordion card" data-acc="passthrough" ${isAccOpen("passthrough")}>
      <summary class="acc-summary">
        <span>⑧ 過渡用帳戶（${passthroughs.length} 個）</span>
      </summary>
      <div class="acc-body">
        ${renderSafeSection(ctx, "⑧ 過渡用帳戶", () => `
        <div style="display:flex;gap:6px;align-items:end;">
          <div class="field" style="flex:1;">
            <label for="new-pt-name">新增過渡帳戶名稱</label>
            <input id="new-pt-name" name="new_pt_name" type="text" class="input input-sm" placeholder="電信帳單代收" />
          </div>
          <button type="button" class="btn btn-xs btn-soft" id="btn-add-pt">新增帳戶</button>
        </div>
        ${
          passthroughs.length === 0
            ? `<div class="muted" style="margin-top:6px;">尚未建立過渡用帳戶。</div>`
            : passthroughs
                .map(
                  (p) => `
                  <div class="list-row">
                    <strong>${ctx.escapeHtml(p.name)}</strong>
                    <span class="muted">NT$${ctx.fmtNum(
                      ctx.ledger.subAccountBalances[p.sub_account_id] ?? 0
                    )}</span>
                  </div>`
                )
                .join("")
        }
        `)}
      </div>
    </details>

    <!-- ⑨ 台灣國定假日與補班日（預設收合） -->
    <details class="accordion card" data-acc="tw_cal" ${isAccOpen("tw_cal")}>
      <summary class="acc-summary">
        <span>⑨ 台灣國定假日與補班日</span>
      </summary>
      <div class="acc-body">
        ${renderSafeSection(ctx, "⑨ 台灣國定假日與補班日", () => `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
          <span class="muted">供假日回饋規則判定使用</span>
          ${
            hasCalDefaultForYear
              ? `<button type="button" class="btn btn-xs" id="btn-reset-cal">還原 ${ctx.escapeHtml(
                  settingsState.calYear
                )} 預設</button>`
              : ""
          }
        </div>
        <div class="form-row-2" style="align-items:end;">
          <div class="field">
            <span class="field-label">檢視／編輯年份</span>
            <button type="button" id="btn-cal-year-pick" class="picker-trigger picker-trigger-sm">
              <span>${ctx.escapeHtml(settingsState.calYear)} 年</span>
              <span class="picker-caret">▾</span>
            </button>
          </div>
          <div style="display:flex;gap:4px;align-items:end;">
            <div class="field" style="flex:1;">
              <label for="cal-new-year">新增年份</label>
              <input id="cal-new-year" name="cal_new_year" type="number" class="input input-sm" placeholder="2028" />
            </div>
            <button type="button" class="btn btn-xs btn-soft" id="btn-add-cal-year">切換</button>
          </div>
        </div>
        <div class="field" style="margin-top:6px;">
          <label for="cal-holidays">國定假日日期（YYYY-MM-DD，逗號或換行分隔）</label>
          <textarea id="cal-holidays" name="cal_holidays" rows="3" class="input textarea-sm">${ctx.escapeHtml(
            (activeCalEntry.holidays || []).join(", ")
          )}</textarea>
        </div>
        <div class="field" style="margin-top:6px;">
          <label for="cal-makeups">週六補班日（視為平日，YYYY-MM-DD，逗號或換行分隔）</label>
          <textarea id="cal-makeups" name="cal_makeups" rows="2" class="input textarea-sm">${ctx.escapeHtml(
            (activeCalEntry.makeup_workdays || []).join(", ")
          )}</textarea>
        </div>
        <div class="btn-row-right" style="margin-top:8px;">
          <button type="button" class="btn btn-primary btn-xs" id="btn-save-cal">儲存 ${ctx.escapeHtml(
            settingsState.calYear
          )} 年行事曆</button>
        </div>
        `)}
      </div>
    </details>

    <!-- ⑩ 匯入／備份與系統資訊（預設收合） -->
    <details class="accordion card" data-acc="backup_sys" ${isAccOpen("backup_sys")}>
      <summary class="acc-summary">
        <span>⑩ 匯入／備份與系統資訊</span>
      </summary>
      <div class="acc-body">
        ${renderSafeSection(ctx, "⑩ 匯入／備份與系統資訊", () => `
        <div class="sys-summary-bar">
          <div class="sys-stats-chips">
            <span class="sys-stat-chip">銀行 <strong>${counts.banks ?? 0}</strong></span>
            <span class="sys-stat-chip">卡片 <strong>${counts.cards ?? 0}</strong></span>
            <span class="sys-stat-chip">規則 <strong>${counts.rules ?? 0}</strong></span>
            <span class="sys-stat-chip">票證與帳戶 <strong>${counts.sub_accounts ?? 0}</strong></span>
            <span class="sys-stat-chip">交易 <strong>${counts.transactions ?? 0}</strong></span>
            <span class="sys-stat-chip">分期 <strong>${counts.installment_plans ?? 0}</strong></span>
            <span class="sys-stat-chip">登錄 <strong>${counts.rule_registrations ?? 0}</strong></span>
          </div>
          <div class="sys-runtime-meta">
            <span class="sys-meta-item">App v${ctx.escapeHtml(APP_VERSION)}</span>
            <span class="sys-meta-item">DB v${ctx.db?.version || "--"}</span>
            <span class="sys-meta-item">${ctx.isOnline ? "在線" : "離線"}</span>
            <span class="sys-meta-item">啟動 ${ctx.bootMs} ms</span>
            <span class="sys-meta-item">${isFirebaseConfigured() ? "Firebase 已設" : "純本機離線"}</span>
          </div>
        </div>

        <input class="file-input-hidden" type="file" id="input-restore-file" name="input_restore_file" accept=".json,application/json" />
        <input class="file-input-hidden" type="file" id="input-seed-file" name="input_seed_file" accept=".json,application/json" />
        <div class="sys-action-grid">
          <button type="button" class="btn btn-primary btn-sm" id="btn-export-json">匯出 JSON 備份</button>
          <label class="btn btn-sm" for="input-restore-file">從 JSON 還原</label>
          <button type="button" class="btn btn-sm" id="btn-export-csv">匯出 CSV ▾</button>
          <label class="btn btn-sm" for="input-seed-file">匯入 seed.json</label>
        </div>

        <details class="sys-audit-details" id="sys-audit-details" ${
          settingsState.auditOpen ? "open" : ""
        }>
          <summary class="sys-audit-summary">
            <span>${
              report
                ? `Seed 遷移稽核 · ${reviewCount} 待複核 / ${warnCount} 警示`
                : "Seed 遷移稽核 · 尚未匯入"
            }</span>
            <span class="sys-audit-arrow" aria-hidden="true">${
              settingsState.auditOpen ? "▾" : "▸"
            }</span>
          </summary>
          <div class="sys-audit-body">
            ${renderMigrationReportHtml(ctx, report, importedAt)}
          </div>
        </details>
        `)}
      </div>
    </details>
  `;

  // Preserve open state of accordions across re-renders
  container.querySelectorAll("details.accordion[data-acc]").forEach((det) => {
    det.addEventListener("toggle", () => {
      const key = det.getAttribute("data-acc");
      if (det.open) settingsState.openAccordions.add(key);
      else settingsState.openAccordions.delete(key);
    });
  });

  // Preserve open state of registration groups across re-renders
  container
    .querySelectorAll("details[data-reg-group-key]")
    .forEach((det) => {
      det.addEventListener("toggle", () => {
        const key = det.getAttribute("data-reg-group-key");
        if (!key) return;
        if (det.open) settingsState.openRegGroups.add(key);
        else settingsState.openRegGroups.delete(key);
      });
    });

  // Bulk register all eligible items in a registration group for current period
  container.querySelectorAll("[data-reg-group-bulk-key]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const key = btn.getAttribute("data-reg-group-bulk-key");
      const grp = key ? lastBoardRegGroups.get(key) : null;
      if (!grp || !Array.isArray(grp.items)) return;

      const today = ctx.todayIso();
      const nowIso = new Date().toISOString();
      const curYear = Number(String(today).slice(0, 4)) || new Date().getFullYear();
      const toRegister = grp.items.filter(
        (x) =>
          !x.status?.eligible &&
          !x.status?.occupiedByOtherCard &&
          !x.status?.limitReached &&
          Boolean(x.status?.periodKey)
      );
      if (toRegister.length === 0) return;

      const records = toRegister.map(({ rule, targetCard, status }) => {
        const periodKey = status.periodKey;
        const yr = Number(String(periodKey).slice(0, 4)) || curYear;
        return {
          reg_id: `${rule.rule_id}__${targetCard.card_id}__${periodKey}`,
          rule_id: rule.rule_id,
          card_id: targetCard.card_id,
          bank_id: targetCard.bank_id,
          period_key: periodKey,
          year: yr,
          status: "registered",
          updated_at: nowIso,
        };
      });
      await bulkPut(ctx.db, "rule_registrations", records);

      if (Array.isArray(ctx.knownRegRuleIds)) {
        const newIds = toRegister
          .map((x) => x.rule.rule_id)
          .filter((id) => !ctx.knownRegRuleIds.includes(id));
        if (newIds.length > 0) {
          await setAppState(
            ctx.db,
            "known_reg_rule_ids",
            Array.from(new Set([...ctx.knownRegRuleIds, ...newIds]))
          );
        }
      }

      settingsState.openRegGroups.add(key);
      await ctx.reloadState();
      ctx.renderActiveTab();
      ctx.showToast(`已一次登錄「${grp.groupName}」當期 ${records.length} 項`);
    });
  });

  // ③ Recurring Expense Management
  container.querySelectorAll("[data-edit-recurring]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openRecurringEditModal(ctx, btn.getAttribute("data-edit-recurring"));
    });
  });

  // ① Registration Board & Monthly Conditions (open staged period checkbox modals)
  container.querySelectorAll("[data-board-reg-rule]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const rule = ctx.rulesById[btn.getAttribute("data-board-reg-rule")];
      const card = ctx.cardsById[btn.getAttribute("data-board-reg-card")];
      if (rule && card) {
        openRegPeriodModal(ctx, rule, card);
      }
    });
  });
  container.querySelector("#btn-ack-new-regs")?.addEventListener("click", async () => {
    const allRegIds = Object.values(ctx.rulesById)
      .filter((r) => r && r.status !== "inactive" && r.registration?.required)
      .map((r) => r.rule_id);
    await ctx.markKnownRegRuleIds(allRegIds);
    ctx.showToast("已將新增活動標記為已閱");
  });
  container.querySelectorAll("[data-monthly-cond-btn]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const condId = btn.getAttribute("data-monthly-cond-btn");
      if (condId) openMonthlyCondPeriodModal(ctx, condId);
    });
  });

  // ② Switch Group
  container.querySelectorAll("[data-switch-group-btn]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-switch-group-btn");
      const mode = btn.getAttribute("data-switch-mode");
      const current = btn.getAttribute("data-current") || "";
      const matchingCards = Object.values(ctx.cardsById).filter(
        (c) =>
          c &&
          c.status === "active" &&
          c.is_switchable &&
          (c.switch_group_id || c.card_id) === key
      );
      const grp = { key, cards: matchingCards };
      const { options } = getSwitchGroupMeta(ctx, grp);
      const seriesLabel = ctx.getSwitchGroupDisplayName(key, matchingCards);
      ctx.openPickerModal({
        title: `${seriesLabel} 方案`,
        options: [{ value: "", label: "（未指定方案）" }, ...options],
        selectedValue: current,
        onSelect: async (val) => {
          const nextMap = { ...(ctx.appState.active_switch_plans || {}) };
          if (val) nextMap[key] = val;
          else delete nextMap[key];
          await setAppState(ctx.db, "active_switch_plans", nextMap);

          if (mode === "tier" && matchingCards.length > 0) {
            await bulkPut(
              ctx.db,
              "cards",
              matchingCards.map((c) => ({
                ...c,
                card_tier_level: val || c.card_tier_level,
                revision: (c.revision || 1) + 1,
                updated_at: new Date().toISOString(),
              }))
            );
          }

          await ctx.reloadState();
          ctx.renderActiveTab();
          ctx.showToast("已更新切換卡當前選定方案");
        },
      });
    });
  });

  // ③ Travel Project Lock, Projects & FX Rates
  const travelLockBtn = container.querySelector("#btn-settings-travel-lock");
  travelLockBtn?.addEventListener("click", () => {
    const curVal = travelLockBtn.getAttribute("data-value") || "";
    const opts = [
      { value: "", label: "（不鎖定／一般日常記帳）" },
      ...activeProjects.map((p) => ({
        value: p.project_id,
        label: `${p.name}（${p.default_currency}）`,
      })),
    ];
    ctx.openPickerModal({
      title: "選擇旅遊專案",
      options: opts,
      selectedValue: curVal,
      onSelect: (val, opt) => {
        travelLockBtn.setAttribute("data-value", val);
        const span = travelLockBtn.querySelector("span");
        if (span) span.textContent = opt?.label || "（不鎖定／一般日常記帳）";
      },
    });
  });

  container
    .querySelector("#btn-save-travel-lock")
    ?.addEventListener("click", async () => {
      const pid =
        container
          .querySelector("#btn-settings-travel-lock")
          ?.getAttribute("data-value") || "";
      await setAppState(ctx.db, "travel_project_lock", {
        enabled: Boolean(pid),
        project_id: pid,
      });
      await ctx.reloadState();
      ctx.renderActiveTab();
      ctx.showToast(pid ? "已鎖定旅遊專案與預設外幣" : "已切換為無專案模式");
    });

  container
    .querySelector("#btn-clear-travel-lock")
    ?.addEventListener("click", async () => {
      await setAppState(ctx.db, "travel_project_lock", {
        enabled: false,
        project_id: "",
      });
      await ctx.reloadState();
      ctx.renderActiveTab();
      ctx.showToast("已解除旅遊專案鎖定");
    });

  const newProjCurBtn = container.querySelector("#btn-new-proj-cur");
  newProjCurBtn?.addEventListener("click", () => {
    const curOpts = foreignCurrencies.map((c) => ({
      value: c,
      label: getCurrencyLabel(c),
    }));
    ctx.openPickerModal({
      title: "選擇預設外幣",
      options: curOpts,
      selectedValue: settingsState.newProjCur,
      onSelect: (val, opt) => {
        settingsState.newProjCur = val;
        const span = newProjCurBtn.querySelector("span");
        if (span) span.textContent = opt?.label || val;
      },
    });
  });

  container
    .querySelector("#btn-add-project")
    ?.addEventListener("click", async () => {
      const name = container.querySelector("#new-proj-name")?.value?.trim();
      const cur = settingsState.newProjCur || "JPY";
      if (!name) {
        ctx.showToast("請輸入專案名稱");
        return;
      }
      await put(ctx.db, "projects", {
        project_id: generateId("proj"),
        name,
        default_currency: cur,
        is_archived: false,
        created_at: new Date().toISOString(),
      });
      await ctx.reloadState();
      ctx.renderActiveTab();
      ctx.showToast(`已建立旅遊專案「${name}」`);
    });

  container.querySelectorAll("[data-archive-proj]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const pid = btn.getAttribute("data-archive-proj");
      const proj = ctx.projectsById[pid];
      if (!proj) return;
      await put(ctx.db, "projects", { ...proj, is_archived: !proj.is_archived });
      await ctx.reloadState();
      ctx.renderActiveTab();
    });
  });

  container.querySelector("#btn-save-fx")?.addEventListener("click", async () => {
    const custom = { TWD: 1, policy_source: "user_custom" };
    for (const cur of CURRENCIES.filter((c) => c !== "TWD")) {
      const val = Number(container.querySelector(`#fx-${cur}`)?.value);
      if (!(val > 0)) {
        ctx.showToast(`${cur} 匯率必須大於 0`);
        return;
      }
      custom[cur] = val;
    }
    await setAppState(ctx.db, "custom_fx_rates", custom);
    await ctx.reloadState();
    ctx.showToast("已儲存匯率");
  });

  // ④ E-Ticket Management (unified plain-language maintenance modal + icon pin)
  container.querySelectorAll("[data-maintain-ticket]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sub = ctx.subAccountsById[btn.getAttribute("data-maintain-ticket")];
      if (sub) openSettingsTicketMaintainModal(ctx, sub);
    });
  });

  container.querySelectorAll("[data-toggle-ticket-pin]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const subId = btn.getAttribute("data-toggle-ticket-pin");
      const sub = ctx.subAccountsById[subId];
      if (!sub || !sub.is_enabled) return;
      const nextPinned = !Boolean(sub.is_pinned);
      await put(ctx.db, "sub_accounts", {
        ...sub,
        is_pinned: nextPinned,
        revision: (sub.revision || 1) + 1,
        updated_at: new Date().toISOString(),
      });
      await ctx.reloadState();
      ctx.renderActiveTab();
      ctx.showToast(nextPinned ? "已釘選至首頁快捷列" : "已取消票證釘選");
    });
  });

  container.querySelectorAll("[data-save-brand]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const brandKey = btn.getAttribute("data-save-brand");
      const bSlug = brandKey.replace(/[^a-zA-Z0-9]/g, "_");
      const maxBal = Number(container.querySelector(`#br-max-${bSlug}`)?.value);
      const dayLim = Number(container.querySelector(`#br-day-${bSlug}`)?.value);
      const genLim = Number(container.querySelector(`#br-gen-${bSlug}`)?.value);
      const spcLim = Number(container.querySelector(`#br-spc-${bSlug}`)?.value);
      const matching = eTickets.filter((t) => t.ticket_brand === brandKey);
      if (matching.length === 0) {
        ctx.showToast(`目前無「${brandKey}」票證子帳戶`);
        return;
      }
      const nowIso = new Date().toISOString();
      const updatedList = matching.map((t) => ({
        ...t,
        max_balance: maxBal,
        daily_auto_topup_limit: dayLim,
        single_general_limit: genLim,
        single_fee_transit_limit: spcLim,
        max_topup_per_day: dayLim,
        max_topup_per_tx_general: genLim,
        max_topup_per_tx_special: spcLim,
        policy_source: "user_custom",
        revision: (t.revision || 1) + 1,
        updated_at: nowIso,
      }));
      await bulkPut(ctx.db, "sub_accounts", updatedList);
      await ctx.reloadState();
      ctx.showToast(`已將 ${brandKey} 四項上限套用至 ${updatedList.length} 張票證`);
    });
  });

  // ⑤ TW Calendar Overrides
  container
    .querySelector("#btn-cal-year-pick")
    ?.addEventListener("click", () => {
      ctx.openPickerModal({
        title: "檢視／編輯年份",
        options: calYears.map((y) => ({ value: y, label: `${y} 年` })),
        selectedValue: settingsState.calYear,
        onSelect: (val) => {
          settingsState.calYear = val;
          ctx.renderActiveTab();
        },
      });
    });

  container
    .querySelector("#btn-add-cal-year")
    ?.addEventListener("click", () => {
      const yr = container.querySelector("#cal-new-year")?.value?.trim();
      if (!/^\d{4}$/.test(yr)) {
        ctx.showToast("請輸入 4 位數西元年（如 2028）");
        return;
      }
      settingsState.calYear = yr;
      ctx.renderActiveTab();
    });

  container.querySelector("#btn-save-cal")?.addEventListener("click", async () => {
    const parseDateTokens = (raw) =>
      Array.from(
        new Set(
          String(raw || "")
            .split(/[\s,，、;]+/)
            .map((s) => s.trim())
            .filter(Boolean)
        )
      ).sort();

    const holidays = parseDateTokens(
      container.querySelector("#cal-holidays")?.value
    );
    const makeups = parseDateTokens(
      container.querySelector("#cal-makeups")?.value
    );
    const invalid = [...holidays, ...makeups].find(
      (d) => !/^\d{4}-\d{2}-\d{2}$/.test(d)
    );
    if (invalid) {
      ctx.showToast(`日期格式錯誤：${invalid}（應為 YYYY-MM-DD）`);
      return;
    }

    const nextCal = {
      ...structuredClone(ctx.appState.tw_calendar_overrides || {}),
      [settingsState.calYear]: {
        holidays,
        makeup_workdays: makeups,
      },
    };
    await setAppState(ctx.db, "tw_calendar_overrides", nextCal);
    await ctx.reloadState();
    ctx.renderActiveTab();
    ctx.showToast(`已儲存 ${settingsState.calYear} 年台灣假日與補班行事曆`);
  });

  container.querySelector("#btn-reset-cal")?.addEventListener("click", () => {
    const yr = settingsState.calYear;
    const defEntry = DEFAULT_TW_CALENDAR_OVERRIDES[yr];
    if (!defEntry) return;
    ctx.openModal({
      title: `確認還原 ${yr} 年預設行事曆`,
      bodyHtml: `<p>確定要將 <strong>${ctx.escapeHtml(
        yr
      )} 年</strong> 的國定假日與補班日還原為系統預設值嗎？（不會影響其他年份的自訂修改）</p>`,
      actions: [
        { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
        {
          label: "確認還原",
          className: "btn btn-primary",
          onClick: async () => {
            const nextCal = {
              ...structuredClone(ctx.appState.tw_calendar_overrides || {}),
              [yr]: structuredClone(defEntry),
            };
            await setAppState(ctx.db, "tw_calendar_overrides", nextCal);
            ctx.closeModal();
            await ctx.reloadState();
            ctx.renderActiveTab();
            ctx.showToast(`已還原 ${yr} 年台灣假日與補班行事曆預設值`);
          },
        },
      ],
    });
  });

  // ⑦ Pass-Through Accounts
  container.querySelector("#btn-add-pt")?.addEventListener("click", async () => {
    const name = container.querySelector("#new-pt-name")?.value?.trim();
    if (!name) {
      ctx.showToast("請輸入過渡帳戶名稱");
      return;
    }
    await put(ctx.db, "sub_accounts", {
      sub_account_id: generateId("sub_pt"),
      type: "pass_through_bill",
      name,
      parent_card_id: null,
      balance: 0,
      is_pinned: false,
      revision: 1,
      updated_at: new Date().toISOString(),
    });
    await ctx.reloadState();
    ctx.renderActiveTab();
    ctx.showToast(`已建立過渡帳戶「${name}」`);
  });

  // ③ Card-centric maintenance, add card, paste patch & per-card pin toggle
  container.querySelector("#btn-add-card-modal")?.addEventListener("click", () => {
    openAddCardModal(ctx);
  });
  container.querySelector("#btn-paste-patch-modal")?.addEventListener("click", () => {
    openPastePatchModal(ctx);
  });

  container.querySelectorAll("[data-toggle-card-pin]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const cid = btn.getAttribute("data-toggle-card-pin");
      const curList = Array.isArray(ctx.appState.pinned_card_ids)
        ? [...ctx.appState.pinned_card_ids]
        : [];
      const idx = curList.indexOf(cid);
      if (idx >= 0) curList.splice(idx, 1);
      else curList.push(cid);
      await setAppState(ctx.db, "pinned_card_ids", curList);
      await ctx.reloadState();
      ctx.renderActiveTab();
    });
  });

  container
    .querySelector("#mgmt-card-search")
    ?.addEventListener("change", (e) => {
      settingsState.cardMgmtSearch = e.target.value;
      ctx.renderActiveTab();
    });

  container.querySelectorAll("[data-mc-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      settingsState.cardMgmtFilter = btn.getAttribute("data-mc-filter");
      ctx.renderActiveTab();
    });
  });

  container.querySelectorAll("[data-open-card]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openCardDetailModal(ctx, btn.getAttribute("data-open-card"));
    });
  });

  // ⑧ Banks modal edit & add bank
  container.querySelector("#btn-add-bank-modal")?.addEventListener("click", () => {
    openAddBankModal(ctx);
  });
  container.querySelectorAll("[data-edit-bank]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const bank = ctx.banksById[btn.getAttribute("data-edit-bank")];
      if (bank) {
        openBankEditModal(ctx, bank, vipOptionsByBank[bank.bank_id] || []);
      }
    });
  });

  // ⑨ Import / Backup / CSV
  container
    .querySelector("#input-seed-file")
    ?.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file) return;
      try {
        const rawSeed = JSON.parse(await file.text());
        const { normalized, migrationReport } = migrateSeedV2A(rawSeed);
        const isEmptyDb =
          ctx.rawStores.banks.length === 0 &&
          ctx.rawStores.cards.length === 0 &&
          ctx.rawStores.rules.length === 0;

        if (isEmptyDb) {
          await importMigratedSeed(ctx.db, normalized, migrationReport, {
            isInitialImport: true,
          });
          await ctx.reloadState();
          ctx.renderActiveTab();
          ctx.showToast(
            `初次匯入完成：銀行 ${migrationReport.counts.banks}、卡片 ${migrationReport.counts.cards}、規則 ${migrationReport.counts.rules}`
          );
          return;
        }

        const existingData = {
          banks: ctx.banksById,
          cards: ctx.cardsById,
          rules: ctx.rulesById,
          sub_accounts: ctx.subAccountsById,
          meta: ctx.seedMeta,
        };
        const previewMerged = mergeSeedPreservingCustom(existingData, normalized);
        const preserved = previewMerged.preserved || {
          manualIds: [],
          patchIds: [],
          closedCardIds: [],
        };

        const diffs = {
          banks: computeSeedDiff(ctx.banksById, previewMerged.banks, "name"),
          cards: computeSeedDiff(ctx.cardsById, previewMerged.cards, "name"),
          rules: computeSeedDiff(ctx.rulesById, previewMerged.rules, "plan_name"),
          sub_accounts: computeSeedDiff(
            ctx.subAccountsById,
            previewMerged.sub_accounts,
            "name"
          ),
        };
        const diffLines = Object.entries(diffs).map(
          ([tbl, d]) => `
          <li class="audit-item">
            <strong>${ctx.escapeHtml(STORE_LABELS[tbl] || tbl)}</strong>
            <div>新增 ${d.added.length} ｜變更 ${d.modified.length} ｜移除 ${d.removed.length}</div>
          </li>`
        );

        ctx.openModal({
          title: "確認重匯 seed.json（前後差異比對）",
          bodyHtml: `
            <p>本機已有資料。重匯將更新靜態資料並<strong>保留既有交易、專案、分期、登錄與行事曆</strong>：</p>
            <div class="callout callout-info" style="margin-bottom:8px;">
              保護機制：將保留 <strong>${
                preserved.manualIds.length
              }</strong> 筆自建（<code>manual</code>）、<strong>${
            preserved.patchIds.length
          }</strong> 筆補丁（<code>patch</code>）及 <strong>${
            preserved.closedCardIds.length
          }</strong> 張已停卡狀態（<code>closed_date</code>）。
            </div>
            <ul class="audit-list">${diffLines.join("")}</ul>
          `,
          actions: [
            { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
            {
              label: "確認套用重匯",
              className: "btn btn-primary",
              onClick: async () => {
                const res = await importMigratedSeed(
                  ctx.db,
                  normalized,
                  migrationReport,
                  { isInitialImport: false }
                );
                ctx.closeModal();
                await ctx.reloadState();
                ctx.renderActiveTab();
                const pCount =
                  (res?.preserved?.manualIds?.length || 0) +
                  (res?.preserved?.patchIds?.length || 0) +
                  (res?.preserved?.closedCardIds?.length || 0);
                ctx.showToast(
                  pCount > 0
                    ? `已完成 seed.json 重匯（已保留 ${pCount} 項自訂／停卡保護）`
                    : "已完成 seed.json 重匯"
                );
              },
            },
          ],
        });
      } catch (err) {
        ctx.showToast(`匯入失敗：${err.message}`);
      }
    });

  container
    .querySelector("#btn-export-json")
    ?.addEventListener("click", async () => {
      try {
        const payload = await exportFullBackup(ctx.db);
        const dateStr = ctx.todayIso().replace(/-/g, "");
        ctx.downloadBlob(
          `moneyblue-backup-${dateStr}.json`,
          JSON.stringify(payload, null, 2) + "\n",
          "application/json;charset=utf-8"
        );
        ctx.showToast("已匯出完整 JSON 備份");
      } catch (err) {
        ctx.showToast(`匯出失敗：${err.message}`);
      }
    });

  container
    .querySelector("#input-restore-file")
    ?.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file) return;
      try {
        const rawPayload = JSON.parse(await file.text());
        validateBackupPayload(rawPayload);
        const upgradedPayload = migrateLegacyBackupPayload(rawPayload);
        const currentBackup = await exportFullBackup(ctx.db);
        const stamp = new Date()
          .toISOString()
          .replace(/[:T-]/g, "")
          .slice(0, 14);
        ctx.downloadBlob(
          `moneyblue-pre-restore-backup-${stamp}.json`,
          JSON.stringify(currentBackup, null, 2) + "\n",
          "application/json;charset=utf-8"
        );
        await restoreFullBackup(ctx.db, upgradedPayload);
        await ctx.reloadState();
        ctx.renderActiveTab();
        ctx.showToast("已先自動備份目前資料，並完成 JSON 還原與結構升級");
      } catch (err) {
        ctx.showToast(`還原失敗：${err.message}`);
      }
    });

  const auditDet = container.querySelector("#sys-audit-details");
  auditDet?.addEventListener("toggle", () => {
    settingsState.auditOpen = Boolean(auditDet.open);
    const arrowEl = auditDet.querySelector(".sys-audit-arrow");
    if (arrowEl) arrowEl.textContent = settingsState.auditOpen ? "▾" : "▸";
  });

  container.querySelector("#btn-export-csv")?.addEventListener("click", () => {
    const csvStores = ["banks", "cards", "rules", "sub_accounts", "transactions"];
    ctx.openPickerModal({
      title: "匯出 CSV 資料表",
      options: csvStores.map((s) => ({
        value: s,
        label: STORE_LABELS[s] || s,
        sublabel: `${s}.csv`,
      })),
      onSelect: async (storeName) => {
        try {
          const rows = await getAll(ctx.db, storeName);
          const csv = toCsv(rows, CSV_COLUMNS[storeName]);
          ctx.downloadBlob(`${storeName}.csv`, csv, "text/csv;charset=utf-8");
          ctx.showToast(`已匯出 ${storeName}.csv（${rows.length} 筆）`);
        } catch (err) {
          ctx.showToast(`CSV 匯出失敗：${err.message}`);
        }
      },
    });
  });
}
