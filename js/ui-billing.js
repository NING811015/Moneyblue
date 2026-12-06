import {
  addMonthsToYearMonth,
  computeBankCreditUsage,
  computeRemainingInstallmentPrincipal,
  formatPeriodRangeLabel,
  summarizeAutopayGroups,
} from "./billing.js";
import {
  TICKET_BRAND_TO_TOPUP_CHANNEL,
  formatCurrencyAmount,
  sortTicketsByBrandAndName,
} from "./constants.js";
import { put, updateInstallmentRecords } from "./db.js";
import {
  buildBalanceAdjustmentBatch,
  commitLedgerBatch,
  initializeTicketTracking,
} from "./ledger.js";
import {
  computePeriodKey,
  computeUsedCapFromTransactions,
  resolveEffectiveRuleParams,
} from "./reward-engine.js";
import { openTxActionModal, renderGroupedTxListHtml } from "./ui-entry.js";

const billingState = {
  subTab: "records", // "records" | "rewards"
  txCycle: "",
  txInstrument: "",
  txKeyword: "",
  cycleFilter: "",
  expandedCardKeys: {},
  openAccordions: new Set(["tickets", "autopay", "cards", "inst"]),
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

function openBalanceAdjustModal(ctx, ticket) {
  const projectedBal = ctx.ledger.subAccountBalances[ticket.sub_account_id];
  const isUninit =
    projectedBal === null ||
    projectedBal === undefined ||
    ticket.balance_tracking === "uninitialized";
  const currentNum = isUninit ? 0 : Number(projectedBal);

  ctx.openModal({
    title: ticket.name,
    bodyHtml: `
      <div class="muted" style="margin-bottom:8px;">
        ${
          isUninit
            ? `此票證尚未設定初始餘額。請輸入目前卡片餘額以啟用（新卡請填 0）。`
            : `目前帳面投影餘額：<strong>NT$ ${ctx.fmtNum(
                currentNum
              )}</strong>（將產生 Append-Only 調整分錄）`
        }
      </div>
      <div class="form-row-2">
        <div class="field">
          <label for="adj-modal-bal">實際餘額 (TWD)</label>
          <input id="adj-modal-bal" name="adj_modal_bal" type="number" min="${
            isUninit ? "0" : ""
          }" class="input" value="${currentNum}" />
        </div>
        <div class="field">
          <label for="adj-modal-note">備註</label>
          <input id="adj-modal-note" name="adj_modal_note" type="text" class="input" value="手動校正餘額" />
        </div>
      </div>
    `,
    actions: [
      { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
      {
        label: isUninit ? "啟用追蹤" : "確認校正",
        className: "btn btn-primary",
        onClick: async () => {
          const rawVal = document.getElementById("adj-modal-bal")?.value;
          const actualBal = Number(rawVal);
          if (rawVal === "" || !Number.isFinite(actualBal)) {
            ctx.showToast("請輸入有效的實際餘額");
            return;
          }
          if (isUninit) {
            if (actualBal < 0) {
              ctx.showToast("初始實際餘額不可小於 0");
              return;
            }
            const updatedSub = initializeTicketTracking(ticket, "tracked", {
              initialBalance: actualBal,
            });
            await put(ctx.db, "sub_accounts", {
              ...updatedSub,
              updated_at: new Date().toISOString(),
            });
            ctx.closeModal();
            await ctx.reloadState();
            ctx.renderActiveTab();
            ctx.showToast(
              `已校正並啟用「${ticket.name}」餘額追蹤（NT$ ${ctx.fmtNum(actualBal)}）`
            );
            return;
          }
          const note =
            document.getElementById("adj-modal-note")?.value?.trim() ||
            "手動校正餘額";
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
            `已校正餘額（差額 ${batch.delta >= 0 ? "+" : ""}${ctx.fmtNum(
              batch.delta
            )} 元）`
          );
        },
      },
    ],
  });
}

async function handleMarkInstallmentPaid(ctx, planId, eventId) {
  const plan = ctx.rawStores.installment_plans.find((p) => p.plan_id === planId);
  const planEvents = ctx.rawStores.installment_events.filter(
    (e) => e.plan_id === planId
  );
  const target = planEvents.find((e) => e.event_id === eventId);
  if (!plan || !target || target.status !== "scheduled") return;

  const updatedEvent = { ...target, status: "paid" };
  const remainingScheduled = planEvents.filter(
    (e) => e.event_id !== eventId && e.status === "scheduled"
  );
  const updatedPlan =
    remainingScheduled.length === 0 ? { ...plan, status: "paid_off" } : plan;

  await updateInstallmentRecords(ctx.db, updatedPlan, [updatedEvent]);
  await ctx.reloadState();
  ctx.renderActiveTab();
  ctx.showToast(
    remainingScheduled.length === 0
      ? "該分期計畫已全數繳清"
      : `已標記第 ${target.period_index || ""} 期繳清`
  );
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
    });
    const used =
      params.cap_type === "reward"
        ? rule.reward_mode === "fixed_per_tx" && !usage.usedRewardTwd
          ? usage.usedFixedBonusTwd
          : usage.usedRewardTwd
        : usage.usedSpendTwd;
    const periodLabel = formatPeriodRangeLabel({
      capPeriod,
      periodKey,
      statementDay: card.statement_day ?? bank?.default_statement_day ?? null,
      dueDay: card.due_day ?? bank?.default_due_day ?? null,
      anchorDate,
    });
    items.push({
      rule,
      params,
      used: Math.round(used),
      capAmount: Number(params.cap_amount),
      periodLabel,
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
  const activePlans = ctx.appState.active_switch_plans || {};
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

  const allNonTopupRules = Object.values(ctx.rulesById).filter(
    (r) => r && r.status !== "inactive" && r.category !== "auto_topup"
  );

  const summaries = units.map((unit) => {
    const memberIdSet = new Set(unit.memberCards.map((c) => c.card_id));
    const swKey = unit.primaryCard.switch_group_id || unit.primaryCard.card_id;
    const activeSwitchIdOrName = unit.primaryCard.is_switchable
      ? activePlans[swKey] || unit.primaryCard.card_tier_level || null
      : null;

    // Resolve human-readable switch plan label if using switch_plans
    let activePlanLabel = activeSwitchIdOrName;
    if (activeSwitchIdOrName && ctx.switchPlans?.[swKey]) {
      const foundPlan = (ctx.switchPlans[swKey] || []).find(
        (p) =>
          p.plan_id === activeSwitchIdOrName || p.plan_name === activeSwitchIdOrName
      );
      if (foundPlan) activePlanLabel = foundPlan.plan_name;
    }

    const cardRules = allNonTopupRules
      .filter((r) => (r.card_ids || []).some((cid) => memberIdSet.has(cid)))
      .sort((a, b) => {
        const aIsActive =
          activeSwitchIdOrName &&
          (a.switch_plan_id === activeSwitchIdOrName ||
            a.switch_plan_name === activePlanLabel ||
            a.plan_name === activePlanLabel)
            ? 0
            : 1;
        const bIsActive =
          activeSwitchIdOrName &&
          (b.switch_plan_id === activeSwitchIdOrName ||
            b.switch_plan_name === activePlanLabel ||
            b.plan_name === activePlanLabel)
            ? 0
            : 1;
        return aIsActive - bIsActive;
      });

    const seenPools = new Set();
    const caps = [];
    for (const rule of cardRules) {
      const card =
        unit.memberCards.find((c) => (rule.card_ids || []).includes(c.card_id)) ||
        unit.primaryCard;
      const bank = ctx.banksById[card.bank_id] || null;
      const { params } = resolveEffectiveRuleParams(rule, card, bank);
      if (params.cap_amount === null || params.cap_amount === undefined) continue;

      const capPeriod = rule.cap_period || rule.reset_cycle || "unlimited";
      const periodKey = computePeriodKey(capPeriod, anchorDate, card, bank, {
        effectiveFrom: rule.effective_from,
        effectiveUntil: rule.effective_until,
      });
      const poolKey = rule.cap_group_id || rule.rule_id;
      if (seenPools.has(poolKey)) continue;
      seenPools.add(poolKey);

      const usage = computeUsedCapFromTransactions({
        rule,
        card,
        bank,
        periodKey,
        transactions: ctx.rawStores.transactions,
        cardsById: ctx.cardsById,
        fxRates: ctx.fxRates,
      });
      const used =
        params.cap_type === "reward"
          ? rule.reward_mode === "fixed_per_tx" && !usage.usedRewardTwd
            ? usage.usedFixedBonusTwd
            : usage.usedRewardTwd
          : usage.usedSpendTwd;

      const groupLabel = rule.cap_group_id
        ? ctx.capGroupLabels?.[rule.cap_group_id]
        : null;
      const capTitle = groupLabel || rule.plan_name;
      const periodLabel = formatPeriodRangeLabel({
        capPeriod,
        periodKey,
        statementDay: card.statement_day ?? bank?.default_statement_day ?? null,
        dueDay: card.due_day ?? bank?.default_due_day ?? null,
        anchorDate,
      });
      const capAmt = Number(params.cap_amount);
      const pct = capAmt > 0 ? Math.min(100, Math.round((used / capAmt) * 100)) : 0;

      caps.push({
        title: capTitle,
        rule,
        params,
        periodLabel,
        used: Math.round(used),
        capAmount: capAmt,
        pct,
      });
    }

    const totalUsedCaps = caps.reduce((acc, c) => acc + c.used, 0);
    const maxPct = caps.reduce((m, c) => Math.max(m, c.pct), 0);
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
      activePlanLabel,
      rulesCount: cardRules.length,
      caps,
      totalUsedCaps,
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

function renderRecordsSubtabHtml(ctx, today) {
  const monthSet = new Set([today.slice(0, 7)]);
  for (const tx of ctx.ledger.activeTransactions || []) {
    if (tx?.transaction_date) monthSet.add(String(tx.transaction_date).slice(0, 7));
  }
  const txMonths = Array.from(monthSet).sort((a, b) => b.localeCompare(a));

  const instOptions = [
    { value: "", label: "全部支付工具" },
    { value: "__CASH__", label: "現金" },
  ];
  for (const card of Object.values(ctx.cardsById)) {
    if (!card) continue;
    instOptions.push({
      value: `card:${card.card_id}`,
      label: ctx.formatCardWithBank(card.card_id),
    });
  }
  for (const sub of Object.values(ctx.subAccountsById)) {
    if (!sub) continue;
    instOptions.push({
      value: `sub:${sub.sub_account_id}`,
      label: sub.name,
    });
  }

  const cycleLabel =
    billingState.txCycle === "__ALL__" ? "全部期間" : billingState.txCycle;
  const instLabel =
    instOptions.find((o) => o.value === billingState.txInstrument)?.label ||
    "全部支付工具";
  const filteredTxs = getFilteredTransactions(ctx);

  return {
    txMonths,
    instOptions,
    html: `
    <div class="card">
      <div class="form-row-2">
        <div class="field">
          <span style="font-size:11px;font-weight:700;color:var(--muted);">期間</span>
          <button type="button" id="btn-bill-tx-cycle" class="picker-trigger picker-trigger-sm" aria-label="篩選消費期間">
            <span>${ctx.escapeHtml(cycleLabel)}</span>
            <span class="muted">▾</span>
          </button>
        </div>
        <div class="field">
          <span style="font-size:11px;font-weight:700;color:var(--muted);">支付工具</span>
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
      <div id="bill-tx-list">${renderGroupedTxListHtml(ctx, filteredTxs, {
        actionAttr: "data-bill-tx-action",
      })}</div>
    </div>
  `,
  };
}

export function renderBillingTab(container, ctx) {
  const today = ctx.todayIso();
  if (billingState.cycleFilter === "") {
    billingState.cycleFilter = today.slice(0, 7);
  }
  if (billingState.txCycle === "") {
    billingState.txCycle = today.slice(0, 7);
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

  const installmentParentTxIds = new Set(
    ctx.rawStores.installment_plans
      .filter((p) => p && p.status !== "cancelled")
      .map((p) => p.tx_id)
  );
  const nonInstallmentActiveTxs = ctx.ledger.activeTransactions.filter(
    (tx) => !installmentParentTxIds.has(tx.tx_id)
  );
  const autopayGroups = summarizeAutopayGroups({
    banks: ctx.banksById,
    cards: ctx.cardsById,
    activeTransactions: nonInstallmentActiveTxs,
    installmentEvents: ctx.rawStores.installment_events,
    fxRates: ctx.fxRates,
    cycleKey: selectedCycle,
  });

  const cardSummaries = buildCardRewardSummaries(ctx, selectedCycle);

  const activePlans = ctx.rawStores.installment_plans.filter(
    (p) => p && p.status === "active"
  );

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
        activeTransactions: ctx.ledger.activeTransactions,
        installmentPlans: ctx.rawStores.installment_plans,
        installmentEvents: ctx.rawStores.installment_events,
        fxRates: ctx.fxRates,
      })
    )
    .sort((a, b) => (b.credit_limit ?? -1) - (a.credit_limit ?? -1));

  const txByIdMap = new Map(
    (ctx.ledger.activeTransactions || []).map((t) => [t.tx_id, t])
  );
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
    const subIdAttr = ctx.escapeHtml(t.sub_account_id);
    const autoTopupCaps = buildTicketAutoTopupCaps(ctx, t, anchorDate);
    return `
      <div class="ticket-status-item">
        <div class="ticket-status-row">
          <div class="ticket-status-name">${ctx.escapeHtml(t.name)}</div>
          <div class="ticket-status-right">
            <span class="${isUninit ? "muted" : ""}" style="${
      isUninit ? "" : "font-weight:700;"
    }">${isUninit ? "尚未設定" : `NT$ ${ctx.fmtNum(bal)}`}</span>
            <button type="button" class="btn btn-xs" data-adjust-ticket="${subIdAttr}">校正</button>
          </div>
        </div>
        ${
          autoTopupCaps.length > 0
            ? `<div class="ticket-cap-inline">
                ${autoTopupCaps
                  .map((capItem) => {
                    const pct =
                      capItem.capAmount > 0
                        ? Math.min(100, Math.round((capItem.used / capItem.capAmount) * 100))
                        : 0;
                    const fillCls = pct >= 95 ? "danger" : pct >= 75 ? "warn" : "";
                    const unit = capItem.params.cap_type === "reward" ? "回饋" : "消費";
                    return `
                      <div class="cap-row">
                        <div class="cap-row-head">
                          <span class="cap-row-title">${ctx.escapeHtml(capItem.rule.plan_name)}</span>
                          <span class="cap-row-amt">${ctx.fmtNum(capItem.used)} / ${ctx.fmtNum(
                      capItem.capAmount
                    )} ${unit}</span>
                        </div>
                        <div class="progress-track">
                          <div class="progress-fill ${fillCls}" style="width:${pct}%"></div>
                        </div>
                        <div class="cap-row-foot">
                          <span>${ctx.escapeHtml(capItem.periodLabel)}</span>
                          <span>${pct}%</span>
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
                  return `
                    <details class="reg-group">
                      <summary class="autopay-group-summary">
                        <div style="min-width:0;">
                          <strong>${ctx.escapeHtml(groupDisplayName)}</strong>
                          <span class="muted">▾</span>
                          <div class="muted" style="font-size:11px;">
                            台幣合計約$${ctx.fmtNum(
                              grp.estimated_total_twd_reference
                            )}${
                              grp.by_holder_breakdown.supplementary > 0
                                ? ` ｜ 主 NT$${ctx.fmtNum(
                                    grp.by_holder_breakdown.primary
                                  )} · 附 NT$${ctx.fmtNum(
                                    grp.by_holder_breakdown.supplementary
                                  )}`
                                : ""
                            }
                          </div>
                        </div>
                        <div class="autopay-badges-right">${currencyBadges}</div>
                      </summary>
                      <div style="margin-top:6px;border-top:1px solid var(--border);padding-top:4px;">
                        ${grp.items
                          .map((item) => {
                            const cName = ctx.cardsById[item.card_id]
                              ? ctx.formatCardWithBank(item.card_id)
                              : item.card_id;
                            const origTx = item.tx_id
                              ? txByIdMap.get(item.tx_id)
                              : null;
                            const pureDate = origTx?.transaction_date || "";
                            return `
                              <div class="list-row" style="padding:4px 0;">
                                <div style="min-width:0;">
                                  <div>
                                    <span style="font-weight:600;">${ctx.escapeHtml(
                                      cName
                                    )}</span>
                                    ${
                                      item.source === "installment_event"
                                        ? '<span class="pill pill-accent">分期</span>'
                                        : ""
                                    }
                                    ${
                                      item.transaction_kind === "refund"
                                        ? '<span class="pill pill-ok">刷退</span>'
                                        : ""
                                    }
                                    ${
                                      item.card_holder_type === "supplementary"
                                        ? '<span class="pill pill-accent">附卡</span>'
                                        : ""
                                    }
                                  </div>
                                  ${
                                    pureDate
                                      ? `<div class="muted">${ctx.escapeHtml(
                                          pureDate
                                        )}</div>`
                                      : ""
                                  }
                                </div>
                                <strong style="flex-shrink:0;${
                                  item.transaction_kind === "refund"
                                    ? "color:var(--ok);"
                                    : ""
                                }">${ctx.escapeHtml(
                              formatCurrencyAmount(item.amount, item.currency)
                            )}</strong>
                              </div>`;
                          })
                          .join("")}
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
                  const mainCap = cs.caps[0] || null;
                  const capShortText = mainCap
                    ? `主上限 ${mainCap.pct}%`
                    : "無上限";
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
                          )} · ${ctx.escapeHtml(capShortText)} ${isOpen ? "▴" : "▾"}
                        </span>
                      </div>
                      ${
                        isOpen
                          ? `<div class="card-summary-detail">
                              ${
                                cs.caps.length === 0
                                  ? `<div class="muted">此卡目前無上限規則（共 ${cs.rulesCount} 條無上限基本／加碼規則）。</div>`
                                  : cs.caps
                                      .map((capItem) => {
                                        const fillCls =
                                          capItem.pct >= 95
                                            ? "danger"
                                            : capItem.pct >= 75
                                            ? "warn"
                                            : "";
                                        const unit =
                                          capItem.params.cap_type === "reward"
                                            ? "回饋"
                                            : "消費";
                                        return `
                                          <div class="cap-row">
                                            <div class="cap-row-head">
                                              <span class="cap-row-title">${ctx.escapeHtml(
                                                capItem.title
                                              )}</span>
                                              <span class="cap-row-amt">${ctx.fmtNum(
                                                capItem.used
                                              )} / ${ctx.fmtNum(capItem.capAmount)} ${unit}</span>
                                            </div>
                                            <div class="progress-track">
                                              <div class="progress-fill ${fillCls}" style="width:${
                                          capItem.pct
                                        }%"></div>
                                            </div>
                                            <div class="cap-row-foot">
                                              <span>${ctx.escapeHtml(capItem.periodLabel)}${
                                          capItem.params.tier_applied
                                            ? ` · ${ctx.escapeHtml(
                                                capItem.params.tier_applied
                                              )}`
                                            : ""
                                        }</span>
                                              <span>${capItem.pct}%</span>
                                            </div>
                                          </div>`;
                                      })
                                      .join("")
                              }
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
            : activePlans
                .map((plan) => {
                  const planEvents = ctx.rawStores.installment_events
                    .filter((e) => e.plan_id === plan.plan_id)
                    .sort((a, b) => (a.period_index || 999) - (b.period_index || 999));
                  const rem = computeRemainingInstallmentPrincipal([plan], planEvents);
                  const cName = ctx.cardsById[plan.card_id]
                    ? ctx.formatCardWithBank(plan.card_id)
                    : plan.card_id;
                  return `
                    <div class="reg-group">
                      <div class="card-header" style="margin-bottom:4px;">
                        <strong>${ctx.escapeHtml(cName)} (${plan.periods}期)</strong>
                        <span class="muted">剩餘 ${ctx.escapeHtml(
                          formatCurrencyAmount(rem, "TWD")
                        )}</span>
                      </div>
                      ${planEvents
                        .map(
                          (ev) => `
                        <div class="list-row" style="padding:4px 0;">
                          <span class="muted">第 ${ev.period_index ?? "-"} 期（${ctx.escapeHtml(
                            ev.cycle_key
                          )}）· NT$${ctx.fmtNum(ev.principal_amount)}</span>
                          ${
                            ev.status === "scheduled"
                              ? `<button type="button" class="btn btn-xs" data-pay-plan="${ctx.escapeHtml(
                                  plan.plan_id
                                )}" data-pay-ev="${ctx.escapeHtml(
                                  ev.event_id
                                )}">標記已繳</button>`
                              : `<span class="pill ${
                                  ev.status === "paid" ? "pill-ok" : ""
                                }">${ev.status === "paid" ? "已繳" : "已取消"}</span>`
                          }
                        </div>`
                        )
                        .join("")}
                    </div>`;
                })
                .join("")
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

  const recView =
    billingState.subTab === "records" ? renderRecordsSubtabHtml(ctx, today) : null;

  container.innerHTML = `
    <div class="subtab-bar" role="tablist">
      <button type="button" class="subtab-btn ${
        billingState.subTab === "records" ? "active" : ""
      }" data-bill-subtab="records">消費明細</button>
      <button type="button" class="subtab-btn ${
        billingState.subTab === "rewards" ? "active" : ""
      }" data-bill-subtab="rewards">回饋狀況</button>
    </div>
    ${billingState.subTab === "records" ? recView.html : rewardsSubtabHtml}
  `;

  container.querySelectorAll("[data-bill-subtab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      billingState.subTab = btn.getAttribute("data-bill-subtab");
      ctx.renderActiveTab();
    });
  });

  if (billingState.subTab === "records") {
    const bindTxActions = () => {
      const txMap = new Map(
        (ctx.ledger.activeTransactions || []).map((t) => [t.tx_id, t])
      );
      container.querySelectorAll("[data-bill-tx-action]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const tx = txMap.get(btn.getAttribute("data-bill-tx-action"));
          if (tx) openTxActionModal(ctx, tx);
        });
      });
    };
    bindTxActions();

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
            ctx.renderActiveTab();
          },
        });
      });
    container.querySelector("#bill-tx-kw")?.addEventListener("input", (e) => {
      billingState.txKeyword = e.target.value;
      const listEl = container.querySelector("#bill-tx-list");
      const countEl = container.querySelector("#bill-tx-count");
      const filtered = getFilteredTransactions(ctx);
      if (countEl) countEl.textContent = `${filtered.length} 筆`;
      if (listEl) {
        listEl.innerHTML = renderGroupedTxListHtml(ctx, filtered, {
          actionAttr: "data-bill-tx-action",
        });
        bindTxActions();
      }
    });
    return;
  }

  container.querySelectorAll("details.accordion[data-bill-acc]").forEach((det) => {
    det.addEventListener("toggle", () => {
      const key = det.getAttribute("data-bill-acc");
      if (det.open) billingState.openAccordions.add(key);
      else billingState.openAccordions.delete(key);
    });
  });

  container.querySelectorAll("[data-adjust-ticket]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const t = ctx.subAccountsById[btn.getAttribute("data-adjust-ticket")];
      if (t) openBalanceAdjustModal(ctx, t);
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

  container.querySelectorAll("[data-pay-ev]").forEach((btn) => {
    btn.addEventListener("click", () => {
      handleMarkInstallmentPaid(
        ctx,
        btn.getAttribute("data-pay-plan"),
        btn.getAttribute("data-pay-ev")
      );
    });
  });
}
