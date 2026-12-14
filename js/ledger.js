/**
 * Append-Only ledger engine (Phase 2B-2 / 2B-3.6 Schema 4.1, SPEC 2.3).
 * Pure ES module with zero DOM dependencies.
 */
import { TICKET_BRAND_TO_TOPUP_CHANNEL } from "./constants.js";
import { DEFAULT_TICKET_LIMITS } from "./schema.js";

/**
 * Generates a collision-resistant identifier.
 * @param {string} prefix
 * @returns {string}
 */
export function generateId(prefix = "id") {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return `${prefix}_${globalThis.crypto.randomUUID()}`;
  }
  const rand = Math.random().toString(16).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

function buildRecordBase({
  txId = generateId("tx"),
  sourceOpId,
  batchId,
  transactionKind,
  paymentChannel = null,
  channelMode = "physical",
  isOverseasAcquirer = false,
  paymentInstrumentType = null,
  paymentInstrumentId = null,
  cardId = null,
  cardHolderType = null,
  cardVariantCurrency = null,
  activeSwitchPlanId = null,
  matchedRuleId = null,
  recordedRewardTwd = null,
  accountId = null,
  expenseCategory = null,
  isSpecialTicketCategory = false,
  amount,
  currency = "TWD",
  transactionDate,
  postedDate = null,
  billingCycleOverride = null,
  projectId = null,
  merchant = null,
  note = null,
  reversesTxId = null,
  reversesBatchId = null,
  refundsTxId = null,
  recurringRuleId = null,
  recurringOccurrenceDate = null,
  createdAt = new Date().toISOString(),
}) {
  if (!sourceOpId) throw new Error("sourceOpId is required");
  if (!batchId) throw new Error("batchId is required");
  if (!transactionDate) throw new Error("transactionDate is required");

  return {
    tx_id: txId,
    source_op_id: sourceOpId,
    batch_id: batchId,
    transaction_kind: transactionKind,
    payment_channel: paymentChannel,
    channel_mode: channelMode || "physical",
    is_overseas_acquirer: Boolean(isOverseasAcquirer),
    payment_instrument_type: paymentInstrumentType,
    payment_instrument_id: paymentInstrumentId,
    card_id: cardId,
    card_holder_type: cardId ? cardHolderType || "primary" : null,
    card_variant_currency: cardId ? cardVariantCurrency ?? null : null,
    active_switch_plan_id: activeSwitchPlanId ?? null,
    matched_rule_id: matchedRuleId ?? null,
    recorded_reward_twd:
      recordedRewardTwd !== null &&
      recordedRewardTwd !== undefined &&
      Number.isFinite(Number(recordedRewardTwd))
        ? Number(recordedRewardTwd)
        : null,
    account_id: accountId,
    expense_category: expenseCategory,
    is_special_ticket_category: Boolean(isSpecialTicketCategory),
    amount: Number(amount),
    currency,
    transaction_date: transactionDate,
    posted_date: postedDate ?? null,
    billing_cycle_override: billingCycleOverride ?? null,
    project_id: projectId ?? null,
    merchant: merchant ?? null,
    note: note ?? null,
    reverses_tx_id: reversesTxId ?? null,
    reverses_batch_id: reversesBatchId ?? null,
    refunds_tx_id: refundsTxId ?? null,
    recurring_rule_id: recurringRuleId ?? null,
    recurring_occurrence_date: recurringOccurrenceDate ?? null,
    created_at: createdAt,
  };
}

/**
 * Transitions an e-ticket sub-account's balance_tracking state across two states:
 * "uninitialized" | "tracked" (D-23; "untracked" removed in 2B-3.8).
 *
 * @param {Record<string, any>} subAccount
 * @param {"tracked" | "uninitialized"} [mode]
 * @param {{ initialBalance?: number }} [options]
 */
export function initializeTicketTracking(
  subAccount,
  mode = "tracked",
  { initialBalance = 0 } = {}
) {
  if (!subAccount?.sub_account_id) {
    throw new Error("缺少有效的電子票證子帳戶");
  }
  if (mode === "tracked") {
    const bal = Number(initialBalance);
    if (!Number.isFinite(bal) || bal < 0) {
      throw new Error("初始餘額必須為大於或等於 0 的數字");
    }
    return {
      ...subAccount,
      balance_tracking: "tracked",
      balance: bal,
      revision: (subAccount.revision || 1) + 1,
    };
  }
  if (mode === "uninitialized") {
    return {
      ...subAccount,
      balance_tracking: "uninitialized",
      balance: null,
      revision: (subAccount.revision || 1) + 1,
    };
  }
  throw new Error(`不支援的票證餘額追蹤模式: ${mode}`);
}

function resolveInitialSubAccountBalance(sa) {
  if (!sa) return 0;
  const isTicket = sa.type === "e_ticket" || Boolean(sa.ticket_brand);
  if (isTicket) {
    const tracking =
      sa.balance_tracking === "tracked"
        ? "tracked"
        : sa.balance_tracking === "uninitialized" || sa.balance_tracking === "untracked"
        ? "uninitialized"
        : typeof sa.balance === "number" && Number.isFinite(sa.balance)
        ? "tracked"
        : "uninitialized";
    if (tracking === "uninitialized") {
      return null;
    }
    return sa.balance !== null && sa.balance !== undefined ? Number(sa.balance) : 0;
  }
  return Number(sa.balance ?? 0);
}

/**
 * Projects current effective ledger state from append-only transactions.
 * Reversal records void target transactions/batches dynamically without mutating originals.
 * Preserves null balances on uninitialized / untracked e-tickets (never coerces null -> 0).
 *
 * @param {Array<Record<string, any>>} transactions
 * @param {Record<string, Record<string, any>>} [subAccountsMap]
 */
export function projectLedgerState(transactions = [], subAccountsMap = {}) {
  const voidedTxIds = new Set();
  const voidedBatchIds = new Set();
  const reversals = [];

  for (const tx of transactions) {
    if (tx?.transaction_kind === "reversal") {
      reversals.push(tx);
      if (tx.reverses_tx_id) voidedTxIds.add(tx.reverses_tx_id);
      if (tx.reverses_batch_id) voidedBatchIds.add(tx.reverses_batch_id);
    }
  }

  const activeTransactions = [];
  const expenseTotalsByCurrency = {};
  const subAccountBalances = {};
  const dailyTicketTopups = {};
  const cardBillTransactions = [];

  for (const [subId, sa] of Object.entries(subAccountsMap || {})) {
    subAccountBalances[subId] = resolveInitialSubAccountBalance(sa);
  }

  for (const tx of transactions) {
    if (!tx || tx.transaction_kind === "reversal") continue;
    if (voidedTxIds.has(tx.tx_id) || voidedBatchIds.has(tx.batch_id)) continue;

    activeTransactions.push(tx);
    const kind = tx.transaction_kind;
    const amt = Number(tx.amount || 0);
    const cur = tx.currency || "TWD";

    // Only purchase, bill_accrual, and refund (negative) affect actual net spending (bill_settlement does NOT double-count)
    if (kind === "purchase" || kind === "bill_accrual" || kind === "refund") {
      expenseTotalsByCurrency[cur] = (expenseTotalsByCurrency[cur] || 0) + amt;
    }

    // Track sub-account balances (e-ticket & pass-through liability)
    if (tx.account_id) {
      const accId = tx.account_id;
      const curBal = subAccountBalances[accId];

      if (kind === "ticket_topup") {
        subAccountBalances[accId] = (curBal ?? 0) + amt;
        const dayKey = `${accId}__${tx.transaction_date}`;
        dailyTicketTopups[dayKey] = (dailyTicketTopups[dayKey] || 0) + amt;
      } else if (kind === "purchase" && tx.payment_instrument_type === "e_ticket") {
        if (curBal !== null && curBal !== undefined) {
          subAccountBalances[accId] = curBal - amt;
        } else if (!(accId in subAccountBalances)) {
          subAccountBalances[accId] = 0 - amt;
        }
      } else if (kind === "adjustment") {
        subAccountBalances[accId] = (curBal ?? 0) + amt;
      } else if (kind === "bill_accrual") {
        subAccountBalances[accId] = (curBal ?? 0) + amt;
      } else if (kind === "bill_settlement") {
        subAccountBalances[accId] = (curBal ?? 0) - amt;
      }
    }

    if (
      tx.card_id &&
      (kind === "purchase" ||
        kind === "ticket_topup" ||
        kind === "bill_settlement" ||
        kind === "refund")
    ) {
      cardBillTransactions.push(tx);
    }
  }

  return {
    activeTransactions,
    reversals,
    voidedTxIds,
    voidedBatchIds,
    expenseTotalsByCurrency,
    subAccountBalances,
    dailyTicketTopups,
    cardBillTransactions,
  };
}

/**
 * Builds a general credit/debit/cash expense batch.
 */
export function buildPurchaseBatch({
  amount,
  currency = "TWD",
  cardId = null,
  cardHolderType = "primary",
  cardVariantCurrency = null,
  activeSwitchPlanId = null,
  matchedRuleId = null,
  recordedRewardTwd = null,
  paymentChannel = "實體卡",
  channelMode = "physical",
  isOverseasAcquirer = false,
  paymentInstrumentType = cardId ? "credit_card" : "cash",
  paymentInstrumentId = cardId || null,
  expenseCategory = "其他",
  transactionDate,
  postedDate = null,
  billingCycleOverride = null,
  projectId = null,
  merchant = null,
  note = null,
  recurringRuleId = null,
  recurringOccurrenceDate = null,
  sourceOpId = generateId("op"),
  batchId = generateId("batch"),
  createdAt = new Date().toISOString(),
}) {
  if (!(Number(amount) > 0)) {
    throw new Error("消費金額必須大於 0");
  }
  const tx = buildRecordBase({
    sourceOpId,
    batchId,
    transactionKind: "purchase",
    paymentChannel,
    channelMode,
    isOverseasAcquirer,
    paymentInstrumentType,
    paymentInstrumentId,
    cardId,
    cardHolderType,
    cardVariantCurrency,
    activeSwitchPlanId,
    matchedRuleId,
    recordedRewardTwd,
    expenseCategory,
    amount,
    currency,
    transactionDate,
    postedDate,
    billingCycleOverride,
    projectId,
    merchant,
    note,
    recurringRuleId,
    recurringOccurrenceDate,
    createdAt,
  });
  return {
    batch_id: batchId,
    source_op_id: sourceOpId,
    transactions: [tx],
    warnings: [],
  };
}

/**
 * Builds an e-ticket purchase batch (2-state balance_tracking: "uninitialized" | "tracked", D-23).
 * - "tracked": splits shortfalls into N ticket_topup records + 1 purchase record under one batch_id
 *   with non-blocking 4-limit warnings (D-08).
 * - "uninitialized": emits non-blocking warning prompting balance setup, NEVER fabricates phantom topups.
 */
export function buildTicketSpendBatch({
  spendAmount,
  subAccount,
  ledgerState = null,
  isSpecialTicketCategory = false,
  paymentChannel = null,
  expenseCategory = isSpecialTicketCategory ? "交通" : "其他",
  transactionDate,
  postedDate = null,
  projectId = null,
  merchant = null,
  note = null,
  recurringRuleId = null,
  recurringOccurrenceDate = null,
  sourceOpId = generateId("op"),
  batchId = generateId("batch"),
  createdAt = new Date().toISOString(),
}) {
  if (!subAccount?.sub_account_id) {
    throw new Error("缺少有效的電子票證子帳戶");
  }
  const amount = Number(spendAmount);
  if (!(amount > 0)) {
    throw new Error("票證消費金額必須大於 0");
  }

  const subId = subAccount.sub_account_id;
  const tracking =
    subAccount.balance_tracking === "tracked"
      ? "tracked"
      : subAccount.balance_tracking === "uninitialized" ||
        subAccount.balance_tracking === "untracked"
      ? "uninitialized"
      : subAccount.balance === null || subAccount.balance === undefined
      ? "uninitialized"
      : "tracked";

  const ledgerBal = ledgerState?.subAccountBalances?.[subId];
  const hasTrackedBalance =
    tracking === "tracked" ||
    (typeof ledgerBal === "number" && Number.isFinite(ledgerBal));

  const warnings = [];
  let topupCount = 0;
  let topupTotal = 0;
  let peakBalance = null;
  let balanceAfter = null;
  const transactions = [];

  if (!hasTrackedBalance) {
    warnings.push({
      code: "balance_uninitialized",
      message: "票證尚未設定初始餘額，請先於設定啟用並輸入餘額（本次不自動加值）",
    });
  } else {
    const currentBalance =
      typeof ledgerBal === "number" && Number.isFinite(ledgerBal)
        ? ledgerBal
        : Number(subAccount.balance ?? 0);
    const dayKey = `${subId}__${transactionDate}`;
    const sameDayTopupSum = ledgerState?.dailyTicketTopups?.[dayKey] ?? 0;

    const unit = Number(
      subAccount.auto_topup_amount ?? DEFAULT_TICKET_LIMITS.auto_topup_amount
    );
    const maxBalance = Number(
      subAccount.max_balance ?? DEFAULT_TICKET_LIMITS.max_balance
    );
    const perTxLimit = Number(
      isSpecialTicketCategory
        ? subAccount.single_fee_transit_limit ??
            subAccount.max_topup_per_tx_special ??
            DEFAULT_TICKET_LIMITS.single_fee_transit_limit
        : subAccount.single_general_limit ??
            subAccount.max_topup_per_tx_general ??
            DEFAULT_TICKET_LIMITS.single_general_limit
    );
    const dailyLimit = Number(
      subAccount.daily_auto_topup_limit ??
        subAccount.max_topup_per_day ??
        DEFAULT_TICKET_LIMITS.daily_auto_topup_limit
    );

    const shortfall = Math.max(0, amount - currentBalance);
    topupCount = shortfall > 0 ? Math.ceil(shortfall / unit) : 0;
    topupTotal = topupCount * unit;
    peakBalance = currentBalance + topupTotal;
    balanceAfter = peakBalance - amount;

    if (topupCount > 0) {
      if (subAccount.allow_multi_topup === false && topupCount > 1) {
        warnings.push({
          code: "multi_topup_disabled",
          message: `此票證設定不允許單筆多次加值，本次需加值 ${topupCount} 次共 ${topupTotal} 元`,
        });
      }
      if (topupTotal > perTxLimit) {
        const catLabel = isSpecialTicketCategory ? "規費／大眾運輸" : "一般消費";
        warnings.push({
          code: "single_tx_limit_exceeded",
          message: `${catLabel}單次需加值 ${topupTotal} 元，超過每次上限 ${perTxLimit} 元`,
        });
      }
      if (sameDayTopupSum + topupTotal > dailyLimit) {
        warnings.push({
          code: "daily_limit_exceeded",
          message: `當日累積自動加值將達 ${sameDayTopupSum + topupTotal} 元，超過每日上限 ${dailyLimit} 元`,
        });
      }
      if (peakBalance > maxBalance) {
        warnings.push({
          code: "balance_limit_exceeded",
          message: `加值後峰值餘額將達 ${peakBalance} 元，超過儲值餘額上限 ${maxBalance} 元`,
        });
      }
    }

    const reservedChannel =
      TICKET_BRAND_TO_TOPUP_CHANNEL[subAccount.ticket_brand] ||
      `${subAccount.ticket_brand || "電子票證"}自動加值`;

    for (let i = 0; i < topupCount; i++) {
      transactions.push(
        buildRecordBase({
          sourceOpId,
          batchId,
          transactionKind: "ticket_topup",
          paymentChannel: reservedChannel,
          channelMode: "physical",
          paymentInstrumentType: "credit_card",
          paymentInstrumentId: subAccount.parent_card_id || null,
          cardId: subAccount.parent_card_id || null,
          cardHolderType: "primary",
          accountId: subId,
          expenseCategory: null,
          isSpecialTicketCategory,
          amount: unit,
          currency: "TWD",
          transactionDate,
          postedDate,
          projectId,
          merchant,
          note: `自動加值 (${i + 1}/${topupCount})`,
          createdAt,
        })
      );
    }
  }

  transactions.push(
    buildRecordBase({
      sourceOpId,
      batchId,
      transactionKind: "purchase",
      paymentChannel: paymentChannel || subAccount.ticket_brand || "電子票證",
      channelMode: "physical",
      paymentInstrumentType: "e_ticket",
      paymentInstrumentId: subId,
      cardId: null,
      accountId: subId,
      expenseCategory,
      isSpecialTicketCategory,
      amount,
      currency: "TWD",
      transactionDate,
      postedDate: null,
      projectId,
      merchant,
      note,
      createdAt,
    })
  );

  return {
    batch_id: batchId,
    source_op_id: sourceOpId,
    transactions,
    warnings,
    summary: {
      balanceTracking: hasTrackedBalance ? "tracked" : tracking,
      topupCount,
      topupTotal,
      peakBalance,
      balanceAfter,
    },
  };
}

/**
 * Builds an append-only balance adjustment entry when user inputs actual ticket balance.
 */
export function buildBalanceAdjustmentBatch({
  subAccountId,
  actualBalance,
  currentBalance = 0,
  transactionDate,
  note = "手動校正餘額",
  sourceOpId = generateId("op"),
  batchId = generateId("batch"),
  createdAt = new Date().toISOString(),
}) {
  const baseBal =
    currentBalance === null || currentBalance === undefined
      ? 0
      : Number(currentBalance);
  const delta = Number(actualBalance) - baseBal;
  const tx = buildRecordBase({
    sourceOpId,
    batchId,
    transactionKind: "adjustment",
    paymentChannel: "餘額校正",
    paymentInstrumentType: "e_ticket",
    paymentInstrumentId: subAccountId,
    cardId: null,
    accountId: subAccountId,
    expenseCategory: null,
    amount: delta,
    currency: "TWD",
    transactionDate,
    note,
    createdAt,
  });
  return {
    batch_id: batchId,
    source_op_id: sourceOpId,
    delta,
    transactions: [tx],
    warnings: [],
  };
}

/**
 * Builds either a pass-through liability accrual (records expense, increases liability)
 * or settlement (reduces liability, charges credit card without double-counting expense).
 */
export function buildPassThroughBillBatch({
  mode,
  accountId,
  amount,
  currency = "TWD",
  cardId = null,
  cardHolderType = "primary",
  cardVariantCurrency = null,
  activeSwitchPlanId = null,
  matchedRuleId = null,
  recordedRewardTwd = null,
  paymentChannel = "實體卡",
  channelMode = "physical",
  isOverseasAcquirer = false,
  transactionDate,
  postedDate = null,
  expenseCategory = "電信帳單",
  merchant = null,
  note = null,
  recurringRuleId = null,
  recurringOccurrenceDate = null,
  sourceOpId = generateId("op"),
  batchId = generateId("batch"),
  createdAt = new Date().toISOString(),
}) {
  if (!(Number(amount) > 0)) {
    throw new Error("帳務金額必須大於 0");
  }
  if (!accountId) {
    throw new Error("必須指定過渡負債帳戶 accountId");
  }

  if (mode === "accrual") {
    return {
      batch_id: batchId,
      source_op_id: sourceOpId,
      transactions: [
        buildRecordBase({
          sourceOpId,
          batchId,
          transactionKind: "bill_accrual",
          paymentChannel: "過渡立帳",
          paymentInstrumentType: "pass_through_bill",
          paymentInstrumentId: accountId,
          cardId: null,
          accountId,
          expenseCategory,
          amount,
          currency,
          transactionDate,
          merchant,
          note,
          createdAt,
        }),
      ],
      warnings: [],
    };
  }

  if (mode === "settlement") {
    if (!cardId) {
      throw new Error("過渡帳單結算必須指定支付信用卡 cardId");
    }
    return {
      batch_id: batchId,
      source_op_id: sourceOpId,
      transactions: [
        buildRecordBase({
          sourceOpId,
          batchId,
          transactionKind: "bill_settlement",
          paymentChannel,
          channelMode,
          isOverseasAcquirer,
          paymentInstrumentType: "credit_card",
          paymentInstrumentId: cardId,
          cardId,
          cardHolderType,
          cardVariantCurrency,
          activeSwitchPlanId,
          matchedRuleId,
          recordedRewardTwd,
          accountId,
          expenseCategory,
          amount,
          currency,
          transactionDate,
          postedDate,
          merchant,
          note,
          createdAt,
        }),
      ],
      warnings: [],
    };
  }

  throw new Error(`不支援的過渡帳務模式: ${mode}`);
}

/**
 * Builds an append-only reversal record targeting either a batch_id or tx_id.
 * Prevents double reversal.
 */
export function buildReversalBatch({
  targetBatchId = null,
  targetTxId = null,
  transactions = [],
  installmentPlans = [],
  installmentEvents = [],
  transactionDate,
  note = "沖銷紀錄",
  sourceOpId = generateId("op"),
  batchId = generateId("batch"),
  createdAt = new Date().toISOString(),
}) {
  if (!targetBatchId && !targetTxId) {
    throw new Error("沖銷必須指定 targetBatchId 或 targetTxId");
  }
  const state = projectLedgerState(transactions);
  const reversedTxIds = new Set();

  if (targetBatchId) {
    if (state.voidedBatchIds.has(targetBatchId)) {
      throw new Error(`批次 ${targetBatchId} 已被沖銷，禁止重複沖銷`);
    }
    const matching = state.activeTransactions.filter(
      (tx) => tx.batch_id === targetBatchId
    );
    if (matching.length === 0) {
      throw new Error(`找不到可沖銷之有效批次: ${targetBatchId}`);
    }
    for (const tx of matching) {
      if (tx?.tx_id) reversedTxIds.add(tx.tx_id);
    }
  } else if (targetTxId) {
    if (state.voidedTxIds.has(targetTxId)) {
      throw new Error(`交易 ${targetTxId} 已被沖銷，禁止重複沖銷`);
    }
    const found = state.activeTransactions.find((tx) => tx.tx_id === targetTxId);
    if (!found) {
      throw new Error(`找不到可沖銷之有效交易: ${targetTxId}`);
    }
    if (found.tx_id) reversedTxIds.add(found.tx_id);
  }

  const matchedPlans = Array.isArray(installmentPlans)
    ? installmentPlans.filter(
        (p) => p && p.status !== "cancelled" && reversedTxIds.has(p.tx_id)
      )
    : [];
  const matchedPlanIds = new Set(matchedPlans.map((p) => p.plan_id));
  const cancelledInstallmentPlans = matchedPlans.map((p) => ({
    ...p,
    status: "cancelled",
  }));
  const cancelledInstallmentEvents = Array.isArray(installmentEvents)
    ? installmentEvents
        .filter(
          (ev) =>
            ev &&
            matchedPlanIds.has(ev.plan_id) &&
            ev.status === "scheduled"
        )
        .map((ev) => ({ ...ev, status: "cancelled" }))
    : [];

  const reversalTx = buildRecordBase({
    sourceOpId,
    batchId,
    transactionKind: "reversal",
    paymentChannel: null,
    paymentInstrumentType: null,
    paymentInstrumentId: null,
    cardId: null,
    accountId: null,
    amount: 0,
    currency: "TWD",
    transactionDate,
    note,
    reversesTxId: targetTxId,
    reversesBatchId: targetBatchId,
    createdAt,
  });

  return {
    batch_id: batchId,
    source_op_id: sourceOpId,
    transactions: [reversalTx],
    warnings: [],
    cancelledInstallmentPlans,
    cancelledInstallmentEvents,
  };
}

/**
 * Builds an append-only negative refund batch (transaction_kind: "refund") linked to an original transaction.
 * Supports full or partial refunds and custom cycle attribution without voiding the original entry (D-24).
 */
export function buildRefundBatch({
  originalTx,
  card = null,
  refundAmount,
  refundDate,
  postedDate = null,
  billingCycleOverride = null,
  recordedRewardTwd = undefined,
  note = null,
  sourceOpId = generateId("op"),
  batchId = generateId("batch"),
  createdAt = new Date().toISOString(),
}) {
  if (!originalTx?.tx_id) {
    throw new Error("刷退必須指定原消費紀錄 originalTx");
  }
  const rAmt = Number(refundAmount);
  if (!(rAmt > 0)) {
    throw new Error("刷退金額必須大於 0");
  }
  if (!refundDate) {
    throw new Error("必須指定刷退日期");
  }

  const warnings = [];
  const cur = originalTx.currency || "TWD";
  const isFxOrOverseas = cur !== "TWD" || Boolean(originalTx.is_overseas_acquirer);
  if (isFxOrOverseas && card && card.fx_refund_fee_back === false) {
    warnings.push({
      code: "fx_refund_fee_not_returned",
      message: "不退 1.5% 手續費",
    });
  }

  let resolvedRefundRewardTwd = null;
  if (
    recordedRewardTwd !== undefined &&
    recordedRewardTwd !== null &&
    Number.isFinite(Number(recordedRewardTwd))
  ) {
    resolvedRefundRewardTwd = -Math.abs(Number(recordedRewardTwd));
  } else if (
    recordedRewardTwd === undefined &&
    typeof originalTx.recorded_reward_twd === "number" &&
    Number.isFinite(originalTx.recorded_reward_twd) &&
    Number(originalTx.amount) > 0
  ) {
    resolvedRefundRewardTwd = -Math.round(
      (Math.abs(rAmt) / Number(originalTx.amount)) *
        Math.max(0, originalTx.recorded_reward_twd)
    );
  }

  const tx = buildRecordBase({
    sourceOpId,
    batchId,
    transactionKind: "refund",
    paymentChannel: originalTx.payment_channel || null,
    channelMode: originalTx.channel_mode || "physical",
    isOverseasAcquirer: Boolean(originalTx.is_overseas_acquirer),
    paymentInstrumentType:
      originalTx.payment_instrument_type ||
      (originalTx.card_id ? "credit_card" : "cash"),
    paymentInstrumentId:
      originalTx.payment_instrument_id || originalTx.card_id || null,
    cardId: originalTx.card_id || null,
    cardHolderType: originalTx.card_id
      ? originalTx.card_holder_type || "primary"
      : null,
    cardVariantCurrency:
      originalTx.card_id ? originalTx.card_variant_currency ?? null : null,
    activeSwitchPlanId: originalTx.active_switch_plan_id ?? null,
    matchedRuleId: originalTx.matched_rule_id ?? null,
    recordedRewardTwd: resolvedRefundRewardTwd,
    accountId: originalTx.account_id || null,
    expenseCategory: originalTx.expense_category || null,
    amount: -Math.abs(rAmt),
    currency: cur,
    transactionDate: refundDate,
    postedDate,
    billingCycleOverride,
    projectId: originalTx.project_id || null,
    merchant: originalTx.merchant || null,
    note:
      note ??
      (originalTx.merchant ? `刷退：${originalTx.merchant}` : "消費刷退"),
    refundsTxId: originalTx.tx_id,
    createdAt,
  });

  return {
    batch_id: batchId,
    source_op_id: sourceOpId,
    transactions: [tx],
    warnings,
  };
}

/**
 * Supports standard UI "Edit" by automatically creating a reversal of the old batch
 * and appending the replacement transactions in one atomic operation (D-07).
 */
export function buildEditBatch({
  targetBatchId,
  existingTransactions,
  replacementTransactions,
  transactionDate,
  sourceOpId = generateId("op"),
  reversalBatchId = generateId("batch"),
  createdAt = new Date().toISOString(),
}) {
  const reversal = buildReversalBatch({
    targetBatchId,
    transactions: existingTransactions,
    transactionDate,
    note: "編輯替換自動沖銷",
    sourceOpId,
    batchId: reversalBatchId,
    createdAt,
  });

  return {
    source_op_id: sourceOpId,
    transactions: [...reversal.transactions, ...replacementTransactions],
    warnings: [],
  };
}

/**
 * Atomically commits a ledger batch (and optional installment plan/events/sync queue item)
 * inside a single IndexedDB readwrite transaction.
 */
export function commitLedgerBatch(
  db,
  batch,
  {
    installmentPlan = null,
    installmentPlans = [],
    installmentEvents = [],
    queueItem = null,
  } = {}
) {
  const plansToPut = [
    ...(installmentPlan ? [installmentPlan] : []),
    ...(Array.isArray(installmentPlans) ? installmentPlans.filter(Boolean) : []),
  ];
  const storeNames = ["transactions"];
  if (plansToPut.length > 0) storeNames.push("installment_plans");
  if (installmentEvents.length > 0) storeNames.push("installment_events");
  if (queueItem) storeNames.push("sync_queue");

  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeNames, "readwrite");
    const txStore = tx.objectStore("transactions");
    for (const row of batch.transactions || []) {
      txStore.put(row);
    }
    if (plansToPut.length > 0) {
      const planStore = tx.objectStore("installment_plans");
      for (const plan of plansToPut) {
        planStore.put(plan);
      }
    }
    if (installmentEvents.length > 0) {
      const evStore = tx.objectStore("installment_events");
      for (const ev of installmentEvents) {
        evStore.put(ev);
      }
    }
    if (queueItem) {
      tx.objectStore("sync_queue").put(queueItem);
    }

    tx.oncomplete = () => resolve(batch);
    tx.onerror = () => reject(tx.error || new Error("寫入帳務批次失敗"));
    tx.onabort = () => reject(tx.error || new Error("寫入帳務批次中止"));
  });
}

// ============================================================================
// Recurring Expense Scheduling & Auto-Post Helpers (Phase 2B-3.17, D-40)
// ============================================================================

function parseIsoParts(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || "").trim());
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

function formatUtcIso(dateObj) {
  const y = dateObj.getUTCFullYear();
  const m = String(dateObj.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dateObj.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function daysInUtcMonth(year, month1Based) {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

/**
 * Computes the date for `stepIndex` occurrences after `anchorDateIso` without month-end drift.
 * Example: anchor 2026-01-31, unit "month", interval 1 -> step 1: 2026-02-28, step 2: 2026-03-31.
 */
export function advanceRecurringDate(
  anchorDateIso,
  freqUnit = "month",
  freqInterval = 1,
  stepIndex = 1
) {
  const parts = parseIsoParts(anchorDateIso);
  if (!parts) return anchorDateIso;
  const interval = Math.max(1, Math.floor(Number(freqInterval) || 1));
  const steps = Math.max(0, Math.floor(Number(stepIndex) || 0));
  if (steps === 0) return anchorDateIso;

  if (freqUnit === "day") {
    const dt = new Date(Date.UTC(parts.y, parts.m - 1, parts.d + interval * steps));
    return formatUtcIso(dt);
  }
  if (freqUnit === "week") {
    const dt = new Date(Date.UTC(parts.y, parts.m - 1, parts.d + 7 * interval * steps));
    return formatUtcIso(dt);
  }
  if (freqUnit === "year") {
    const targetY = parts.y + interval * steps;
    const clampedD = Math.min(parts.d, daysInUtcMonth(targetY, parts.m));
    return formatUtcIso(new Date(Date.UTC(targetY, parts.m - 1, clampedD)));
  }
  // Default: "month"
  const totalMonths = parts.y * 12 + (parts.m - 1) + interval * steps;
  const targetY = Math.floor(totalMonths / 12);
  const targetM = (totalMonths % 12) + 1;
  const clampedD = Math.min(parts.d, daysInUtcMonth(targetY, targetM));
  return formatUtcIso(new Date(Date.UTC(targetY, targetM - 1, clampedD)));
}

/**
 * Formats a concise Traditional Chinese frequency label (e.g. "每月", "每2週", "每3月").
 */
export function formatRecurringFrequencyLabel(freqUnit, freqInterval = 1) {
  const n = Math.max(1, Math.floor(Number(freqInterval) || 1));
  const unitMap = { day: "天", week: "週", month: "月", year: "年" };
  const u = unitMap[freqUnit] || "月";
  return n === 1 ? `每${u}` : `每${n}${u}`;
}

/**
 * Collects all due recurring occurrences up to `todayIso` in chronological order.
 * Pure & idempotent: checks ALL existing transactions (including voided ones) so
 * voided occurrences never resurrect and reopening the app never double-posts.
 */
export function collectDueRecurringOccurrences({
  rules = [],
  existingTransactions = [],
  todayIso,
  maxPerRun = 60,
}) {
  const seenKeys = new Set();
  for (const tx of existingTransactions || []) {
    if (tx && tx.recurring_rule_id && tx.recurring_occurrence_date) {
      seenKeys.add(`${tx.recurring_rule_id}::${tx.recurring_occurrence_date}`);
    }
  }

  const dueItems = [];
  let rulesChanged = false;
  const updatedRules = [];

  for (const rawRule of rules || []) {
    if (!rawRule || !rawRule.rule_id) continue;
    const rule = { ...rawRule };

    if (rule.status !== "active" || !rule.next_run_date) {
      updatedRules.push(rule);
      continue;
    }

    const totalOcc =
      rule.total_occurrences !== null &&
      rule.total_occurrences !== undefined &&
      Number(rule.total_occurrences) > 0
        ? Math.floor(Number(rule.total_occurrences))
        : null;
    let executed = Math.max(0, Math.floor(Number(rule.executed_count) || 0));
    let anchorStep = Math.max(
      0,
      Math.floor(
        rule.anchor_step !== undefined && rule.anchor_step !== null
          ? Number(rule.anchor_step)
          : executed
      )
    );
    const anchorDate = rule.anchor_date || rule.next_run_date;
    let nextDate = rule.next_run_date;
    let thisRuleChanged = false;

    while (
      nextDate &&
      nextDate <= todayIso &&
      (totalOcc === null || executed < totalOcc) &&
      dueItems.length < maxPerRun
    ) {
      const occKey = `${rule.rule_id}::${nextDate}`;
      if (!seenKeys.has(occKey)) {
        dueItems.push({ rule: { ...rule }, occurrenceDate: nextDate });
        seenKeys.add(occKey);
      }
      executed += 1;
      anchorStep += 1;
      thisRuleChanged = true;

      const candidateNext = advanceRecurringDate(
        anchorDate,
        rule.freq_unit || "month",
        rule.freq_interval || 1,
        anchorStep
      );
      if (candidateNext <= nextDate) {
        // Safety guard against malformed anchor/interval causing infinite loop
        nextDate = advanceRecurringDate(nextDate, rule.freq_unit || "month", rule.freq_interval || 1, 1);
      } else {
        nextDate = candidateNext;
      }
    }

    if (totalOcc !== null && executed >= totalOcc && rule.status === "active") {
      rule.status = "completed";
      thisRuleChanged = true;
    }

    if (thisRuleChanged) {
      rule.executed_count = executed;
      rule.anchor_step = anchorStep;
      rule.next_run_date = rule.status === "completed" ? null : nextDate;
      rule.updated_at = new Date().toISOString();
      rulesChanged = true;
    }

    updatedRules.push(rule);
  }

  dueItems.sort((a, b) =>
    String(a.occurrenceDate).localeCompare(String(b.occurrenceDate))
  );

  return { dueItems, updatedRules, rulesChanged };
}
