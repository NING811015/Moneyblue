import {
  CURRENCIES,
  DECIDE_CHANNEL_TAGS,
  RESERVED_AUTO_TOPUP_CHANNELS,
  STANDARD_REGIONS,
  TICKET_BRAND_ORDER,
  getCurrencyLabel,
  getRegionDefaultCurrency,
} from "./constants.js";
import {
  computePeriodKey,
  computeUsedCapFromTransactions,
  evaluateCardRecommendations,
  resolveEffectiveRuleParams,
} from "./reward-engine.js";

const decideState = {
  merchant: "",
  region: "TW",
  currency: "TWD",
  amountStr: "",
  selectedMobileChannel: null, // null === direct card ("實體卡")
  showMoreChannels: false,
  channelMode: "physical", // "physical" | "online"
  isOverseasAcquirer: false,
  channelTag: "",
  txDate: "",
  isAutoTopup: false,
  ticketBrand: "", // "" === off, or "悠遊卡" | "iCASH" | "一卡通"
};

function computeRemainingCapText(ctx, card, rule, txDate) {
  if (!rule || rule.cap_amount === null || rule.cap_amount === undefined) {
    return "無金額上限";
  }
  const bank = ctx.banksById[card.bank_id] || null;
  const { params } = resolveEffectiveRuleParams(rule, card, bank);
  if (params.cap_amount === null || params.cap_amount === undefined) {
    return "無金額上限";
  }
  const periodKey = computePeriodKey(
    rule.cap_period || "unlimited",
    txDate,
    card,
    bank,
    {
      effectiveFrom: rule.effective_from,
      effectiveUntil: rule.effective_until,
    }
  );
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
  const remaining = Math.max(0, Number(params.cap_amount) - used);
  const unit = params.cap_type === "reward" ? "回饋" : "可刷";
  return `剩餘${unit} ${ctx.fmtNum(Math.round(remaining))} / ${ctx.fmtNum(
    params.cap_amount
  )}`;
}

function findRegTarget(ctx, item) {
  const ex = item.breakdown?.exclusive;
  if (ex?.registration_status?.required) {
    return {
      rule: ctx.rulesById[ex.rule_id],
      regStatus: ex.registration_status,
    };
  }
  for (const ind of item.breakdown?.independent || []) {
    if (ind?.registration_status?.required) {
      return {
        rule: ctx.rulesById[ind.rule_id],
        regStatus: ind.registration_status,
      };
    }
  }
  return null;
}

function formatWarningLine(w) {
  const s = String(w || "").trim();
  if (/^(⚠️|🎯|📌|🔄)/.test(s)) return s;
  return `⚠️ ${s}`;
}

function formatRuleRewardBadge(r, params, ctx) {
  if (r.reward_mode === "fixed_per_tx") {
    const bonus = Number(r.fixed_bonus_reward || 0);
    const minTx = Number(r.min_tx_amount || 0);
    const basePart = minTx
      ? `滿${ctx.fmtNum(minTx)}送${ctx.fmtNum(bonus)}`
      : `+${ctx.fmtNum(bonus)}元`;
    const pct = Number(params.total_rate ?? r.total_rate ?? 0);
    return pct > 0 ? `${basePart} (+${pct}%)` : basePart;
  }
  if (
    r.reward_mode === "cumulative_tiered_fixed" &&
    Array.isArray(r.tiered_fixed_rewards) &&
    r.tiered_fixed_rewards.length > 0
  ) {
    const sorted = [...r.tiered_fixed_rewards].sort(
      (a, b) => Number(a.min_spend || 0) - Number(b.min_spend || 0)
    );
    if (sorted.length === 1) {
      return `滿${ctx.fmtNum(sorted[0].min_spend)}送${ctx.fmtNum(
        sorted[0].reward
      )}`;
    }
    const maxRew = Math.max(...sorted.map((t) => Number(t.reward || 0)));
    return `階梯最高+${ctx.fmtNum(maxRew)}`;
  }
  if (
    r.tier_overrides &&
    typeof r.tier_overrides === "object" &&
    !Array.isArray(r.tier_overrides) &&
    !params.tier_applied
  ) {
    const tierRates = Object.values(r.tier_overrides)
      .map((t) => Number(t?.total_rate))
      .filter((n) => Number.isFinite(n));
    if (tierRates.length > 0) {
      const minR = Math.min(...tierRates);
      const maxR = Math.max(...tierRates);
      return minR === maxR ? `${minR}%` : `${minR}%–${maxR}%`;
    }
  }
  const rate = params.total_rate ?? r.total_rate;
  if (rate !== undefined && rate !== null && Number.isFinite(Number(rate))) {
    return `${Number(rate)}%`;
  }
  return "依條件";
}

const DETAIL_FOREIGN_KW =
  /海外|國外|外幣|日本|韓國|泰國|新加坡|歐洲|歐盟|英國|美國|中國|人民幣|日韓|航空|訂房|旅遊|免稅|PayPay|Suica|ICOCA|PASMO|跨境|國際/i;
const DETAIL_DOMESTIC_KW =
  /國內|台灣|台幣|超商|全聯|家樂福|大潤發|好市多|Costco|捷運|高鐵|台鐵|加油|中油|台塑|停車|自動加值|悠遊卡|一卡通|icash|繳費|保費|水電|電信|餐廳|餐飲|外送|百貨|網購|蝦皮|momo|PChome|行動支付|LINE Pay|街口|全支付|台灣Pay|台新Pay|玉山Wallet|Famipay|一般消費|指定通路|超值|大戶|運動|健身|藥妝|康是美|屈臣氏|電影|7-11|全家|萊爾富/i;

function classifyDetailRuleGroup(r) {
  const scope = String(r?.currency_scope || "");
  if (scope === "domestic_twd") return "國內";
  if (
    scope === "foreign_all" ||
    scope === "foreign_physical" ||
    scope === "foreign_online"
  ) {
    return "國外";
  }
  const regs = Array.isArray(r?.regions)
    ? r.regions.map((x) => String(x).trim().toUpperCase()).filter(Boolean)
    : [];
  if (regs.length > 0) {
    const onlyTW = regs.every((c) => c === "TW" || c === "台灣");
    const hasNonTW = regs.some((c) => c !== "TW" && c !== "台灣");
    if (onlyTW) return "國內";
    if (hasNonTW && !regs.includes("TW")) return "國外";
  }
  const text = [
    r?.plan_name || "",
    r?.switch_plan_name || "",
    r?.condition_summary || "",
    ...(Array.isArray(r?.channel_tags) ? r.channel_tags : []),
    r?.category || "",
  ].join(" ");
  const hitForeign = DETAIL_FOREIGN_KW.test(text);
  const hitDomestic = DETAIL_DOMESTIC_KW.test(text);
  if (hitForeign && !hitDomestic) return "國外";
  if (hitDomestic && !hitForeign) return "國內";
  return "其他";
}

function getDetailRuleMaxFixedRate(r, params) {
  if (r?.reward_mode && r.reward_mode !== "rate") return -1;
  if (
    r?.tier_overrides &&
    typeof r.tier_overrides === "object" &&
    !Array.isArray(r.tier_overrides) &&
    !params?.tier_applied
  ) {
    const tierRates = Object.values(r.tier_overrides)
      .map((t) => Number(t?.total_rate))
      .filter((n) => Number.isFinite(n));
    if (tierRates.length > 0) return Math.max(...tierRates);
  }
  const rate = params?.total_rate ?? r?.total_rate;
  return rate !== undefined && rate !== null && Number.isFinite(Number(rate))
    ? Number(rate)
    : -1;
}

function openCardDetailModal(ctx, card, item, txDate) {
  if (!card) return;
  const bank = ctx.banksById[card.bank_id] || null;
  const bankShort = item?.bank_short_name || ctx.getBankShortName(card.bank_id);
  const rules = Object.values(ctx.rulesById).filter(
    (r) => r && r.status !== "inactive" && (r.card_ids || []).includes(card.card_id)
  );
  const urls = [];
  if (card.source_url && /^https?:\/\//i.test(card.source_url)) {
    urls.push({ label: "卡片官網說明", url: card.source_url });
  }
  for (const r of rules) {
    if (r.source_url && /^https?:\/\//i.test(r.source_url)) {
      if (!urls.some((u) => u.url === r.source_url)) {
        urls.push({ label: `${r.plan_name} 活動頁`, url: r.source_url });
      }
    }
  }

  const renderRuleRow = (entry) => {
    const { r, params } = entry;
    const capText = computeRemainingCapText(ctx, card, r, txDate);
    const channels = Array.isArray(r.payment_channels)
      ? r.payment_channels.join("、")
      : "";
    const tierDetail =
      Array.isArray(r.tiered_fixed_rewards) && r.tiered_fixed_rewards.length > 1
        ? r.tiered_fixed_rewards
            .map((t) => `滿$${ctx.fmtNum(t.min_spend)}送$${ctx.fmtNum(t.reward)}`)
            .join(" / ")
        : "";
    const notes = [
      r.switch_plan_name ? `切換方案：${r.switch_plan_name}` : "",
      tierDetail,
      r.condition_summary || "",
      r.min_tx_amount ? `單筆滿 $${ctx.fmtNum(r.min_tx_amount)}` : "",
      channels ? `載具：${channels}` : "",
      r.effective_from || r.effective_until
        ? `期間：${r.effective_from || "不限"} ~ ${r.effective_until || "不限"}`
        : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const rateDisplay = formatRuleRewardBadge(r, params, ctx);
    return `
      <div class="list-row" style="align-items:flex-start;">
        <div style="min-width:0;flex:1;">
          <div>
            <strong>${ctx.escapeHtml(r.plan_name || r.rule_id)}</strong>
            ${
              r.rule_id === item?.primary_rule_id
                ? '<span class="pill pill-accent">本次最優</span>'
                : ""
            }
            ${
              r.registration?.required
                ? '<span class="pill">需登錄</span>'
                : ""
            }
          </div>
          ${
            notes
              ? `<div class="muted" style="margin-top:2px;">${ctx.escapeHtml(
                  notes
                )}</div>`
              : ""
          }
          <div class="muted" style="margin-top:2px;">${ctx.escapeHtml(capText)}</div>
        </div>
        <div style="font-weight:700;color:var(--accent);flex-shrink:0;">
          ${ctx.escapeHtml(rateDisplay)}
        </div>
      </div>
    `;
  };

  let ruleRowsHtml = `<div class="muted">目前無有效回饋規則。</div>`;
  if (rules.length > 0) {
    const groups = { 國內: [], 國外: [], 其他: [] };
    for (const r of rules) {
      const { params } = resolveEffectiveRuleParams(r, card, bank);
      const grp = classifyDetailRuleGroup(r);
      const isFixedRate =
        (!r.reward_mode || r.reward_mode === "rate") &&
        getDetailRuleMaxFixedRate(r, params) >= 0;
      const sortRate = getDetailRuleMaxFixedRate(r, params);
      groups[grp].push({ r, params, isFixedRate, sortRate });
    }
    const orderedParts = [];
    for (const grpName of ["國內", "國外", "其他"]) {
      const list = groups[grpName];
      if (!list || list.length === 0) continue;
      list.sort((a, b) => {
        if (a.isFixedRate !== b.isFixedRate) return a.isFixedRate ? -1 : 1;
        if (b.sortRate !== a.sortRate) return b.sortRate - a.sortRate;
        return String(a.r.plan_name || "").localeCompare(
          String(b.r.plan_name || ""),
          "zh-Hant"
        );
      });
      orderedParts.push(
        `<div class="field-label" style="margin:8px 0 4px;">${grpName}（${
          list.length
        }）</div>${list.map(renderRuleRow).join("")}`
      );
    }
    ruleRowsHtml = orderedParts.join("");
  }

  const metaParts = [
    card.card_tier_level ? `等級：${card.card_tier_level}` : "",
    card.statement_day ? `結帳日：每月 ${card.statement_day} 日` : "",
  ].filter(Boolean);

  ctx.openModal({
    title: `${bankShort ? `${bankShort}｜` : ""}${card.name}`,
    bodyHtml: `
      <div class="callout callout-info" style="margin-top:0;margin-bottom:8px;">
        ${
          metaParts.length > 0
            ? `<div>${ctx.escapeHtml(metaParts.join(" · "))}</div>`
            : ""
        }
        <div>
          海外刷退手續費：${
            card.fx_refund_fee_back === false ? "不退還 1.5% 手續費" : "依銀行規定"
          }
          ${card.notes ? ` · ${ctx.escapeHtml(card.notes)}` : ""}
        </div>
      </div>
      <div class="section-title"><span>回饋與額度</span></div>
      <div>${ruleRowsHtml}</div>
      ${
        urls.length > 0
          ? `<div class="section-title" style="margin-top:10px;"><span>官方來源連結</span></div>
             <div style="display:flex;flex-direction:column;gap:4px;">
               ${urls
                 .map(
                   (u) =>
                     `<a href="${ctx.escapeHtml(
                       u.url
                     )}" target="_blank" rel="noopener noreferrer" style="font-size:12px;word-break:break-all;">🔗 ${ctx.escapeHtml(
                       u.label
                     )}</a>`
                 )
                 .join("")}
             </div>`
          : ""
      }
    `,
    actions: [{ label: "關閉", className: "btn", onClick: () => ctx.closeModal() }],
  });
}

function renderRecCard(ctx, item, idx, isVerified, txDate) {
  const card = ctx.cardsById[item.card_id];
  const bankShort =
    item.bank_short_name || (card ? ctx.getBankShortName(card.bank_id) : "");
  const primaryRule = item.primary_rule_id
    ? ctx.rulesById[item.primary_rule_id]
    : null;
  const capInfo = computeRemainingCapText(ctx, card, primaryRule, txDate);
  const regTarget = findRegTarget(ctx, item);
  const indPlans = (item.breakdown?.independent || [])
    .map((x) =>
      x.is_rate_only
        ? `${x.plan_name}(+${x.effective_total_rate ?? 0}%)`
        : `${x.plan_name}(+${ctx.fmtNum(x.reward_twd)})`
    )
    .join("、");
  const reqChannels = Array.isArray(item.required_payment_channels)
    ? item.required_payment_channels.filter(
        (ch) => !RESERVED_AUTO_TOPUP_CHANNELS.includes(ch)
      )
    : [];
  const showReqBindBadge =
    !decideState.isAutoTopup &&
    !decideState.selectedMobileChannel &&
    reqChannels.length > 0;

  const cardTitle = item.display_name || item.card_name;

  const renewalWarnings = (item.warnings || []).filter((w) =>
    String(w).includes("待續約")
  );
  const otherWarnings = Array.from(
    new Set(
      (item.warnings || []).filter((w) => !String(w).includes("待續約"))
    )
  );
  const refRules = Array.isArray(item.reference_rules) ? item.reference_rules : [];
  const minTxHints = Array.isArray(item.min_tx_hints) ? item.min_tx_hints : [];
  const rateCondLabels = Array.isArray(item.rate_only_condition_labels)
    ? item.rate_only_condition_labels
    : [];
  const tp = item.threshold_progress || null;
  const tpPct =
    tp && tp.target > 0
      ? Math.min(100, Math.round((tp.current / tp.target) * 100))
      : 0;

  return `
    <div class="rec-card ${isVerified ? "verified" : "unverified"}">
      <div class="rec-top">
        <div style="display:flex;gap:7px;align-items:flex-start;min-width:0;">
          <span class="rec-rank">#${idx + 1}</span>
          <div style="min-width:0;">
            <div>
              <strong>${ctx.escapeHtml(cardTitle)}</strong>
            </div>
            <div class="muted" style="margin-top:1px;">
              ${bankShort ? `${ctx.escapeHtml(bankShort)} · ` : ""}<strong>${ctx.escapeHtml(
    item.primary_plan_name || "一般方案"
  )}</strong>${indPlans ? ` ＋ ${ctx.escapeHtml(indPlans)}` : ""}
            </div>
            ${
              item.matched_keywords?.length > 0
                ? `<div style="margin-top:3px;display:flex;flex-wrap:wrap;gap:4px;">
                    ${item.matched_keywords
                      .slice(0, 4)
                      .map((kw) => `<mark class="kw-mark">${ctx.escapeHtml(kw)}</mark>`)
                      .join("")}
                  </div>`
                : ""
            }
          </div>
        </div>
        <div class="rec-net">
          <div class="rec-rate-val">${item.effective_total_rate ?? 0}%</div>
          ${
            item.is_rate_only
              ? item.estimated_fx_fee_rate > 0
                ? `<div style="font-size:11px;font-weight:700;color:var(--text);">淨 ${item.net_rate}%（含外幣費 -${item.estimated_fx_fee_rate}%）</div>`
                : `<div class="muted">純費率</div>`
              : `<div style="font-size:12px;font-weight:700;color:var(--text);">
                  淨 ${item.net_reward_twd >= 0 ? "+" : ""}${ctx.fmtNum(item.net_reward_twd)}
                </div>
                ${
                  item.estimated_fx_fee_twd > 0
                    ? `<div class="muted">含外幣費 -${ctx.fmtNum(
                        item.estimated_fx_fee_twd
                      )}</div>`
                    : ""
                }`
          }
        </div>
      </div>

      <div class="btn-row" style="margin-top:6px;">
        <span class="pill">${ctx.escapeHtml(capInfo)}</span>
        ${minTxHints
          .map((h) => `<span class="pill pill-accent">${ctx.escapeHtml(h)}</span>`)
          .join("")}
        ${rateCondLabels
          .map((lbl) => `<span class="pill">${ctx.escapeHtml(lbl)}</span>`)
          .join("")}
        ${
          showReqBindBadge
            ? `<span class="pill req-pay-badge">需綁 ${ctx.escapeHtml(
                reqChannels.join(" / ")
              )}</span>`
            : ""
        }
        ${
          item.requires_switch
            ? `<span class="pill pill-warn">🔄 ${ctx.escapeHtml(
                item.switch_hint
              )}</span>`
            : ""
        }
        ${renewalWarnings
          .map((rw) => `<span class="pill pill-warn">${ctx.escapeHtml(rw)}</span>`)
          .join("")}
        ${refRules
          .map(
            (rr) =>
              `<span class="pill pill-ref" title="${ctx.escapeHtml(
                rr.note || ""
              )}">📌 參照活動：${ctx.escapeHtml(rr.plan_name)}</span>`
          )
          .join("")}
      </div>

      ${
        tp
          ? `<div style="margin-top:6px;">
              <div class="progress-head" style="font-size:11px;">
                <span>${tp.reached ? "🎯 本筆達標" : "累計門檻進度"}</span>
                <span>${ctx.fmtNum(Math.round(tp.current))} / ${ctx.fmtNum(
              Math.round(tp.target)
            )}${tp.gap > 0 ? `（差 ${ctx.fmtNum(Math.round(tp.gap))}）` : ""}</span>
              </div>
              <div class="progress-track">
                <div class="progress-fill ${tp.reached ? "" : "warn"}" style="width:${tpPct}%"></div>
              </div>
            </div>`
          : ""
      }

      ${
        otherWarnings.length > 0
          ? `<div class="callout ${
              otherWarnings.some((w) => w.includes("不計回饋"))
                ? "callout-danger"
                : "callout-warn"
            }">${otherWarnings
              .map((w) => `<div>${ctx.escapeHtml(formatWarningLine(w))}</div>`)
              .join("")}</div>`
          : ""
      }

      <div class="btn-row" style="justify-content:flex-end;">
        ${
          regTarget && regTarget.rule
            ? `<button type="button" class="btn btn-xs ${
                regTarget.regStatus.eligible ? "btn-soft" : ""
              }" data-quick-reg="${ctx.escapeHtml(
                regTarget.rule.rule_id
              )}" data-quick-card="${ctx.escapeHtml(card.card_id)}">
                ${
                  regTarget.regStatus.eligible ? "已登錄 ✓" : "標記當期已登錄"
                }
              </button>`
            : ""
        }
        <button
          type="button"
          class="btn btn-primary btn-xs"
          data-view-card="${ctx.escapeHtml(card.card_id)}"
          data-view-idx="${isVerified ? "v" : "u"}-${idx}"
        >
          檢視
        </button>
      </div>
    </div>
  `;
}

function renderDecideResultsHtml(ctx) {
  const hasCards = Object.keys(ctx.cardsById).length > 0;
  const parsedAmt = Number(decideState.amountStr);
  const evalAmount = parsedAmt > 0 ? parsedAmt : null;

  const res = hasCards
    ? evaluateCardRecommendations({
        cards: ctx.cardsById,
        banks: ctx.banksById,
        rules: ctx.rulesById,
        cardSeries: ctx.cardSeries,
        switchPlans: ctx.switchPlans,
        activeSwitchPlans: ctx.appState.active_switch_plans || {},
        allowSwitch: true,
        ruleRegistrations: ctx.rawStores.rule_registrations,
        transactions: ctx.rawStores.transactions,
        monthlyConditions: ctx.monthlyConditions,
        twCalendarOverrides: ctx.twCalendarOverrides,
        merchantCatalog: ctx.merchantCatalog,
        merchantDisambiguation: ctx.merchantDisambiguation,
        paymentChannelBankRestrictions: ctx.paymentChannelBankRestrictions,
        fxRates: ctx.fxRates,
        amount: evalAmount,
        currency: decideState.currency,
        region: decideState.region || "TW",
        txDate: decideState.txDate,
        paymentChannel: decideState.isAutoTopup
          ? null
          : decideState.selectedMobileChannel || "實體卡",
        channelMode: decideState.isAutoTopup ? "physical" : decideState.channelMode,
        isOverseasAcquirer: decideState.isAutoTopup
          ? false
          : decideState.isOverseasAcquirer,
        channelTag: decideState.isAutoTopup ? null : decideState.channelTag || null,
        merchant: decideState.merchant || "",
        isAutoTopup: decideState.isAutoTopup,
        ticketBrand: decideState.isAutoTopup
          ? decideState.ticketBrand || null
          : null,
        isInstallment: false,
        installmentPeriods: 1,
      })
    : {
        is_rate_only: true,
        verified: [],
        verifiedEmptyMessage: "尚未匯入卡片資料，請先至設定匯入 seed.json。",
        unverified: [],
        allVerifiedCount: 0,
        allUnverifiedCount: 0,
      };

  const verifiedList = res.verified || [];
  const unverifiedList = res.unverified || [];
  const itemByKey = new Map();
  verifiedList.forEach((it, idx) => itemByKey.set(`v-${idx}`, it));
  unverifiedList.forEach((it, idx) => itemByKey.set(`u-${idx}`, it));

  return {
    itemByKey,
    html: `
    ${
      verifiedList.length === 0
        ? `<div class="inline-empty-bar">
            <span>可用回饋：${ctx.escapeHtml(
              res.verifiedEmptyMessage || "目前條件下無符合卡片"
            )}</span>
          </div>`
        : `
          <div class="section-title" style="margin-top:6px;">
            <span>可用回饋</span>
            <span class="muted">${verifiedList.length} 項</span>
          </div>
          ${verifiedList
            .map((item, idx) => renderRecCard(ctx, item, idx, true, decideState.txDate))
            .join("")}`
    }

    ${
      unverifiedList.length > 0
        ? `
          <div class="section-title" style="margin-top:6px;">
            <span>⚠️ 未查證候選（${unverifiedList.length} 項）</span>
          </div>
          ${unverifiedList
            .map((item, idx) => renderRecCard(ctx, item, idx, false, decideState.txDate))
            .join("")}`
        : ""
    }
  `,
  };
}

function bindResultActions(resultsEl, ctx, itemByKey) {
  resultsEl.querySelectorAll("[data-quick-reg]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const rule = ctx.rulesById[btn.getAttribute("data-quick-reg")];
      const card = ctx.cardsById[btn.getAttribute("data-quick-card")];
      if (rule && card) {
        await ctx.toggleRuleRegistration({
          rule,
          card,
          txDate: decideState.txDate,
        });
      }
    });
  });

  resultsEl.querySelectorAll("[data-view-card]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cardId = btn.getAttribute("data-view-card");
      const viewKey = btn.getAttribute("data-view-idx");
      const card = ctx.cardsById[cardId] || null;
      const item = itemByKey?.get(viewKey) || null;
      if (card) openCardDetailModal(ctx, card, item, decideState.txDate);
    });
  });
}

export function renderDecideTab(container, ctx) {
  if (!decideState.txDate) {
    decideState.txDate = ctx.todayIso();
  }
  const { top3, more12 } = ctx.getDynamicMobileChannels();
  const brandOrder =
    Array.isArray(ctx.ticketBrandOrder) && ctx.ticketBrandOrder.length > 0
      ? ctx.ticketBrandOrder
      : TICKET_BRAND_ORDER;
  const active3Mode =
    decideState.channelMode === "online"
      ? decideState.isOverseasAcquirer
        ? "online_overseas"
        : "online"
      : "physical";
  const initialRes = renderDecideResultsHtml(ctx);

  container.innerHTML = `
    <div class="card">
      <div class="btn-row-right" style="margin-bottom:4px;">
        <button type="button" class="btn btn-xs btn-soft" id="btn-dec-reset">清空</button>
      </div>
      <div class="form-row-search-amt">
        <div class="field">
          <label for="dec-merchant">關鍵字搜尋</label>
          <div class="ac-wrap">
            <input
              id="dec-merchant"
              name="dec_merchant"
              type="search"
              autocomplete="off"
              class="input input-sm"
              value="${ctx.escapeHtml(decideState.merchant)}"
            />
            <div id="dec-merchant-ac" class="ac-menu hidden"></div>
          </div>
        </div>
        <div class="field">
          <label for="dec-amount">金額</label>
          <input
            id="dec-amount"
            name="dec_amount"
            type="number"
            inputmode="decimal"
            min="0"
            step="any"
            class="input input-sm"
            value="${ctx.escapeHtml(decideState.amountStr)}"
          />
        </div>
      </div>

      <div class="form-row-2" style="margin-top:6px;">
        <div class="field">
          <span class="field-label">消費地區</span>
          <button type="button" id="btn-dec-region" class="picker-trigger picker-trigger-sm" aria-label="選擇消費地區">
            <span>${ctx.escapeHtml(
              STANDARD_REGIONS.find((r) => r.code === decideState.region)?.label ||
                decideState.region
            )}</span>
            <span class="muted">▾</span>
          </button>
        </div>
        <div class="field">
          <span class="field-label">幣別</span>
          <button type="button" id="btn-dec-currency" class="picker-trigger picker-trigger-sm" aria-label="選擇幣別">
            <span>${ctx.escapeHtml(getCurrencyLabel(decideState.currency))}</span>
            <span class="muted">▾</span>
          </button>
        </div>
      </div>

      ${
        !decideState.isAutoTopup
          ? `
        <div class="form-row-2" style="margin-top:6px;">
          <div class="field">
            <span class="field-label">類別</span>
            <button type="button" id="btn-dec-channel-tag" class="picker-trigger picker-trigger-sm" aria-label="選擇消費類別">
              <span>${ctx.escapeHtml(decideState.channelTag || "全部")}</span>
              <span class="muted">▾</span>
            </button>
          </div>
          <div class="field">
            <span class="field-label">通路型態</span>
            <div class="mode-seg" role="group" aria-label="消費通路型態">
              <button type="button" id="btn-dec-mode-phys" class="mode-btn ${
                active3Mode === "physical" ? "active" : ""
              }" data-dec-ch3="physical">實體</button>
              <button type="button" id="btn-dec-mode-online" class="mode-btn ${
                active3Mode === "online" ? "active" : ""
              }" data-dec-ch3="online">線上</button>
              <button type="button" id="btn-dec-mode-online-os" class="mode-btn ${
                active3Mode === "online_overseas" ? "active" : ""
              }" data-dec-ch3="online_overseas">海外收單</button>
            </div>
          </div>
        </div>

        <div class="section-title" style="margin-top:8px;">
          <span>行動支付</span>
          ${
            decideState.selectedMobileChannel
              ? `<span class="muted">已選 ${ctx.escapeHtml(
                  decideState.selectedMobileChannel
                )}</span>`
              : ""
          }
        </div>
        <div class="channel-row">
          ${top3
            .map(
              (ch) =>
                `<button type="button" class="chip ${
                  decideState.selectedMobileChannel === ch ? "active" : ""
                }" data-dec-channel="${ctx.escapeHtml(ch)}">${ctx.escapeHtml(
                  ch
                )}</button>`
            )
            .join("")}
          <button type="button" class="chip chip-soft" id="btn-dec-more-ch">
            更多 ${decideState.showMoreChannels ? "▴" : "▾"}
          </button>
        </div>
        ${
          decideState.showMoreChannels
            ? `<div class="channel-drawer">${more12
                .map(
                  (ch) =>
                    `<button type="button" class="chip ${
                      decideState.selectedMobileChannel === ch ? "active" : ""
                    }" data-dec-channel="${ctx.escapeHtml(ch)}">${ctx.escapeHtml(
                      ch
                    )}</button>`
                )
                .join("")}</div>`
            : ""
        }`
          : ""
      }

      <div class="decide-autotopup-box">
        <div class="section-title" style="margin-top:0;">
          <span>票證自動加值</span>
          ${
            decideState.isAutoTopup
              ? `<span class="pill pill-accent">${ctx.escapeHtml(
                  decideState.ticketBrand || "已啟用"
                )}</span>`
              : ""
          }
        </div>
        <div class="channel-row" role="group" aria-label="票證自動加值品牌">
          ${brandOrder
            .map((b) => {
              const active =
                decideState.isAutoTopup && decideState.ticketBrand === b;
              return `<button type="button" class="chip ${
                active ? "active" : ""
              }" data-dec-tbrand="${ctx.escapeHtml(b)}">${ctx.escapeHtml(
                b
              )}</button>`;
            })
            .join("")}
        </div>
      </div>
    </div>

    <div id="dec-results">${initialRes.html}</div>
  `;

  const resultsEl = container.querySelector("#dec-results");
  if (resultsEl) bindResultActions(resultsEl, ctx, initialRes.itemByKey);

  const refreshResultsOnly = () => {
    if (!resultsEl) return;
    const nextRes = renderDecideResultsHtml(ctx);
    resultsEl.innerHTML = nextRes.html;
    bindResultActions(resultsEl, ctx, nextRes.itemByKey);
  };

  const applyDecideMerchant = (val) => {
    decideState.merchant = val;
    const det = ctx.detectMerchantDefaults(val);
    if (det.matched) {
      decideState.channelMode = det.defaultChannelMode;
      decideState.isOverseasAcquirer = det.isOverseasAcquirer;
      const mode3 =
        decideState.channelMode === "online"
          ? decideState.isOverseasAcquirer
            ? "online_overseas"
            : "online"
          : "physical";
      container
        .querySelector("#btn-dec-mode-phys")
        ?.classList.toggle("active", mode3 === "physical");
      container
        .querySelector("#btn-dec-mode-online")
        ?.classList.toggle("active", mode3 === "online");
      container
        .querySelector("#btn-dec-mode-online-os")
        ?.classList.toggle("active", mode3 === "online_overseas");
    }
    refreshResultsOnly();
  };

  const decMerchantEl = container.querySelector("#dec-merchant");
  const decMerchantAcEl = container.querySelector("#dec-merchant-ac");
  decMerchantEl?.addEventListener("input", (e) => {
    applyDecideMerchant(e.target.value);
  });
  if (decMerchantEl && decMerchantAcEl) {
    ctx.bindMerchantAutocomplete(decMerchantEl, decMerchantAcEl, {
      onSelect: (val) => applyDecideMerchant(val),
    });
  }

  container.querySelector("#dec-amount")?.addEventListener("input", (e) => {
    decideState.amountStr = e.target.value;
    refreshResultsOnly();
  });

  container.querySelector("#btn-dec-region")?.addEventListener("click", () => {
    ctx.openPickerModal({
      title: "選擇消費地區",
      options: STANDARD_REGIONS.map((r) => ({ value: r.code, label: r.label })),
      selectedValue: decideState.region,
      onSelect: (val) => {
        decideState.region = val;
        decideState.currency = getRegionDefaultCurrency(decideState.region);
        ctx.renderActiveTab();
      },
    });
  });

  container.querySelector("#btn-dec-currency")?.addEventListener("click", () => {
    ctx.openPickerModal({
      title: "選擇幣別",
      options: CURRENCIES.map((c) => ({
        value: c,
        label: getCurrencyLabel(c),
      })),
      selectedValue: decideState.currency,
      onSelect: (val) => {
        decideState.currency = val;
        ctx.renderActiveTab();
      },
    });
  });

  container.querySelectorAll("[data-dec-channel]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const ch = btn.getAttribute("data-dec-channel");
      decideState.selectedMobileChannel =
        decideState.selectedMobileChannel === ch ? null : ch;
      ctx.renderActiveTab();
    });
  });

  container.querySelector("#btn-dec-more-ch")?.addEventListener("click", () => {
    decideState.showMoreChannels = !decideState.showMoreChannels;
    ctx.renderActiveTab();
  });

  container.querySelectorAll("[data-dec-ch3]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const m = btn.getAttribute("data-dec-ch3");
      if (m === "online_overseas") {
        decideState.channelMode = "online";
        decideState.isOverseasAcquirer = true;
      } else if (m === "online") {
        decideState.channelMode = "online";
        decideState.isOverseasAcquirer = false;
      } else {
        decideState.channelMode = "physical";
        decideState.isOverseasAcquirer = false;
      }
      ctx.renderActiveTab();
    });
  });

  container
    .querySelector("#btn-dec-channel-tag")
    ?.addEventListener("click", () => {
      ctx.openPickerModal({
        title: "選擇類別",
        options: [
          { value: "", label: "全部" },
          ...DECIDE_CHANNEL_TAGS.map((tag) => ({ value: tag, label: tag })),
        ],
        selectedValue: decideState.channelTag,
        onSelect: (val) => {
          decideState.channelTag = val;
          ctx.renderActiveTab();
        },
      });
    });

  container.querySelectorAll("[data-dec-tbrand]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const b = btn.getAttribute("data-dec-tbrand") || "";
      if (decideState.isAutoTopup && decideState.ticketBrand === b) {
        decideState.isAutoTopup = false;
        decideState.ticketBrand = "";
      } else {
        decideState.isAutoTopup = true;
        decideState.ticketBrand = b;
      }
      ctx.renderActiveTab();
    });
  });

  container.querySelector("#btn-dec-reset")?.addEventListener("click", () => {
    decideState.merchant = "";
    decideState.region = "TW";
    decideState.currency = "TWD";
    decideState.amountStr = "";
    decideState.selectedMobileChannel = null;
    decideState.showMoreChannels = false;
    decideState.channelMode = "physical";
    decideState.isOverseasAcquirer = false;
    decideState.channelTag = "";
    decideState.txDate = ctx.todayIso();
    decideState.isAutoTopup = false;
    decideState.ticketBrand = "";
    ctx.renderActiveTab();
  });
}
