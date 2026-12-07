import {
  CURRENCIES,
  DEFAULT_TX_CATEGORIES,
  MOBILE_PAYMENT_CHANNELS,
  formatCurrencyAmount,
  getCurrencyLabel,
  getCurrencySymbol,
  sortTicketsByBrandAndName,
  sortTxCategoriesMap,
} from "./constants.js";
import { put, setAppState, updateInstallmentRecords } from "./db.js";
import {
  advanceRecurringDate,
  buildEditBatch,
  buildPassThroughBillBatch,
  buildPurchaseBatch,
  buildRefundBatch,
  buildReversalBatch,
  buildTicketSpendBatch,
  commitLedgerBatch,
  formatRecurringFrequencyLabel,
  generateId,
  initializeTicketTracking,
  projectLedgerState,
} from "./ledger.js";
import {
  buildCancelInstallmentEvents,
  createInstallmentPlan,
  shiftTransactionToNextCycle,
} from "./billing.js";
import {
  calculateRuleReward,
  resolveTransactionRewardSnapshot,
} from "./reward-engine.js";

export function computeSnapshotForCardTx(
  ctx,
  {
    card = null,
    amount,
    currency = "TWD",
    txDate,
    postedDate = null,
    billingCycleOverride = null,
    paymentChannel = "實體卡",
    channelMode = "physical",
    isOverseasAcquirer = false,
    merchant = "",
    isInstallment = false,
    installmentPeriods = 1,
    activeSwitchPlanId = undefined,
    transactionsOverride = null,
  }
) {
  if (!card) {
    return {
      activeSwitchPlanId: null,
      matchedRuleId: null,
      recordedRewardTwd: null,
    };
  }
  const snap = resolveTransactionRewardSnapshot({
    card,
    bank: ctx.banksById[card.bank_id] || null,
    rules: ctx.rulesById,
    switchPlans: ctx.switchPlans,
    activeSwitchPlans: ctx.appState?.active_switch_plans || {},
    activeSwitchPlanId,
    transactions: transactionsOverride || ctx.rawStores?.transactions || [],
    ruleRegistrations: ctx.rawStores?.rule_registrations || [],
    monthlyConditions: ctx.monthlyConditions || {},
    twCalendarOverrides: ctx.twCalendarOverrides,
    merchantCatalog: ctx.merchantCatalog,
    merchantDisambiguation: ctx.merchantDisambiguation,
    paymentChannelBankRestrictions: ctx.paymentChannelBankRestrictions,
    cardsById: ctx.cardsById,
    fxRates: ctx.fxRates,
    amount,
    currency,
    txDate,
    postedDate,
    billingCycleOverride,
    paymentChannel,
    channelMode,
    isOverseasAcquirer,
    merchant,
    isInstallment,
    installmentPeriods,
  });
  return {
    activeSwitchPlanId: snap.active_switch_plan_id,
    matchedRuleId: snap.matched_rule_id,
    recordedRewardTwd: snap.recorded_reward_twd,
  };
}

function isValidTxCatMap(raw) {
  return (
    raw &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    Object.entries(raw).some(
      ([major, subs]) => major && Array.isArray(subs) && subs.length > 0
    )
  );
}

function getTxCategoriesMap(ctx) {
  const source = isValidTxCatMap(ctx?.txCategories)
    ? ctx.txCategories
    : isValidTxCatMap(ctx?.seedMeta?.tx_categories)
    ? ctx.seedMeta.tx_categories
    : DEFAULT_TX_CATEGORIES;
  return sortTxCategoriesMap(source);
}

function getCategoryPickerOptions(ctx) {
  const catMap = getTxCategoriesMap(ctx);
  const opts = [];
  for (const [major, subs] of Object.entries(catMap)) {
    for (const sub of subs) {
      opts.push({
        value: `${major} / ${sub}`,
        label: sub,
        group: major,
      });
    }
  }
  return opts;
}

function getDefaultExpenseCategory(ctx) {
  const catMap = getTxCategoriesMap(ctx);
  if (Array.isArray(catMap["日常"]) && catMap["日常"].includes("食物")) {
    return "日常 / 食物";
  }
  const firstEntry = Object.entries(catMap).find(
    ([, subs]) => Array.isArray(subs) && subs.length > 0
  );
  if (firstEntry) return `${firstEntry[0]} / ${firstEntry[1][0]}`;
  return "其他 / 其他";
}

function splitCategoryLabel(raw) {
  const s = String(raw || "").trim();
  if (s.includes(" / ")) {
    const [major, ...rest] = s.split(" / ");
    return { major: major || "其他", sub: rest.join(" / ") || "其他" };
  }
  return { major: "日常", sub: s || "食物" };
}

const entryState = {
  initialized: false,
  mode: "purchase", // "purchase" | "ticket" | "passthrough"
  amountStr: "",
  currency: "TWD",
  instrumentType: "card", // "card" | "cash"
  selectedOptionKey: null,
  selectedCardId: null,
  cardVariantCurrency: null,
  selectedTicketId: null,
  cardHolderType: "primary",
  selectedMobileChannel: null, // null === direct card ("實體卡")
  showMoreChannels: false,
  expenseCategory: "",
  txDate: "",
  merchant: "",
  note: "",
  channelMode: "physical", // "physical" | "online"
  isOverseasAcquirer: false,
  isInstallment: false,
  installmentPeriods: 3,
  remainderStrategy: "first",
  repeatFreqUnit: null, // null | "day" | "week" | "month" | "year"
  repeatIntervalStr: "1",
  repeatTotalCountStr: "",
  isSpecialTicketCategory: false,
  passthroughAccountId: "",
  passthroughMode: "accrual",
  passthroughCardId: "",
  passthroughChannel: "實體卡",
  passthroughHolderType: "primary",
  submitLock: false,
};

function evaluateSafeMath(expr) {
  const cleaned = String(expr || "").replace(/\s+/g, "");
  if (!cleaned) return null;
  if (!/^[0-9+\-*/.]+$/.test(cleaned)) return null;

  // Tokenize supporting unary leading '-' and unary '-' immediately after + - * /
  const tokens = [];
  let i = 0;
  let expectOperand = true;
  while (i < cleaned.length) {
    const ch = cleaned[i];
    if (expectOperand) {
      let sign = "";
      if (ch === "-") {
        sign = "-";
        i += 1;
        if (i >= cleaned.length) return null;
      }
      const rest = cleaned.slice(i);
      const m = /^(\d+(?:\.\d+)?|\.\d+)/.exec(rest);
      if (!m) return null;
      tokens.push(sign + m[1]);
      i += m[1].length;
      expectOperand = false;
    } else {
      if (ch === "+" || ch === "-" || ch === "*" || ch === "/") {
        tokens.push(ch);
        i += 1;
        expectOperand = true;
      } else {
        return null;
      }
    }
  }
  if (expectOperand || tokens.length === 0) return null;

  // Pass 1: * and /
  const pass1 = [];
  let k = 0;
  while (k < tokens.length) {
    const tk = tokens[k];
    if (tk === "*" || tk === "/") {
      const prev = Number(pass1.pop());
      const next = Number(tokens[k + 1]);
      if (!Number.isFinite(prev) || !Number.isFinite(next)) return null;
      if (tk === "/" && next === 0) return null;
      pass1.push(tk === "*" ? prev * next : prev / next);
      k += 2;
    } else {
      pass1.push(tk);
      k += 1;
    }
  }

  // Pass 2: + and -
  let total = Number(pass1[0]);
  if (!Number.isFinite(total)) return null;
  for (let j = 1; j < pass1.length; j += 2) {
    const op = pass1[j];
    const rhs = Number(pass1[j + 1]);
    if (!Number.isFinite(rhs)) return null;
    total = op === "+" ? total + rhs : total - rhs;
  }
  if (!Number.isFinite(total)) return null;
  return Math.round(total * 100) / 100;
}

function toggleLastOperandSign(expr) {
  const s = String(expr || "");
  if (!s) return "";
  // Already unary negative at start or right after operator
  const negMatch = /^(^|.*[+\-*/])-(\d*(?:\.\d*)?)$/.exec(s);
  if (negMatch && negMatch[2].length > 0) {
    return `${negMatch[1]}${negMatch[2]}`;
  }
  // Trailing positive number at end (including after binary operator)
  const posMatch = /^(^|.*[+\-*/])(\d+(?:\.\d*)?|\.\d+)$/.exec(s);
  if (posMatch) {
    return `${posMatch[1]}-${posMatch[2]}`;
  }
  return s;
}

function getOrderedInstruments(ctx) {
  const activeCards = Object.values(ctx.cardsById).filter(
    (c) => c && c.status === "active"
  );
  const sortMode = ctx.appState.quick_rail_sort || "recent";
  const pinnedIds = Array.isArray(ctx.appState.pinned_card_ids)
    ? ctx.appState.pinned_card_ids
    : [];
  const pinRank = new Map(pinnedIds.map((id, idx) => [id, idx]));

  const freq = {};
  const lastSeen = {};
  for (const t of ctx.ledger.activeTransactions || []) {
    if (!t) continue;
    const key = t.card_id
      ? t.card_id
      : t.payment_instrument_type === "cash"
      ? "__CASH__"
      : null;
    if (!key) continue;
    freq[key] = (freq[key] || 0) + 1;
    const stamp = String(t.created_at || t.transaction_date || "");
    if (!lastSeen[key] || stamp > lastSeen[key]) lastSeen[key] = stamp;
  }

  // Group cards via meta.card_series[*].entry_groups while keeping independent cards 1:1
  const consumedCardIds = new Set();
  const cardOptions = [];
  for (const series of Object.values(ctx.cardSeries || {})) {
    if (!series || !Array.isArray(series.entry_groups)) continue;
    for (const eg of series.entry_groups) {
      const memberCards = (eg.card_ids || [])
        .map((cid) => ctx.cardsById[cid])
        .filter((c) => c && c.status === "active");
      if (memberCards.length === 0) continue;
      memberCards.forEach((c) => consumedCardIds.add(c.card_id));
      const primary =
        memberCards.find((c) => c.card_id === eg.primary_card_id) ||
        memberCards[0];
      const variantCurrency = eg.card_variant_currency || null;
      const optionKey = variantCurrency
        ? `${primary.card_id}::${variantCurrency}`
        : primary.card_id;
      cardOptions.push({
        kind: "card",
        optionKey,
        id: primary.card_id,
        cardVariantCurrency: variantCurrency,
        memberCardIds: memberCards.map((c) => c.card_id),
        label: eg.label || series.series_name || primary.name,
        card: primary,
      });
    }
  }
  for (const c of activeCards) {
    if (consumedCardIds.has(c.card_id)) continue;
    cardOptions.push({
      kind: "card",
      optionKey: c.card_id,
      id: c.card_id,
      cardVariantCurrency: null,
      memberCardIds: [c.card_id],
      label: c.name,
      card: c,
    });
  }

  const getRankStats = (item) => {
    if (item.kind === "cash") {
      return {
        pin: 9999,
        last: lastSeen.__CASH__ || "",
        freq: freq.__CASH__ || 0,
      };
    }
    let bestPin = 9999;
    let bestLast = "";
    let totalFreq = 0;
    for (const cid of item.memberCardIds || [item.id]) {
      if (pinRank.has(cid)) bestPin = Math.min(bestPin, pinRank.get(cid));
      if ((lastSeen[cid] || "") > bestLast) bestLast = lastSeen[cid] || "";
      totalFreq += freq[cid] || 0;
    }
    return { pin: bestPin, last: bestLast, freq: totalFreq };
  };

  const items = [
    { kind: "cash", id: "__CASH__", memberCardIds: [], label: "現金", card: null },
    ...cardOptions,
  ];

  items.sort((a, b) => {
    const sa = getRankStats(a);
    const sb = getRankStats(b);
    if (sortMode === "pinned") {
      if (sa.pin !== sb.pin) return sa.pin - sb.pin;
    } else {
      if (sa.last !== sb.last) return sb.last.localeCompare(sa.last);
      if (sb.freq !== sa.freq) return sb.freq - sa.freq;
      if (sa.pin !== sb.pin) return sa.pin - sb.pin;
    }
    return String(a.label).localeCompare(String(b.label), "zh-Hant");
  });

  return items;
}

function getEnabledTickets(ctx) {
  const list = Object.values(ctx.subAccountsById).filter(
    (s) =>
      s &&
      s.type === "e_ticket" &&
      s.status !== "closed" &&
      Boolean(s.is_enabled)
  );
  const brandOrdered = sortTicketsByBrandAndName(list, ctx.ticketBrandOrder);
  const pinned = brandOrdered.filter((t) => Boolean(t.is_pinned));
  const unpinned = brandOrdered.filter((t) => !t.is_pinned);
  return [...pinned, ...unpinned];
}

function formatTicketBalanceLabel(ctx, ticket) {
  const bal = ctx.ledger.subAccountBalances[ticket.sub_account_id];
  if (bal === null || bal === undefined) {
    return "尚未設定餘額";
  }
  return `餘 $${ctx.fmtNum(bal)}`;
}

function syncInitialSelection(ctx) {
  if (!entryState.initialized) {
    entryState.txDate = ctx.todayIso();
    entryState.expenseCategory = getDefaultExpenseCategory(ctx);
    entryState.initialized = true;
  } else {
    const catOpts = getCategoryPickerOptions(ctx);
    if (
      !entryState.expenseCategory ||
      (catOpts.length > 0 &&
        !catOpts.some((o) => o.value === entryState.expenseCategory))
    ) {
      entryState.expenseCategory = getDefaultExpenseCategory(ctx);
    }
  }

  const prefill = ctx.consumePrefill();
  if (prefill) {
    entryState.mode = "purchase";
    if (prefill.cardId && ctx.cardsById[prefill.cardId]) {
      entryState.instrumentType = "card";
      entryState.selectedCardId = prefill.cardId;
      entryState.cardVariantCurrency = prefill.cardVariantCurrency || null;
      entryState.selectedOptionKey = entryState.cardVariantCurrency
        ? `${prefill.cardId}::${entryState.cardVariantCurrency}`
        : prefill.cardId;
    }
    if (prefill.amount !== undefined && prefill.amount !== null && prefill.amount !== "") {
      entryState.amountStr = String(prefill.amount);
    }
    if (prefill.currency && CURRENCIES.includes(prefill.currency)) {
      entryState.currency = prefill.currency;
    }
    if (prefill.paymentChannel && prefill.paymentChannel !== "實體卡") {
      entryState.selectedMobileChannel = prefill.paymentChannel;
    } else {
      entryState.selectedMobileChannel = null;
    }
    if (prefill.merchant !== undefined) {
      entryState.merchant = prefill.merchant || "";
    }
    if (prefill.note !== undefined) {
      entryState.note = prefill.note || "";
    }
    entryState.channelMode =
      prefill.channelMode === "online" ? "online" : "physical";
    entryState.isOverseasAcquirer = Boolean(prefill.isOverseasAcquirer);
    entryState.isInstallment =
      Boolean(prefill.isInstallment) &&
      ctx.cardsById[entryState.selectedCardId]?.card_type !== "debit" &&
      entryState.currency === "TWD";
    entryState.installmentPeriods = Number(prefill.installmentPeriods) || 3;
    entryState.cardHolderType = "primary";
    return;
  }

  const ordered = getOrderedInstruments(ctx);
  if (entryState.instrumentType === "card") {
    const matchedOpt = ordered.find(
      (it) =>
        it.kind === "card" &&
        (entryState.selectedOptionKey
          ? it.optionKey === entryState.selectedOptionKey
          : (it.memberCardIds || [it.id]).includes(entryState.selectedCardId))
    );
    if (matchedOpt) {
      entryState.selectedOptionKey = matchedOpt.optionKey;
      entryState.selectedCardId = matchedOpt.id;
      entryState.cardVariantCurrency = matchedOpt.cardVariantCurrency || null;
      if (ctx.cardsById[matchedOpt.id]?.card_type === "debit") {
        entryState.isInstallment = false;
      }
    } else {
      const firstCard = ordered.find((it) => it.kind === "card");
      if (firstCard) {
        entryState.selectedOptionKey = firstCard.optionKey;
        entryState.selectedCardId = firstCard.id;
        entryState.cardVariantCurrency = firstCard.cardVariantCurrency || null;
        if (ctx.cardsById[firstCard.id]?.card_type === "debit") {
          entryState.isInstallment = false;
        }
      } else {
        entryState.instrumentType = "cash";
        entryState.selectedOptionKey = null;
        entryState.selectedCardId = null;
        entryState.cardVariantCurrency = null;
        entryState.isInstallment = false;
      }
    }
  }

  const enabledTickets = getEnabledTickets(ctx);
  const currentTicket = entryState.selectedTicketId
    ? ctx.subAccountsById[entryState.selectedTicketId]
    : null;
  if (
    !currentTicket ||
    currentTicket.status === "closed" ||
    !currentTicket.is_enabled
  ) {
    const pinned = enabledTickets.find((t) => t.is_pinned);
    entryState.selectedTicketId =
      (pinned || enabledTickets[0])?.sub_account_id || null;
  }

  const passthroughs = Object.values(ctx.subAccountsById).filter(
    (s) => s && s.type === "pass_through_bill"
  );
  if (
    !entryState.passthroughAccountId ||
    !ctx.subAccountsById[entryState.passthroughAccountId]
  ) {
    entryState.passthroughAccountId = passthroughs[0]?.sub_account_id || "";
  }
  if (
    !entryState.passthroughCardId ||
    !ctx.cardsById[entryState.passthroughCardId]
  ) {
    const firstCard = ordered.find((it) => it.kind === "card");
    entryState.passthroughCardId = firstCard?.id || "";
  }

  const lock = ctx.appState.travel_project_lock;
  if (lock?.enabled && lock?.project_id) {
    const proj = ctx.projectsById[lock.project_id];
    if (proj && !proj.is_archived && entryState.mode === "purchase") {
      entryState.currency = proj.default_currency || entryState.currency;
    }
  }
}

function getActiveTravelProjectId(ctx) {
  const lock = ctx.appState.travel_project_lock;
  if (lock?.enabled && lock?.project_id) {
    const proj = ctx.projectsById[lock.project_id];
    if (proj && !proj.is_archived) return proj.project_id;
  }
  return null;
}

function getInstallmentWarnings(ctx, card, amount) {
  if (!card || !entryState.isInstallment || !(amount > 0)) return [];
  const cardRules = Object.values(ctx.rulesById).filter(
    (r) => r && r.status !== "inactive" && (r.card_ids || []).includes(card.card_id)
  );
  if (cardRules.length === 0) return [];
  const bank = ctx.banksById[card.bank_id] || null;
  const msgs = new Set();
  for (const rule of cardRules) {
    const res = calculateRuleReward({
      rule,
      card,
      bank,
      amount,
      currency: entryState.currency,
      region: entryState.currency === "TWD" ? "TW" : "OVERSEAS",
      txDate: entryState.txDate || ctx.todayIso(),
      paymentChannel: entryState.selectedMobileChannel || "實體卡",
      channelMode: entryState.channelMode,
      isOverseasAcquirer: entryState.isOverseasAcquirer,
      category: null,
      merchant: entryState.merchant,
      isInstallment: true,
      installmentPeriods: Number(entryState.installmentPeriods) || 3,
      fxRates: ctx.fxRates,
      transactions: ctx.rawStores.transactions,
      ruleRegistrations: ctx.rawStores.rule_registrations,
      monthlyConditions: ctx.monthlyConditions,
      twCalendarOverrides: ctx.twCalendarOverrides,
      merchantCatalog: ctx.merchantCatalog,
      merchantDisambiguation: ctx.merchantDisambiguation,
      paymentChannelBankRestrictions: ctx.paymentChannelBankRestrictions,
      cardsById: ctx.cardsById,
    });
    if (!res.matched) continue;
    for (const w of res.warnings || []) {
      if (w.includes("分期") || w.includes("基本回饋")) {
        msgs.add(`${rule.plan_name}：${w}`);
      }
    }
  }
  return Array.from(msgs);
}

function openCalculatorModal(ctx) {
  let expr =
    entryState.amountStr && Number(entryState.amountStr) > 0
      ? entryState.amountStr
      : "";
  const keys = [
    ["7", "7", ""],
    ["8", "8", ""],
    ["9", "9", ""],
    ["÷", "/", "op"],
    ["4", "4", ""],
    ["5", "5", ""],
    ["6", "6", ""],
    ["×", "*", "op"],
    ["1", "1", ""],
    ["2", "2", ""],
    ["3", "3", ""],
    ["−", "-", "op"],
    ["0", "0", ""],
    ["00", "00", ""],
    [".", ".", ""],
    ["+", "+", "op"],
    ["+/-", "negate", "op"],
    ["C", "clear", "op"],
    ["⌫", "back", "op"],
    ["=", "=", "eq"],
  ];

  ctx.openModal({
    title: "金額計算機",
    bodyHtml: `
      <div class="calc-display" id="calc-screen">${ctx.escapeHtml(expr || "0")}</div>
      <div class="calc-grid">
        ${keys
          .map(
            ([label, op, cls]) =>
              `<button type="button" class="calc-key ${cls}" data-ck="${op}">${label}</button>`
          )
          .join("")}
      </div>
    `,
    actions: [
      { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
      {
        label: "套用金額",
        className: "btn btn-primary",
        onClick: () => {
          const val = evaluateSafeMath(expr);
          const absVal = val !== null ? Math.abs(val) : null;
          if (absVal !== null && absVal > 0) {
            entryState.amountStr = String(absVal);
            ctx.closeModal();
            ctx.renderActiveTab();
          } else {
            ctx.showToast("算式無效或金額為 0，請先確認數值");
          }
        },
      },
    ],
    onMount: (bodyEl) => {
      const screen = bodyEl.querySelector("#calc-screen");
      bodyEl.querySelectorAll("[data-ck]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const k = btn.getAttribute("data-ck");
          if (k === "clear") expr = "";
          else if (k === "back") expr = expr.slice(0, -1);
          else if (k === "negate") expr = toggleLastOperandSign(expr);
          else if (k === "=") {
            const res = evaluateSafeMath(expr);
            if (res !== null) expr = String(res);
          } else {
            expr += k;
          }
          if (screen) screen.textContent = expr || "0";
        });
      });
    },
  });
}

function openInstrumentModal(ctx) {
  const ordered = getOrderedInstruments(ctx);
  const sortMode = ctx.appState.quick_rail_sort || "recent";

  const renderPickerList = (kw = "") => {
    const q = kw.trim().toLowerCase();
    const optionMap = new Map(
      ordered.filter((it) => it.kind === "card").map((it) => [it.optionKey, it])
    );
    const filteredCardsAndCash = ordered.filter((it) => {
      if (!q) return true;
      if (it.kind === "cash") return "現金 cash".includes(q);
      const bName = ctx.banksById[it.card.bank_id]?.name || "";
      const sName = ctx.getBankShortName(it.card.bank_id);
      return (
        String(it.label).toLowerCase().includes(q) ||
        String(bName).toLowerCase().includes(q) ||
        String(sName).toLowerCase().includes(q)
      );
    });

    return {
      optionMap,
      html: `
      <div class="section-title">
        <span>支付工具（${sortMode === "pinned" ? "手動釘選" : "最近常用"}）</span>
        <button type="button" class="btn btn-xs" id="modal-toggle-sort">
          切至${sortMode === "pinned" ? "最近常用" : "手動釘選"}
        </button>
      </div>
      <div class="inst-picker-list" style="margin-top:4px;">
        ${filteredCardsAndCash
          .map((it) => {
            if (it.kind === "cash") {
              const active = entryState.instrumentType === "cash";
              return `<button type="button" class="inst-picker-row ${
                active ? "active" : ""
              }" data-pick-cash="1"><span>💵 現金</span>${
                active ? '<span class="pill pill-accent">使用中</span>' : ""
              }</button>`;
            }
            const displayLabel = ctx.formatCardWithBank(it.card.card_id, it.label);
            const active =
              entryState.instrumentType === "card" &&
              (entryState.selectedOptionKey
                ? entryState.selectedOptionKey === it.optionKey
                : (it.memberCardIds || [it.id]).includes(entryState.selectedCardId));
            return `<button type="button" class="inst-picker-row ${
              active ? "active" : ""
            }" data-pick-opt="${ctx.escapeHtml(it.optionKey)}"><span>${ctx.escapeHtml(
              displayLabel
            )}</span>${
              active ? '<span class="pill pill-accent">使用中</span>' : ""
            }</button>`;
          })
          .join("")}
      </div>
    `,
    };
  };

  const initialList = renderPickerList("");
  ctx.openModal({
    title: "選擇支付工具",
    bodyHtml: `
      <div class="field">
        <label for="modal-inst-search">搜尋卡片、銀行或現金</label>
        <input id="modal-inst-search" name="modal_inst_search" type="search" class="input" placeholder="輸入關鍵字篩選…" />
      </div>
      <div id="modal-inst-list">${initialList.html}</div>
    `,
    actions: [{ label: "關閉", className: "btn", onClick: () => ctx.closeModal() }],
    onMount: (bodyEl) => {
      const bindPicks = (optMap) => {
        bodyEl.querySelector("#modal-toggle-sort")?.addEventListener("click", async () => {
          const next = sortMode === "recent" ? "pinned" : "recent";
          await setAppState(ctx.db, "quick_rail_sort", next);
          await ctx.reloadState();
          ctx.closeModal();
          openInstrumentModal(ctx);
        });
        bodyEl.querySelectorAll("[data-pick-opt]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const optKey = btn.getAttribute("data-pick-opt");
            const opt = optMap.get(optKey);
            if (!opt) return;
            entryState.mode = "purchase";
            entryState.instrumentType = "card";
            entryState.selectedOptionKey = opt.optionKey;
            entryState.selectedCardId = opt.id;
            entryState.cardVariantCurrency = opt.cardVariantCurrency || null;
            entryState.cardHolderType = "primary";
            if (opt.card?.card_type === "debit") {
              entryState.isInstallment = false;
            }
            ctx.closeModal();
            ctx.renderActiveTab();
          });
        });
        bodyEl.querySelector("[data-pick-cash]")?.addEventListener("click", () => {
          entryState.mode = "purchase";
          entryState.instrumentType = "cash";
          entryState.selectedOptionKey = null;
          entryState.selectedCardId = null;
          entryState.cardVariantCurrency = null;
          entryState.selectedMobileChannel = null;
          entryState.isInstallment = false;
          ctx.closeModal();
          ctx.renderActiveTab();
        });
      };

      bindPicks(initialList.optionMap);
      bodyEl.querySelector("#modal-inst-search")?.addEventListener("input", (e) => {
        const listEl = bodyEl.querySelector("#modal-inst-list");
        if (listEl) {
          const nextList = renderPickerList(e.target.value);
          listEl.innerHTML = nextList.html;
          bindPicks(nextList.optionMap);
        }
      });
    },
  });
}

function handleRefundTransaction(ctx, tx) {
  const card = tx.card_id ? ctx.cardsById[tx.card_id] || null : null;
  const instName = card
    ? ctx.formatCardWithBank(card.card_id)
    : ctx.subAccountsById[tx.account_id]?.name || "現金";
  const isFxOrOverseas =
    (tx.currency && tx.currency !== "TWD") || Boolean(tx.is_overseas_acquirer);
  const showNoFxBackWarn = Boolean(
    isFxOrOverseas && card && card.fx_refund_fee_back === false
  );
  const hasLinkedPlan = (ctx.rawStores?.installment_plans || []).some(
    (p) => p && p.tx_id === tx.tx_id && p.status !== "cancelled"
  );
  const defaultNote = tx.merchant ? `刷退：${tx.merchant}` : "消費刷退";

  ctx.openModal({
    title: "登記實際刷退／退款",
    bodyHtml: `
      ${
        hasLinkedPlan
          ? `<div class="muted" style="font-size:12px;margin-bottom:6px;">如整筆取消請改作廢</div>`
          : ""
      }
      ${
        showNoFxBackWarn
          ? `<div class="callout callout-warn" style="margin-top:0;margin-bottom:8px;">
              ⚠️ <strong>${ctx.escapeHtml(card.name)}</strong> 外幣／海外消費刷退：<strong>不退 1.5% 手續費</strong>。
            </div>`
          : ""
      }
      <div class="callout callout-info" style="margin-top:0;margin-bottom:8px;">
        <strong>${ctx.escapeHtml(instName)}</strong>｜原交易 ${ctx.escapeHtml(
      tx.currency
    )} ${ctx.fmtNum(tx.amount)}（${ctx.escapeHtml(tx.transaction_date)}）
      </div>
      <div class="form-row-2">
        <div class="field">
          <label for="ref-amount">退款金額 (${ctx.escapeHtml(tx.currency)})</label>
          <input id="ref-amount" name="ref_amount" type="number" min="0.01" step="any" class="input" value="${Math.abs(
            Number(tx.amount || 0)
          )}" />
        </div>
        <div class="field">
          <label for="ref-date">退款日期</label>
          <input id="ref-date" name="ref_date" type="date" class="input" value="${ctx.escapeHtml(
            ctx.todayIso()
          )}" />
        </div>
        <div class="field">
          <label for="ref-posted">入帳日（選填）</label>
          <input id="ref-posted" name="ref_posted" type="date" class="input" value="" />
        </div>
        <div class="field">
          <label for="ref-cycle">歸屬期別覆寫（選填 YYYY-MM）</label>
          <input id="ref-cycle" name="ref_cycle" type="text" class="input" placeholder="例如 2027-01" value="" />
        </div>
      </div>
      <div class="field" style="margin-top:6px;">
        <label for="ref-note">備註</label>
        <input id="ref-note" name="ref_note" type="text" class="input" value="${ctx.escapeHtml(
          defaultNote
        )}" />
      </div>
    `,
    actions: [
      { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
      {
        label: "確認登記刷退",
        className: "btn btn-primary",
        onClick: async () => {
          try {
            const refundAmount = Number(
              document.getElementById("ref-amount")?.value
            );
            const refundDate =
              document.getElementById("ref-date")?.value || ctx.todayIso();
            const postedDate =
              document.getElementById("ref-posted")?.value || null;
            const cycleRaw =
              document.getElementById("ref-cycle")?.value?.trim() || "";
            if (cycleRaw && !/^\d{4}-\d{2}$/.test(cycleRaw)) {
              ctx.showToast("歸屬期別格式須為 YYYY-MM（例如 2027-01）");
              return;
            }
            const note =
              document.getElementById("ref-note")?.value?.trim() || defaultNote;

            const batch = buildRefundBatch({
              originalTx: tx,
              card,
              refundAmount,
              refundDate,
              postedDate,
              billingCycleOverride: cycleRaw || null,
              note,
            });
            await commitLedgerBatch(ctx.db, batch);
            ctx.closeModal();
            await ctx.reloadState();
            ctx.renderActiveTab();
            const hasNoFxBack = (batch.warnings || []).some(
              (w) => w.code === "fx_refund_fee_not_returned"
            );
            ctx.showToast(
              hasNoFxBack
                ? "已記錄刷退（注意：此卡不退 1.5% 手續費）"
                : "已記錄刷退並扣減應繳與額度"
            );
          } catch (err) {
            ctx.showToast(`刷退失敗：${err.message}`);
          }
        },
      },
    ],
  });
}

export async function shiftTxToNextCycle(ctx, tx) {
  if (!tx) return;
  const card = ctx.cardsById[tx.card_id];
  const bank = card ? ctx.banksById[card.bank_id] : null;
  if (!card) {
    ctx.showToast("找不到對應卡片");
    return;
  }
  try {
    const shifted = shiftTransactionToNextCycle(tx, card, bank);
    const sameBatchRows = ctx.ledger.activeTransactions.filter(
      (t) => t.batch_id === tx.batch_id
    );
    const newBatchId = generateId("batch");
    const newSourceOpId = generateId("op");
    const nowIso = new Date().toISOString();

    const relatedPlan = (ctx.rawStores.installment_plans || []).find(
      (p) => p && p.tx_id === tx.tx_id && p.status !== "cancelled"
    );
    let shiftedTxId = null;
    const replacementTransactions = sameBatchRows.map((row) => {
      const updatedRow =
        row.tx_id === tx.tx_id
          ? {
              ...row,
              posted_date: shifted.posted_date,
              billing_cycle_override: shifted.billing_cycle_override,
            }
          : { ...row };
      const newTxId = generateId("tx");
      if (row.tx_id === tx.tx_id) shiftedTxId = newTxId;
      return {
        ...updatedRow,
        tx_id: newTxId,
        batch_id: newBatchId,
        source_op_id: newSourceOpId,
        created_at: nowIso,
      };
    });

    const editBatch = buildEditBatch({
      targetBatchId: tx.batch_id,
      existingTransactions: ctx.rawStores.transactions,
      replacementTransactions,
      transactionDate: ctx.todayIso(),
    });
    await commitLedgerBatch(ctx.db, editBatch, {
      installmentPlan:
        relatedPlan && shiftedTxId ? { ...relatedPlan, tx_id: shiftedTxId } : null,
    });
    ctx.closeModal();
    await ctx.reloadState();
    ctx.renderActiveTab();
    ctx.showToast(`已移至 ${shifted.billing_cycle_override} 期`);
  } catch (err) {
    ctx.showToast(`移至下期失敗：${err.message}`);
  }
}

export function renderGroupedTxListHtml(
  ctx,
  txs = [],
  { actionAttr = "data-tx-action" } = {}
) {
  if (!txs || txs.length === 0) {
    return `<div class="muted">尚無有效交易紀錄。</div>`;
  }

  const kindMap = {
    purchase: "消費",
    refund: "刷退",
    ticket_topup: "加值",
    adjustment: "校正",
    bill_accrual: "立帳",
    bill_settlement: "結清",
  };
  const weekdays = ["日", "一", "二", "三", "四", "五", "六"];

  const dayMap = new Map();
  for (const tx of txs) {
    if (!tx) continue;
    const d = String(tx.transaction_date || "未知日期");
    if (!dayMap.has(d)) dayMap.set(d, []);
    dayMap.get(d).push(tx);
  }
  const sortedDays = Array.from(dayMap.keys()).sort((a, b) => b.localeCompare(a));

  const activePlanByTxId = new Map();
  for (const p of ctx.rawStores?.installment_plans || []) {
    if (p && p.status !== "cancelled" && p.tx_id) {
      activePlanByTxId.set(p.tx_id, p);
    }
  }

  return sortedDays
    .map((dayStr) => {
      const rows = dayMap.get(dayStr);
      const totalsByCur = {};
      for (const tx of rows) {
        const cur = tx.currency || "TWD";
        const amt = Number(tx.amount || 0);
        totalsByCur[cur] = (totalsByCur[cur] || 0) + amt;
      }
      const subtotalText = Object.entries(totalsByCur)
        .map(([cur, sum]) => formatCurrencyAmount(sum, cur))
        .join(" · ");

      let wd = "";
      if (/^\d{4}-\d{2}-\d{2}$/.test(dayStr)) {
        const [yy, mm, dd] = dayStr.split("-").map(Number);
        const dt = new Date(Date.UTC(yy, mm - 1, dd));
        wd = `(${weekdays[dt.getUTCDay()]})`;
      }

      const itemsHtml = rows
        .map((tx) => {
          const isRefund = tx.transaction_kind === "refund";
          const instName = ctx.cardsById[tx.card_id]
            ? `${ctx.formatCardWithBank(tx.card_id)}${
                tx.card_variant_currency ? ` (${tx.card_variant_currency})` : ""
              }`
            : ctx.subAccountsById[tx.account_id]?.name || "現金";
          const titleText =
            tx.merchant || tx.note || kindMap[tx.transaction_kind] || tx.transaction_kind;
          const catText =
            tx.expense_category || kindMap[tx.transaction_kind] || tx.transaction_kind;
          const amtText = isRefund
            ? formatCurrencyAmount(Math.abs(tx.amount), tx.currency, {
                plusSign: true,
              })
            : formatCurrencyAmount(tx.amount, tx.currency);

          const pills = [];
          if (tx.transaction_kind && tx.transaction_kind !== "purchase") {
            pills.push({
              label: kindMap[tx.transaction_kind] || tx.transaction_kind,
              cls: isRefund ? "pill-ok" : "",
            });
          }
          if (tx.payment_channel && tx.payment_channel !== "實體卡") {
            pills.push({ label: tx.payment_channel, cls: "" });
          }
          const linkedPlan = activePlanByTxId.get(tx.tx_id) || null;
          if (linkedPlan) {
            pills.push({
              label: `分期 ${linkedPlan.periods}期`,
              cls: "pill-accent",
            });
          }
          if (tx.recurring_rule_id) {
            pills.push({ label: "定期", cls: "" });
          }
          if (tx.card_holder_type === "supplementary") {
            pills.push({ label: "附卡", cls: "pill-accent" });
          }
          if (tx.billing_cycle_override) {
            pills.push({ label: `改期 ${tx.billing_cycle_override}`, cls: "pill-warn" });
          }
          if (tx.is_overseas_acquirer) {
            pills.push({ label: "海外收單", cls: "" });
          } else if (tx.channel_mode === "online") {
            pills.push({ label: "線上", cls: "" });
          }

          return `
            <div class="tx-item">
              <div class="tx-row-top">
                <div class="tx-merchant">${ctx.escapeHtml(titleText)}</div>
                <div class="tx-amt-wrap">
                  <span class="tx-amt ${isRefund ? "tx-amt-refund" : ""}">${ctx.escapeHtml(
            amtText
          )}</span>
                  <button type="button" class="btn btn-xs" ${actionAttr}="${ctx.escapeHtml(
            tx.tx_id
          )}" aria-label="交易操作">✏️</button>
                </div>
              </div>
              <div class="tx-row-sub">
                <span>${ctx.escapeHtml(catText)}</span>
                <span>${ctx.escapeHtml(instName)}</span>
              </div>
              ${
                tx.note
                  ? `<div class="tx-note-line">${ctx.escapeHtml(tx.note)}</div>`
                  : ""
              }
              ${
                pills.length > 0
                  ? `<div class="tx-pills-line">${pills
                      .map(
                        (p) =>
                          `<span class="pill ${p.cls}">${ctx.escapeHtml(p.label)}</span>`
                      )
                      .join("")}</div>`
                  : ""
              }
            </div>`;
        })
        .join("");

      return `
        <div class="tx-day-group">
          <div class="tx-day-header">
            <span>${ctx.escapeHtml(dayStr)} ${ctx.escapeHtml(wd)}</span>
            <span class="tx-day-subtotals">${ctx.escapeHtml(subtotalText)}</span>
          </div>
          ${itemsHtml}
        </div>`;
    })
    .join("");
}

export function openTxActionModal(ctx, tx) {
  const instName = ctx.cardsById[tx.card_id]
    ? ctx.formatCardWithBank(tx.card_id)
    : ctx.subAccountsById[tx.account_id]?.name || "現金";
  const canEdit =
    tx.payment_instrument_type !== "e_ticket" &&
    tx.transaction_kind !== "ticket_topup" &&
    tx.transaction_kind !== "adjustment" &&
    tx.transaction_kind !== "refund";

  if (!canEdit) {
    ctx.openModal({
      title: "交易明細",
      bodyHtml: `
        <div class="edit-tx-subtitle">${ctx.escapeHtml(instName)}</div>
        <div class="callout callout-info" style="margin-top:0;">
          <div>金額：<strong>${ctx.escapeHtml(
            formatCurrencyAmount(tx.amount, tx.currency)
          )}</strong>｜日期：${ctx.escapeHtml(tx.transaction_date)}</div>
          ${
            tx.merchant || tx.note
              ? `<div class="muted" style="margin-top:4px;">${ctx.escapeHtml(
                  [tx.merchant, tx.note].filter(Boolean).join(" · ")
                )}</div>`
              : ""
          }
        </div>
      `,
      actions: [
        {
          label: "作廢",
          className: "btn btn-danger modal-act-left",
          onClick: () => handleDeleteTransaction(ctx, tx),
        },
        { label: "關閉", className: "btn", onClick: () => ctx.closeModal() },
      ],
    });
    return;
  }

  handleEditTransaction(ctx, tx);
}

async function handleDeleteTransaction(ctx, tx) {
  const relatedPlan = ctx.rawStores.installment_plans.find(
    (p) => p && p.tx_id === tx.tx_id && p.status === "active"
  );
  ctx.openModal({
    title: "確認作廢交易",
    bodyHtml: `
      <p>確定要作廢此筆紀錄嗎？系統將自動寫入沖銷分錄。</p>
      <div class="callout callout-info">
        <strong>${ctx.escapeHtml(
          ctx.cardsById[tx.card_id]
            ? ctx.formatCardWithBank(tx.card_id)
            : ctx.subAccountsById[tx.account_id]?.name || "現金"
        )}</strong>
        <div>金額：${ctx.escapeHtml(
          formatCurrencyAmount(tx.amount, tx.currency)
        )}｜日期：${ctx.escapeHtml(tx.transaction_date)}</div>
      </div>
    `,
    actions: [
      { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
      {
        label: "確認作廢",
        className: "btn btn-danger",
        onClick: async () => {
          try {
            const reversal = buildReversalBatch({
              targetBatchId: tx.batch_id,
              transactions: ctx.rawStores.transactions,
              installmentPlans: ctx.rawStores.installment_plans || [],
              installmentEvents: ctx.rawStores.installment_events || [],
              transactionDate: ctx.todayIso(),
              note: "使用者作廢（自動沖銷）",
            });
            await commitLedgerBatch(ctx.db, reversal, {
              installmentPlans: reversal.cancelledInstallmentPlans || [],
              installmentEvents: reversal.cancelledInstallmentEvents || [],
            });
            ctx.closeModal();
            await ctx.reloadState();
            ctx.renderActiveTab();
            ctx.showToast("已作廢並完成自動沖銷");
          } catch (err) {
            ctx.showToast(`作廢失敗：${err.message}`);
          }
        },
      },
    ],
  });
}

function handleEditTransaction(ctx, tx) {
  const relatedPlan = (ctx.rawStores.installment_plans || []).find(
    (p) => p && p.tx_id === tx.tx_id && p.status !== "cancelled"
  );
  const instName = ctx.cardsById[tx.card_id]
    ? `${ctx.formatCardWithBank(tx.card_id)}${
        tx.card_variant_currency ? ` (${tx.card_variant_currency})` : ""
      }`
    : ctx.subAccountsById[tx.account_id]?.name || "現金";
  const subtitleText = relatedPlan
    ? `${instName} · 分期 ${relatedPlan.periods}期`
    : instName;
  const hasCardChannelFields = Boolean(
    tx.card_id &&
      (tx.transaction_kind === "purchase" ||
        tx.transaction_kind === "bill_settlement")
  );
  const canRefund =
    tx.transaction_kind === "purchase" ||
    tx.transaction_kind === "bill_settlement";
  const canShift = Boolean(
    !relatedPlan &&
      tx.card_id &&
      ctx.cardsById[tx.card_id]?.card_type === "credit" &&
      (tx.transaction_kind === "purchase" ||
        tx.transaction_kind === "bill_settlement")
  );

  let editedCategory = tx.expense_category || getDefaultExpenseCategory(ctx);
  let editedChannelMode = tx.channel_mode === "online" ? "online" : "physical";
  let editedOverseasAcq = Boolean(tx.is_overseas_acquirer);
  let editedPaymentChannel = tx.payment_channel || "實體卡";

  const activeEditMode3 =
    editedChannelMode === "online"
      ? editedOverseasAcq
        ? "online_overseas"
        : "online"
      : "physical";

  const payChannelPickerOpts = [
    { value: "實體卡", label: "實體卡" },
    ...MOBILE_PAYMENT_CHANNELS.map((ch) => ({ value: ch, label: ch })),
  ];

  ctx.openModal({
    title: "編輯交易",
    bodyHtml: `
      <div class="edit-tx-subtitle">${ctx.escapeHtml(subtitleText)}</div>
      <div class="form-row-2">
        <div class="field">
          <label for="edit-amount">${
            relatedPlan
              ? "金額 (分期鎖定)"
              : `金額 (${ctx.escapeHtml(tx.currency)})`
          }</label>
          <input id="edit-amount" name="edit_amount" type="number" step="any" class="input input-sm ${
            relatedPlan ? "input-locked" : ""
          }" value="${tx.amount}" ${relatedPlan ? "disabled" : ""} />
        </div>
        <div class="field">
          <span class="field-label">消費分類</span>
          <button type="button" id="btn-edit-category" class="picker-trigger picker-trigger-sm">
            <span id="edit-category-label">${ctx.escapeHtml(editedCategory)}</span>
            <span class="muted">▾</span>
          </button>
        </div>
        <div class="field">
          <label for="edit-date">消費日</label>
          <input id="edit-date" name="edit_date" type="date" class="input input-sm" value="${ctx.escapeHtml(
            tx.transaction_date
          )}" />
        </div>
        <div class="field">
          <label for="edit-posted">入帳日（選填）</label>
          <input id="edit-posted" name="edit_posted" type="date" class="input input-sm" value="${ctx.escapeHtml(
            tx.posted_date || ""
          )}" />
        </div>
        <div class="field">
          <label for="edit-merchant">商家名稱</label>
          <input id="edit-merchant" name="edit_merchant" type="text" class="input input-sm" value="${ctx.escapeHtml(
            tx.merchant || ""
          )}" />
        </div>
        <div class="field">
          <label for="edit-note">備註</label>
          <input id="edit-note" name="edit_note" type="text" class="input input-sm" value="${ctx.escapeHtml(
            tx.note || ""
          )}" />
        </div>
      </div>
      ${
        hasCardChannelFields
          ? `<div class="edit-tx-row-ch-pay">
              <div style="min-width:0;display:flex;flex-direction:column;gap:2px;">
                <span class="field-label">消費通路</span>
                <div class="mode-seg edit-tx-channel-seg" role="group" aria-label="編輯消費通路">
                  <button type="button" class="mode-btn ${
                    activeEditMode3 === "physical" ? "active" : ""
                  }" data-edit-ch3="physical">實體</button>
                  <button type="button" class="mode-btn ${
                    activeEditMode3 === "online" ? "active" : ""
                  }" data-edit-ch3="online">線上</button>
                  <button type="button" class="mode-btn ${
                    activeEditMode3 === "online_overseas" ? "active" : ""
                  }" data-edit-ch3="online_overseas">海外收單</button>
                </div>
              </div>
              <div class="field">
                <span class="field-label">行動支付</span>
                <button type="button" id="btn-edit-pay-channel" class="picker-trigger picker-trigger-sm">
                  <span id="edit-pay-channel-label">${ctx.escapeHtml(
                    editedPaymentChannel
                  )}</span>
                  <span class="muted">▾</span>
                </button>
              </div>
            </div>`
          : ""
      }
      <div class="edit-tx-secondary-bar">
        <button type="button" id="btn-edit-void" class="btn btn-xs btn-danger">作廢</button>
        <div style="display:flex;align-items:center;gap:6px;">
          ${
            canShift
              ? `<button type="button" id="btn-edit-shift" class="btn btn-xs">移至下期</button>`
              : ""
          }
          ${
            canRefund
              ? `<button type="button" id="btn-edit-refund" class="btn btn-xs btn-soft">刷退</button>`
              : ""
          }
        </div>
      </div>
    `,
    onMount: (bodyEl) => {
      bodyEl
        .querySelector("#btn-edit-category")
        ?.addEventListener("click", () => {
          ctx.openPickerModal({
            title: "選擇消費分類",
            options: getCategoryPickerOptions(ctx),
            selectedValue: editedCategory,
            layout: "grid4",
            onSelect: (val) => {
              editedCategory = val;
              const lblEl = bodyEl.querySelector("#edit-category-label");
              if (lblEl) lblEl.textContent = val;
            },
          });
        });

      bodyEl.querySelectorAll("[data-edit-ch3]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const m = btn.getAttribute("data-edit-ch3");
          if (m === "online_overseas") {
            editedChannelMode = "online";
            editedOverseasAcq = true;
          } else if (m === "online") {
            editedChannelMode = "online";
            editedOverseasAcq = false;
          } else {
            editedChannelMode = "physical";
            editedOverseasAcq = false;
          }
          bodyEl.querySelectorAll("[data-edit-ch3]").forEach((b) => {
            b.classList.toggle("active", b.getAttribute("data-edit-ch3") === m);
          });
        });
      });

      bodyEl
        .querySelector("#btn-edit-pay-channel")
        ?.addEventListener("click", () => {
          ctx.openPickerModal({
            title: "選擇行動支付",
            options: payChannelPickerOpts,
            selectedValue: editedPaymentChannel,
            onSelect: (val) => {
              editedPaymentChannel = val || "實體卡";
              const lblEl = bodyEl.querySelector("#edit-pay-channel-label");
              if (lblEl) lblEl.textContent = editedPaymentChannel;
            },
          });
        });

      bodyEl
        .querySelector("#btn-edit-void")
        ?.addEventListener("click", () => handleDeleteTransaction(ctx, tx));
      bodyEl
        .querySelector("#btn-edit-shift")
        ?.addEventListener("click", () => shiftTxToNextCycle(ctx, tx));
      bodyEl
        .querySelector("#btn-edit-refund")
        ?.addEventListener("click", () => handleRefundTransaction(ctx, tx));
    },
    actions: [
      { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
      {
        label: "儲存變更",
        className: "btn btn-primary",
        onClick: async () => {
          try {
            const amount = relatedPlan
              ? Number(tx.amount)
              : Number(document.getElementById("edit-amount")?.value);
            const category = editedCategory || tx.expense_category;
            const txDate =
              document.getElementById("edit-date")?.value || tx.transaction_date;
            const postedDate =
              document.getElementById("edit-posted")?.value || null;
            const merchant =
              document.getElementById("edit-merchant")?.value?.trim() || null;
            const note =
              document.getElementById("edit-note")?.value?.trim() || null;
            const nextPaymentChannel = hasCardChannelFields
              ? editedPaymentChannel
              : tx.payment_channel || "實體卡";
            const nextChannelMode = hasCardChannelFields
              ? editedChannelMode
              : tx.channel_mode || "physical";
            const nextOverseasAcq = hasCardChannelFields
              ? editedOverseasAcq
              : Boolean(tx.is_overseas_acquirer);

            const editCard = tx.card_id ? ctx.cardsById[tx.card_id] || null : null;
            const txsExcludingTarget = (ctx.rawStores.transactions || []).filter(
              (row) => row && row.batch_id !== tx.batch_id
            );
            const editSnap = editCard
              ? computeSnapshotForCardTx(ctx, {
                  card: editCard,
                  amount,
                  currency: tx.currency,
                  txDate,
                  postedDate,
                  billingCycleOverride: postedDate
                    ? null
                    : tx.billing_cycle_override || null,
                  paymentChannel: nextPaymentChannel,
                  channelMode: nextChannelMode,
                  isOverseasAcquirer: nextOverseasAcq,
                  merchant: merchant || "",
                  isInstallment: Boolean(relatedPlan),
                  installmentPeriods: relatedPlan ? Number(relatedPlan.periods) || 1 : 1,
                  activeSwitchPlanId:
                    tx.active_switch_plan_id !== undefined &&
                    tx.active_switch_plan_id !== null
                      ? tx.active_switch_plan_id
                      : undefined,
                  transactionsOverride: txsExcludingTarget,
                })
              : { activeSwitchPlanId: null, matchedRuleId: null, recordedRewardTwd: null };

            const replacementBatch =
              tx.transaction_kind === "purchase"
                ? buildPurchaseBatch({
                    amount,
                    currency: tx.currency,
                    cardId: tx.card_id,
                    cardVariantCurrency: tx.card_variant_currency || null,
                    cardHolderType: tx.card_holder_type || "primary",
                    activeSwitchPlanId: editSnap.activeSwitchPlanId,
                    matchedRuleId: editSnap.matchedRuleId,
                    recordedRewardTwd: editSnap.recordedRewardTwd,
                    paymentChannel: nextPaymentChannel,
                    channelMode: nextChannelMode,
                    isOverseasAcquirer: nextOverseasAcq,
                    paymentInstrumentType: tx.payment_instrument_type || "cash",
                    paymentInstrumentId: tx.payment_instrument_id || null,
                    expenseCategory: category,
                    transactionDate: txDate,
                    postedDate,
                    billingCycleOverride: postedDate
                      ? null
                      : tx.billing_cycle_override || null,
                    projectId: tx.project_id || null,
                    merchant,
                    note,
                  })
                : buildPassThroughBillBatch({
                    mode:
                      tx.transaction_kind === "bill_accrual"
                        ? "accrual"
                        : "settlement",
                    accountId: tx.account_id,
                    amount,
                    currency: tx.currency,
                    cardId: tx.card_id,
                    cardVariantCurrency: tx.card_variant_currency || null,
                    cardHolderType: tx.card_holder_type || "primary",
                    activeSwitchPlanId: editSnap.activeSwitchPlanId,
                    matchedRuleId: editSnap.matchedRuleId,
                    recordedRewardTwd: editSnap.recordedRewardTwd,
                    paymentChannel: nextPaymentChannel,
                    channelMode: nextChannelMode,
                    isOverseasAcquirer: nextOverseasAcq,
                    transactionDate: txDate,
                    postedDate,
                    expenseCategory: category,
                    merchant,
                    note,
                  });

            const editBatch = buildEditBatch({
              targetBatchId: tx.batch_id,
              existingTransactions: ctx.rawStores.transactions,
              replacementTransactions: replacementBatch.transactions,
              transactionDate: ctx.todayIso(),
            });
            await commitLedgerBatch(ctx.db, editBatch);

            if (relatedPlan && replacementBatch.transactions[0]) {
              await updateInstallmentRecords(
                ctx.db,
                { ...relatedPlan, tx_id: replacementBatch.transactions[0].tx_id },
                []
              );
            }

            ctx.closeModal();
            await ctx.reloadState();
            ctx.renderActiveTab();
            ctx.showToast("已更新交易（底層自動沖銷）");
          } catch (err) {
            ctx.showToast(`更新失敗：${err.message}`);
          }
        },
      },
    ],
  });
}

async function commitTicketSpendFinal(ctx, subAccount, ledgerState, { amount, txDate, projectId, merchant, note }) {
  const batch = buildTicketSpendBatch({
    spendAmount: amount,
    subAccount,
    ledgerState,
    isSpecialTicketCategory: entryState.isSpecialTicketCategory,
    expenseCategory: entryState.expenseCategory,
    transactionDate: txDate,
    projectId,
    merchant,
    note,
  });
  await commitLedgerBatch(ctx.db, batch);
  entryState.amountStr = "";
  entryState.merchant = "";
  entryState.note = "";
  await ctx.reloadState();
  ctx.renderActiveTab();
  const warnSuffix =
    batch.warnings.length > 0 ? `（含 ${batch.warnings.length} 項提醒）` : "";
  const topupMsg = `票證已記帳，自動加值 ${batch.summary.topupCount} 次${warnSuffix}`;
  ctx.showToast(topupMsg);
}

function openUninitializedTicketModal(ctx, sub, payload) {
  ctx.openModal({
    title: `啟用電子票證：${sub.name}`,
    bodyHtml: `
      <div class="callout callout-info" style="margin-top:0;margin-bottom:8px;">
        請輸入目前卡片餘額以啟用並完成本次記帳。
      </div>
      <div class="field">
        <label for="init-ticket-bal">目前卡片實際餘額（留空視為 0）</label>
        <input id="init-ticket-bal" name="init_ticket_bal" type="number" min="0" step="1" class="input" value="" placeholder="0" />
      </div>
    `,
    actions: [
      { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
      {
        label: "啟用並記帳",
        className: "btn btn-primary",
        onClick: async () => {
          try {
            const rawTrim =
              document.getElementById("init-ticket-bal")?.value?.trim() || "";
            const initBal = rawTrim === "" ? 0 : Number(rawTrim);
            if (!Number.isFinite(initBal) || initBal < 0) {
              ctx.showToast("請輸入大於或等於 0 的實際餘額");
              return;
            }
            const updatedSub = initializeTicketTracking(sub, "tracked", {
              initialBalance: initBal,
            });
            await put(ctx.db, "sub_accounts", {
              ...updatedSub,
              updated_at: new Date().toISOString(),
            });
            const nextMap = { ...ctx.subAccountsById, [sub.sub_account_id]: updatedSub };
            const nextLedger = projectLedgerState(ctx.rawStores.transactions, nextMap);
            ctx.closeModal();
            await commitTicketSpendFinal(ctx, updatedSub, nextLedger, payload);
          } catch (err) {
            ctx.showToast(`送出失敗：${err.message}`);
          }
        },
      },
    ],
  });
}

async function submitEntry(ctx) {
  if (entryState.submitLock) return;
  entryState.submitLock = true;
  try {
    const txDate = entryState.txDate || ctx.todayIso();
    const projectId = getActiveTravelProjectId(ctx);
    const merchant = entryState.merchant.trim() || null;
    if (entryState.mode === "purchase" && !merchant) {
      document.getElementById("entry-merchant")?.focus();
      throw new Error("請輸入商家名稱");
    }
    const note = entryState.note.trim() || null;
    const amount = Number(entryState.amountStr);
    if (!(amount > 0)) {
      throw new Error("請輸入大於 0 的金額");
    }

    if (entryState.mode === "ticket") {
      const sub = ctx.subAccountsById[entryState.selectedTicketId];
      if (!sub || sub.status === "closed") {
        throw new Error("請先至設定啟用並選擇有效電子票證");
      }
      const curBal = ctx.ledger.subAccountBalances[sub.sub_account_id];
      const isUninitialized =
        (sub.balance_tracking === "uninitialized" ||
          (!sub.balance_tracking && sub.balance === null)) &&
        curBal === null;
      if (isUninitialized) {
        openUninitializedTicketModal(ctx, sub, {
          amount,
          txDate,
          projectId,
          merchant,
          note,
        });
        return;
      }
      await commitTicketSpendFinal(ctx, sub, ctx.ledger, {
        amount,
        txDate,
        projectId,
        merchant,
        note,
      });
      return;
    }

    if (entryState.mode === "passthrough") {
      if (!entryState.passthroughAccountId) {
        throw new Error("請先至設定建立過渡用帳戶");
      }
      const payCard =
        entryState.passthroughMode === "settlement"
          ? ctx.cardsById[entryState.passthroughCardId]
          : null;
      const ptSnap = payCard
        ? computeSnapshotForCardTx(ctx, {
            card: payCard,
            amount,
            currency: entryState.currency,
            txDate,
            paymentChannel: entryState.passthroughChannel,
            channelMode: entryState.channelMode,
            isOverseasAcquirer: entryState.isOverseasAcquirer,
            merchant: merchant || "",
          })
        : { activeSwitchPlanId: null, matchedRuleId: null, recordedRewardTwd: null };
      const batch = buildPassThroughBillBatch({
        mode: entryState.passthroughMode,
        accountId: entryState.passthroughAccountId,
        amount,
        currency: entryState.currency,
        cardId: payCard?.card_id || null,
        cardHolderType: payCard?.has_supplementary
          ? entryState.passthroughHolderType
          : "primary",
        activeSwitchPlanId: ptSnap.activeSwitchPlanId,
        matchedRuleId: ptSnap.matchedRuleId,
        recordedRewardTwd: ptSnap.recordedRewardTwd,
        paymentChannel: entryState.passthroughChannel,
        channelMode: entryState.channelMode,
        isOverseasAcquirer: entryState.isOverseasAcquirer,
        transactionDate: txDate,
        expenseCategory: entryState.expenseCategory,
        merchant,
        note,
      });
      await commitLedgerBatch(ctx.db, batch);
      entryState.amountStr = "";
      entryState.merchant = "";
      entryState.note = "";
      await ctx.reloadState();
      ctx.renderActiveTab();
      ctx.showToast(
        entryState.passthroughMode === "accrual"
          ? "已過渡立帳（計支出、增過渡餘額）"
          : "已過渡結清（減過渡餘額、計卡費）"
      );
      return;
    }

    // Default: general expense ("purchase")
    const card =
      entryState.instrumentType === "card"
        ? ctx.cardsById[entryState.selectedCardId]
        : null;
    const instrumentType = card
      ? card.card_type === "debit"
        ? "debit_card"
        : "credit_card"
      : "cash";
    const resolvedChannel = card
      ? entryState.selectedMobileChannel || "實體卡"
      : "實體卡";
    const resolvedChannelMode = card ? entryState.channelMode : "physical";
    const resolvedOverseasAcq = card ? entryState.isOverseasAcquirer : false;
    const isInst = Boolean(
      card && entryState.isInstallment && entryState.currency === "TWD"
    );
    const instPeriods = isInst ? Number(entryState.installmentPeriods) || 3 : 1;
    const repeatUnit = !isInst && entryState.repeatFreqUnit ? entryState.repeatFreqUnit : null;
    const repeatInterval = repeatUnit
      ? Math.max(1, Math.floor(Number(entryState.repeatIntervalStr) || 1))
      : 1;
    const rawRepeatTotal = String(entryState.repeatTotalCountStr || "").trim();
    const repeatTotalOccurrences =
      repeatUnit && rawRepeatTotal !== ""
        ? Math.max(1, Math.floor(Number(rawRepeatTotal) || 1))
        : null;
    const shouldCreateRecurring = Boolean(
      repeatUnit && (repeatTotalOccurrences === null || repeatTotalOccurrences > 1)
    );
    const recurringRuleId = shouldCreateRecurring ? generateId("rec") : null;

    const purchaseSnap = card
      ? computeSnapshotForCardTx(ctx, {
          card,
          amount,
          currency: entryState.currency,
          txDate,
          paymentChannel: resolvedChannel,
          channelMode: resolvedChannelMode,
          isOverseasAcquirer: resolvedOverseasAcq,
          merchant: merchant || "",
          isInstallment: isInst,
          installmentPeriods: instPeriods,
        })
      : { activeSwitchPlanId: null, matchedRuleId: null, recordedRewardTwd: null };

    const batch = buildPurchaseBatch({
      amount,
      currency: entryState.currency,
      cardId: card?.card_id || null,
      cardVariantCurrency: card ? entryState.cardVariantCurrency : null,
      cardHolderType: card?.has_supplementary
        ? entryState.cardHolderType
        : "primary",
      activeSwitchPlanId: purchaseSnap.activeSwitchPlanId,
      matchedRuleId: purchaseSnap.matchedRuleId,
      recordedRewardTwd: purchaseSnap.recordedRewardTwd,
      paymentChannel: resolvedChannel,
      channelMode: resolvedChannelMode,
      isOverseasAcquirer: resolvedOverseasAcq,
      paymentInstrumentType: instrumentType,
      paymentInstrumentId: card?.card_id || null,
      expenseCategory: entryState.expenseCategory,
      transactionDate: txDate,
      projectId,
      merchant,
      note,
      recurringRuleId,
      recurringOccurrenceDate: shouldCreateRecurring ? txDate : null,
    });

    let installmentPlan = null;
    let installmentEvents = [];
    if (isInst) {
      const bank = ctx.banksById[card.bank_id] || null;
      const created = createInstallmentPlan({
        txId: batch.transactions[0].tx_id,
        cardId: card.card_id,
        bankId: card.bank_id,
        cardHolderType: card.has_supplementary
          ? entryState.cardHolderType
          : "primary",
        totalAmount: amount,
        periods: instPeriods,
        startDate: txDate,
        statementDay: card.statement_day ?? bank?.default_statement_day ?? 15,
        dueDay: card.due_day ?? bank?.default_due_day ?? null,
        remainderStrategy: "first",
      });
      installmentPlan = created.plan;
      installmentEvents = created.events;
    }

    await commitLedgerBatch(ctx.db, batch, {
      installmentPlan,
      installmentEvents,
    });
    let createdRecurringLabel = "";
    if (shouldCreateRecurring && recurringRuleId) {
      const nowIso = new Date().toISOString();
      const existingRules = Array.isArray(ctx.recurringRules)
        ? ctx.recurringRules
        : Array.isArray(ctx.appState?.recurring_rules)
        ? ctx.appState.recurring_rules
        : [];
      const newRule = {
        rule_id: recurringRuleId,
        status: "active",
        merchant: merchant || "",
        expense_category: entryState.expenseCategory || "其他",
        amount,
        currency: entryState.currency || "TWD",
        payment_instrument_type: instrumentType,
        card_id: card?.card_id || null,
        card_variant_currency: card ? entryState.cardVariantCurrency : null,
        card_holder_type: card?.has_supplementary
          ? entryState.cardHolderType
          : "primary",
        channel_mode: resolvedChannelMode,
        is_overseas_acquirer: resolvedOverseasAcq,
        payment_channel: resolvedChannel,
        note: note || null,
        project_id: projectId || null,
        freq_unit: repeatUnit,
        freq_interval: repeatInterval,
        anchor_date: txDate,
        anchor_step: 1,
        next_run_date: advanceRecurringDate(txDate, repeatUnit, repeatInterval, 1),
        total_occurrences: repeatTotalOccurrences,
        executed_count: 1,
        created_at: nowIso,
        updated_at: nowIso,
      };
      await setAppState(ctx.db, "recurring_rules", [...existingRules, newRule]);
      createdRecurringLabel = formatRecurringFrequencyLabel(
        repeatUnit,
        repeatInterval
      );
    }
    entryState.amountStr = "";
    entryState.merchant = "";
    entryState.note = "";
    entryState.channelMode = "physical";
    entryState.isOverseasAcquirer = false;
    entryState.isInstallment = false;
    entryState.repeatFreqUnit = null;
    entryState.repeatIntervalStr = "1";
    entryState.repeatTotalCountStr = "";
    await ctx.reloadState();
    ctx.renderActiveTab();
    ctx.showToast(
      installmentPlan
        ? `已記帳並建立 ${installmentPlan.periods} 期分期計畫`
        : createdRecurringLabel
        ? `已記帳並建立「${createdRecurringLabel}」定期排程`
        : "記帳成功"
    );
  } catch (err) {
    ctx.showToast(`送出失敗：${err.message}`);
  } finally {
    entryState.submitLock = false;
  }
}

export function renderEntryTab(container, ctx) {
  syncInitialSelection(ctx);

  const hasCards = Object.keys(ctx.cardsById).length > 0;
  const orderedInstruments = getOrderedInstruments(ctx);
  const enabledTickets = getEnabledTickets(ctx);
  const selectedCard =
    entryState.instrumentType === "card"
      ? ctx.cardsById[entryState.selectedCardId] || null
      : null;
  const isCashSelected =
    entryState.mode === "purchase" && entryState.instrumentType === "cash";
  const selectedTicket =
    entryState.selectedTicketId
      ? ctx.subAccountsById[entryState.selectedTicketId] || null
      : null;
  const passthroughs = Object.values(ctx.subAccountsById).filter(
    (s) => s && s.type === "pass_through_bill"
  );

  const { top3, more12 } = ctx.getDynamicMobileChannels();
  const numericAmt = Number(entryState.amountStr || 0);
  const ticketPreview =
    entryState.mode === "ticket" && selectedTicket && numericAmt > 0
      ? buildTicketSpendBatch({
          spendAmount: numericAmt,
          subAccount: selectedTicket,
          ledgerState: ctx.ledger,
          isSpecialTicketCategory: entryState.isSpecialTicketCategory,
          transactionDate: entryState.txDate || ctx.todayIso(),
        })
      : null;
  const instWarnings =
    entryState.mode === "purchase" && selectedCard && entryState.isInstallment
      ? getInstallmentWarnings(ctx, selectedCard, numericAmt)
      : [];

  const selectedOption =
    entryState.instrumentType === "card"
      ? orderedInstruments.find(
          (it) =>
            it.kind === "card" &&
            (entryState.selectedOptionKey
              ? it.optionKey === entryState.selectedOptionKey
              : (it.memberCardIds || [it.id]).includes(entryState.selectedCardId))
        ) || null
      : null;

  const currentInstrumentLabel = selectedCard
    ? `💳 ${ctx.formatCardWithBank(
        selectedCard.card_id,
        selectedOption?.label || selectedCard.name
      )}`
    : isCashSelected
    ? "💵 現金"
    : "選擇支付工具";

  const active3Mode =
    entryState.channelMode === "online"
      ? entryState.isOverseasAcquirer
        ? "online_overseas"
        : "online"
      : "physical";
  const catParts = splitCategoryLabel(entryState.expenseCategory);
  const ptSelectedAcc = passthroughs.find(
    (p) => p.sub_account_id === entryState.passthroughAccountId
  );
  const ptSelectedCard = orderedInstruments.find(
    (it) => it.kind === "card" && it.id === entryState.passthroughCardId
  );
  const showFooterSubmit =
    entryState.mode === "purchase" ||
    (entryState.mode === "ticket" && enabledTickets.length > 0) ||
    (entryState.mode === "passthrough" && passthroughs.length > 0);
  const isDebitCard = selectedCard?.card_type === "debit";
  if (isDebitCard && entryState.isInstallment) {
    entryState.isInstallment = false;
  }
  const canUseInstallment = entryState.currency === "TWD" && !isDebitCard && !isCashSelected;
  if (!canUseInstallment && entryState.isInstallment) {
    entryState.isInstallment = false;
  }
  const instBtnLabel = entryState.isInstallment
    ? `${Number(entryState.installmentPeriods) || 3}期`
    : entryState.repeatFreqUnit
    ? formatRecurringFrequencyLabel(
        entryState.repeatFreqUnit,
        entryState.repeatIntervalStr
      )
    : "單次";
  const repeatIntervalLabelMap = {
    day: "每幾天",
    week: "每幾週",
    month: "每幾月",
    year: "每幾年",
  };
  const repeatConfigRowHtml =
    !entryState.isInstallment && entryState.repeatFreqUnit
      ? `<div class="entry-repeat-config">
          <div class="field">
            <label for="entry-repeat-interval">${ctx.escapeHtml(
              repeatIntervalLabelMap[entryState.repeatFreqUnit] || "每幾月"
            )}</label>
            <input
              id="entry-repeat-interval"
              name="entry_repeat_interval"
              type="number"
              inputmode="numeric"
              min="1"
              step="1"
              class="input input-sm"
              value="${ctx.escapeHtml(entryState.repeatIntervalStr || "1")}"
            />
          </div>
          <div class="field">
            <label for="entry-repeat-count">重複次數</label>
            <input
              id="entry-repeat-count"
              name="entry_repeat_count"
              type="number"
              inputmode="numeric"
              min="1"
              step="1"
              class="input input-sm"
              placeholder="持續"
              value="${ctx.escapeHtml(entryState.repeatTotalCountStr || "")}"
            />
          </div>
        </div>`
      : "";

  container.innerHTML = `
    ${
      !hasCards
        ? `
      <div class="empty-cta">
        <div class="muted">目前資料庫為空，請先匯入本機 <code>private/seed.json</code>。</div>
        <button type="button" class="btn btn-primary btn-sm" id="btn-go-import-seed">
          尚未匯入卡片資料 → 前往設定匯入 seed.json
        </button>
      </div>`
        : ""
    }

    <div class="segmented-3" role="tablist">
      <button type="button" class="seg-btn ${
        entryState.mode === "purchase" ? "active" : ""
      }" data-entry-mode="purchase">一般支出</button>
      <button type="button" class="seg-btn ${
        entryState.mode === "ticket" ? "active" : ""
      }" data-entry-mode="ticket">票證消費</button>
      <button type="button" class="seg-btn ${
        entryState.mode === "passthrough" ? "active" : ""
      }" data-entry-mode="passthrough">過渡帳單</button>
    </div>

    <div class="card entry-list-card entry-unified-card">
      <!-- ① 左 商家名稱｜右 消費分類 -->
      <div class="entry-row">
        <div class="entry-row-merchant-cat">
          <div class="field">
            <label for="entry-merchant">商家名稱${
              entryState.mode === "purchase" ? ' <span class="req-star">*</span>' : ""
            }</label>
            <div class="ac-wrap">
              <input
                id="entry-merchant"
                name="entry_merchant"
                type="text"
                autocomplete="off"
                class="entry-merchant-input"
                value="${ctx.escapeHtml(entryState.merchant)}"
              />
              <div id="entry-merchant-ac" class="ac-menu hidden"></div>
            </div>
          </div>
          <div class="field">
            <span class="field-label">消費分類</span>
            <button type="button" id="btn-entry-category" class="picker-trigger" aria-label="選擇消費分類">
              <span class="cat-inline-pair">
                <span class="cat-major">${ctx.escapeHtml(catParts.major)}</span>
                <span class="cat-sub">${ctx.escapeHtml(catParts.sub)}</span>
              </span>
              <span class="muted">▾</span>
            </button>
          </div>
        </div>
      </div>

      <!-- ② 最左 幣別｜中 金額｜右 🧮 -->
      <div class="entry-row">
        <div class="entry-amount-row">
          <button
            type="button"
            id="btn-entry-currency"
            class="currency-pill-btn"
            aria-label="選擇消費幣別"
            ${entryState.mode === "ticket" ? "disabled" : ""}
          >${ctx.escapeHtml(entryState.currency)} ▾</button>
          <input
            id="entry-amount"
            name="entry_amount"
            type="number"
            inputmode="decimal"
            step="any"
            class="amount-native-input"
            placeholder="0"
            aria-label="記帳金額"
            value="${ctx.escapeHtml(entryState.amountStr)}"
          />
          <button type="button" class="calc-trigger-btn" id="btn-open-calc" aria-label="開啟計算機">🧮</button>
        </div>
        ${
          entryState.mode === "purchase" && entryState.currency !== "TWD"
            ? `<div class="muted" style="text-align:right;font-size:11px;">外幣 ${ctx.escapeHtml(
                entryState.currency
              )} ≈ NT$${ctx.fmtNum(
                Math.round(numericAmt * (ctx.fxRates[entryState.currency] ?? 1))
              )}</div>`
            : ""
        }
      </div>

      ${
        showFooterSubmit
          ? `
        <!-- ③ 左 消費日期｜右 備註 -->
        <div class="entry-row">
          <div class="entry-row-2col">
            <div class="field">
              <label for="entry-date">消費日期</label>
              <input id="entry-date" name="entry_date" type="date" class="input input-sm" value="${ctx.escapeHtml(
                entryState.txDate
              )}" />
            </div>
            <div class="field">
              <label for="entry-note">備註</label>
              <input id="entry-note" name="entry_note" type="text" class="input input-sm" value="${ctx.escapeHtml(
                entryState.note
              )}" />
            </div>
          </div>
        </div>`
          : ""
      }

      ${
        entryState.mode === "purchase"
          ? `
        <!-- ④ 支付工具 -->
        <div class="entry-row">
          <span class="field-label">支付工具</span>
          <button type="button" class="tool-btn" id="btn-pick-instrument">
            <span class="inst-btn-name">${ctx.escapeHtml(currentInstrumentLabel)}</span>
            <span class="inst-btn-caret muted">切換 ▾</span>
          </button>
        </div>

        ${
          !isCashSelected && selectedCard
            ? `
          <!-- ⑤ 左 消費通路｜右 分期/重複 -->
          <div class="entry-row">
            <div class="entry-row-ch-inst">
              <div style="min-width:0;display:flex;flex-direction:column;gap:2px;">
                <span class="field-label">消費通路</span>
                <div class="mode-seg" role="group" aria-label="消費通路型態">
                  <button type="button" id="btn-entry-mode-phys" class="mode-btn ${
                    active3Mode === "physical" ? "active" : ""
                  }" data-entry-ch3="physical">實體</button>
                  <button type="button" id="btn-entry-mode-online" class="mode-btn ${
                    active3Mode === "online" ? "active" : ""
                  }" data-entry-ch3="online">線上</button>
                  <button type="button" id="btn-entry-mode-online-os" class="mode-btn ${
                    active3Mode === "online_overseas" ? "active" : ""
                  }" data-entry-ch3="online_overseas">海外收單</button>
                </div>
              </div>
              <div class="entry-inst-col">
                <span class="field-label">分期/重複</span>
                <button
                  type="button"
                  id="btn-entry-inst-picker"
                  class="picker-trigger picker-trigger-sm entry-inst-btn"
                  aria-label="選擇分期或重複頻率"
                >
                  <span>${ctx.escapeHtml(instBtnLabel)}</span>
                  <span class="muted">▾</span>
                </button>
              </div>
            </div>
            ${repeatConfigRowHtml}
            ${
              instWarnings.length > 0
                ? `<div class="callout ${
                    instWarnings.some((m) => m.includes("不計回饋"))
                      ? "callout-danger"
                      : "callout-warn"
                  }">${instWarnings.map((m) => `<div>${ctx.escapeHtml(m)}</div>`).join("")}</div>`
                : ""
            }
          </div>`
            : `
          <!-- ⑤ 現金模式：分期/重複（僅重複） -->
          <div class="entry-row">
            <div class="field">
              <span class="field-label">分期/重複</span>
              <button
                type="button"
                id="btn-entry-inst-picker"
                class="picker-trigger picker-trigger-sm entry-inst-btn"
                aria-label="選擇重複頻率"
              >
                <span>${ctx.escapeHtml(instBtnLabel)}</span>
                <span class="muted">▾</span>
              </button>
            </div>
            ${repeatConfigRowHtml}
          </div>`
        }

        ${
          !isCashSelected && selectedCard
            ? `
          <!-- ⑥ 行動支付＋附卡切換 -->
          <div class="entry-row">
            <div class="section-title" style="margin-top:0;">
              <span>行動支付${
                entryState.selectedMobileChannel
                  ? ` · <span class="muted" style="font-weight:500;">${ctx.escapeHtml(
                      entryState.selectedMobileChannel
                    )}</span>`
                  : ""
              }</span>
              ${
                selectedCard.has_supplementary
                  ? `<div style="display:flex;gap:4px;">
                      <button type="button" class="chip ${
                        entryState.cardHolderType === "primary" ? "active" : ""
                      }" data-holder="primary">主卡</button>
                      <button type="button" class="chip ${
                        entryState.cardHolderType === "supplementary" ? "active" : ""
                      }" data-holder="supplementary">附卡</button>
                    </div>`
                  : ""
              }
            </div>
            <div class="channel-row">
              ${top3
                .map(
                  (ch) =>
                    `<button type="button" class="chip ${
                      entryState.selectedMobileChannel === ch ? "active" : ""
                    }" data-entry-channel="${ctx.escapeHtml(ch)}">${ctx.escapeHtml(
                      ch
                    )}</button>`
                )
                .join("")}
              <button type="button" class="chip chip-soft" id="btn-entry-more-ch">
                更多 ${entryState.showMoreChannels ? "▴" : "▾"}
              </button>
            </div>
            ${
              entryState.showMoreChannels
                ? `<div class="channel-drawer">${more12
                    .map(
                      (ch) =>
                        `<button type="button" class="chip ${
                          entryState.selectedMobileChannel === ch ? "active" : ""
                        }" data-entry-channel="${ctx.escapeHtml(
                          ch
                        )}">${ctx.escapeHtml(ch)}</button>`
                    )
                    .join("")}</div>`
                : ""
            }
          </div>`
            : ""
        }`
          : ""
      }

      ${
        entryState.mode === "ticket"
          ? enabledTickets.length === 0
            ? `<div class="callout callout-warn">
                尚未啟用任何電子票證。請至「設定 → 電子票證管理」勾選常刷之聯名票證，或在「帳單明細」展開未啟用票證快速啟用。
              </div>`
            : `
            <div class="entry-row">
              <span class="field-label">電子票證</span>
              <div class="ticket-direct-list" role="listbox" aria-label="選擇電子票證">
                ${enabledTickets
                  .map((s) => {
                    const isSelected = s.sub_account_id === entryState.selectedTicketId;
                    return `<button type="button" class="ticket-direct-row ${
                      isSelected ? "active" : ""
                    }" data-select-ticket="${ctx.escapeHtml(s.sub_account_id)}" role="option" aria-selected="${
                      isSelected ? "true" : "false"
                    }">
                      <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${
                        s.is_pinned ? "📌 " : ""
                      }${ctx.escapeHtml(s.name)}</span>
                      <span class="muted" style="flex-shrink:0;font-size:12px;">${ctx.escapeHtml(
                        formatTicketBalanceLabel(ctx, s)
                      )}</span>
                    </button>`;
                  })
                  .join("")}
              </div>
            </div>
            <div class="entry-row">
              <label class="switch-pill" for="chk-special-ticket">
                <input id="chk-special-ticket" name="entry_special_ticket" type="checkbox" ${
                  entryState.isSpecialTicketCategory ? "checked" : ""
                } />
                <span>規費／大眾運輸（套用特約單次上限）</span>
              </label>
              ${
                ticketPreview
                  ? `
                <div class="callout callout-info">
                  ${
                    ticketPreview.summary.balanceTracking === "tracked"
                      ? `預覽：自動加值 <strong>${ticketPreview.summary.topupCount} 次</strong>（共 ${ctx.fmtNum(
                          ticketPreview.summary.topupTotal
                        )} 元），消費後餘額 <strong>${ctx.fmtNum(
                          ticketPreview.summary.balanceAfter
                        )} 元</strong>`
                      : `預覽：此票證<strong>尚未設定初始餘額</strong>，送出時將引導您輸入餘額以啟用`
                  }
                </div>
                ${
                  ticketPreview.warnings.length > 0
                    ? `<div class="callout callout-warn">${ticketPreview.warnings
                        .map((w) => `<div>⚠️ ${ctx.escapeHtml(w.message)}（僅警告）</div>`)
                        .join("")}</div>`
                    : ""
                }`
                  : ""
              }
            </div>`
          : ""
      }

      ${
        entryState.mode === "passthrough"
          ? passthroughs.length === 0
            ? `<div class="callout callout-warn">尚未建立過渡用帳戶，請至「設定 → 過渡用帳戶」建立。</div>`
            : `
            <div class="entry-row">
              <span class="field-label">過渡用帳戶</span>
              <button type="button" id="btn-pt-account" class="picker-trigger">
                <span>${ctx.escapeHtml(
                  ptSelectedAcc
                    ? `${ptSelectedAcc.name}（$${ctx.fmtNum(
                        ctx.ledger.subAccountBalances[ptSelectedAcc.sub_account_id] ?? 0
                      )}）`
                    : "請選擇過渡帳戶"
                )}</span>
                <span class="muted">▾</span>
              </button>
            </div>
            <div class="entry-row">
              <span class="field-label">帳務動作</span>
              <button type="button" id="btn-pt-mode" class="picker-trigger">
                <span>${
                  entryState.passthroughMode === "settlement"
                    ? "結清（扣卡費）"
                    : "立帳（計支出）"
                }</span>
                <span class="muted">▾</span>
              </button>
            </div>
            ${
              entryState.passthroughMode === "settlement"
                ? `
              <div class="entry-row">
                <span class="field-label">支付信用卡</span>
                <button type="button" id="btn-pt-card" class="picker-trigger">
                  <span>${ctx.escapeHtml(
                    ptSelectedCard
                      ? ctx.formatCardWithBank(ptSelectedCard.card.card_id, ptSelectedCard.label)
                      : "請選擇信用卡"
                  )}</span>
                  <span class="muted">▾</span>
                </button>
              </div>
              <div class="entry-row">
                <span class="field-label">行動支付</span>
                <button type="button" id="btn-pt-channel" class="picker-trigger">
                  <span>${ctx.escapeHtml(entryState.passthroughChannel || "實體卡")}</span>
                  <span class="muted">▾</span>
                </button>
              </div>`
                : ""
            }`
          : ""
      }

      ${
        showFooterSubmit
          ? `
        <!-- ⑦ 寬版置中 送出記帳 -->
        <div class="entry-submit-row">
          <button type="button" class="btn btn-primary btn-entry-submit" id="btn-submit-entry">送出記帳</button>
        </div>`
          : ""
      }
    </div>
  `;

  // Wire listeners
  container.querySelector("#btn-go-import-seed")?.addEventListener("click", () => {
    ctx.switchTab("settings");
  });

  container.querySelectorAll("[data-entry-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      entryState.mode = btn.getAttribute("data-entry-mode");
      if (entryState.mode === "ticket") entryState.currency = "TWD";
      ctx.renderActiveTab();
    });
  });

  container.querySelector("#btn-entry-currency")?.addEventListener("click", () => {
    ctx.openPickerModal({
      title: "選擇消費幣別",
      options: CURRENCIES.map((c) => ({ value: c, label: getCurrencyLabel(c) })),
      selectedValue: entryState.currency,
      onSelect: (val) => {
        entryState.currency = val;
        if (val !== "TWD") entryState.isInstallment = false;
        ctx.renderActiveTab();
      },
    });
  });

  container.querySelector("#btn-entry-category")?.addEventListener("click", () => {
    ctx.openPickerModal({
      title: "選擇消費分類",
      options: getCategoryPickerOptions(ctx),
      selectedValue: entryState.expenseCategory,
      layout: "grid4",
      onSelect: (val) => {
        entryState.expenseCategory = val;
        ctx.renderActiveTab();
      },
    });
  });

  container.querySelector("#entry-amount")?.addEventListener("input", (e) => {
    entryState.amountStr = e.target.value;
  });

  container.querySelector("#btn-open-calc")?.addEventListener("click", () => {
    openCalculatorModal(ctx);
  });

  container
    .querySelector("#btn-pick-instrument")
    ?.addEventListener("click", () => {
      openInstrumentModal(ctx);
    });

  container.querySelectorAll("[data-entry-channel]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const ch = btn.getAttribute("data-entry-channel");
      entryState.selectedMobileChannel =
        entryState.selectedMobileChannel === ch ? null : ch;
      ctx.renderActiveTab();
    });
  });

  container
    .querySelector("#btn-entry-more-ch")
    ?.addEventListener("click", () => {
      entryState.showMoreChannels = !entryState.showMoreChannels;
      ctx.renderActiveTab();
    });

  container.querySelectorAll("[data-holder]").forEach((btn) => {
    btn.addEventListener("click", () => {
      entryState.cardHolderType = btn.getAttribute("data-holder");
      ctx.renderActiveTab();
    });
  });

  container.querySelector("#entry-date")?.addEventListener("change", (e) => {
    entryState.txDate = e.target.value;
  });
  const applyMerchantDetection = (val) => {
    entryState.merchant = val;
    const det = ctx.detectMerchantDefaults(val);
    if (det.matched) {
      entryState.channelMode = det.defaultChannelMode;
      entryState.isOverseasAcquirer = det.isOverseasAcquirer;
      const mode3 =
        entryState.channelMode === "online"
          ? entryState.isOverseasAcquirer
            ? "online_overseas"
            : "online"
          : "physical";
      container
        .querySelector("#btn-entry-mode-phys")
        ?.classList.toggle("active", mode3 === "physical");
      container
        .querySelector("#btn-entry-mode-online")
        ?.classList.toggle("active", mode3 === "online");
      container
        .querySelector("#btn-entry-mode-online-os")
        ?.classList.toggle("active", mode3 === "online_overseas");
    }
  };
  const merchantEl = container.querySelector("#entry-merchant");
  const merchantAcEl = container.querySelector("#entry-merchant-ac");
  merchantEl?.addEventListener("input", (e) => {
    applyMerchantDetection(e.target.value);
  });
  if (merchantEl && merchantAcEl) {
    ctx.bindMerchantAutocomplete(merchantEl, merchantAcEl, {
      onSelect: (val) => applyMerchantDetection(val),
    });
  }
  container.querySelectorAll("[data-entry-ch3]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const m = btn.getAttribute("data-entry-ch3");
      if (m === "online_overseas") {
        entryState.channelMode = "online";
        entryState.isOverseasAcquirer = true;
      } else if (m === "online") {
        entryState.channelMode = "online";
        entryState.isOverseasAcquirer = false;
      } else {
        entryState.channelMode = "physical";
        entryState.isOverseasAcquirer = false;
      }
      ctx.renderActiveTab();
    });
  });
  container.querySelector("#entry-note")?.addEventListener("input", (e) => {
    entryState.note = e.target.value;
  });

  container
    .querySelector("#btn-entry-inst-picker")
    ?.addEventListener("click", () => {
      const pickerOpts = [
        { value: "once", label: "單次", group: "" },
        ...(canUseInstallment
          ? [3, 6, 12, 18, 24].map((n) => ({
              value: `inst:${n}`,
              label: `${n}期`,
              group: "分期",
            }))
          : []),
        { value: "rep:day", label: "每天", group: "重複" },
        { value: "rep:week", label: "每週", group: "重複" },
        { value: "rep:month", label: "每月", group: "重複" },
        { value: "rep:year", label: "每年", group: "重複" },
      ];
      const currentVal = entryState.isInstallment
        ? `inst:${Number(entryState.installmentPeriods) || 3}`
        : entryState.repeatFreqUnit
        ? `rep:${entryState.repeatFreqUnit}`
        : "once";
      ctx.openPickerModal({
        title: "分期／重複",
        layout: "grid4",
        options: pickerOpts,
        selectedValue: currentVal,
        onSelect: (val) => {
          const s = String(val || "once");
          if (s.startsWith("inst:")) {
            const n = Number(s.slice(5));
            entryState.isInstallment = n > 0;
            entryState.installmentPeriods = n > 0 ? n : 3;
            entryState.repeatFreqUnit = null;
          } else if (s.startsWith("rep:")) {
            entryState.isInstallment = false;
            entryState.repeatFreqUnit = s.slice(4);
            if (!entryState.repeatIntervalStr) entryState.repeatIntervalStr = "1";
          } else {
            entryState.isInstallment = false;
            entryState.repeatFreqUnit = null;
          }
          ctx.renderActiveTab();
        },
      });
    });

  container
    .querySelector("#entry-repeat-interval")
    ?.addEventListener("input", (e) => {
      entryState.repeatIntervalStr = e.target.value;
      const btnSpan = container.querySelector("#btn-entry-inst-picker span");
      if (btnSpan && entryState.repeatFreqUnit) {
        btnSpan.textContent = formatRecurringFrequencyLabel(
          entryState.repeatFreqUnit,
          entryState.repeatIntervalStr
        );
      }
    });
  container
    .querySelector("#entry-repeat-count")
    ?.addEventListener("input", (e) => {
      entryState.repeatTotalCountStr = e.target.value;
    });

  container.querySelectorAll("[data-select-ticket]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const amtEl = container.querySelector("#entry-amount");
      const mEl = container.querySelector("#entry-merchant");
      const nEl = container.querySelector("#entry-note");
      const dEl = container.querySelector("#entry-date");
      const spEl = container.querySelector("#chk-special-ticket");
      if (amtEl && amtEl.value !== undefined) entryState.amountStr = amtEl.value;
      if (mEl && mEl.value !== undefined) entryState.merchant = mEl.value;
      if (nEl && nEl.value !== undefined) entryState.note = nEl.value;
      if (dEl && dEl.value) entryState.txDate = dEl.value;
      if (spEl && spEl.checked !== undefined) {
        entryState.isSpecialTicketCategory = Boolean(spEl.checked);
      }
      entryState.selectedTicketId = btn.getAttribute("data-select-ticket");
      ctx.renderActiveTab();
    });
  });
  container
    .querySelector("#chk-special-ticket")
    ?.addEventListener("change", (e) => {
      entryState.isSpecialTicketCategory = e.target.checked;
      ctx.renderActiveTab();
    });

  container.querySelector("#btn-pt-account")?.addEventListener("click", () => {
    ctx.openPickerModal({
      title: "選擇過渡用帳戶",
      options: passthroughs.map((p) => {
        const bal = ctx.ledger.subAccountBalances[p.sub_account_id] ?? 0;
        return {
          value: p.sub_account_id,
          label: p.name,
          sublabel: `未結 $${ctx.fmtNum(bal)}`,
        };
      }),
      selectedValue: entryState.passthroughAccountId,
      onSelect: (val) => {
        entryState.passthroughAccountId = val;
        ctx.renderActiveTab();
      },
    });
  });
  container.querySelector("#btn-pt-mode")?.addEventListener("click", () => {
    ctx.openPickerModal({
      title: "選擇帳務動作",
      options: [
        { value: "accrual", label: "立帳（計支出）" },
        { value: "settlement", label: "結清（扣卡費）" },
      ],
      selectedValue: entryState.passthroughMode,
      onSelect: (val) => {
        entryState.passthroughMode = val;
        ctx.renderActiveTab();
      },
    });
  });
  container.querySelector("#btn-pt-card")?.addEventListener("click", () => {
    ctx.openPickerModal({
      title: "選擇支付信用卡",
      options: orderedInstruments
        .filter((it) => it.kind === "card")
        .map((it) => ({
          value: it.id,
          label: ctx.formatCardWithBank(it.card.card_id, it.label),
        })),
      selectedValue: entryState.passthroughCardId,
      onSelect: (val) => {
        entryState.passthroughCardId = val;
        ctx.renderActiveTab();
      },
    });
  });
  container.querySelector("#btn-pt-channel")?.addEventListener("click", () => {
    ctx.openPickerModal({
      title: "選擇行動支付",
      options: [
        { value: "實體卡", label: "實體卡" },
        ...top3.concat(more12).map((ch) => ({ value: ch, label: ch })),
      ],
      selectedValue: entryState.passthroughChannel || "實體卡",
      onSelect: (val) => {
        entryState.passthroughChannel = val;
        ctx.renderActiveTab();
      },
    });
  });

  container
    .querySelector("#btn-submit-entry")
    ?.addEventListener("click", () => submitEntry(ctx));
}
