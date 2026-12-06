import {
  addMonthsToYearMonth,
  buildEarlyPayoffEvent,
  computeBankCreditUsage,
  computeRemainingInstallmentPrincipal,
  formatPeriodRangeLabel,
  shiftTransactionToNextCycle,
  summarizeAutopayGroups,
} from "./billing.js";
import {
  TICKET_BRAND_TO_TOPUP_CHANNEL,
  getCurrencyLabel,
  sortTicketsByBrandAndName,
} from "./constants.js";
import { put, updateInstallmentRecords } from "./db.js";
import {
  buildBalanceAdjustmentBatch,
  buildEditBatch,
  commitLedgerBatch,
  generateId,
  initializeTicketTracking,
} from "./ledger.js";
import {
  computePeriodKey,
  computeUsedCapFromTransactions,
  resolveEffectiveRuleParams,
} from "./reward-engine.js";
import { openTxActionModal } from "./ui-entry.js";

const billingState = {
  subTab: "records", // "records" | "rewards"
  txCycle: "",
  txInstrument: "",
  txKeyword: "",
  cycleFilter: "",
  expandedCardKeys: {},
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

async function handleShiftNextCycle(ctx, txId) {
  const origTx = ctx.ledger.activeTransactions.find((t) => t.tx_id === txId);
  if (!origTx) return;
  const card = ctx.cardsById[origTx.card_id];
  const bank = card ? ctx.banksById[card.bank_id] : null;
  if (!card) {
    ctx.showToast("找不到對應卡片");
    return;
  }

  try {
    const shifted = shiftTransactionToNextCycle(origTx, card, bank);
    const sameBatchRows = ctx.ledger.activeTransactions.filter(
      (t) => t.batch_id === origTx.batch_id
    );
    const newBatchId = generateId("batch");
    const newSourceOpId = generateId("op");
    const nowIso = new Date().toISOString();

    const replacementTransactions = sameBatchRows.map((row) => {
      const updatedRow =
        row.tx_id === origTx.tx_id
          ? {
              ...row,
              posted_date: shifted.posted_date,
              billing_cycle_override: shifted.billing_cycle_override,
            }
          : { ...row };
      return {
        ...updatedRow,
        tx_id: generateId("tx"),
        batch_id: newBatchId,
        source_op_id: newSourceOpId,
        created_at: nowIso,
      };
    });

    const editBatch = buildEditBatch({
      targetBatchId: origTx.batch_id,
      existingTransactions: ctx.rawStores.transactions,
      replacementTransactions,
      transactionDate: ctx.todayIso(),
    });
    await commitLedgerBatch(ctx.db, editBatch);
    await ctx.reloadState();
    ctx.renderActiveTab();
    ctx.showToast(`已移至 ${shifted.billing_cycle_override} 期（上限累計同步移轉）`);
  } catch (err) {
    ctx.showToast(`移至下期失敗：${err.message}`);
  }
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

async function handleEarlyPayoff(ctx, planId) {
  const plan = ctx.rawStores.installment_plans.find((p) => p.plan_id === planId);
  const planEvents = ctx.rawStores.installment_events.filter(
    (e) => e.plan_id === planId
  );
  if (!plan || plan.status !== "active") return;

  const card = ctx.cardsById[plan.card_id];
  const bank = ctx.banksById[plan.bank_id];
  const stmtDay = card?.statement_day ?? bank?.default_statement_day ?? 15;
  const dueDay = card?.due_day ?? bank?.default_due_day ?? null;

  const { updatedPlan, updatedEvents, payoffEvent } = buildEarlyPayoffEvent(
    plan,
    planEvents,
    ctx.todayIso(),
    stmtDay,
    dueDay
  );
  await updateInstallmentRecords(ctx.db, updatedPlan, updatedEvents);
  await ctx.reloadState();
  ctx.renderActiveTab();
  ctx.showToast(
    `已轉為提前清償單筆（${payoffEvent.cycle_key} 期 ${ctx.fmtNum(
      payoffEvent.principal_amount
    )} 元）`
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
      const poolKey = `${rule.cap_group_id || rule.rule_id}__${periodKey}`;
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

    return {
      ...unit,
      activePlanLabel,
      rulesCount: cardRules.length,
      caps,
      totalUsedCaps,
      maxPct,
    };
  });

  summaries.sort((a, b) => {
    if (b.maxPct !== a.maxPct) return b.maxPct - a.maxPct;
    if (b.totalUsedCaps !== a.totalUsedCaps) return b.totalUsedCaps - a.totalUsedCaps;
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

function renderRecordsListHtml(ctx, filteredTxs) {
  if (filteredTxs.length === 0) {
    return `<div class="muted" style="padding:10px 0;">查無符合條件的交易紀錄。</div>`;
  }
  const kindMap = {
    purchase: "消費",
    refund: "刷退",
    ticket_topup: "加值",
    adjustment: "校正",
    bill_accrual: "立帳",
    bill_settlement: "結清",
  };
  return filteredTxs
    .map((tx) => {
      const label = tx.card_id
        ? ctx.formatCardWithBank(tx.card_id)
        : ctx.subAccountsById[tx.account_id]?.name || "現金";
      const isRefund = tx.transaction_kind === "refund";
      return `
        <div class="list-row">
          <div style="min-width:0;">
            <div>
              <strong>${ctx.escapeHtml(label)}</strong>
              <span class="pill ${isRefund ? "pill-danger" : ""}">${ctx.escapeHtml(
        kindMap[tx.transaction_kind] || tx.transaction_kind
      )}</span>
              ${
                tx.card_variant_currency
                  ? `<span class="pill pill-accent">${ctx.escapeHtml(
                      getCurrencyLabel(tx.card_variant_currency)
                    )}</span>`
                  : ""
              }
              ${
                tx.card_holder_type === "supplementary"
                  ? '<span class="pill pill-accent">附卡</span>'
                  : ""
              }
              ${
                tx.billing_cycle_override
                  ? `<span class="pill pill-warn">改期 ${ctx.escapeHtml(
                      tx.billing_cycle_override
                    )}</span>`
                  : ""
              }
            </div>
            <div class="muted">
              ${ctx.escapeHtml(tx.transaction_date)}
              ${tx.expense_category ? ` · ${ctx.escapeHtml(tx.expense_category)}` : ""}
              ${tx.payment_channel ? ` · ${ctx.escapeHtml(tx.payment_channel)}` : ""}
              ${tx.merchant ? ` · ${ctx.escapeHtml(tx.merchant)}` : ""}
              ${tx.note ? ` · ${ctx.escapeHtml(tx.note)}` : ""}
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
            <div style="font-weight:700;${
              isRefund ? "color:var(--danger);" : ""
            }">${ctx.escapeHtml(tx.currency)} ${ctx.fmtNum(tx.amount)}</div>
            <button type="button" class="btn btn-xs" data-bill-tx-action="${ctx.escapeHtml(
              tx.tx_id
            )}" aria-label="編輯、刷退或刪除">✏️</button>
          </div>
        </div>`;
    })
    .join("");
}

function renderRecordsSubtabHtml(ctx, today) {
  const monthSet = new Set([today.slice(0, 7)]);
  for (const tx of ctx.ledger.activeTransactions || []) {
    if (tx?.transaction_date) monthSet.add(String(tx.transaction_date).slice(0, 7));
  }
  const txMonths = Array.from(monthSet).sort((a, b) => b.localeCompare(a));

  const instOptions = [];
  instOptions.push({ value: "__CASH__", label: "現金" });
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

  const filteredTxs = getFilteredTransactions(ctx);

  return `
    <div class="card">
      <div class="form-row-2">
        <div class="field">
          <label for="bill-tx-cycle">期間</label>
          <select id="bill-tx-cycle" name="bill_tx_cycle" class="select select-sm">
            <option value="__ALL__" ${
              billingState.txCycle === "__ALL__" ? "selected" : ""
            }>全部期間</option>
            ${txMonths
              .map(
                (m) =>
                  `<option value="${ctx.escapeHtml(m)}" ${
                    billingState.txCycle === m ? "selected" : ""
                  }>${ctx.escapeHtml(m)}</option>`
              )
              .join("")}
          </select>
        </div>
        <div class="field">
          <label for="bill-tx-inst">支付工具</label>
          <select id="bill-tx-inst" name="bill_tx_inst" class="select select-sm">
            <option value="">全部支付工具</option>
            ${instOptions
              .map(
                (opt) =>
                  `<option value="${ctx.escapeHtml(opt.value)}" ${
                    billingState.txInstrument === opt.value ? "selected" : ""
                  }>${ctx.escapeHtml(opt.label)}</option>`
              )
              .join("")}
          </select>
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
        <h2 class="card-title">消費紀錄明細</h2>
        <span class="pill" id="bill-tx-count">${filteredTxs.length} 筆</span>
      </div>
      <div id="bill-tx-list">${renderRecordsListHtml(ctx, filteredTxs)}</div>
    </div>
  `;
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
  const bankUsages = creditBanks.map((bank) =>
    computeBankCreditUsage({
      bank,
      cards: ctx.cardsById,
      activeTransactions: ctx.ledger.activeTransactions,
      installmentPlans: ctx.rawStores.installment_plans,
      installmentEvents: ctx.rawStores.installment_events,
      fxRates: ctx.fxRates,
    })
  );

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
    <div class="card">
      <div class="card-header">
        <h2 class="card-title">電子票證與過渡帳戶</h2>
        <span class="pill">${enabledTickets.length} 張已啟用</span>
      </div>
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

    <!-- ② 扣繳組應繳 -->
    <div class="card">
      <div class="card-header">
        <h2 class="card-title">扣繳組應繳</h2>
        <select id="bill-cycle-select" name="bill_cycle_select" aria-label="篩選帳單期別" class="select select-sm" style="width:auto;">
          ${cycleOptions
            .map(
              (c) =>
                `<option value="${c}" ${
                  billingState.cycleFilter === c ? "selected" : ""
                }>${c} 期</option>`
            )
            .join("")}
          <option value="__ALL__" ${
            billingState.cycleFilter === "__ALL__" ? "selected" : ""
          }>全部期別</option>
        </select>
      </div>
      ${
        autopayGroups.length === 0
          ? `<div class="muted">此期別尚無應繳刷卡或分期紀錄。</div>`
          : autopayGroups
              .map((grp) => {
                const currencyBadges = Object.entries(grp.amounts_by_currency)
                  .map(
                    ([cur, amt]) =>
                      `<span class="currency-badge">${ctx.escapeHtml(
                        cur
                      )} ${ctx.fmtNum(Math.round(amt * 100) / 100)}</span>`
                  )
                  .join("");
                const modeLabel =
                  grp.autopay_mode === "auto_same_bank"
                    ? "同銀行扣繳"
                    : grp.autopay_mode === "auto_cross_bank"
                    ? "跨行扣繳"
                    : "手動繳款";
                return `
                  <div class="reg-group">
                    <div class="card-header" style="margin-bottom:2px;">
                      <strong>${ctx.escapeHtml(grp.group_key)}</strong>
                      <span class="pill">${ctx.escapeHtml(modeLabel)}</span>
                    </div>
                    <div class="currency-split">${currencyBadges}</div>
                    <div class="muted">
                      估計台幣合計（參考用）：NT$ ${ctx.fmtNum(
                        grp.estimated_total_twd_reference
                      )}
                      ${
                        grp.by_holder_breakdown.supplementary > 0
                          ? ` ｜ 主卡 NT$${ctx.fmtNum(
                              grp.by_holder_breakdown.primary
                            )} · 附卡 NT$${ctx.fmtNum(
                              grp.by_holder_breakdown.supplementary
                            )}`
                          : ""
                      }
                    </div>
                    <div style="margin-top:6px;border-top:1px solid var(--border);padding-top:4px;">
                      ${grp.items
                        .map((item) => {
                          const cName = ctx.cardsById[item.card_id]
                            ? ctx.formatCardWithBank(item.card_id)
                            : item.card_id;
                          return `
                            <div class="list-row" style="padding:4px 0;">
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
                                    ? '<span class="pill pill-danger">刷退</span>'
                                    : ""
                                }
                                ${
                                  item.card_holder_type === "supplementary"
                                    ? '<span class="pill pill-accent">附卡</span>'
                                    : ""
                                }
                                <span class="muted">· ${ctx.escapeHtml(item.cycle_key)}${
                            item.due_date ? ` (繳 ${ctx.escapeHtml(item.due_date)})` : ""
                          }</span>
                              </div>
                              <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                                <strong style="${
                                  item.transaction_kind === "refund"
                                    ? "color:var(--danger);"
                                    : ""
                                }">${ctx.escapeHtml(item.currency)} ${ctx.fmtNum(
                            item.amount
                          )}</strong>
                                ${
                                  item.source === "transaction"
                                    ? `<button type="button" class="btn btn-xs" data-shift-tx="${ctx.escapeHtml(
                                        item.tx_id
                                      )}">移至下期</button>`
                                    : ""
                                }
                              </div>
                            </div>`;
                        })
                        .join("")}
                    </div>
                  </div>`;
              })
              .join("")
      }
    </div>

    <!-- ③ 各卡回饋狀況（全部有效卡單列摘要，點擊展開獨立上限池與規則） -->
    <div class="card">
      <div class="card-header">
        <h2 class="card-title">各卡回饋狀況</h2>
        <span class="pill">${cardSummaries.length} 張</span>
      </div>
      ${
        cardSummaries.length === 0
          ? `<div class="muted">尚未匯入有效信用卡。</div>`
          : cardSummaries
              .map((cs) => {
                const isOpen = Boolean(billingState.expandedCardKeys[cs.unitKey]);
                const summaryBadge =
                  cs.caps.length > 0
                    ? `上限 ${cs.caps.length} 池 · 最高 ${cs.maxPct}%`
                    : `${cs.rulesCount} 條規則`;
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
                        ${ctx.escapeHtml(summaryBadge)} ${isOpen ? "▴" : "▾"}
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

    <!-- ④ 進行中分期 -->
    ${
      activePlans.length === 0
        ? `<div class="card">
            <div class="card-header" style="margin-bottom:0;">
              <h2 class="card-title">進行中分期</h2>
              <span class="pill">0 筆</span>
            </div>
          </div>`
        : `
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">進行中分期（${activePlans.length} 筆）</h2>
          </div>
          ${activePlans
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
                    <button type="button" class="btn btn-xs btn-soft" data-early-payoff="${ctx.escapeHtml(
                      plan.plan_id
                    )}">提前清償 $${ctx.fmtNum(rem)}</button>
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
            .join("")}
        </div>`
    }

    <!-- ⑤ 信用卡額度與使用率（最底，預設收合） -->
    <details class="accordion card">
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

  container.innerHTML = `
    <div class="subtab-bar" role="tablist">
      <button type="button" class="subtab-btn ${
        billingState.subTab === "records" ? "active" : ""
      }" data-bill-subtab="records">消費紀錄</button>
      <button type="button" class="subtab-btn ${
        billingState.subTab === "rewards" ? "active" : ""
      }" data-bill-subtab="rewards">回饋狀況</button>
    </div>
    ${billingState.subTab === "records" ? renderRecordsSubtabHtml(ctx, today) : rewardsSubtabHtml}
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

    container.querySelector("#bill-tx-cycle")?.addEventListener("change", (e) => {
      billingState.txCycle = e.target.value;
      ctx.renderActiveTab();
    });
    container.querySelector("#bill-tx-inst")?.addEventListener("change", (e) => {
      billingState.txInstrument = e.target.value;
      ctx.renderActiveTab();
    });
    container.querySelector("#bill-tx-kw")?.addEventListener("input", (e) => {
      billingState.txKeyword = e.target.value;
      const listEl = container.querySelector("#bill-tx-list");
      const countEl = container.querySelector("#bill-tx-count");
      const filtered = getFilteredTransactions(ctx);
      if (countEl) countEl.textContent = `${filtered.length} 筆`;
      if (listEl) {
        listEl.innerHTML = renderRecordsListHtml(ctx, filtered);
        bindTxActions();
      }
    });
    return;
  }

  container.querySelectorAll("[data-adjust-ticket]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const t = ctx.subAccountsById[btn.getAttribute("data-adjust-ticket")];
      if (t) openBalanceAdjustModal(ctx, t);
    });
  });

  container
    .querySelector("#bill-cycle-select")
    ?.addEventListener("change", (e) => {
      billingState.cycleFilter = e.target.value;
      ctx.renderActiveTab();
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

  container.querySelectorAll("[data-shift-tx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      handleShiftNextCycle(ctx, btn.getAttribute("data-shift-tx"));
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

  container.querySelectorAll("[data-early-payoff]").forEach((btn) => {
    btn.addEventListener("click", () => {
      handleEarlyPayoff(ctx, btn.getAttribute("data-early-payoff"));
    });
  });
}
