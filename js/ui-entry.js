import {
  CURRENCIES,
  EXPENSE_CATEGORIES,
  getCurrencyLabel,
} from "./constants.js";
import { put, setAppState, updateInstallmentRecords } from "./db.js";
import {
  buildEditBatch,
  buildPassThroughBillBatch,
  buildPurchaseBatch,
  buildRefundBatch,
  buildReversalBatch,
  buildTicketSpendBatch,
  commitLedgerBatch,
  initializeTicketTracking,
  projectLedgerState,
} from "./ledger.js";
import {
  buildCancelInstallmentEvents,
  createInstallmentPlan,
} from "./billing.js";
import { calculateRuleReward } from "./reward-engine.js";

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
  expenseCategory: "餐飲",
  txDate: "",
  merchant: "",
  note: "",
  channelMode: "physical", // "physical" | "online"
  isOverseasAcquirer: false,
  isInstallment: false,
  installmentPeriods: 3,
  remainderStrategy: "first",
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
  return Object.values(ctx.subAccountsById).filter(
    (s) =>
      s &&
      s.type === "e_ticket" &&
      s.status !== "closed" &&
      Boolean(s.is_enabled)
  );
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
    entryState.initialized = true;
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
    entryState.isInstallment = Boolean(prefill.isInstallment);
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
    } else {
      const firstCard = ordered.find((it) => it.kind === "card");
      if (firstCard) {
        entryState.selectedOptionKey = firstCard.optionKey;
        entryState.selectedCardId = firstCard.id;
        entryState.cardVariantCurrency = firstCard.cardVariantCurrency || null;
      } else {
        entryState.instrumentType = "cash";
        entryState.selectedOptionKey = null;
        entryState.selectedCardId = null;
        entryState.cardVariantCurrency = null;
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
  const enabledTickets = getEnabledTickets(ctx);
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
    const filteredTickets = enabledTickets.filter(
      (t) => !q || String(t.name).toLowerCase().includes(q)
    );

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
      ${
        filteredTickets.length > 0
          ? `
        <div class="section-title"><span>已啟用電子票證（${filteredTickets.length}）</span></div>
        <div class="inst-picker-list" style="margin-top:4px;">
          ${filteredTickets
            .map((t) => {
              const balLabel = formatTicketBalanceLabel(ctx, t);
              return `<button type="button" class="inst-picker-row" data-pick-ticket="${ctx.escapeHtml(
                t.sub_account_id
              )}"><span>🎫 ${ctx.escapeHtml(t.name)}</span><span class="muted">${ctx.escapeHtml(
                balLabel
              )}</span></button>`;
            })
            .join("")}
        </div>`
          : ""
      }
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
        bodyEl.querySelectorAll("[data-pick-ticket]").forEach((btn) => {
          btn.addEventListener("click", () => {
            entryState.mode = "ticket";
            entryState.currency = "TWD";
            entryState.selectedTicketId = btn.getAttribute("data-pick-ticket");
            ctx.closeModal();
            ctx.renderActiveTab();
          });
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
  const defaultNote = tx.merchant ? `刷退：${tx.merchant}` : "消費刷退";

  ctx.openModal({
    title: "登記實際刷退／退款",
    bodyHtml: `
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

export function openTxActionModal(ctx, tx) {
  const instName = ctx.cardsById[tx.card_id]
    ? ctx.formatCardWithBank(tx.card_id)
    : ctx.subAccountsById[tx.account_id]?.name || "現金";
  const canEdit =
    tx.payment_instrument_type !== "e_ticket" &&
    tx.transaction_kind !== "ticket_topup" &&
    tx.transaction_kind !== "adjustment" &&
    tx.transaction_kind !== "refund";
  const canRefund =
    tx.transaction_kind === "purchase" ||
    tx.transaction_kind === "bill_settlement";

  ctx.openModal({
    title: "交易操作",
    bodyHtml: `
      <div class="callout callout-info" style="margin-top:0;">
        <strong>${ctx.escapeHtml(instName)}</strong>${
          tx.card_variant_currency
            ? ` <span class="pill pill-accent">${ctx.escapeHtml(
                getCurrencyLabel(tx.card_variant_currency)
              )}</span>`
            : ""
        }
        <div>金額：${ctx.escapeHtml(tx.currency)} ${ctx.fmtNum(
      tx.amount
    )}｜日期：${ctx.escapeHtml(tx.transaction_date)}</div>
        ${
          tx.merchant || tx.note
            ? `<div class="muted">${ctx.escapeHtml(
                [tx.merchant, tx.note].filter(Boolean).join(" · ")
              )}</div>`
            : ""
        }
      </div>
      <div class="muted" style="margin-top:8px;">
        <strong>刪除</strong>會追加 <code>reversal</code> 作廢誤記；<strong>刷退</strong>會建立負項 <code>refund</code> 分錄扣減指定歸屬期應繳與額度。
      </div>
    `,
    actions: [
      { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
      ...(canEdit
        ? [
            {
              label: "編輯",
              className: "btn",
              onClick: () => handleEditTransaction(ctx, tx),
            },
          ]
        : []),
      ...(canRefund
        ? [
            {
              label: "刷退",
              className: "btn btn-soft",
              onClick: () => handleRefundTransaction(ctx, tx),
            },
          ]
        : []),
      {
        label: "刪除",
        className: "btn btn-danger",
        onClick: () => handleDeleteTransaction(ctx, tx),
      },
    ],
  });
}

async function handleDeleteTransaction(ctx, tx) {
  const relatedPlan = ctx.rawStores.installment_plans.find(
    (p) => p && p.tx_id === tx.tx_id && p.status === "active"
  );
  ctx.openModal({
    title: "確認刪除交易",
    bodyHtml: `
      <p>確定要刪除此筆紀錄嗎？系統將自動寫入 Append-Only 沖銷分錄。</p>
      <div class="callout callout-info">
        <strong>${ctx.escapeHtml(
          ctx.cardsById[tx.card_id]?.name ||
            ctx.subAccountsById[tx.account_id]?.name ||
            "現金"
        )}</strong>
        <div>金額：${ctx.escapeHtml(tx.currency)} ${ctx.fmtNum(tx.amount)}｜日期：${ctx.escapeHtml(
      tx.transaction_date
    )}</div>
      </div>
    `,
    actions: [
      { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
      {
        label: "確認刪除",
        className: "btn btn-danger",
        onClick: async () => {
          try {
            const reversal = buildReversalBatch({
              targetBatchId: tx.batch_id,
              transactions: ctx.rawStores.transactions,
              transactionDate: ctx.todayIso(),
              note: "使用者刪除（自動沖銷）",
            });
            await commitLedgerBatch(ctx.db, reversal);
            if (relatedPlan) {
              const planEvents = ctx.rawStores.installment_events.filter(
                (ev) => ev.plan_id === relatedPlan.plan_id
              );
              const { updatedPlan, updatedEvents } = buildCancelInstallmentEvents(
                relatedPlan,
                planEvents
              );
              await updateInstallmentRecords(ctx.db, updatedPlan, updatedEvents);
            }
            ctx.closeModal();
            await ctx.reloadState();
            ctx.renderActiveTab();
            ctx.showToast("已刪除並完成自動沖銷");
          } catch (err) {
            ctx.showToast(`刪除失敗：${err.message}`);
          }
        },
      },
    ],
  });
}

function handleEditTransaction(ctx, tx) {
  const relatedPlan = ctx.rawStores.installment_plans.find(
    (p) => p && p.tx_id === tx.tx_id && p.status !== "cancelled"
  );
  if (
    tx.payment_instrument_type === "e_ticket" ||
    tx.transaction_kind === "ticket_topup"
  ) {
    ctx.showToast("電子票證含自動加值連動批次，請先刪除後重新記帳");
    return;
  }
  if (tx.transaction_kind === "adjustment") {
    ctx.showToast("餘額校正分錄請刪除或於帳單頁重新校正");
    return;
  }

  ctx.openModal({
    title: "編輯交易紀錄",
    bodyHtml: `
      ${
        relatedPlan
          ? '<div class="callout callout-warn" style="margin-bottom:8px;">此交易關聯分期計畫，金額已鎖定。</div>'
          : ""
      }
      <div class="form-row-2">
        <div class="field">
          <label for="edit-amount">金額 (${ctx.escapeHtml(tx.currency)})</label>
          <input id="edit-amount" name="edit_amount" type="number" step="any" class="input" value="${
            tx.amount
          }" ${relatedPlan ? "disabled" : ""} />
        </div>
        <div class="field">
          <label for="edit-category">消費分類</label>
          <select id="edit-category" name="edit_category" class="select">
            ${EXPENSE_CATEGORIES.map(
              (cat) =>
                `<option value="${ctx.escapeHtml(cat)}" ${
                  cat === tx.expense_category ? "selected" : ""
                }>${ctx.escapeHtml(cat)}</option>`
            ).join("")}
          </select>
        </div>
        <div class="field">
          <label for="edit-date">消費日</label>
          <input id="edit-date" name="edit_date" type="date" class="input" value="${ctx.escapeHtml(
            tx.transaction_date
          )}" />
        </div>
        <div class="field">
          <label for="edit-posted">入帳日（選填）</label>
          <input id="edit-posted" name="edit_posted" type="date" class="input" value="${ctx.escapeHtml(
            tx.posted_date || ""
          )}" />
        </div>
        <div class="field">
          <label for="edit-merchant">商家／關鍵字</label>
          <input id="edit-merchant" name="edit_merchant" type="text" class="input" value="${ctx.escapeHtml(
            tx.merchant || ""
          )}" />
        </div>
        <div class="field">
          <label for="edit-note">備註</label>
          <input id="edit-note" name="edit_note" type="text" class="input" value="${ctx.escapeHtml(
            tx.note || ""
          )}" />
        </div>
      </div>
    `,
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
            const category =
              document.getElementById("edit-category")?.value || tx.expense_category;
            const txDate =
              document.getElementById("edit-date")?.value || tx.transaction_date;
            const postedDate =
              document.getElementById("edit-posted")?.value || null;
            const merchant =
              document.getElementById("edit-merchant")?.value?.trim() || null;
            const note =
              document.getElementById("edit-note")?.value?.trim() || null;

            const replacementBatch =
              tx.transaction_kind === "purchase"
                ? buildPurchaseBatch({
                    amount,
                    currency: tx.currency,
                    cardId: tx.card_id,
                    cardVariantCurrency: tx.card_variant_currency || null,
                    cardHolderType: tx.card_holder_type || "primary",
                    paymentChannel: tx.payment_channel || "實體卡",
                    channelMode: tx.channel_mode || "physical",
                    isOverseasAcquirer: Boolean(tx.is_overseas_acquirer),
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
                    paymentChannel: tx.payment_channel || "實體卡",
                    channelMode: tx.channel_mode || "physical",
                    isOverseasAcquirer: Boolean(tx.is_overseas_acquirer),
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
        <label for="init-ticket-bal">目前卡片實際餘額（新卡請填 0）</label>
        <input id="init-ticket-bal" name="init_ticket_bal" type="number" min="0" step="1" class="input" value="0" />
      </div>
    `,
    actions: [
      { label: "取消", className: "btn", onClick: () => ctx.closeModal() },
      {
        label: "啟用並記帳",
        className: "btn btn-primary",
        onClick: async () => {
          try {
            const rawVal = document.getElementById("init-ticket-bal")?.value;
            const initBal = Number(rawVal);
            if (rawVal === "" || !Number.isFinite(initBal) || initBal < 0) {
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
      const batch = buildPassThroughBillBatch({
        mode: entryState.passthroughMode,
        accountId: entryState.passthroughAccountId,
        amount,
        currency: entryState.currency,
        cardId: payCard?.card_id || null,
        cardHolderType: payCard?.has_supplementary
          ? entryState.passthroughHolderType
          : "primary",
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

    const batch = buildPurchaseBatch({
      amount,
      currency: entryState.currency,
      cardId: card?.card_id || null,
      cardVariantCurrency: card ? entryState.cardVariantCurrency : null,
      cardHolderType: card?.has_supplementary
        ? entryState.cardHolderType
        : "primary",
      paymentChannel: resolvedChannel,
      channelMode: card ? entryState.channelMode : "physical",
      isOverseasAcquirer: card ? entryState.isOverseasAcquirer : false,
      paymentInstrumentType: instrumentType,
      paymentInstrumentId: card?.card_id || null,
      expenseCategory: entryState.expenseCategory,
      transactionDate: txDate,
      projectId,
      merchant,
      note,
    });

    let installmentPlan = null;
    let installmentEvents = [];
    if (card && entryState.isInstallment && entryState.currency === "TWD") {
      const bank = ctx.banksById[card.bank_id] || null;
      const created = createInstallmentPlan({
        txId: batch.transactions[0].tx_id,
        cardId: card.card_id,
        bankId: card.bank_id,
        cardHolderType: card.has_supplementary
          ? entryState.cardHolderType
          : "primary",
        totalAmount: amount,
        periods: Number(entryState.installmentPeriods) || 3,
        startDate: txDate,
        statementDay: card.statement_day ?? bank?.default_statement_day ?? 15,
        dueDay: card.due_day ?? bank?.default_due_day ?? null,
        remainderStrategy: entryState.remainderStrategy,
      });
      installmentPlan = created.plan;
      installmentEvents = created.events;
    }

    await commitLedgerBatch(ctx.db, batch, {
      installmentPlan,
      installmentEvents,
    });
    entryState.amountStr = "";
    entryState.merchant = "";
    entryState.note = "";
    entryState.channelMode = "physical";
    entryState.isOverseasAcquirer = false;
    entryState.isInstallment = false;
    await ctx.reloadState();
    ctx.renderActiveTab();
    ctx.showToast(
      installmentPlan
        ? `已記帳並建立 ${installmentPlan.periods} 期分期計畫`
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
  const compactRailItems = orderedInstruments.slice(0, 6);
  const enabledTickets = getEnabledTickets(ctx);
  const pinnedTickets = enabledTickets.filter((t) => t.is_pinned);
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

  const activeTxs = [...ctx.ledger.activeTransactions]
    .sort((a, b) =>
      String(b.created_at || b.transaction_date).localeCompare(
        String(a.created_at || a.transaction_date)
      )
    )
    .slice(0, 20);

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

    <div class="amount-line">
      <select id="entry-currency" name="entry_currency" class="select" aria-label="消費幣別" ${
        entryState.mode === "ticket" ? "disabled" : ""
      }>
        ${CURRENCIES.map(
          (c) =>
            `<option value="${c}" ${
              entryState.currency === c ? "selected" : ""
            }>${ctx.escapeHtml(getCurrencyLabel(c))}</option>`
        ).join("")}
      </select>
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
      entryState.mode === "purchase"
        ? `
      <div class="card">
        <button type="button" class="tool-btn" id="btn-pick-instrument">
          <span class="inst-btn-name">${ctx.escapeHtml(currentInstrumentLabel)}</span>
          <span class="inst-btn-caret muted">切換 ▾</span>
        </button>
        <div class="compact-rail" aria-label="常用支付工具">
          ${compactRailItems
            .map((it) => {
              const active =
                it.kind === "cash"
                  ? isCashSelected
                  : entryState.instrumentType === "card" &&
                    (entryState.selectedOptionKey
                      ? entryState.selectedOptionKey === it.optionKey
                      : (it.memberCardIds || [it.id]).includes(entryState.selectedCardId));
              const chipLabel =
                it.kind === "cash"
                  ? "💵 現金"
                  : ctx.formatCardWithBank(it.card.card_id, it.label);
              return `<button type="button" class="chip ${
                active ? "active" : ""
              }" data-rail-opt="${ctx.escapeHtml(it.optionKey || it.id)}">${ctx.escapeHtml(
                chipLabel
              )}</button>`;
            })
            .join("")}
          ${pinnedTickets
            .map(
              (t) =>
                `<button type="button" class="chip chip-soft" data-rail-ticket="${ctx.escapeHtml(
                  t.sub_account_id
                )}">🎫 ${ctx.escapeHtml(t.name)}</button>`
            )
            .join("")}
        </div>

        ${
          !isCashSelected && selectedCard
            ? `
          <div class="section-title" style="margin-top:6px;">
            <span>行動支付</span>
            ${
              entryState.selectedMobileChannel
                ? `<span class="muted">已選 ${ctx.escapeHtml(
                    entryState.selectedMobileChannel
                  )}</span>`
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
          }`
            : ""
        }

        <div class="form-row-2">
          <div class="field">
            <label for="entry-category">消費分類</label>
            <select id="entry-category" name="entry_category" class="select select-sm">
              ${EXPENSE_CATEGORIES.map(
                (c) =>
                  `<option value="${ctx.escapeHtml(c)}" ${
                    c === entryState.expenseCategory ? "selected" : ""
                  }>${ctx.escapeHtml(c)}</option>`
              ).join("")}
            </select>
          </div>
          <div class="field">
            <label for="entry-date">消費日期</label>
            <input id="entry-date" name="entry_date" type="date" class="input input-sm" value="${ctx.escapeHtml(
              entryState.txDate
            )}" />
          </div>
        </div>

        <div class="form-row-2">
          <div class="field">
            <label for="entry-merchant">商家／關鍵字</label>
            <div class="ac-wrap">
              <input id="entry-merchant" name="entry_merchant" type="text" autocomplete="off" class="input input-sm" value="${ctx.escapeHtml(
                entryState.merchant
              )}" />
              <div id="entry-merchant-ac" class="ac-menu hidden"></div>
            </div>
          </div>
          <div class="field">
            <label for="entry-note">備註</label>
            <input id="entry-note" name="entry_note" type="text" class="input input-sm" placeholder="選填" value="${ctx.escapeHtml(
              entryState.note
            )}" />
          </div>
        </div>

        ${
          !isCashSelected && selectedCard
            ? `
          <div class="toggle-row">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <div class="mode-seg" role="group" aria-label="消費通路型態">
                <button type="button" id="btn-entry-mode-phys" class="mode-btn ${
                  entryState.channelMode === "physical" ? "active" : ""
                }" data-entry-chmode="physical">實體</button>
                <button type="button" id="btn-entry-mode-online" class="mode-btn ${
                  entryState.channelMode === "online" ? "active" : ""
                }" data-entry-chmode="online">線上</button>
              </div>
              <label class="switch-pill" for="chk-overseas-acquirer">
                <input id="chk-overseas-acquirer" name="entry_overseas_acquirer" type="checkbox" ${
                  entryState.isOverseasAcquirer ? "checked" : ""
                } />
                <span>海外收單</span>
              </label>
            </div>
          </div>
          <div class="toggle-row">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              ${
                entryState.currency === "TWD"
                  ? `
                <label class="switch-pill" for="chk-installment">
                  <input id="chk-installment" name="entry_installment" type="checkbox" ${
                    entryState.isInstallment ? "checked" : ""
                  } />
                  <span>分期 0 利率</span>
                </label>
                ${
                  entryState.isInstallment
                    ? `
                  <select id="select-inst-periods" name="entry_inst_periods" aria-label="分期期數" class="select select-sm" style="width:auto;">
                    ${[3, 6, 12, 18, 24]
                      .map(
                        (n) =>
                          `<option value="${n}" ${
                            Number(entryState.installmentPeriods) === n ? "selected" : ""
                          }>${n}期</option>`
                      )
                      .join("")}
                  </select>
                  <select id="select-inst-rem" name="entry_inst_rem" aria-label="分期餘數處理" class="select select-sm" style="width:auto;">
                    <option value="first" ${
                      entryState.remainderStrategy === "first" ? "selected" : ""
                    }>餘數首期</option>
                    <option value="last" ${
                      entryState.remainderStrategy === "last" ? "selected" : ""
                    }>餘數末期</option>
                  </select>`
                    : ""
                }`
                  : `<span class="muted">外幣 ${ctx.escapeHtml(
                      entryState.currency
                    )} ≈ NT$${ctx.fmtNum(
                      Math.round(numericAmt * (ctx.fxRates[entryState.currency] ?? 1))
                    )}</span>`
              }
            </div>
            ${
              selectedCard.has_supplementary
                ? `
              <div style="display:flex;gap:4px;">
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
          ${
            instWarnings.length > 0
              ? `<div class="callout ${
                  instWarnings.some((m) => m.includes("不計回饋"))
                    ? "callout-danger"
                    : "callout-warn"
                }">${instWarnings.map((m) => `<div>${ctx.escapeHtml(m)}</div>`).join("")}</div>`
              : ""
          }`
            : ""
        }

        <div class="btn-row-right" style="margin-top:8px;">
          <button type="button" class="btn btn-primary" id="btn-submit-entry">送出記帳</button>
        </div>
      </div>`
        : ""
    }

    ${
      entryState.mode === "ticket"
        ? `
      <div class="card">
        ${
          enabledTickets.length === 0
            ? `
          <div class="callout callout-warn">
            尚未啟用任何電子票證。請至「設定 → 電子票證管理」勾選常刷之聯名票證，或在「帳單明細」展開未啟用票證快速啟用。
          </div>`
            : `
          <div class="form-row-2">
            <div class="field">
              <label for="ticket-sub-select">電子票證</label>
              <select id="ticket-sub-select" name="ticket_sub_select" class="select select-sm">
                ${enabledTickets
                  .map((s) => {
                    const balLabel = formatTicketBalanceLabel(ctx, s);
                    return `<option value="${ctx.escapeHtml(s.sub_account_id)}" ${
                      s.sub_account_id === entryState.selectedTicketId ? "selected" : ""
                    }>${ctx.escapeHtml(s.name)}（${ctx.escapeHtml(balLabel)}）</option>`;
                  })
                  .join("")}
              </select>
            </div>
            <div class="field">
              <label for="entry-date">消費日期</label>
              <input id="entry-date" name="entry_date" type="date" class="input input-sm" value="${ctx.escapeHtml(
                entryState.txDate
              )}" />
            </div>
          </div>
          <div class="form-row-2">
            <div class="field">
              <label for="entry-merchant">商家／路線</label>
              <input id="entry-merchant" name="entry_merchant" type="text" class="input input-sm" value="${ctx.escapeHtml(
                entryState.merchant
              )}" />
            </div>
            <div class="field">
              <label for="entry-note">備註</label>
              <input id="entry-note" name="entry_note" type="text" class="input input-sm" value="${ctx.escapeHtml(
                entryState.note
              )}" />
            </div>
          </div>
          <div class="toggle-row">
            <label class="switch-pill" for="chk-special-ticket">
              <input id="chk-special-ticket" name="entry_special_ticket" type="checkbox" ${
                entryState.isSpecialTicketCategory ? "checked" : ""
              } />
              <span>規費／大眾運輸（套用特約單次上限）</span>
            </label>
          </div>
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
          <div class="btn-row-right" style="margin-top:8px;">
            <button type="button" class="btn btn-primary" id="btn-submit-entry">送出記帳</button>
          </div>`
        }
      </div>`
        : ""
    }

    ${
      entryState.mode === "passthrough"
        ? `
      <div class="card">
        ${
          passthroughs.length === 0
            ? `<div class="callout callout-warn">尚未建立過渡用帳戶，請至「設定 → 過渡用帳戶」建立。</div>`
            : `
          <div class="form-row-2">
            <div class="field">
              <label for="pt-account">過渡用帳戶</label>
              <select id="pt-account" name="pt_account" class="select select-sm">
                ${passthroughs
                  .map((p) => {
                    const bal = ctx.ledger.subAccountBalances[p.sub_account_id] ?? 0;
                    return `<option value="${ctx.escapeHtml(p.sub_account_id)}" ${
                      p.sub_account_id === entryState.passthroughAccountId ? "selected" : ""
                    }>${ctx.escapeHtml(p.name)}（$${ctx.fmtNum(bal)}）</option>`;
                  })
                  .join("")}
              </select>
            </div>
            <div class="field">
              <label for="pt-mode">帳務動作</label>
              <select id="pt-mode" name="pt_mode" class="select select-sm">
                <option value="accrual" ${
                  entryState.passthroughMode === "accrual" ? "selected" : ""
                }>立帳（計支出）</option>
                <option value="settlement" ${
                  entryState.passthroughMode === "settlement" ? "selected" : ""
                }>結清（扣卡費）</option>
              </select>
            </div>
          </div>
          ${
            entryState.passthroughMode === "settlement"
              ? `
            <div class="form-row-2">
              <div class="field">
                <label for="pt-card">支付信用卡</label>
                <select id="pt-card" name="pt_card" class="select select-sm">
                  ${orderedInstruments
                    .filter((it) => it.kind === "card")
                    .map(
                      (it) =>
                        `<option value="${ctx.escapeHtml(it.id)}" ${
                          it.id === entryState.passthroughCardId ? "selected" : ""
                        }>${ctx.escapeHtml(
                          ctx.formatCardWithBank(it.card.card_id, it.label)
                        )}</option>`
                    )
                    .join("")}
                </select>
              </div>
              <div class="field">
                <label for="pt-channel">支付載具</label>
                <select id="pt-channel" name="pt_channel" class="select select-sm">
                  <option value="實體卡" ${
                    entryState.passthroughChannel === "實體卡" ? "selected" : ""
                  }>實體卡</option>
                  ${top3
                    .concat(more12)
                    .map(
                      (ch) =>
                        `<option value="${ctx.escapeHtml(ch)}" ${
                          ch === entryState.passthroughChannel ? "selected" : ""
                        }>${ctx.escapeHtml(ch)}</option>`
                    )
                    .join("")}
                </select>
              </div>
            </div>`
              : ""
          }
          <div class="form-row-2">
            <div class="field">
              <label for="entry-date">日期</label>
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
          <div class="btn-row-right" style="margin-top:8px;">
            <button type="button" class="btn btn-primary" id="btn-submit-entry">送出記帳</button>
          </div>`
        }
      </div>`
        : ""
    }

    <div class="card">
      <div class="card-header">
        <h2 class="card-title">近期有效交易</h2>
        <span class="pill">${ctx.ledger.activeTransactions.length} 筆有效</span>
      </div>
      ${
        activeTxs.length === 0
          ? `<div class="muted">尚無有效交易紀錄。</div>`
          : activeTxs
              .map((tx) => {
                const label = ctx.cardsById[tx.card_id]
                  ? ctx.formatCardWithBank(tx.card_id)
                  : ctx.subAccountsById[tx.account_id]?.name || "現金";
                const kindMap = {
                  purchase: "消費",
                  refund: "刷退",
                  ticket_topup: "加值",
                  adjustment: "校正",
                  bill_accrual: "立帳",
                  bill_settlement: "結清",
                };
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
                      </div>
                    </div>
                    <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                      <div style="font-weight:700;${
                        isRefund ? "color:var(--danger);" : ""
                      }">${ctx.escapeHtml(tx.currency)} ${ctx.fmtNum(tx.amount)}</div>
                      <button type="button" class="btn btn-xs" data-tx-action="${ctx.escapeHtml(
                        tx.tx_id
                      )}" aria-label="編輯、刷退或刪除">✏️</button>
                    </div>
                  </div>`;
              })
              .join("")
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

  container.querySelector("#entry-currency")?.addEventListener("change", (e) => {
    entryState.currency = e.target.value;
    ctx.renderActiveTab();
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

  const compactOptMap = new Map(
    compactRailItems.map((it) => [it.optionKey || it.id, it])
  );
  container.querySelectorAll("[data-rail-opt]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const optKey = btn.getAttribute("data-rail-opt");
      const opt = compactOptMap.get(optKey);
      if (!opt || opt.kind === "cash") {
        entryState.instrumentType = "cash";
        entryState.selectedOptionKey = null;
        entryState.selectedCardId = null;
        entryState.cardVariantCurrency = null;
        entryState.selectedMobileChannel = null;
        entryState.isInstallment = false;
      } else {
        entryState.instrumentType = "card";
        entryState.selectedOptionKey = opt.optionKey;
        entryState.selectedCardId = opt.id;
        entryState.cardVariantCurrency = opt.cardVariantCurrency || null;
        entryState.cardHolderType = "primary";
      }
      ctx.renderActiveTab();
    });
  });

  container.querySelectorAll("[data-rail-ticket]").forEach((btn) => {
    btn.addEventListener("click", () => {
      entryState.mode = "ticket";
      entryState.currency = "TWD";
      entryState.selectedTicketId = btn.getAttribute("data-rail-ticket");
      ctx.renderActiveTab();
    });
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

  container
    .querySelector("#entry-category")
    ?.addEventListener("change", (e) => {
      entryState.expenseCategory = e.target.value;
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
      const physBtn = container.querySelector("#btn-entry-mode-phys");
      const onlineBtn = container.querySelector("#btn-entry-mode-online");
      physBtn?.classList.toggle("active", entryState.channelMode === "physical");
      onlineBtn?.classList.toggle("active", entryState.channelMode === "online");
      const oaChk = container.querySelector("#chk-overseas-acquirer");
      if (oaChk) oaChk.checked = entryState.isOverseasAcquirer;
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
  container.querySelectorAll("[data-entry-chmode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      entryState.channelMode = btn.getAttribute("data-entry-chmode");
      ctx.renderActiveTab();
    });
  });
  container
    .querySelector("#chk-overseas-acquirer")
    ?.addEventListener("change", (e) => {
      entryState.isOverseasAcquirer = e.target.checked;
      ctx.renderActiveTab();
    });
  container.querySelector("#entry-note")?.addEventListener("input", (e) => {
    entryState.note = e.target.value;
  });

  container
    .querySelector("#chk-installment")
    ?.addEventListener("change", (e) => {
      entryState.isInstallment = e.target.checked;
      ctx.renderActiveTab();
    });
  container
    .querySelector("#select-inst-periods")
    ?.addEventListener("change", (e) => {
      entryState.installmentPeriods = Number(e.target.value);
      ctx.renderActiveTab();
    });
  container
    .querySelector("#select-inst-rem")
    ?.addEventListener("change", (e) => {
      entryState.remainderStrategy = e.target.value;
    });

  container
    .querySelector("#ticket-sub-select")
    ?.addEventListener("change", (e) => {
      entryState.selectedTicketId = e.target.value;
      ctx.renderActiveTab();
    });
  container
    .querySelector("#chk-special-ticket")
    ?.addEventListener("change", (e) => {
      entryState.isSpecialTicketCategory = e.target.checked;
      ctx.renderActiveTab();
    });

  container.querySelector("#pt-account")?.addEventListener("change", (e) => {
    entryState.passthroughAccountId = e.target.value;
  });
  container.querySelector("#pt-mode")?.addEventListener("change", (e) => {
    entryState.passthroughMode = e.target.value;
    ctx.renderActiveTab();
  });
  container.querySelector("#pt-card")?.addEventListener("change", (e) => {
    entryState.passthroughCardId = e.target.value;
  });
  container.querySelector("#pt-channel")?.addEventListener("change", (e) => {
    entryState.passthroughChannel = e.target.value;
  });

  container
    .querySelector("#btn-submit-entry")
    ?.addEventListener("click", () => submitEntry(ctx));

  const txMap = new Map(activeTxs.map((t) => [t.tx_id, t]));
  container.querySelectorAll("[data-tx-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tx = txMap.get(btn.getAttribute("data-tx-action"));
      if (tx) openTxActionModal(ctx, tx);
    });
  });
}
