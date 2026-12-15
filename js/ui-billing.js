import {
  addMonthsToYearMonth,
  computeBankCreditUsage,
  computeRemainingInstallmentPrincipal,
  formatPeriodRangeLabel,
  resolveInstallmentEventStatus,
  summarizeAutopayGroups,
} from "./billing.js";
import {
  RULE_REGION_GROUP_ORDER,
  TICKET_BRAND_TO_TOPUP_CHANNEL,
  classifyRuleRegionGroup,
  formatCurrencyAmount,
  getRuleMaxFixedRate,
  sortTicketsByBrandAndName,
} from "./constants.js";
import {
  computeCardRulesBreakdown,
  computePeriodKey,
  computeUsedCapFromTransactions,
  evaluateRegistrationStatus,
  resolveEffectiveRuleParams,
} from "./reward-engine.js";
import { openTxActionModal, renderGroupedTxListHtml } from "./ui-entry.js";

const TX_BATCH_SIZE = 50;
let kwDebounceTimer = null;

const billingState = {
  subTab: "records", // "records" | "rewards"
  txCycle: "__ALL__",
  txInstrument: "",
  txKeyword: "",
  txVisibleCount: TX_BATCH_SIZE,
  cycleFilter: "",
  expandedCardKeys: {},
  openAccordions: new Set(["tickets", "autopay", "cards", "inst"]),
  openInstallmentPlanIds: new Set(),
};

function getCycleOptions(todayIso) {
  const y = Number(todayIso.slice(0, 4));
  const m = Number(todayIso.slice(5, 7));
  const opts = [];
  for (let delta = -1; delta <= 2; delta++) {
    const ym = addMonthsToYearMonth(y, m, delta);
    opts.push(
      `${String(ym.year).padStart(4, "0")}-${String(ym.month).padStart(2, "0")}`
    );
  }
  return opts;
}

function buildTicketAutoTopupCaps(ctx, ticket, anchorDate) {
  const card = ctx.cardsById[ticket.parent_card_id];
  if (!card || card.status !== "active") return [];
  const bank = ctx.banksById[card.bank_id] || null;
  const brandChannel = TICKET_BRAND_TO_TOPUP_CHANNEL[ticket.ticket_brand];

  const rules = Object.values(ctx.rulesById).filter(
    (r) =>
      r &&
      r.status !== "inactive" &&
      r.category === "auto_topup" &&
      (r.card_ids || []).includes(card.card_id) &&
      (!r.payment_channels?.length ||
        (brandChannel && r.payment_channels.includes(brandChannel)))
  );

  const items = [];
  for (const rule of rules) {
    const { params } = resolveEffectiveRuleParams(rule, card, bank);
    if (params.cap_amount === null || params.cap_amount === undefined) continue;
    const capPeriod = rule.cap_period || rule.reset_cycle || "unlimited";
    const periodKey = computePeriodKey(capPeriod, anchorDate, card, bank, {
      effectiveFrom: rule.effective_from,
      effectiveUntil: rule.effective_until,
    });
    const usage = computeUsedCapFromTransactions({
      rule,
      card,
      bank,
      periodKey,
      transactions: ctx.rawStores.transactions,
      cardsById: ctx.cardsById,
      fxRates: ctx.fxRates,
      projectedLedger: ctx.ledger,
    });
    const regStatus = rule.registration?.required
      ? evaluateRegistrationStatus(
          rule,
          card,
          anchorDate,
          ctx.rawStores.rule_registrations || [],
          { bank, cardsById: ctx.cardsById }
        )
      : null;
    const capAmountNum = Number(params.cap_amount);
    const rawUsed =
      params.cap_type === "reward"
        ? rule.reward_mode === "fixed_per_tx" && !usage.usedRewardTwd
          ? usage.usedFixedBonusTwd
          : usage.usedRewardTwd
        : usage.usedSpendTwd;
    const regBlocked = Boolean(
      regStatus && regStatus.required && !regStatus.eligible
    );
    const used =
      params.cap_type === "reward"
        ? regBlocked
          ? 0
          : Math.min(capAmountNum, Math.round(rawUsed))
        : Math.round(rawUsed);
    const topupUnit = Number(ticket.auto_topup_amount || 500);
    const capRate =
      params.cap_applies_to === "bonus_only"
        ? Number(params.bonus_rate ?? 0)
        : Number(params.total_rate ?? params.bonus_rate ?? 0);
    const perTopupReward =
      params.cap_type === "reward"
        ? Math.floor(topupUnit * (capRate / 100))
        : Math.floor(
            capAmountNum *
              (Number(params.total_rate ?? params.bonus_rate ?? 0) / 100)
          );
    const isSingleTopupCap =
      params.cap_type === "spend"
        ? capAmountNum <= topupUnit
        : perTopupReward > 0 && capAmountNum <= perTopupReward;
    const isReached = !regBlocked && used >= capAmountNum;
    const targetReward =
      params.cap_type === "reward" ? capAmountNum : perTopupReward;
    items.push({
      rule,
      params,
      used,
      capAmount: capAmountNum,
      regStatus,
      regBlocked,
      isSingleTopupCap,
      isReached,
      targetReward,
    });
  }
  return items;
}

function buildCardRewardSummaries(ctx, cycleKey) {
  const today = ctx.todayIso();
  const anchorDate = cycleKey ? `${cycleKey}-15` : today;
  const activeCards = Object.values(ctx.cardsById).filter(
    (c) => c && c.status === "active"
  );
  const consumedCardIds = new Set();
  const units = [];

  for (const [seriesId, series] of Object.entries(ctx.cardSeries || {})) {
    if (!series || !Array.isArray(series.card_ids)) continue;
    const memberCards = series.card_ids
      .map((cid) => ctx.cardsById[cid])
      .filter((c) => c && c.status === "active");
    if (memberCards.length === 0) continue;
    memberCards.forEach((c) => consumedCardIds.add(c.card_id));
    units.push({
      unitKey: `series_${seriesId}`,
      label: ctx.formatCardWithBank(memberCards[0].card_id, series.series_name),
      memberCards,
      primaryCard: memberCards[0],
    });
  }

  for (const card of activeCards) {
    if (consumedCardIds.has(card.card_id)) continue;
    units.push({
      unitKey: `card_${card.card_id}`,
      label: ctx.formatCardWithBank(card.card_id),
      memberCards: [card],
      primaryCard: card,
    });
  }

  const summaries = units.map((unit) => {
    const memberIdSet = new Set(unit.memberCards.map((c) => c.card_id));
    const breakdown = computeCardRulesBreakdown({
      unitCards: unit.memberCards,
      rules: ctx.rulesById,
      banksById: ctx.banksById,
      cardsById: ctx.cardsById,
      switchPlans: ctx.switchPlans,
      activeSwitchPlans: ctx.appState.active_switch_plans || {},
      transactions: ctx.rawStores.transactions,
      ruleRegistrations: ctx.rawStores.rule_registrations || [],
      monthlyConditions: ctx.monthlyConditions || {},
      twCalendarOverrides: ctx.twCalendarOverrides,
      merchantCatalog: ctx.merchantCatalog,
      merchantDisambiguation: ctx.merchantDisambiguation,
      paymentChannelBankRestrictions: ctx.paymentChannelBankRestrictions,
      fxRates: ctx.fxRates,
      anchorDate,
      capGroupLabels: ctx.capGroupLabels,
      projectedLedger: ctx.ledger,
    });

    const attachPeriodLabel = (entry) => ({
      ...entry,
      periodLabel: formatPeriodRangeLabel({
        capPeriod: entry.capPeriod,
        periodKey: entry.periodKey,
        statementDay:
          entry.card.statement_day ?? entry.bank?.default_statement_day ?? null,
        dueDay: entry.card.due_day ?? entry.bank?.default_due_day ?? null,
        anchorDate,
      }),
    });

    const sharedPools = breakdown.sharedPools.map(attachPeriodLabel);
    const ruleItems = breakdown.ruleItems.map(attachPeriodLabel);

    const maxPct = Math.max(
      0,
      ...sharedPools.map((p) => p.pct || 0),
      ...ruleItems
        .filter((it) => !it.isUnlimited && !it.isSharedPool)
        .map((it) => it.pct || 0)
    );

    const targetYm = cycleKey || today.slice(0, 7);
    let periodSpendTwd = 0;
    for (const tx of ctx.ledger.activeTransactions || []) {
      if (!tx || !memberIdSet.has(tx.card_id)) continue;
      if (
        tx.transaction_kind !== "purchase" &&
        tx.transaction_kind !== "refund" &&
        tx.transaction_kind !== "ticket_topup" &&
        tx.transaction_kind !== "bill_settlement"
      ) {
        continue;
      }
      const txYm = String(
        tx.billing_cycle_override || tx.posted_date || tx.transaction_date || ""
      ).slice(0, 7);
      if (cycleKey && txYm !== targetYm) continue;
      if (!cycleKey && txYm !== today.slice(0, 7)) continue;
      const rate = ctx.fxRates?.[tx.currency || "TWD"] ?? 1;
      periodSpendTwd += Number(tx.amount || 0) * rate;
    }

    return {
      ...unit,
      activePlanLabel: breakdown.activePlanLabel,
      sharedPools,
      ruleItems,
      maxPct,
      periodSpendTwd: Math.round(periodSpendTwd),
    };
  });

  summaries.sort((a, b) => {
    if (b.periodSpendTwd !== a.periodSpendTwd) {
      return b.periodSpendTwd - a.periodSpendTwd;
    }
    if (b.maxPct !== a.maxPct) return b.maxPct - a.maxPct;
    return a.label.localeCompare(b.label, "zh-Hant");
  });

  return summaries;
}

function getFilteredTransactions(ctx) {
  const kw = billingState.txKeyword.trim().toLowerCase();
  const cycle = billingState.txCycle;
  const inst = billingState.txInstrument;

  return [...ctx.ledger.activeTransactions]
    .filter((tx) => {
      if (!tx) return false;
      if (cycle && cycle !== "__ALL__") {
        const txYm = String(tx.transaction_date || "").slice(0, 7);
        if (txYm !== cycle && tx.billing_cycle_override !== cycle) return false;
      }
      if (inst) {
        if (inst === "__CASH__") {
          if (tx.card_id || tx.account_id) return false;
        } else if (inst.startsWith("card:")) {
          if (tx.card_id !== inst.slice(5)) return false;
        } else if (inst.startsWith("sub:")) {
          if (tx.account_id !== inst.slice(4)) return false;
        }
      }
      if (kw) {
        const cLabel = tx.card_id ? ctx.formatCardWithBank(tx.card_id) : "";
        const sLabel = tx.account_id
          ? ctx.subAccountsById[tx.account_id]?.name || ""
          : "";
        const hay = [
          cLabel,
          sLabel,
          tx.merchant || "",
          tx.note || "",
          tx.expense_category || "",
          tx.payment_channel || "",
          tx.currency || "",
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const da = String(a.transaction_date || "");
      const db = String(b.transaction_date || "");
      if (da !== db) return db.localeCompare(da);
      return String(b.created_at || "").localeCompare(String(a.created_at || ""));
    });
}

function buildBillingInstrumentOptions(ctx) {
  const activeTxs = ctx.ledger?.activeTransactions || [];
  const usedCardIds = new Set();
  const usedSubIds = new Set();
  for (const tx of activeTxs) {
    if (tx?.card_id) usedCardIds.add(tx.card_id);
    if (tx?.account_id) usedSubIds.add(tx.account_id);
  }

  const instOptions = [{ value: "", label: "全部" }];

  // 2. Credit/Debit cards grouped by bank (bank with most active cards first)
  const cardsByBankId = new Map();
  const activeCountByBankId = new Map();
  for (const card of Object.values(ctx.cardsById || {})) {
    if (!card) continue;
    const isActive = card.status === "active" && !card.is_cancelled;
    if (!isActive && !usedCardIds.has(card.card_id)) continue;
    if (isActive) {
      activeCountByBankId.set(
        card.bank_id,
        (activeCountByBankId.get(card.bank_id) || 0) + 1
      );
    }
    if (!cardsByBankId.has(card.bank_id)) cardsByBankId.set(card.bank_id, []);
    cardsByBankId.get(card.bank_id).push(card);
  }

  const sortedBankIds = Array.from(cardsByBankId.keys()).sort((a, b) => {
    const cntDiff =
      (activeCountByBankId.get(b) || 0) - (activeCountByBankId.get(a) || 0);
    if (cntDiff !== 0) return cntDiff;
    const labelA = ctx.getBankShortName(a) || a;
    const labelB = ctx.getBankShortName(b) || b;
    return labelA.localeCompare(labelB, "zh-Hant");
  });

  for (const bankId of sortedBankIds) {
    const bankGroupName = ctx.getBankShortName(bankId) || bankId || "其他銀行";
    const bankCards = cardsByBankId.get(bankId).sort((a, b) => {
      const aAct = a.status === "active" && !a.is_cancelled ? 0 : 1;
      const bAct = b.status === "active" && !b.is_cancelled ? 0 : 1;
      if (aAct !== bAct) return aAct - bAct;
      return String(a.name || "").localeCompare(String(b.name || ""), "zh-Hant");
    });
    for (const card of bankCards) {
      const inactiveHint =
        card.status !== "active" || card.is_cancelled ? "（已停卡）" : "";
      instOptions.push({
        value: `card:${card.card_id}`,
        label: `${card.name}${inactiveHint}`,
        group: bankGroupName,
      });
    }
  }

  // 3. E-tickets sorted by brand order (悠遊卡 → iCASH → 一卡通), enabled or has history
  const eligibleTickets = sortTicketsByBrandAndName(
    Object.values(ctx.subAccountsById || {}).filter(
      (s) =>
        s &&
        s.type === "e_ticket" &&
        (Boolean(s.is_enabled) || usedSubIds.has(s.sub_account_id))
    ),
    ctx.ticketBrandOrder
  );
  for (const ticket of eligibleTickets) {
    instOptions.push({
      value: `sub:${ticket.sub_account_id}`,
      label: ticket.name,
      group: ticket.ticket_brand || "電子票證",
    });
  }

  // 4. Cash & pass-through accounts
  instOptions.push({
    value: "__CASH__",
    label: "💵 現金",
    group: "現金／過渡帳戶",
  });
  const passthroughs = Object.values(ctx.subAccountsById || {})
    .filter((s) => s && s.type === "pass_through_bill")
    .sort((a, b) =>
      String(a.name || "").localeCompare(String(b.name || ""), "zh-Hant")
    );
  for (const pt of passthroughs) {
    instOptions.push({
      value: `sub:${pt.sub_account_id}`,
      label: pt.name,
      group: "現金／過渡帳戶",
    });
  }

  return instOptions;
}

function renderFilteredTxListHtml(ctx, filteredTxs) {
  const visibleCount = Math.max(TX_BATCH_SIZE, billingState.txVisibleCount);
  const visibleTxs = filteredTxs.slice(0, visibleCount);
  const remaining = Math.max(0, filteredTxs.length - visibleTxs.length);
  const listHtml = renderGroupedTxListHtml(ctx, visibleTxs, {
    actionAttr: "data-bill-tx-action",
  });
  const moreHtml =
    remaining > 0
      ? `<div style="text-align:center;margin-top:8px;">
          <button type="button" id="btn-bill-tx-more" class="btn btn-sm btn-soft" style="width:100%;">
            載入更多（尚餘 ${remaining} 筆）
          </button>
        </div>`
      : "";
  return `${listHtml}${moreHtml}`;
}

function renderRecordsSubtabHtml(ctx, today) {
  const monthSet = new Set([today.slice(0, 7)]);
  for (const tx of ctx.ledger.activeTransactions || []) {
    if (tx?.transaction_date) monthSet.add(String(tx.transaction_date).slice(0, 7));
  }
  const txMonths = Array.from(monthSet).sort((a, b) => b.localeCompare(a));

  const instOptions = buildBillingInstrumentOptions(ctx);

  const cycleLabel =
    billingState.txCycle === "__ALL__" ? "全部期間" : billingState.txCycle;
  const instLabel =
    instOptions.find((o) => o.value === billingState.txInstrument)?.label || "全部";
  const filteredTxs = getFilteredTransactions(ctx);

  return {
    txMonths,
    instOptions,
    html: `
    <div class="card">
      <div class="form-row-2">
        <div class="field">
          <span class="field-label">期間</span>
          <button type="button" id="btn-bill-tx-cycle" class="picker-trigger picker-trigger-sm" aria-label="篩選消費期間">
            <span>${ctx.escapeHtml(cycleLabel)}</span>
            <span class="muted">▾</span>
          </button>
        </div>
        <div class="field">
          <span class="field-label">支付工具</span>
          <button type="button" id="btn-bill-tx-inst" class="picker-trigger picker-trigger-sm" aria-label="篩選支付工具">
            <span>${ctx.escapeHtml(instLabel)}</span>
            <span class="muted">▾</span>
          </button>
        </div>
      </div>
      <div class="field" style="margin-top:6px;">
        <label for="bill-tx-kw">關鍵字搜尋</label>
        <input id="bill-tx-kw" name="bill_tx_kw" type="search" class="input input-sm" value="${ctx.escapeHtml(
          billingState.txKeyword
        )}" />
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <h2 class="card-title">消費明細</h2>
        <span class="pill" id="bill-tx-count">${filteredTxs.length} 筆</span>
      </div>
      <div id="bill-tx-list">${renderFilteredTxListHtml(ctx, filteredTxs)}</div>
    </div>
  `,
  };
}

function renderInstallmentEventsHtml(ctx, planEvents, today) {
  return (planEvents || [])
    .map((ev) => {
      const effStatus = resolveInstallmentEventStatus(ev, today);
      const dueHint = ev.due_date
        ? ` ${ev.due_date.slice(5).replace("-", "/")}`
        : "";
      const statusBadge =
        effStatus === "paid"
          ? '<span class="pill pill-ok">已結清</span>'
          : effStatus === "cancelled"
          ? '<span class="pill">已取消</span>'
          : `<span class="pill">待繳${ctx.escapeHtml(dueHint)}</span>`;
      return `
        <div class="list-row" style="padding:4px 0;">
          <span class="muted">第 ${ev.period_index ?? "-"} 期（${ctx.escapeHtml(
        ev.cycle_key
      )}）· NT$${ctx.fmtNum(ev.principal_amount)}</span>
          ${statusBadge}
        </div>`;
    })
    .join("");
}

export function renderBillingTab(container, ctx) {
  const today = ctx.todayIso();
  if (billingState.cycleFilter === "") {
    billingState.cycleFilter = today.slice(0, 7);
  }
  if (!billingState.txCycle) {
    billingState.txCycle = "__ALL__";
  }

  const subtabStickyHtml = `
    <div class="billing-subtab-sticky">
      <div class="subtab-bar" role="tablist">
        <button type="button" class="subtab-btn ${
          billingState.subTab === "records" ? "active" : ""
        }" data-bill-subtab="records">消費明細</button>
        <button type="button" class="subtab-btn ${
          billingState.subTab === "rewards" ? "active" : ""
        }" data-bill-subtab="rewards">回饋狀況</button>
      </div>
    </div>
  `;

  if (billingState.subTab === "records") {
    if (kwDebounceTimer) {
      clearTimeout(kwDebounceTimer);
      kwDebounceTimer = null;
    }
    const recView = renderRecordsSubtabHtml(ctx, today);
    container.innerHTML = `${subtabStickyHtml}${recView.html}`;

    container.querySelectorAll("[data-bill-subtab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        billingState.subTab = btn.getAttribute("data-bill-subtab");
        ctx.renderActiveTab();
      });
    });

    const bindTxListHandlers = () => {
      const txMap = new Map(
        (ctx.ledger.activeTransactions || []).map((t) => [t.tx_id, t])
      );
      container.querySelectorAll("[data-bill-tx-action]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const tx = txMap.get(btn.getAttribute("data-bill-tx-action"));
          if (tx) openTxActionModal(ctx, tx);
        });
      });
      container
        .querySelector("#btn-bill-tx-more")
        ?.addEventListener("click", () => {
          billingState.txVisibleCount += TX_BATCH_SIZE;
          const listEl = container.querySelector("#bill-tx-list");
          if (listEl) {
            listEl.innerHTML = renderFilteredTxListHtml(
              ctx,
              getFilteredTransactions(ctx)
            );
            bindTxListHandlers();
          }
        });
    };
    bindTxListHandlers();

    container
      .querySelector("#btn-bill-tx-cycle")
      ?.addEventListener("click", () => {
        ctx.openPickerModal({
          title: "選擇期間",
          options: [
            { value: "__ALL__", label: "全部期間" },
            ...recView.txMonths.map((m) => ({ value: m, label: m })),
          ],
          selectedValue: billingState.txCycle,
          onSelect: (val) => {
            billingState.txCycle = val;
            billingState.txVisibleCount = TX_BATCH_SIZE;
            ctx.renderActiveTab();
          },
        });
      });
    container
      .querySelector("#btn-bill-tx-inst")
      ?.addEventListener("click", () => {
        ctx.openPickerModal({
          title: "選擇支付工具",
          options: recView.instOptions,
          selectedValue: billingState.txInstrument,
          onSelect: (val) => {
            billingState.txInstrument = val;
            billingState.txVisibleCount = TX_BATCH_SIZE;
            ctx.renderActiveTab();
          },
        });
      });

    const kwInput = container.querySelector("#bill-tx-kw");
    if (kwInput) {
      let isComposing = false;
      const applyKeywordFilter = (val) => {
        billingState.txKeyword = val;
        billingState.txVisibleCount = TX_BATCH_SIZE;
        const listEl = container.querySelector("#bill-tx-list");
        const countEl = container.querySelector("#bill-tx-count");
        if (!listEl || !listEl.isConnected) return;
        const filtered = getFilteredTransactions(ctx);
        if (countEl) countEl.textContent = `${filtered.length} 筆`;
        listEl.innerHTML = renderFilteredTxListHtml(ctx, filtered);
        bindTxListHandlers();
      };
      const scheduleKeywordFilter = (val) => {
        if (kwDebounceTimer) clearTimeout(kwDebounceTimer);
        kwDebounceTimer = setTimeout(() => {
          kwDebounceTimer = null;
          applyKeywordFilter(val);
        }, 150);
      };
      kwInput.addEventListener("compositionstart", () => {
        isComposing = true;
        if (kwDebounceTimer) {
          clearTimeout(kwDebounceTimer);
          kwDebounceTimer = null;
        }
      });
      kwInput.addEventListener("compositionend", (e) => {
        isComposing = false;
        if (kwDebounceTimer) {
          clearTimeout(kwDebounceTimer);
          kwDebounceTimer = null;
        }
        applyKeywordFilter(e.target.value);
      });
      kwInput.addEventListener("input", (e) => {
        if (isComposing || e.isComposing) return;
        scheduleKeywordFilter(e.target.value);
      });
    }
    return;
  }

  const cycleOptions = getCycleOptions(today);
  const selectedCycle =
    billingState.cycleFilter === "__ALL__" ? null : billingState.cycleFilter;

  const enabledTickets = sortTicketsByBrandAndName(
    Object.values(ctx.subAccountsById).filter(
      (s) => s && s.type === "e_ticket" && s.status !== "closed" && Boolean(s.is_enabled)
    ),
    ctx.ticketBrandOrder
  );
  const passthroughs = Object.values(ctx.subAccountsById).filter(
    (s) => s && s.type === "pass_through_bill"
  );

  const activeTxs = ctx.ledger.activeTransactions || [];
  const activeTxIdSet = new Set();
  for (const tx of activeTxs) {
    if (tx?.tx_id) activeTxIdSet.add(tx.tx_id);
  }

  const eventsByPlanMap = new Map();
  for (const ev of ctx.rawStores.installment_events || []) {
    if (!ev || !ev.plan_id) continue;
    let list = eventsByPlanMap.get(ev.plan_id);
    if (!list) {
      list = [];
      eventsByPlanMap.set(ev.plan_id, list);
    }
    list.push(ev);
  }
  for (const list of eventsByPlanMap.values()) {
    list.sort((a, b) => (a.period_index || 999) - (b.period_index || 999));
  }

  const installmentParentTxIds = new Set(
    ctx.rawStores.installment_plans
      .filter((p) => p && p.status !== "cancelled")
      .map((p) => p.tx_id)
  );
  const nonInstallmentActiveTxs = activeTxs.filter(
    (tx) => !installmentParentTxIds.has(tx.tx_id)
  );
  const autopayGroups = summarizeAutopayGroups({
    banks: ctx.banksById,
    cards: ctx.cardsById,
    activeTransactions: nonInstallmentActiveTxs,
    installmentPlans: ctx.rawStores.installment_plans,
    installmentEvents: ctx.rawStores.installment_events,
    validParentTxIds: activeTxIdSet,
    fxRates: ctx.fxRates,
    cycleKey: selectedCycle,
  });

  const cardSummaries = buildCardRewardSummaries(ctx, selectedCycle);

  const activePlanEntries = [];
  for (const p of ctx.rawStores.installment_plans || []) {
    if (!p || p.status !== "active") continue;
    if (p.tx_id && !activeTxIdSet.has(p.tx_id)) continue;
    const planEvents = eventsByPlanMap.get(p.plan_id) || [];
    const rem = computeRemainingInstallmentPrincipal([p], planEvents, {
      asOfDate: today,
      activeTxIdSet,
      eventsByPlanId: eventsByPlanMap,
    });
    if (rem > 0) {
      let paidCount = 0;
      for (const ev of planEvents) {
        if (resolveInstallmentEventStatus(ev, today) === "paid") paidCount += 1;
      }
      activePlanEntries.push({ plan: p, planEvents, rem, paidCount });
    }
  }
  const activePlans = activePlanEntries.map((e) => e.plan);

  const creditBanks = Object.values(ctx.banksById).filter((b) =>
    Object.values(ctx.cardsById).some(
      (c) =>
        c &&
        c.bank_id === b.bank_id &&
        c.card_type === "credit" &&
        c.status === "active"
    )
  );
  const bankUsages = creditBanks
    .map((bank) =>
      computeBankCreditUsage({
        bank,
        cards: ctx.cardsById,
        activeTransactions: activeTxs,
        installmentPlans: ctx.rawStores.installment_plans,
        installmentEvents: ctx.rawStores.installment_events,
        fxRates: ctx.fxRates,
        asOfDate: today,
        activeTxIdSet,
        eventsByPlanId: eventsByPlanMap,
      })
    )
    .sort((a, b) => (b.credit_limit ?? -1) - (a.credit_limit ?? -1));

  const isAccOpen = (key) =>
    billingState.openAccordions.has(key) ? "open" : "";
  const cycleBtnLabel =
    billingState.cycleFilter === "__ALL__"
      ? "全部期別"
      : `${billingState.cycleFilter} 期`;

  const anchorDate = selectedCycle ? `${selectedCycle}-15` : today;
  const renderTicketRow = (t) => {
    const bal = ctx.ledger.subAccountBalances[t.sub_account_id];
    const isUninit =
      bal === null ||
      bal === undefined ||
      t.balance_tracking === "uninitialized";
    const autoTopupCaps = buildTicketAutoTopupCaps(ctx, t, anchorDate);
    const reqCaps = autoTopupCaps.filter((c) => c.regStatus?.required);
    const topRegBadgeHtml =
      reqCaps.length > 0
        ? reqCaps.some((c) => !c.regStatus.eligible)
          ? '<span class="pill pill-warn">未登錄</span>'
          : '<span class="pill pill-ok">已登錄</span>'
        : "";
    return `
      <div class="ticket-status-item">
        <div class="ticket-status-row">
          <div class="ticket-status-name">${ctx.escapeHtml(t.name)}</div>
          <div class="ticket-status-right">
            <span class="${isUninit ? "muted" : ""}" style="${
      isUninit ? "" : "font-weight:700;"
    }">${isUninit ? "尚未設定" : `NT$ ${ctx.fmtNum(bal)}`}</span>${topRegBadgeHtml}
          </div>
        </div>
        ${
          autoTopupCaps.length > 0
            ? `<div class="ticket-cap-inline">
                ${autoTopupCaps
                  .map((capItem) => {
                    let statusHtml;
                    if (capItem.isSingleTopupCap) {
                      statusHtml = capItem.isReached
                        ? `<span class="cap-row-amt" style="color:var(--ok);">${
                            capItem.targetReward > 0
                              ? `已達標 (NT$ ${ctx.fmtNum(capItem.targetReward)})`
                              : "已達標"
                          }</span>`
                        : `<span class="cap-row-amt muted">未達標</span>`;
                    } else {
                      const prefix =
                        capItem.params.cap_type === "reward" ? "已領" : "已加值";
                      const reachedStyle = capItem.isReached
                        ? ' style="color:var(--ok);"'
                        : "";
                      const cls = capItem.isReached
                        ? "cap-row-amt"
                        : "cap-row-amt muted";
                      statusHtml = `<span class="${cls}"${reachedStyle}>${prefix} ${ctx.fmtNum(
                        capItem.used
                      )} / ${ctx.fmtNum(capItem.capAmount)}</span>`;
                    }
                    return `
                      <div class="cap-row">
                        <div class="cap-row-head">
                          <span class="cap-row-title">${ctx.escapeHtml(
                            capItem.rule.plan_name
                          )}</span>
                          ${statusHtml}
                        </div>
                      </div>`;
                  })
                  .join("")}
              </div>`
            : ""
        }
      </div>`;
  };

  const rewardsSubtabHtml = `
    <!-- ① 電子票證與過渡帳戶 -->
    <details class="accordion card" data-bill-acc="tickets" ${isAccOpen("tickets")}>
      <summary class="acc-summary">
        <span>電子票證與過渡帳戶（${enabledTickets.length} 張）</span>
      </summary>
      <div class="acc-body">
        ${
          enabledTickets.length === 0
            ? `<div class="muted">目前尚無已啟用電子票證，請至「設定 → 電子票證管理」啟用。</div>`
            : enabledTickets.map((t) => renderTicketRow(t)).join("")
        }
        ${
          passthroughs.length > 0
            ? `<div class="section-title" style="margin-top:8px;"><span>過渡用帳戶</span></div>
              ${passthroughs
                .map((p) => {
                  const bal = ctx.ledger.subAccountBalances[p.sub_account_id] ?? 0;
                  return `
                    <div class="list-row" style="padding:5px 0;">
                      <strong>${ctx.escapeHtml(p.name)}</strong>
                      <strong>未結 NT$ ${ctx.fmtNum(bal)}</strong>
                    </div>`;
                })
                .join("")}`
            : ""
        }
      </div>
    </details>

    <!-- ② 扣繳預估 -->
    <details class="accordion card" data-bill-acc="autopay" ${isAccOpen("autopay")}>
      <summary class="acc-summary">
        <span>扣繳預估（${autopayGroups.length} 組）</span>
      </summary>
      <div class="acc-body">
        <div class="btn-row-right" style="margin-bottom:8px;">
          <button type="button" id="btn-bill-cycle" class="picker-trigger picker-trigger-sm" style="width:auto;" aria-label="篩選帳單期別">
            <span>${ctx.escapeHtml(cycleBtnLabel)}</span>
            <span class="muted">▾</span>
          </button>
        </div>
        ${
          autopayGroups.length === 0
            ? `<div class="muted">此期別尚無應繳刷卡或分期紀錄。</div>`
            : autopayGroups
                .map((grp) => {
                  const groupDisplayName =
                    ctx.banksById[grp.group_key]?.name || grp.group_key;
                  const currencyBadges = Object.entries(grp.amounts_by_currency)
                    .map(
                      ([cur, amt]) =>
                        `<span class="currency-badge-sm">${ctx.escapeHtml(
                          formatCurrencyAmount(Math.round(amt * 100) / 100, cur)
                        )}</span>`
                    )
                    .join("");
                  const hasForeign = Object.entries(
                    grp.amounts_by_currency || {}
                  ).some(
                    ([cur, amt]) => cur !== "TWD" && Math.abs(Number(amt) || 0) > 0
                  );
                  const hasSupp =
                    Number(grp.by_holder_breakdown?.supplementary || 0) > 0;
                  const subParts = [];
                  if (hasForeign) {
                    subParts.push(
                      `台幣合計約$${ctx.fmtNum(
                        grp.estimated_total_twd_reference
                      )}`
                    );
                  }
                  if (hasSupp) {
                    subParts.push(
                      `主 NT$${ctx.fmtNum(
                        grp.by_holder_breakdown.primary
                      )} · 附 NT$${ctx.fmtNum(
                        grp.by_holder_breakdown.supplementary
                      )}`
                    );
                  }
                  return `
                    <details class="reg-group">
                      <summary class="autopay-group-summary">
                        <div style="min-width:0;">
                          <strong>${ctx.escapeHtml(groupDisplayName)}</strong>
                          <span class="muted">▾</span>
                          ${
                            subParts.length > 0
                              ? `<div class="muted" style="font-size:11px;">${subParts.join(
                                  " ｜ "
                                )}</div>`
                              : ""
                          }
                        </div>
                        <div class="autopay-badges-right">${currencyBadges}</div>
                      </summary>
                      <div style="margin-top:6px;border-top:1px solid var(--border);padding-top:4px;">
                        ${(() => {
                          const aggMap = new Map();
                          for (const item of grp.items) {
                            const cur = item.currency || "TWD";
                            const key = `${item.card_id}::${cur}`;
                            if (!aggMap.has(key)) {
                              const cName = ctx.cardsById[item.card_id]
                                ? ctx.formatCardWithBank(item.card_id)
                                : item.card_id;
                              aggMap.set(key, {
                                cardId: item.card_id,
                                cardName: cName,
                                currency: cur,
                                amount: 0,
                              });
                            }
                            aggMap.get(key).amount += Number(item.amount || 0);
                          }
                          const cardRows = Array.from(aggMap.values()).sort((a, b) => {
                            const cmp = String(a.cardName).localeCompare(
                              String(b.cardName),
                              "zh-Hant"
                            );
                            if (cmp !== 0) return cmp;
                            if (a.currency === "TWD" && b.currency !== "TWD") return -1;
                            if (b.currency === "TWD" && a.currency !== "TWD") return 1;
                            return String(a.currency).localeCompare(String(b.currency));
                          });
                          return cardRows
                            .map((row) => {
                              const roundedAmt = Math.round(row.amount * 100) / 100;
                              return `
                                <div class="list-row" style="padding:4px 0;">
                                  <span style="font-weight:600;min-width:0;">${ctx.escapeHtml(
                                    row.cardName
                                  )}</span>
                                  <strong style="flex-shrink:0;${
                                    roundedAmt < 0 ? "color:var(--ok);" : ""
                                  }">${ctx.escapeHtml(
                                formatCurrencyAmount(roundedAmt, row.currency)
                              )}</strong>
                                </div>`;
                            })
                            .join("");
                        })()}
                      </div>
                    </details>`;
                })
                .join("")
        }
      </div>
    </details>

    <!-- ③ 各卡回饋狀況（全部有效卡單列摘要，點擊展開獨立去重上限池） -->
    <details class="accordion card" data-bill-acc="cards" ${isAccOpen("cards")}>
      <summary class="acc-summary">
        <span>各卡回饋狀況（${cardSummaries.length} 張）</span>
      </summary>
      <div class="acc-body">
        ${
          cardSummaries.length === 0
            ? `<div class="muted">尚未匯入有效信用卡。</div>`
            : cardSummaries
                .map((cs) => {
                  const isOpen = Boolean(billingState.expandedCardKeys[cs.unitKey]);
                  return `
                    <div>
                      <div class="card-summary-row" data-toggle-card-summary="${ctx.escapeHtml(
                        cs.unitKey
                      )}" role="button" tabindex="0">
                        <div style="min-width:0;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                          <strong style="font-size:13px;">${ctx.escapeHtml(cs.label)}</strong>
                          ${
                            cs.activePlanLabel
                              ? `<span class="pill pill-accent">${ctx.escapeHtml(
                                  cs.activePlanLabel
                                )}</span>`
                              : ""
                          }
                        </div>
                        <span class="muted" style="font-size:12px;flex-shrink:0;">
                          本期刷 ${ctx.escapeHtml(
                            formatCurrencyAmount(cs.periodSpendTwd, "TWD")
                          )} ${isOpen ? "▴" : "▾"}
                        </span>
                      </div>
                      ${
                        isOpen
                          ? `<div class="card-summary-detail">
                              ${(() => {
                                const sharedHtml =
                                  cs.sharedPools.length > 0
                                    ? `<div class="card-shared-pool-box">
                                        ${cs.sharedPools
                                          .map((pool) => {
                                            const fillCls =
                                              pool.pct >= 95
                                                ? "danger"
                                                : pool.pct >= 75
                                                ? "warn"
                                                : "";
                                            const unit =
                                              pool.capType === "reward"
                                                ? "回饋"
                                                : "消費";
                                            return `
                                              <div class="cap-row">
                                                <div class="cap-row-head">
                                                  <span class="cap-row-title">共用上限池：${ctx.escapeHtml(
                                                    pool.title
                                                  )}</span>
                                                  <span class="cap-row-amt">${ctx.fmtNum(
                                                    pool.used
                                                  )} / ${ctx.fmtNum(
                                              pool.capAmount
                                            )} ${unit}</span>
                                                </div>
                                                <div class="progress-track">
                                                  <div class="progress-fill ${fillCls}" style="width:${
                                              pool.pct
                                            }%"></div>
                                                </div>
                                                <div class="cap-row-foot">
                                                  <span>${ctx.escapeHtml(
                                                    pool.periodLabel
                                                  )}</span>
                                                  <span>${pool.pct}%</span>
                                                </div>
                                              </div>`;
                                          })
                                          .join("")}
                                      </div>`
                                    : "";

                                if (cs.ruleItems.length === 0) {
                                  return `${sharedHtml}<div class="muted">目前無有效回饋規則。</div>`;
                                }

                                const grouped = { 國內: [], 國外: [], 其他: [] };
                                for (const item of cs.ruleItems) {
                                  const grp = classifyRuleRegionGroup(item.rule);
                                  const sortRate = getRuleMaxFixedRate(
                                    item.rule,
                                    item.params
                                  );
                                  const isFixedRate =
                                    (!item.rule.reward_mode ||
                                      item.rule.reward_mode === "rate") &&
                                    sortRate >= 0;
                                  grouped[grp].push({
                                    item,
                                    isFixedRate,
                                    sortRate,
                                  });
                                }

                                const sectionsHtml = RULE_REGION_GROUP_ORDER.map(
                                  (grpName) => {
                                    const list = grouped[grpName];
                                    if (!list || list.length === 0) return "";
                                    list.sort((a, b) => {
                                      if (a.isFixedRate !== b.isFixedRate) {
                                        return a.isFixedRate ? -1 : 1;
                                      }
                                      if (b.sortRate !== a.sortRate) {
                                        return b.sortRate - a.sortRate;
                                      }
                                      if (
                                        a.item.isCurrentSwitchPlan !==
                                        b.item.isCurrentSwitchPlan
                                      ) {
                                        return a.item.isCurrentSwitchPlan ? -1 : 1;
                                      }
                                      return String(a.item.title || "").localeCompare(
                                        String(b.item.title || ""),
                                        "zh-Hant"
                                      );
                                    });

                                    const rowsHtml = list
                                      .map(({ item }) => {
                                        const curBadge = item.isCurrentSwitchPlan
                                          ? '<span class="pill pill-accent" style="flex-shrink:0;">目前方案</span>'
                                          : "";
                                        const tierSuffix = item.params
                                          .tier_applied
                                          ? ` · ${ctx.escapeHtml(
                                              item.params.tier_applied
                                            )}`
                                          : "";
                                        if (item.isUnlimited || item.isSharedPool) {
                                          const tagText = item.isUnlimited
                                            ? "無上限"
                                            : "(共用池)";
                                          const cumPrefix = item.isUnlimited
                                            ? "本期累積"
                                            : "個別累積";
                                          return `
                                            <div class="cap-row-unlimited">
                                              <div class="cap-row-head">
                                                <span style="min-width:0;display:inline-flex;align-items:center;gap:4px;">
                                                  <span class="cap-row-title">${ctx.escapeHtml(
                                                    item.title
                                                  )}</span>${curBadge}
                                                </span>
                                                <span class="cap-row-amt muted">${tagText}</span>
                                              </div>
                                              <div class="cap-row-foot">
                                                <span>${cumPrefix} NT$${ctx.fmtNum(
                                                  item.usedSpendTwd
                                                )} · 預估回饋 NT$${ctx.fmtNum(
                                                  item.usedRewardTwd
                                                )}${tierSuffix}</span>
                                                <span>${ctx.escapeHtml(
                                                  item.periodLabel
                                                )}</span>
                                              </div>
                                            </div>`;
                                        }

                                        const fillCls =
                                          item.pct >= 95
                                            ? "danger"
                                            : item.pct >= 75
                                            ? "warn"
                                            : "";
                                        const unit =
                                          item.params.cap_type === "reward" ||
                                          item.rule.reward_mode === "fixed_per_tx"
                                            ? "回饋"
                                            : "消費";
                                        return `
                                          <div class="cap-row">
                                            <div class="cap-row-head">
                                              <span style="min-width:0;display:inline-flex;align-items:center;gap:4px;">
                                                <span class="cap-row-title">${ctx.escapeHtml(
                                                  item.title
                                                )}</span>${curBadge}
                                              </span>
                                              <span class="cap-row-amt">${ctx.fmtNum(
                                                item.used
                                              )} / ${ctx.fmtNum(
                                          item.capAmount
                                        )} ${unit}</span>
                                            </div>
                                            <div class="progress-track">
                                              <div class="progress-fill ${fillCls}" style="width:${
                                          item.pct
                                        }%"></div>
                                            </div>
                                            <div class="cap-row-foot">
                                              <span>${ctx.escapeHtml(
                                                item.periodLabel
                                              )}${tierSuffix}</span>
                                              <span>${item.pct}%</span>
                                            </div>
                                          </div>`;
                                      })
                                      .join("");

                                    return `<div class="card-rule-group-head">${grpName}（${list.length}）</div>${rowsHtml}`;
                                  }
                                ).join("");

                                return `${sharedHtml}${sectionsHtml}`;
                              })()}
                            </div>`
                          : ""
                      }
                    </div>`;
                })
                .join("")
        }
      </div>
    </details>

    <!-- ④ 進行中分期 -->
    <details class="accordion card" data-bill-acc="inst" ${isAccOpen("inst")}>
      <summary class="acc-summary">
        <span>進行中分期（${activePlans.length} 筆）</span>
      </summary>
      <div class="acc-body">
        ${
          activePlans.length === 0
            ? `<div class="muted">目前無進行中分期計畫。</div>`
            : (() => {
                const txById = new Map(
                  (ctx.rawStores.transactions || [])
                    .filter(Boolean)
                    .map((t) => [t.tx_id, t])
                );
                return activePlanEntries
                  .map(({ plan, planEvents, rem, paidCount }) => {
                    const parentTx = txById.get(plan.tx_id) || null;
                    const merchantTitle =
                      parentTx?.merchant || parentTx?.note || "分期消費";
                    const cName = ctx.cardsById[plan.card_id]
                      ? ctx.formatCardWithBank(plan.card_id)
                      : plan.card_id;
                    const totalAmt = Number(plan.total_amount || 0);
                    const planIdSafe = ctx.escapeHtml(plan.plan_id);
                    const isPlanOpen = billingState.openInstallmentPlanIds.has(
                      plan.plan_id
                    );
                    return `
                      <details class="reg-group inst-plan-details" data-plan-id="${planIdSafe}" ${
                      isPlanOpen ? "open" : ""
                    }>
                        <summary class="inst-plan-summary">
                          <div class="inst-plan-summary-row1">
                            <span class="inst-plan-merchant">${ctx.escapeHtml(
                              merchantTitle
                            )}</span>
                            <span class="inst-plan-rem">
                              <span>剩 ${ctx.escapeHtml(
                                formatCurrencyAmount(rem, "TWD")
                              )} / ${ctx.fmtNum(totalAmt)}</span>
                              <span class="muted">▾</span>
                            </span>
                          </div>
                          <div class="inst-plan-summary-row2">
                            ${ctx.escapeHtml(cName)} · 已結 ${paidCount}/${plan.periods} 期
                          </div>
                        </summary>
                        <div data-plan-events="${planIdSafe}" data-rendered="${
                      isPlanOpen ? "1" : "0"
                    }" style="margin-top:6px;border-top:1px solid var(--border);padding-top:4px;">${
                      isPlanOpen
                        ? renderInstallmentEventsHtml(ctx, planEvents, today)
                        : ""
                    }</div>
                      </details>`;
                  })
                  .join("");
              })()
        }
      </div>
    </details>

    <!-- ⑤ 信用卡額度與使用率（由高到低，預設收合） -->
    <details class="accordion card" data-bill-acc="limits" ${isAccOpen("limits")}>
      <summary class="acc-summary">
        <span>信用卡額度與使用率（${bankUsages.length} 家銀行）</span>
      </summary>
      <div class="acc-body">
        ${
          bankUsages.length === 0
            ? `<div class="muted">尚未匯入有效信用卡銀行。</div>`
            : bankUsages
                .map((u) => {
                  const pct =
                    u.utilization_rate !== null
                      ? Math.min(100, Math.round(u.utilization_rate * 100))
                      : 0;
                  const fillCls =
                    u.utilization_rate >= 0.85
                      ? "danger"
                      : u.utilization_rate >= 0.6
                      ? "warn"
                      : "";
                  return `
                    <div class="progress-item">
                      <div class="progress-head">
                        <span>${ctx.escapeHtml(u.bank_name)}</span>
                        <span>NT$${ctx.fmtNum(u.total_used)}${
                    u.credit_limit !== null
                      ? ` / ${ctx.fmtNum(u.credit_limit)}（${pct}%）`
                      : "（未設額度）"
                  }</span>
                      </div>
                      ${
                        u.credit_limit !== null
                          ? `<div class="progress-track"><div class="progress-fill ${fillCls}" style="width:${pct}%"></div></div>`
                          : ""
                      }
                      <div class="muted">刷卡 NT$${ctx.fmtNum(
                        u.card_spend_twd
                      )} · 未清分期 NT$${ctx.fmtNum(
                    u.remaining_installment_principal
                  )}</div>
                    </div>`;
                })
                .join("")
        }
      </div>
    </details>
  `;

  container.innerHTML = `${subtabStickyHtml}${rewardsSubtabHtml}`;

  container.querySelectorAll("[data-bill-subtab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      billingState.subTab = btn.getAttribute("data-bill-subtab");
      ctx.renderActiveTab();
    });
  });

  container.querySelectorAll("details.accordion[data-bill-acc]").forEach((det) => {
    det.addEventListener("toggle", () => {
      const key = det.getAttribute("data-bill-acc");
      if (det.open) billingState.openAccordions.add(key);
      else billingState.openAccordions.delete(key);
    });
  });

  container
    .querySelectorAll("details.inst-plan-details[data-plan-id]")
    .forEach((det) => {
      det.addEventListener("toggle", () => {
        const planId = det.getAttribute("data-plan-id");
        if (!planId) return;
        if (det.open) {
          billingState.openInstallmentPlanIds.add(planId);
          const bodyEl = det.querySelector("[data-plan-events]");
          if (bodyEl && bodyEl.getAttribute("data-rendered") !== "1") {
            bodyEl.innerHTML = renderInstallmentEventsHtml(
              ctx,
              eventsByPlanMap.get(planId) || [],
              today
            );
            bodyEl.setAttribute("data-rendered", "1");
          }
        } else {
          billingState.openInstallmentPlanIds.delete(planId);
        }
      });
    });

  container.querySelector("#btn-bill-cycle")?.addEventListener("click", () => {
    ctx.openPickerModal({
      title: "篩選扣繳期別",
      options: [
        ...cycleOptions.map((c) => ({ value: c, label: `${c} 期` })),
        { value: "__ALL__", label: "全部期別" },
      ],
      selectedValue: billingState.cycleFilter,
      onSelect: (val) => {
        billingState.cycleFilter = val;
        ctx.renderActiveTab();
      },
    });
  });

  container.querySelectorAll("[data-toggle-card-summary]").forEach((row) => {
    const toggle = () => {
      const k = row.getAttribute("data-toggle-card-summary");
      billingState.expandedCardKeys[k] = !billingState.expandedCardKeys[k];
      ctx.renderActiveTab();
    };
    row.addEventListener("click", toggle);
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggle();
      }
    });
  });
}
