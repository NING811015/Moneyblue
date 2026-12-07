import {
  APP_VERSION,
  DEFAULT_FX_RATES,
  DEFAULT_TOP_MOBILE_CHANNELS,
  DEFAULT_TX_CATEGORIES,
  DEFAULT_TW_CALENDAR_OVERRIDES,
  MERCHANT_DISAMBIGUATION,
  MOBILE_PAYMENT_CHANNELS,
  OVERSEAS_ACQUIRER_MERCHANTS,
  PAYMENT_CHANNEL_BANK_RESTRICTIONS,
  TICKET_BRAND_ORDER,
  normalizeMerchantText,
} from "./constants.js";
import { deleteById, loadAllStores, openDB, put, setAppState } from "./db.js";
import {
  buildPurchaseBatch,
  collectDueRecurringOccurrences,
  commitLedgerBatch,
  projectLedgerState,
} from "./ledger.js";
import {
  computePeriodKey,
  evaluateRegistrationStatus,
} from "./reward-engine.js";
import { renderBillingTab } from "./ui-billing.js";
import { renderDecideTab } from "./ui-decide.js";
import { computeSnapshotForCardTx, renderEntryTab } from "./ui-entry.js";
import { renderSettingsTab } from "./ui-settings.js";

const bootStart = performance.now();

let waitingSw = null;
let toastTimer = null;
let activeTab = "entry";
let pendingPrefill = null;

function $(id) {
  return document.getElementById(id);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtNum(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return "0";
  return num.toLocaleString("zh-TW");
}

function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(
    2,
    "0"
  )}-${String(d.getDate()).padStart(2, "0")}`;
}

function showToast(msg) {
  const el = $("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 3200);
}

function downloadBlob(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

const activeScrollLockLayers = new Set();
let savedScrollY = 0;

function syncVisualViewportVars() {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const rootStyle = document.documentElement?.style;
  if (!rootStyle || typeof rootStyle.setProperty !== "function") return;
  const vv = window.visualViewport;
  const heightPx = Math.round(vv?.height || window.innerHeight || 0);
  const offsetTopPx = Math.max(0, Math.round(vv?.offsetTop || 0));
  if (heightPx > 0) {
    rootStyle.setProperty("--vv-height", `${heightPx}px`);
  }
  rootStyle.setProperty("--vv-offset-top", `${offsetTopPx}px`);
}

function lockBodyScroll(layerKey) {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  if (activeScrollLockLayers.size === 0) {
    savedScrollY =
      window.scrollY || document.documentElement?.scrollTop || 0;
    document.documentElement?.classList?.add("scroll-locked");
    const st = document.body?.style;
    if (st) {
      st.position = "fixed";
      st.top = `-${savedScrollY}px`;
      st.left = "0";
      st.right = "0";
      st.width = "100%";
      st.overflow = "hidden";
    }
  }
  activeScrollLockLayers.add(layerKey);
}

function unlockBodyScroll(layerKey) {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const hadLayer = activeScrollLockLayers.delete(layerKey);
  if (hadLayer && activeScrollLockLayers.size === 0) {
    document.documentElement?.classList?.remove("scroll-locked");
    const st = document.body?.style;
    if (st) {
      st.position = "";
      st.top = "";
      st.left = "";
      st.right = "";
      st.width = "";
      st.overflow = "";
    }
    if (typeof window.scrollTo === "function") {
      window.scrollTo(0, savedScrollY);
    }
  }
}

function indexBy(rows, keyField) {
  const map = {};
  for (const row of rows || []) {
    if (row && row[keyField] !== undefined) {
      map[row[keyField]] = row;
    }
  }
  return map;
}

const ctx = {
  db: null,
  rawStores: {},
  banksById: {},
  cardsById: {},
  rulesById: {},
  subAccountsById: {},
  projectsById: {},
  appState: {},
  seedMeta: {},
  txCategories: structuredClone(DEFAULT_TX_CATEGORIES),
  switchPlans: {},
  ticketBrandOrder: [...TICKET_BRAND_ORDER],
  cardSeries: {},
  capGroupLabels: {},
  knownRegRuleIds: null,
  merchantCatalog: [],
  overseasAcquirerMerchants: [...OVERSEAS_ACQUIRER_MERCHANTS],
  merchantDisambiguation: MERCHANT_DISAMBIGUATION,
  paymentChannelBankRestrictions: PAYMENT_CHANNEL_BANK_RESTRICTIONS,
  twCalendarOverrides: DEFAULT_TW_CALENDAR_OVERRIDES,
  monthlyConditions: {},
  fxRates: { ...DEFAULT_FX_RATES },
  ledger: projectLedgerState([], {}),
  bootMs: 0,
  isOnline: typeof navigator !== "undefined" ? navigator.onLine : true,
  hasWaitingSw: false,
  escapeHtml,
  fmtNum,
  todayIso,
  showToast,
  downloadBlob,

  /**
   * Returns 15 mobile payment channels split into dynamic top 4 + remaining 11.
   * Defaults to LINE Pay / Samsung Pay / 街口支付 / 全支付 when no history exists.
   */
  getDynamicMobileChannels() {
    const freq = {};
    const lastSeen = {};
    for (const tx of ctx.ledger.activeTransactions || []) {
      const ch = tx?.payment_channel;
      if (!ch || ch === "實體卡") continue;
      if (!MOBILE_PAYMENT_CHANNELS.includes(ch)) continue;
      freq[ch] = (freq[ch] || 0) + 1;
      const stamp = String(tx.created_at || tx.transaction_date || "");
      if (!lastSeen[ch] || stamp > lastSeen[ch]) lastSeen[ch] = stamp;
    }

    const defaultRank = new Map(
      DEFAULT_TOP_MOBILE_CHANNELS.map((c, idx) => [c, idx])
    );
    const baseOrderRank = new Map(
      MOBILE_PAYMENT_CHANNELS.map((c, idx) => [c, idx])
    );

    const hasUsage = Object.keys(freq).length > 0;
    const sorted = [...MOBILE_PAYMENT_CHANNELS].sort((a, b) => {
      if (hasUsage) {
        const lsA = lastSeen[a] || "";
        const lsB = lastSeen[b] || "";
        if (lsA !== lsB) return lsB.localeCompare(lsA);
        const fDiff = (freq[b] || 0) - (freq[a] || 0);
        if (fDiff !== 0) return fDiff;
      }
      const da = defaultRank.has(a) ? defaultRank.get(a) : 99;
      const db = defaultRank.has(b) ? defaultRank.get(b) : 99;
      if (da !== db) return da - db;
      return (baseOrderRank.get(a) || 99) - (baseOrderRank.get(b) || 99);
    });

    const rest = sorted.slice(4);
    return {
      top3: sorted.slice(0, 3),
      more12: sorted.slice(3),
      top4: sorted.slice(0, 4),
      more11: rest,
      more10: rest,
    };
  },

  detectMerchantDefaults(rawMerchant) {
    const norm = normalizeMerchantText(rawMerchant).toLowerCase();
    if (!norm) {
      return {
        matched: false,
        canonical: null,
        defaultChannelMode: "physical",
        isOverseasAcquirer: false,
      };
    }

    for (const item of ctx.merchantCatalog || []) {
      if (!item?.canonical) continue;
      const canNorm = normalizeMerchantText(item.canonical).toLowerCase();
      const aliasNorms = (item.aliases || []).map((a) =>
        normalizeMerchantText(a).toLowerCase()
      );
      if (canNorm === norm || aliasNorms.includes(norm)) {
        return {
          matched: true,
          canonical: item.canonical,
          defaultChannelMode: item.default_channel_mode || "physical",
          isOverseasAcquirer: Boolean(item.is_overseas_acquirer),
        };
      }
    }

    const hitsOverseas = (ctx.overseasAcquirerMerchants || []).some(
      (m) => normalizeMerchantText(m).toLowerCase() === norm
    );
    if (hitsOverseas) {
      return {
        matched: true,
        canonical: rawMerchant.trim(),
        defaultChannelMode: "online",
        isOverseasAcquirer: true,
      };
    }

    return {
      matched: false,
      canonical: null,
      defaultChannelMode: "physical",
      isOverseasAcquirer: false,
    };
  },

  /**
   * Binds a custom lightweight width-locked merchant autocomplete dropdown (replaces <datalist>).
   * Opens only when input has >= 1 character and renders at most 8 matches.
   */
  bindMerchantAutocomplete(inputEl, menuEl, { onSelect } = {}) {
    if (!inputEl || !menuEl) return;

    const catalogMap = new Map();
    for (const item of ctx.merchantCatalog || []) {
      if (!item?.canonical) continue;
      catalogMap.set(item.canonical, {
        canonical: item.canonical,
        aliases: Array.isArray(item.aliases) ? item.aliases : [],
        isOverseas: Boolean(item.is_overseas_acquirer),
      });
    }
    for (const m of ctx.overseasAcquirerMerchants || []) {
      if (m && !catalogMap.has(m)) {
        catalogMap.set(m, { canonical: m, aliases: [], isOverseas: true });
      }
    }
    const candidates = Array.from(catalogMap.values());

    const hideMenu = () => {
      menuEl.classList.add("hidden");
      menuEl.innerHTML = "";
    };

    const renderMatches = () => {
      const raw = inputEl.value.trim();
      if (raw.length < 1) {
        hideMenu();
        return;
      }
      const q = normalizeMerchantText(raw).toLowerCase();
      if (!q) {
        hideMenu();
        return;
      }

      const scored = [];
      for (const cand of candidates) {
        const canNorm = normalizeMerchantText(cand.canonical).toLowerCase();
        let score = 99;
        let hitAlias = null;
        if (canNorm === q) score = 0;
        else if (canNorm.startsWith(q)) score = 1;
        else if (canNorm.includes(q)) score = 2;
        else {
          for (const al of cand.aliases) {
            const alNorm = normalizeMerchantText(al).toLowerCase();
            if (alNorm.startsWith(q)) {
              score = 3;
              hitAlias = al;
              break;
            }
            if (alNorm.includes(q)) {
              score = 4;
              hitAlias = al;
              break;
            }
          }
        }
        if (score < 99) {
          scored.push({ cand, score, hitAlias });
        }
      }

      scored.sort((a, b) => {
        if (a.score !== b.score) return a.score - b.score;
        return a.cand.canonical.length - b.cand.canonical.length;
      });

      const top = scored.slice(0, 8);
      if (top.length === 0) {
        hideMenu();
        return;
      }

      menuEl.innerHTML = top
        .map(({ cand, hitAlias }) => {
          const sub = hitAlias
            ? hitAlias
            : cand.isOverseas
            ? "海外收單"
            : "";
          return `<button type="button" class="ac-item" data-ac-val="${escapeHtml(
            cand.canonical
          )}"><span>${escapeHtml(cand.canonical)}</span>${
            sub ? `<span class="ac-item-sub">${escapeHtml(sub)}</span>` : ""
          }</button>`;
        })
        .join("");
      menuEl.classList.remove("hidden");

      menuEl.querySelectorAll("[data-ac-val]").forEach((btn) => {
        btn.addEventListener("mousedown", (e) => {
          e.preventDefault();
          const val = btn.getAttribute("data-ac-val") || "";
          inputEl.value = val;
          hideMenu();
          if (typeof onSelect === "function") onSelect(val);
        });
      });
    };

    inputEl.addEventListener("input", renderMatches);
    inputEl.addEventListener("focus", renderMatches);
    inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Escape") hideMenu();
    });
    inputEl.addEventListener("blur", () => {
      setTimeout(hideMenu, 120);
    });
  },

  getBankShortName(bankId) {
    const bank = ctx.banksById[bankId];
    if (!bank) return "";
    return (
      bank.short_name ||
      String(bank.name || "").replace(/(?:商業)?銀行$/u, "") ||
      bankId
    );
  },

  formatCardWithBank(cardId, nameOverride = null) {
    const card = ctx.cardsById[cardId] || null;
    const rawName = nameOverride || card?.name || cardId || "";
    const shortName = card ? ctx.getBankShortName(card.bank_id) : "";
    if (!shortName) return rawName;
    if (rawName.startsWith(`${shortName}｜`)) return rawName;
    return `${shortName}｜${rawName}`;
  },

  getCardSeriesForCard(cardId) {
    if (!cardId || !ctx.cardSeries) return null;
    for (const [seriesId, series] of Object.entries(ctx.cardSeries)) {
      if (series && Array.isArray(series.card_ids) && series.card_ids.includes(cardId)) {
        return { series_id: seriesId, ...series };
      }
    }
    return null;
  },

  getCardSeriesDisplayName(cardId) {
    const series = ctx.getCardSeriesForCard(cardId);
    if (series?.series_name) return series.series_name;
    return ctx.cardsById[cardId]?.name || cardId || "";
  },

  getSwitchGroupDisplayName(groupKey, cardsInGroup = []) {
    const series =
      groupKey && ctx.cardSeries?.[groupKey]?.series_name
        ? ctx.cardSeries[groupKey]
        : cardsInGroup.length > 0
        ? ctx.getCardSeriesForCard(cardsInGroup[0].card_id)
        : null;
    const bankId = series?.bank_id || cardsInGroup[0]?.bank_id || "";
    const shortName = ctx.getBankShortName(bankId);
    const rawName =
      series?.series_name ||
      (cardsInGroup.length > 0
        ? cardsInGroup.map((c) => c.name).join(" / ")
        : groupKey || "");
    if (!shortName || rawName.startsWith(`${shortName}｜`)) return rawName;
    return `${shortName}｜${rawName}`;
  },

  async markKnownRegRuleIds(ruleIds = []) {
    if (!ctx.db || !Array.isArray(ruleIds) || ruleIds.length === 0) return;
    const baseIds = Array.isArray(ctx.knownRegRuleIds)
      ? ctx.knownRegRuleIds
      : Object.values(ctx.rulesById)
          .filter((r) => r && r.status !== "inactive" && r.registration?.required)
          .map((r) => r.rule_id);
    const merged = Array.from(new Set([...baseIds, ...ruleIds]));
    await setAppState(ctx.db, "known_reg_rule_ids", merged);
    await ctx.reloadState();
    ctx.renderActiveTab();
  },

  async toggleMonthlyCondition(conditionId, monthKey) {
    if (!ctx.db || !conditionId || !monthKey) return;
    const key = `${conditionId}:${monthKey}`;
    const nextMap = { ...(ctx.appState.monthly_conditions || {}) };
    nextMap[key] = !Boolean(nextMap[key]);
    await setAppState(ctx.db, "monthly_conditions", nextMap);
    await ctx.reloadState();
    ctx.renderActiveTab();
  },

  async reloadState() {
    if (!ctx.db) return;
    const stores = await loadAllStores(ctx.db);
    ctx.rawStores = stores;
    ctx.banksById = indexBy(stores.banks, "bank_id");
    ctx.cardsById = indexBy(stores.cards, "card_id");
    ctx.rulesById = indexBy(stores.rules, "rule_id");
    ctx.subAccountsById = indexBy(stores.sub_accounts, "sub_account_id");
    ctx.projectsById = indexBy(stores.projects, "project_id");

    const stateMap = {};
    for (const row of stores.app_state || []) {
      if (row && row.key) stateMap[row.key] = row.value;
    }
    ctx.appState = stateMap;
    ctx.seedMeta = stateMap.seed_meta || {};
    const rawTxCategories = ctx.seedMeta.tx_categories;
    const hasValidTxCategories =
      rawTxCategories &&
      typeof rawTxCategories === "object" &&
      !Array.isArray(rawTxCategories) &&
      Object.entries(rawTxCategories).some(
        ([major, subs]) => major && Array.isArray(subs) && subs.length > 0
      );
    ctx.txCategories = hasValidTxCategories
      ? rawTxCategories
      : structuredClone(DEFAULT_TX_CATEGORIES);
    ctx.ticketBrandOrder =
      Array.isArray(ctx.seedMeta.ticket_brand_order) &&
      ctx.seedMeta.ticket_brand_order.length > 0
        ? ctx.seedMeta.ticket_brand_order
        : [...TICKET_BRAND_ORDER];
    ctx.cardSeries = ctx.seedMeta.card_series || {};
    ctx.switchPlans = ctx.seedMeta.switch_plans || {};
    ctx.capGroupLabels = ctx.seedMeta.cap_group_labels || {};
    ctx.knownRegRuleIds = Array.isArray(stateMap.known_reg_rule_ids)
      ? stateMap.known_reg_rule_ids
      : null;
    ctx.merchantCatalog = Array.isArray(ctx.seedMeta.merchant_catalog)
      ? ctx.seedMeta.merchant_catalog
      : [];
    ctx.overseasAcquirerMerchants = Array.isArray(
      ctx.seedMeta.overseas_acquirer_merchants
    )
      ? ctx.seedMeta.overseas_acquirer_merchants
      : [...OVERSEAS_ACQUIRER_MERCHANTS];
    ctx.merchantDisambiguation =
      ctx.seedMeta.merchant_disambiguation || MERCHANT_DISAMBIGUATION;
    ctx.paymentChannelBankRestrictions =
      ctx.seedMeta.payment_channel_bank_restrictions ||
      PAYMENT_CHANNEL_BANK_RESTRICTIONS;
    ctx.twCalendarOverrides = {
      ...DEFAULT_TW_CALENDAR_OVERRIDES,
      ...(ctx.seedMeta.tw_calendar_overrides || {}),
      ...(stateMap.tw_calendar_overrides || {}),
    };
    ctx.monthlyConditions = stateMap.monthly_conditions || {};
    ctx.recurringRules = Array.isArray(stateMap.recurring_rules)
      ? stateMap.recurring_rules
      : [];
    ctx.fxRates = {
      ...DEFAULT_FX_RATES,
      ...(stateMap.custom_fx_rates || {}),
      TWD: 1,
    };
    ctx.ledger = projectLedgerState(stores.transactions || [], ctx.subAccountsById);
  },

  renderActiveTab() {
    const panel = $(`tab-${activeTab}`);
    if (!panel) return;
    if (activeTab === "entry") renderEntryTab(panel, ctx);
    else if (activeTab === "decide") renderDecideTab(panel, ctx);
    else if (activeTab === "billing") renderBillingTab(panel, ctx);
    else if (activeTab === "settings") renderSettingsTab(panel, ctx);
  },

  switchTab(tabName) {
    activeTab = tabName;
    document.querySelectorAll(".nav-btn[data-tab]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-tab") === tabName);
    });
    document.querySelectorAll(".tab-panel").forEach((panel) => {
      panel.classList.toggle("active", panel.id === `tab-${tabName}`);
    });
    ctx.renderActiveTab();
  },

  prefillEntry(payload) {
    pendingPrefill = payload;
    ctx.switchTab("entry");
  },

  consumePrefill() {
    const p = pendingPrefill;
    pendingPrefill = null;
    return p;
  },

  async toggleRuleRegistration({ rule, card, txDate = todayIso() }) {
    if (!ctx.db || !rule || !card) return;
    const bank = ctx.banksById[card.bank_id] || null;
    const periodKey = computePeriodKey(
      rule.registration?.cycle || "calendar_month",
      txDate,
      card,
      bank,
      {
        effectiveFrom: rule.effective_from,
        effectiveUntil: rule.effective_until,
      }
    );
    const existing = (ctx.rawStores.rule_registrations || []).find(
      (r) =>
        r &&
        r.rule_id === rule.rule_id &&
        r.card_id === card.card_id &&
        r.period_key === periodKey &&
        r.status === "registered"
    );

    if (existing) {
      await deleteById(ctx.db, "rule_registrations", existing.reg_id);
      if (Array.isArray(ctx.knownRegRuleIds) && !ctx.knownRegRuleIds.includes(rule.rule_id)) {
        await setAppState(ctx.db, "known_reg_rule_ids", [...ctx.knownRegRuleIds, rule.rule_id]);
      }
      await ctx.reloadState();
      ctx.renderActiveTab();
      showToast(`已取消「${card.name}｜${rule.plan_name}」當期登錄`);
      return;
    }

    const status = evaluateRegistrationStatus(
      rule,
      card,
      txDate,
      ctx.rawStores.rule_registrations || [],
      { bank, cardsById: ctx.cardsById }
    );
    if (status.occupiedByOtherCard || status.limitReached) {
      showToast(status.warning || "無法登錄：名額已滿或已由他卡佔用");
      return;
    }

    const regId = `${rule.rule_id}__${card.card_id}__${periodKey}`;
    await put(ctx.db, "rule_registrations", {
      reg_id: regId,
      rule_id: rule.rule_id,
      card_id: card.card_id,
      bank_id: card.bank_id,
      period_key: periodKey,
      year: Number(String(txDate).slice(0, 4)),
      status: "registered",
      updated_at: new Date().toISOString(),
    });
    if (Array.isArray(ctx.knownRegRuleIds) && !ctx.knownRegRuleIds.includes(rule.rule_id)) {
      await setAppState(ctx.db, "known_reg_rule_ids", [...ctx.knownRegRuleIds, rule.rule_id]);
    }
    await ctx.reloadState();
    ctx.renderActiveTab();
    showToast(`已標記「${card.name}｜${rule.plan_name}」當期登錄`);
  },

  openModal({ title, bodyHtml, actions = [], onMount = null }) {
    const backdrop = $("modal-backdrop");
    const titleEl = $("modal-title");
    const bodyEl = $("modal-body");
    const actionsEl = $("modal-actions");
    if (!backdrop || !titleEl || !bodyEl || !actionsEl) return;

    titleEl.textContent = title || "";
    bodyEl.innerHTML = bodyHtml || "";
    actionsEl.innerHTML = "";

    actions.forEach((act) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = act.className || "btn";
      btn.textContent = act.label || "確定";
      btn.addEventListener("click", () => {
        if (typeof act.onClick === "function") act.onClick();
      });
      actionsEl.appendChild(btn);
    });

    backdrop.classList.remove("hidden");
    lockBodyScroll("modal");
    if (typeof onMount === "function") {
      onMount(bodyEl);
    }
    const hasInput = Boolean(bodyEl.querySelector?.("input, textarea"));
    backdrop.classList.toggle("modal-align-top", hasInput);
    syncVisualViewportVars();
  },

  closeModal() {
    const backdrop = $("modal-backdrop");
    backdrop?.classList.remove("modal-align-top");
    backdrop?.classList.add("hidden");
    unlockBodyScroll("modal");
  },

  /**
   * Opens a compact single-column Custom Picker Modal in a dedicated 2nd overlay
   * layer (#picker-backdrop) so parent modals remain open underneath.
   * Shows a search filter automatically when `options.length > 10`.
   */
  openPickerModal({
    title = "選擇項目",
    options = [],
    selectedValue = "",
    layout = "list",
    onSelect,
  } = {}) {
    const backdrop = $("picker-backdrop");
    const titleEl = $("picker-title");
    const bodyEl = $("picker-body");
    if (!backdrop || !titleEl || !bodyEl) return;

    titleEl.textContent = title;
    const normalized = (options || []).map((opt) =>
      typeof opt === "string"
        ? { value: opt, label: opt, sublabel: "", group: "" }
        : {
            value: opt.value ?? "",
            label: opt.label ?? String(opt.value ?? ""),
            sublabel: opt.sublabel || "",
            group: opt.group || "",
          }
    );
    const showSearch = normalized.length > 10;

    const renderList = (kw = "") => {
      const q = kw.trim().toLowerCase();
      const filtered = q
        ? normalized.filter(
            (o) =>
              String(o.label).toLowerCase().includes(q) ||
              String(o.sublabel).toLowerCase().includes(q) ||
              String(o.group).toLowerCase().includes(q)
          )
        : normalized;

      if (filtered.length === 0) {
        return `<div class="muted" style="padding:12px 4px;">無符合選項。</div>`;
      }

      if (layout === "grid4") {
        const groups = [];
        let curGrp = null;
        filtered.forEach((opt, idx) => {
          const gName = opt.group || "";
          if (!curGrp || curGrp.name !== gName) {
            curGrp = { name: gName, items: [] };
            groups.push(curGrp);
          }
          curGrp.items.push({ opt, idx });
        });
        return groups
          .map((g) => {
            const hdr = g.name
              ? `<div class="picker-group-head">${escapeHtml(g.name)}</div>`
              : "";
            const cells = g.items
              .map(({ opt, idx }) => {
                const isSelected =
                  String(opt.value) === String(selectedValue ?? "");
                return `<button type="button" class="picker-grid4-item ${
                  isSelected ? "active" : ""
                }" data-picker-idx="${idx}">${escapeHtml(opt.label)}</button>`;
              })
              .join("");
            return `${hdr}<div class="picker-grid4">${cells}</div>`;
          })
          .join("");
      }

      let lastGroup = "__INIT__";
      return filtered
        .map((opt, idx) => {
          let groupHdr = "";
          if (opt.group && opt.group !== lastGroup) {
            lastGroup = opt.group;
            groupHdr = `<div class="picker-group-head">${escapeHtml(opt.group)}</div>`;
          }
          const isSelected = String(opt.value) === String(selectedValue ?? "");
          return `${groupHdr}<button type="button" class="picker-item ${
            isSelected ? "active" : ""
          }" data-picker-idx="${idx}">
            <span class="picker-item-main">
              <span class="picker-item-label">${escapeHtml(opt.label)}</span>
              ${
                opt.sublabel
                  ? `<span class="picker-item-sub">${escapeHtml(opt.sublabel)}</span>`
                  : ""
              }
            </span>
            ${isSelected ? '<span class="picker-check">✓</span>' : ""}
          </button>`;
        })
        .join("");
    };

    bodyEl.innerHTML = `
      ${
        showSearch
          ? `<div class="field" style="margin-bottom:8px;">
              <input id="picker-search" name="picker_search" type="search" aria-label="搜尋選項" class="input input-sm" placeholder="輸入關鍵字篩選…" />
            </div>`
          : ""
      }
      <div id="picker-list-wrap" class="picker-list">${renderList("")}</div>
    `;

    const bindItems = (visibleOpts) => {
      bodyEl.querySelectorAll("[data-picker-idx]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const idx = Number(btn.getAttribute("data-picker-idx"));
          const chosen = visibleOpts[idx];
          if (!chosen) return;
          ctx.closePickerModal();
          if (typeof onSelect === "function") {
            onSelect(chosen.value, chosen);
          }
        });
      });
    };

    bindItems(normalized);
    const searchEl = bodyEl.querySelector("#picker-search");
    if (searchEl) {
      searchEl.addEventListener("input", (e) => {
        const q = e.target.value.trim().toLowerCase();
        const filtered = q
          ? normalized.filter(
              (o) =>
                String(o.label).toLowerCase().includes(q) ||
                String(o.sublabel).toLowerCase().includes(q) ||
                String(o.group).toLowerCase().includes(q)
            )
          : normalized;
        const wrap = bodyEl.querySelector("#picker-list-wrap");
        if (wrap) {
          wrap.innerHTML = renderList(e.target.value);
          bindItems(filtered);
        }
      });
    }

    backdrop.classList.toggle("modal-align-top", showSearch);
    syncVisualViewportVars();
    backdrop.classList.remove("hidden");
    lockBodyScroll("picker");
  },

  closePickerModal() {
    const backdrop = $("picker-backdrop");
    backdrop?.classList.remove("modal-align-top");
    backdrop?.classList.add("hidden");
    unlockBodyScroll("picker");
  },
};

function setupShellListeners() {
  document.querySelectorAll(".nav-btn[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      ctx.switchTab(btn.getAttribute("data-tab"));
    });
  });

  $("modal-close")?.addEventListener("click", () => ctx.closeModal());
  $("modal-backdrop")?.addEventListener("click", (e) => {
    if (e.target === $("modal-backdrop")) ctx.closeModal();
  });

  $("picker-close")?.addEventListener("click", () => ctx.closePickerModal());
  $("picker-backdrop")?.addEventListener("click", (e) => {
    if (e.target === $("picker-backdrop")) ctx.closePickerModal();
  });

  $("btn-sw-reload")?.addEventListener("click", () => {
    if (waitingSw) {
      waitingSw.postMessage({ type: "SKIP_WAITING" });
    }
  });

  syncVisualViewportVars();
  if (typeof window !== "undefined" && window.visualViewport?.addEventListener) {
    window.visualViewport.addEventListener("resize", syncVisualViewportVars);
    window.visualViewport.addEventListener("scroll", syncVisualViewportVars);
  }
}

async function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register("./sw.js", { scope: "./" });
    if (reg.waiting) {
      waitingSw = reg.waiting;
      ctx.hasWaitingSw = true;
      $("sw-update-banner")?.classList.remove("hidden");
    }
    reg.addEventListener("updatefound", () => {
      const installing = reg.installing;
      if (!installing) return;
      installing.addEventListener("statechange", () => {
        if (installing.state === "installed" && navigator.serviceWorker.controller) {
          waitingSw = reg.waiting || installing;
          ctx.hasWaitingSw = true;
          $("sw-update-banner")?.classList.remove("hidden");
        }
      });
    });
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      window.location.reload();
    });
  } catch (err) {
    console.warn("SW registration skipped:", err);
  }
}

async function runDueRecurringRules() {
  if (!ctx.db || !Array.isArray(ctx.recurringRules) || ctx.recurringRules.length === 0) {
    return 0;
  }
  const { dueItems, updatedRules, rulesChanged } = collectDueRecurringOccurrences({
    rules: ctx.recurringRules,
    existingTransactions: ctx.rawStores.transactions || [],
    todayIso: todayIso(),
  });
  if (!rulesChanged && dueItems.length === 0) return 0;

  let postedCount = 0;
  const workingTxs = [...(ctx.rawStores.transactions || [])];

  for (const { rule, occurrenceDate } of dueItems) {
    const isCard = Boolean(rule.card_id);
    const card = isCard ? ctx.cardsById[rule.card_id] || null : null;
    const snap = card
      ? computeSnapshotForCardTx(ctx, {
          card,
          amount: Number(rule.amount),
          currency: rule.currency || "TWD",
          txDate: occurrenceDate,
          paymentChannel: rule.payment_channel || "實體卡",
          channelMode: rule.channel_mode || "physical",
          isOverseasAcquirer: Boolean(rule.is_overseas_acquirer),
          merchant: rule.merchant || "",
          isInstallment: false,
          installmentPeriods: 1,
          transactionsOverride: workingTxs,
        })
      : { activeSwitchPlanId: null, matchedRuleId: null, recordedRewardTwd: null };

    const batch = buildPurchaseBatch({
      amount: Number(rule.amount),
      currency: rule.currency || "TWD",
      cardId: isCard ? rule.card_id : null,
      cardVariantCurrency: isCard ? rule.card_variant_currency || null : null,
      cardHolderType: isCard ? rule.card_holder_type || "primary" : "primary",
      activeSwitchPlanId: snap.activeSwitchPlanId,
      matchedRuleId: snap.matchedRuleId,
      recordedRewardTwd: snap.recordedRewardTwd,
      paymentChannel: isCard ? rule.payment_channel || "實體卡" : "現金",
      channelMode: isCard ? rule.channel_mode || "physical" : "physical",
      isOverseasAcquirer: isCard ? Boolean(rule.is_overseas_acquirer) : false,
      paymentInstrumentType: isCard
        ? card?.card_type === "debit"
          ? "debit_card"
          : "credit_card"
        : "cash",
      paymentInstrumentId: isCard ? rule.card_id : null,
      expenseCategory: rule.expense_category || "其他",
      transactionDate: occurrenceDate,
      projectId: rule.project_id || null,
      merchant: rule.merchant || null,
      note: rule.note || null,
      recurringRuleId: rule.rule_id,
      recurringOccurrenceDate: occurrenceDate,
    });
    await commitLedgerBatch(ctx.db, batch);
    workingTxs.push(...(batch.transactions || []));
    postedCount += 1;
  }

  if (rulesChanged) {
    await setAppState(ctx.db, "recurring_rules", updatedRules);
  }
  if (postedCount > 0 || rulesChanged) {
    await ctx.reloadState();
  }
  return postedCount;
}

async function init() {
  setupShellListeners();
  window.addEventListener("online", () => {
    ctx.isOnline = true;
    if (activeTab === "settings") ctx.renderActiveTab();
  });
  window.addEventListener("offline", () => {
    ctx.isOnline = false;
    if (activeTab === "settings") ctx.renderActiveTab();
  });

  try {
    ctx.db = await openDB({
      onVersionChange: () => {
        ctx.db = null;
        showToast("偵測到資料庫版本已升級，請重新整理頁面。");
      },
    });
    await ctx.reloadState();
    try {
      const autoPosted = await runDueRecurringRules();
      if (autoPosted > 0) {
        showToast(`已自動補記 ${autoPosted} 筆定期消費`);
      }
    } catch (recErr) {
      console.warn("Recurring auto-post skipped:", recErr);
    }
    ctx.bootMs = Math.round(performance.now() - bootStart);
    ctx.renderActiveTab();
  } catch (err) {
    ctx.bootMs = Math.round(performance.now() - bootStart);
    showToast(`資料庫開啟失敗：${err.message}`);
  }

  window.__moneyblue = {
    appVersion: APP_VERSION,
    getBootMs: () => ctx.bootMs,
  };

  registerServiceWorker();
}

init();
