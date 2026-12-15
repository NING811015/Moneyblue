/**
 * Billing cycle, due date, installment amortization, bank shared credit usage,
 * and dual-currency autopay group aggregation engine (Phase 2B-2, SPEC 2.4).
 * Pure ES module with zero DOM dependencies and strict UTC calendar math.
 */
import { DEFAULT_FX_RATES } from "./constants.js";
import { generateId } from "./ledger.js";

/**
 * Parses an ISO YYYY-MM-DD date string strictly as UTC integer components.
 */
export function parseIsoDate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || "").trim());
  if (!m) {
    throw new Error(`無效的日期格式（預期 YYYY-MM-DD）: ${dateStr}`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw new Error(`不合理的日期數值: ${dateStr}`);
  }
  return { year, month, day };
}

export function formatIsoDate(year, month, day) {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(
    day
  ).padStart(2, "0")}`;
}

export function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function clampDayOfMonth(year, month, targetDay) {
  return Math.min(Number(targetDay), daysInMonth(year, month));
}

export function addMonthsToYearMonth(year, month, deltaMonths) {
  const zeroBased = year * 12 + (month - 1) + deltaMonths;
  const newYear = Math.floor(zeroBased / 12);
  const newMonth = (((zeroBased % 12) + 12) % 12) + 1;
  return { year: newYear, month: newMonth };
}

export function addDaysToIsoDate(dateStr, deltaDays) {
  const { year, month, day } = parseIsoDate(dateStr);
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return formatIsoDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/**
 * Resolves the effective billing anchor date: posted_date if present, else transaction_date (D-09).
 */
export function resolveEffectiveBillingDate(tx) {
  return tx?.posted_date || tx?.transaction_date;
}

/**
 * Computes billing cycle key, cycle start/statement date, and due date using SPEC 2.4 rules.
 */
export function resolveBillingCycle(
  dateStr,
  statementDay,
  dueDay = null,
  { billingCycleOverride = null } = {}
) {
  if (!statementDay) {
    return {
      cycleKey: String(dateStr).slice(0, 7),
      cycleStartDate: null,
      statementDate: null,
      dueDate: null,
    };
  }

  let stmtYear;
  let stmtMonth;

  if (billingCycleOverride) {
    const m = /^(\d{4})-(\d{2})$/.exec(String(billingCycleOverride).trim());
    if (!m) {
      throw new Error(`無效的帳單期別格式: ${billingCycleOverride}`);
    }
    stmtYear = Number(m[1]);
    stmtMonth = Number(m[2]);
  } else {
    const { year, month, day } = parseIsoDate(dateStr);
    const clampedThisMonth = clampDayOfMonth(year, month, statementDay);
    if (day <= clampedThisMonth) {
      stmtYear = year;
      stmtMonth = month;
    } else {
      const next = addMonthsToYearMonth(year, month, 1);
      stmtYear = next.year;
      stmtMonth = next.month;
    }
  }

  const prev = addMonthsToYearMonth(stmtYear, stmtMonth, -1);
  const prevStmtDate = formatIsoDate(
    prev.year,
    prev.month,
    clampDayOfMonth(prev.year, prev.month, statementDay)
  );
  const cycleStartDate = addDaysToIsoDate(prevStmtDate, 1);
  const statementDate = formatIsoDate(
    stmtYear,
    stmtMonth,
    clampDayOfMonth(stmtYear, stmtMonth, statementDay)
  );

  let dueDate = null;
  if (dueDay !== null && dueDay !== undefined) {
    const dueYm =
      Number(dueDay) > Number(statementDay)
        ? { year: stmtYear, month: stmtMonth }
        : addMonthsToYearMonth(stmtYear, stmtMonth, 1);
    dueDate = formatIsoDate(
      dueYm.year,
      dueYm.month,
      clampDayOfMonth(dueYm.year, dueYm.month, dueDay)
    );
  }

  return {
    cycleKey: `${String(stmtYear).padStart(4, "0")}-${String(stmtMonth).padStart(2, "0")}`,
    cycleStartDate,
    statementDate,
    dueDate,
  };
}

/**
 * Implements the quick reconciliation action "移至下期" (D-09), shifting a cross-cycle
 * transaction so both billing due cycle and billing_month reward caps move together.
 */
export function shiftTransactionToNextCycle(tx, card, bank = null) {
  const stmtDay = card?.statement_day ?? bank?.default_statement_day;
  const dueDay = card?.due_day ?? bank?.default_due_day ?? null;
  const current = resolveBillingCycle(resolveEffectiveBillingDate(tx), stmtDay, dueDay, {
    billingCycleOverride: tx?.billing_cycle_override || null,
  });

  if (!current.statementDate) {
    throw new Error("卡片缺少結帳日設定，無法移至下期");
  }

  const nextStart = addDaysToIsoDate(current.statementDate, 1);
  const nextCycle = resolveBillingCycle(nextStart, stmtDay, dueDay);

  return {
    ...tx,
    posted_date: nextStart,
    billing_cycle_override: nextCycle.cycleKey,
  };
}

/**
 * Generates installment plan + separated installment events.
 * Integer remainder defaults to period 1 ("first"), switchable to "last" (D-10).
 */
export function createInstallmentPlan({
  planId = generateId("plan"),
  txId,
  cardId,
  bankId,
  cardHolderType = "primary",
  totalAmount,
  periods,
  startDate,
  statementDay,
  dueDay = null,
  remainderStrategy = "first",
}) {
  const total = Math.round(Number(totalAmount));
  const count = Number(periods);
  if (!(total > 0) || !Number.isInteger(count) || count < 1) {
    throw new Error("分期總金額與期數必須為正整數");
  }

  const basePrincipal = Math.floor(total / count);
  const remainder = total - basePrincipal * count;
  const firstCycle = resolveBillingCycle(startDate, statementDay, dueDay);
  const [startY, startM] = firstCycle.cycleKey.split("-").map(Number);

  const plan = {
    plan_id: planId,
    tx_id: txId,
    card_id: cardId,
    bank_id: bankId,
    card_holder_type: cardHolderType,
    total_amount: total,
    periods: count,
    remainder_strategy: remainderStrategy,
    status: "active",
    created_at: new Date().toISOString(),
  };

  const events = [];
  for (let idx = 0; idx < count; idx++) {
    const isRemainderTarget =
      remainderStrategy === "last" ? idx === count - 1 : idx === 0;
    const principalAmount = basePrincipal + (isRemainderTarget ? remainder : 0);

    const ym = addMonthsToYearMonth(startY, startM, idx);
    const cycleOverride = `${String(ym.year).padStart(4, "0")}-${String(
      ym.month
    ).padStart(2, "0")}`;
    const cycleInfo = resolveBillingCycle(startDate, statementDay, dueDay, {
      billingCycleOverride: cycleOverride,
    });

    events.push({
      event_id: `${planId}_p${idx + 1}`,
      plan_id: planId,
      card_id: cardId,
      bank_id: bankId,
      period_index: idx + 1,
      principal_amount: principalAmount,
      event_type: "scheduled_installment",
      cycle_key: cycleInfo.cycleKey,
      event_date: cycleInfo.statementDate || startDate,
      due_date: cycleInfo.dueDate,
      status: "scheduled",
    });
  }

  return { plan, events };
}

/**
 * Resolves effective installment event status:
 * - "cancelled": voided/refunded installment event
 * - "paid": legacy status === "paid", OR "scheduled" with due_date <= asOfDate
 *   (when due_date is null, falls back to last calendar day of cycle_key month)
 * - "scheduled": unpaid remaining period (D-33)
 */
export function resolveInstallmentEventStatus(ev, asOfDate = null) {
  if (!ev || ev.status === "cancelled") return "cancelled";
  if (ev.status === "paid") return "paid";
  if (ev.status === "scheduled" && asOfDate) {
    let cutoffDate = ev.due_date || null;
    if (!cutoffDate && ev.cycle_key) {
      const m = /^(\d{4})-(\d{2})$/.exec(String(ev.cycle_key));
      if (m) {
        const y = Number(m[1]);
        const mo = Number(m[2]);
        cutoffDate = formatIsoDate(y, mo, daysInMonth(y, mo));
      }
    }
    if (cutoffDate && String(cutoffDate) <= String(asOfDate)) {
      return "paid";
    }
  }
  return "scheduled";
}

export function isInstallmentEventSettled(ev, asOfDate = null) {
  return resolveInstallmentEventStatus(ev, asOfDate) === "paid";
}

/**
 * Computes remaining unpaid principal across active installment plans (D-10, D-33, D-34).
 * Optionally filters out orphan plans whose parent transaction is missing from activeTransactions/activeTxIds.
 */
export function computeRemainingInstallmentPrincipal(
  plans = [],
  events = [],
  opts = null
) {
  const asOfDate = typeof opts === "string" ? opts : opts?.asOfDate ?? null;
  let validTxIdSet = null;
  let eventsByPlanId = null;
  if (opts && typeof opts === "object") {
    if (opts.activeTxIdSet instanceof Set) {
      validTxIdSet = opts.activeTxIdSet;
    } else if (opts.activeTxIds instanceof Set) {
      validTxIdSet = opts.activeTxIds;
    } else if (Array.isArray(opts.activeTxIds)) {
      validTxIdSet = new Set(opts.activeTxIds.filter(Boolean));
    } else if (Array.isArray(opts.activeTransactions)) {
      validTxIdSet = new Set(
        opts.activeTransactions.map((t) => t?.tx_id).filter(Boolean)
      );
    }
    if (opts.eventsByPlanId instanceof Map) {
      eventsByPlanId = opts.eventsByPlanId;
    }
  }
  const activePlanIds = new Set(
    plans
      .filter(
        (p) =>
          p &&
          p.status === "active" &&
          (!validTxIdSet || (p.tx_id && validTxIdSet.has(p.tx_id)))
      )
      .map((p) => p.plan_id)
  );
  let remaining = 0;
  if (eventsByPlanId) {
    for (const planId of activePlanIds) {
      const planEvs = eventsByPlanId.get(planId);
      if (!planEvs) continue;
      for (const ev of planEvs) {
        if (!ev) continue;
        if (resolveInstallmentEventStatus(ev, asOfDate) === "scheduled") {
          remaining += Number(ev.principal_amount || 0);
        }
      }
    }
    return remaining;
  }
  for (const ev of events) {
    if (!ev || !activePlanIds.has(ev.plan_id)) continue;
    if (resolveInstallmentEventStatus(ev, asOfDate) === "scheduled") {
      remaining += Number(ev.principal_amount || 0);
    }
  }
  return remaining;
}

/**
 * Converts all remaining scheduled events into one early payoff settlement event.
 */
export function buildEarlyPayoffEvent(
  plan,
  events,
  payoffDate,
  statementDay,
  dueDay = null
) {
  const updatedEvents = [];
  let remainingPrincipal = 0;
  for (const ev of events) {
    if (ev.plan_id === plan.plan_id && ev.status === "scheduled") {
      remainingPrincipal += Number(ev.principal_amount || 0);
      updatedEvents.push({ ...ev, status: "cancelled" });
    } else {
      updatedEvents.push(ev);
    }
  }

  const cycleInfo = resolveBillingCycle(payoffDate, statementDay, dueDay);
  const payoffEvent = {
    event_id: `${plan.plan_id}_payoff_${Date.now().toString(36)}`,
    plan_id: plan.plan_id,
    card_id: plan.card_id,
    bank_id: plan.bank_id,
    period_index: null,
    principal_amount: remainingPrincipal,
    event_type: "early_payoff",
    cycle_key: cycleInfo.cycleKey,
    event_date: payoffDate,
    due_date: cycleInfo.dueDate,
    status: "scheduled",
  };

  return {
    updatedPlan: { ...plan, status: "paid_off" },
    updatedEvents: [...updatedEvents, payoffEvent],
    payoffEvent,
  };
}

/**
 * Cancels remaining scheduled installment events when the underlying charge is refunded.
 */
export function buildCancelInstallmentEvents(plan, events) {
  const updatedEvents = events.map((ev) =>
    ev.plan_id === plan.plan_id && ev.status === "scheduled"
      ? { ...ev, status: "cancelled" }
      : ev
  );
  return {
    updatedPlan: { ...plan, status: "cancelled" },
    updatedEvents,
  };
}

/**
 * Computes shared bank credit limit utilization (primary + supplementary + unpaid installment principal).
 */
export function computeBankCreditUsage({
  bank,
  cards = {},
  activeTransactions = [],
  installmentPlans = [],
  installmentEvents = [],
  fxRates = DEFAULT_FX_RATES,
  asOfDate = null,
  activeTxIdSet = null,
  eventsByPlanId = null,
}) {
  const bankCardIds = new Set(
    Object.values(cards)
      .filter((c) => c && c.bank_id === bank.bank_id && c.card_type === "credit")
      .map((c) => c.card_id)
  );
  const installmentTxIds = new Set(
    installmentPlans
      .filter((p) => p && p.status !== "cancelled")
      .map((p) => p.tx_id)
  );

  let cardSpendTwd = 0;
  for (const tx of activeTransactions) {
    if (!tx.card_id || !bankCardIds.has(tx.card_id)) continue;
    if (installmentTxIds.has(tx.tx_id)) continue;
    const kind = tx.transaction_kind;
    if (
      kind !== "purchase" &&
      kind !== "ticket_topup" &&
      kind !== "bill_settlement" &&
      kind !== "refund"
    ) {
      continue;
    }
    const rate = fxRates?.[tx.currency || "TWD"] ?? 1;
    cardSpendTwd += Number(tx.amount || 0) * rate;
  }

  const bankPlans = installmentPlans.filter(
    (p) => p && p.bank_id === bank.bank_id
  );
  const remainingInstallmentPrincipal = computeRemainingInstallmentPrincipal(
    bankPlans,
    installmentEvents,
    activeTxIdSet || eventsByPlanId
      ? { asOfDate, activeTxIdSet, activeTransactions, eventsByPlanId }
      : { asOfDate, activeTransactions }
  );

  const clampedCardSpendTwd = Math.max(0, Math.round(cardSpendTwd));
  const totalUsed = Math.max(0, Math.round(cardSpendTwd) + remainingInstallmentPrincipal);
  const creditLimit = bank.credit_limit ?? null;

  return {
    bank_id: bank.bank_id,
    bank_name: bank.name,
    credit_limit: creditLimit,
    card_spend_twd: clampedCardSpendTwd,
    remaining_installment_principal: remainingInstallmentPrincipal,
    total_used: totalUsed,
    available: creditLimit !== null ? creditLimit - totalUsed : null,
    utilization_rate:
      creditLimit && creditLimit > 0 ? totalUsed / creditLimit : null,
  };
}

/**
 * Summarizes billing amounts by autopay group, keeping dual-currency balances
 * strictly separated by currency alongside a TWD reference estimate (D-18).
 */
export function summarizeAutopayGroups({
  banks = {},
  cards = {},
  activeTransactions = [],
  installmentPlans = null,
  installmentEvents = [],
  allActiveTransactions = null,
  validParentTxIds = null,
  fxRates = DEFAULT_FX_RATES,
  cycleKey = null,
}) {
  const groups = {};

  function ensureGroup(bank) {
    const groupKey = bank?.autopay_group_name || bank?.bank_id || "unknown";
    if (!groups[groupKey]) {
      groups[groupKey] = {
        group_key: groupKey,
        autopay_bank_id: bank?.autopay_bank_id ?? null,
        autopay_mode: bank?.autopay_mode ?? "none",
        amounts_by_currency: {},
        estimated_total_twd_reference: 0,
        by_holder_breakdown: { primary: 0, supplementary: 0 },
        items: [],
      };
    }
    return groups[groupKey];
  }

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
    const card = cards[tx.card_id];
    const bank = card ? banks[card.bank_id] : null;
    if (!card || !bank) continue;

    const effDate = resolveEffectiveBillingDate(tx);
    const txCycle = resolveBillingCycle(
      effDate,
      card.statement_day ?? bank.default_statement_day,
      card.due_day ?? bank.default_due_day,
      { billingCycleOverride: tx.billing_cycle_override || null }
    );
    if (cycleKey && txCycle.cycleKey !== cycleKey) continue;

    const cur = tx.currency || "TWD";
    const amt = Number(tx.amount || 0);
    const grp = ensureGroup(bank);
    grp.amounts_by_currency[cur] = (grp.amounts_by_currency[cur] || 0) + amt;

    const holder = tx.card_holder_type === "supplementary" ? "supplementary" : "primary";
    const twdEst = amt * (fxRates?.[cur] ?? 1);
    grp.by_holder_breakdown[holder] += twdEst;
    grp.items.push({
      source: "transaction",
      transaction_kind: kind,
      tx_id: tx.tx_id,
      card_id: card.card_id,
      card_holder_type: holder,
      currency: cur,
      amount: amt,
      cycle_key: txCycle.cycleKey,
      due_date: txCycle.dueDate,
    });
  }

  const hasPlanFilter = Array.isArray(installmentPlans);
  const planById = hasPlanFilter
    ? new Map(
        installmentPlans.filter((p) => p && p.plan_id).map((p) => [p.plan_id, p])
      )
    : null;
  let validParentSet = null;
  if (validParentTxIds instanceof Set) {
    validParentSet = validParentTxIds;
  } else if (Array.isArray(validParentTxIds)) {
    validParentSet = new Set(validParentTxIds.filter(Boolean));
  } else if (Array.isArray(allActiveTransactions)) {
    validParentSet = new Set(
      allActiveTransactions.map((t) => t?.tx_id).filter(Boolean)
    );
  }

  for (const ev of installmentEvents) {
    if (!ev || ev.status !== "scheduled") continue;
    if (cycleKey && ev.cycle_key !== cycleKey) continue;
    if (planById) {
      const plan = planById.get(ev.plan_id);
      if (!plan || plan.status === "cancelled") continue;
      if (validParentSet && (!plan.tx_id || !validParentSet.has(plan.tx_id))) {
        continue;
      }
    } else if (validParentSet && ev.tx_id && !validParentSet.has(ev.tx_id)) {
      continue;
    }
    const card = cards[ev.card_id];
    const bank = banks[ev.bank_id] || (card ? banks[card.bank_id] : null);
    if (!bank) continue;

    const grp = ensureGroup(bank);
    const amt = Number(ev.principal_amount || 0);
    grp.amounts_by_currency.TWD = (grp.amounts_by_currency.TWD || 0) + amt;
    grp.by_holder_breakdown.primary += amt;
    grp.items.push({
      source: "installment_event",
      event_id: ev.event_id,
      card_id: ev.card_id,
      card_holder_type: "primary",
      currency: "TWD",
      amount: amt,
      cycle_key: ev.cycle_key,
      due_date: ev.due_date,
    });
  }

  for (const grp of Object.values(groups)) {
    let twdSum = 0;
    for (const [cur, amt] of Object.entries(grp.amounts_by_currency)) {
      twdSum += amt * (fxRates?.[cur] ?? 1);
    }
    grp.estimated_total_twd_reference = Math.round(twdSum);
    grp.by_holder_breakdown.primary = Math.round(grp.by_holder_breakdown.primary);
    grp.by_holder_breakdown.supplementary = Math.round(
      grp.by_holder_breakdown.supplementary
    );
  }

  return Object.values(groups);
}

/**
 * Formats a non-wrapping period label with date range for Tab 3 cap progress bars (D-26).
 * Examples:
 * - calendar_month -> "日曆月 2026/12"
 * - billing_month (statementDay=2) -> "帳單月 2027/01期 (12/03–01/02)"
 * - quarter -> "季度 2026 Q4"
 * - campaign -> "活動全期"
 */
export function formatPeriodRangeLabel({
  capPeriod = "unlimited",
  periodKey = "",
  statementDay = null,
  dueDay = null,
  anchorDate = null,
}) {
  const toMmDd = (iso) => String(iso || "").slice(5, 10).replace("-", "/");
  switch (capPeriod) {
    case "calendar_month": {
      return `日曆月 ${String(periodKey || "").replace("-", "/")}`;
    }
    case "billing_month": {
      const ymLabel = String(periodKey || "").replace("-", "/");
      if (statementDay) {
        const cycle = resolveBillingCycle(
          anchorDate || `${periodKey}-15`,
          statementDay,
          dueDay,
          { billingCycleOverride: periodKey }
        );
        if (cycle.cycleStartDate && cycle.statementDate) {
          return `帳單月 ${ymLabel}期 (${toMmDd(cycle.cycleStartDate)}–${toMmDd(
            cycle.statementDate
          )})`;
        }
      }
      return `帳單月 ${ymLabel}期`;
    }
    case "quarter": {
      const m = /^(\d{4})-(Q\d)$/.exec(String(periodKey || "").trim());
      return m ? `季度 ${m[1]} ${m[2]}` : `季度 ${periodKey}`;
    }
    case "year":
      return `年度 ${periodKey}`;
    case "campaign":
      return "活動全期";
    case "once":
      return "單次活動";
    case "unlimited":
    default:
      return "無期間上限";
  }
}
