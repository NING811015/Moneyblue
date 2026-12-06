import { APP_VERSION, DEFAULT_TX_CATEGORIES } from "./constants.js";
import {
  DB_NAME,
  DB_VERSION,
  STORE_NAMES,
  applyMigrations,
  mergeSeedPreservingCustom,
  migrateLegacyBackupPayload,
  validateBackupPayload,
} from "./schema.js";

function normalizeSeedMetaForSave(metaObj) {
  const base = metaObj && typeof metaObj === "object" ? { ...metaObj } : {};
  const tc = base.tx_categories;
  const isValidMap =
    tc &&
    typeof tc === "object" &&
    !Array.isArray(tc) &&
    Object.entries(tc).some(
      ([major, subs]) => major && Array.isArray(subs) && subs.length > 0
    );
  if (!isValidMap) {
    base.tx_categories = structuredClone(DEFAULT_TX_CATEGORIES);
  }
  return base;
}

/**
 * Opens the IndexedDB database and runs schema migrations when needed.
 * Supports dependency injection of dbName/version/idbFactory for upgrade tests.
 *
 * @param {object} [options]
 * @param {string} [options.dbName]
 * @param {number} [options.version]
 * @param {IDBFactory} [options.idbFactory]
 * @param {(event: IDBVersionChangeEvent) => void} [options.onVersionChange]
 * @returns {Promise<IDBDatabase>}
 */
export function openDB({
  dbName = DB_NAME,
  version = DB_VERSION,
  idbFactory = globalThis.indexedDB,
  onVersionChange = null,
} = {}) {
  return new Promise((resolve, reject) => {
    if (!idbFactory) {
      reject(new Error("此瀏覽器環境不支援 IndexedDB。"));
      return;
    }
    const req = idbFactory.open(dbName, version);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      const tx = req.transaction;
      applyMigrations(db, event.oldVersion, event.newVersion, tx);
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = (event) => {
        db.close();
        if (typeof onVersionChange === "function") {
          onVersionChange(event);
        }
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error || new Error("開啟 IndexedDB 失敗"));
    req.onblocked = () =>
      reject(new Error("IndexedDB 升級被其他開啟中的分頁阻擋，請關閉重複分頁後重試。"));
  });
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("IndexedDB 交易失敗"));
    tx.onabort = () => reject(tx.error || new Error("IndexedDB 交易中止"));
  });
}

/**
 * Reads all records from a single object store.
 * @param {IDBDatabase} db
 * @param {string} storeName
 */
export async function getAll(db, storeName) {
  const tx = db.transaction(storeName, "readonly");
  const store = tx.objectStore(storeName);
  return reqToPromise(store.getAll());
}

/**
 * Reads one record by primary key.
 * @param {IDBDatabase} db
 * @param {string} storeName
 * @param {string} key
 */
export async function getById(db, storeName, key) {
  const tx = db.transaction(storeName, "readonly");
  return reqToPromise(tx.objectStore(storeName).get(key));
}

/**
 * Inserts or updates a single record.
 * @param {IDBDatabase} db
 * @param {string} storeName
 * @param {Record<string, any>} value
 */
export async function put(db, storeName, value) {
  const tx = db.transaction(storeName, "readwrite");
  tx.objectStore(storeName).put(value);
  await txDone(tx);
  return value;
}

/**
 * Inserts or updates multiple records in one transaction.
 * @param {IDBDatabase} db
 * @param {string} storeName
 * @param {Array<Record<string, any>>} items
 */
export async function bulkPut(db, storeName, items) {
  const tx = db.transaction(storeName, "readwrite");
  const store = tx.objectStore(storeName);
  for (const item of items) {
    store.put(item);
  }
  await txDone(tx);
}

/**
 * Clears all records in a single object store.
 * @param {IDBDatabase} db
 * @param {string} storeName
 */
export async function clearStore(db, storeName) {
  const tx = db.transaction(storeName, "readwrite");
  tx.objectStore(storeName).clear();
  await txDone(tx);
}

/**
 * Returns record counts for all 10 object stores.
 * @param {IDBDatabase} db
 */
export async function getStoreCounts(db) {
  const tx = db.transaction(STORE_NAMES, "readonly");
  const entries = await Promise.all(
    STORE_NAMES.map(async (name) => {
      const count = await reqToPromise(tx.objectStore(name).count());
      return [name, count];
    })
  );
  return Object.fromEntries(entries);
}

/**
 * Atomically imports normalized seed static tables (banks, cards, rules, sub_accounts)
 * while preserving existing user ledger stores (transactions, projects, installment_*).
 * On initial import, seeds app_state.known_reg_rule_ids so pre-existing rules are not marked NEW.
 *
 * @param {IDBDatabase} db
 * @param {{ banks: object, cards: object, rules: object, sub_accounts: object, meta?: object }} normalized
 * @param {object} migrationReport
 * @param {{ isInitialImport?: boolean }} [options]
 */
function toRecordMap(records, primaryKey) {
  const map = {};
  for (const r of records || []) {
    const key = typeof primaryKey === "function" ? primaryKey(r) : r?.[primaryKey];
    if (r && key) {
      map[key] = r;
    }
  }
  return map;
}

/**
 * Atomically imports normalized seed static tables (banks, cards, rules, sub_accounts)
 * while preserving existing user ledger stores (transactions, projects, installment_*).
 * On initial import, seeds app_state.known_reg_rule_ids so pre-existing rules are not marked NEW.
 * When `!isInitialImport`, merges via `mergeSeedPreservingCustom` to preserve custom (`manual` /
 * `patch`) records and `closed_date` statuses.
 *
 * @param {IDBDatabase} db
 * @param {{ banks: object, cards: object, rules: object, sub_accounts: object, meta?: object }} normalized
 * @param {object} migrationReport
 * @param {{ isInitialImport?: boolean }} [options]
 */
export async function importMigratedSeed(
  db,
  normalized,
  migrationReport,
  { isInitialImport = false } = {}
) {
  let effective = normalized;
  let preserved = null;

  if (!isInitialImport) {
    const [banksArr, cardsArr, rulesArr, subsArr, metaRow] = await Promise.all([
      getAll(db, "banks"),
      getAll(db, "cards"),
      getAll(db, "rules"),
      getAll(db, "sub_accounts"),
      getById(db, "app_state", "seed_meta"),
    ]);
    const existingData = {
      banks: toRecordMap(banksArr, "bank_id"),
      cards: toRecordMap(cardsArr, "card_id"),
      rules: toRecordMap(rulesArr, "rule_id"),
      sub_accounts: toRecordMap(subsArr, (r) => r?.sub_account_id || r?.sub_id),
      meta: metaRow?.value || {},
    };
    effective = mergeSeedPreservingCustom(existingData, normalized);
    preserved = effective.preserved || null;
  }

  const targetStores = ["banks", "cards", "rules", "sub_accounts", "app_state"];
  const tx = db.transaction(targetStores, "readwrite");

  for (const storeName of ["banks", "cards", "rules", "sub_accounts"]) {
    const store = tx.objectStore(storeName);
    store.clear();
    for (const record of Object.values(effective[storeName] || {})) {
      store.put(record);
    }
  }

  const appState = tx.objectStore("app_state");
  appState.put({ key: "last_seed_import_at", value: migrationReport.migrated_at });
  appState.put({ key: "last_migration_report", value: migrationReport });
  if (effective.meta) {
    appState.put({ key: "seed_meta", value: normalizeSeedMetaForSave(effective.meta) });
  }
  if (isInitialImport) {
    const regRuleIds = Object.values(effective.rules || {})
      .filter((r) => r && r.status !== "inactive" && r.registration?.required)
      .map((r) => r.rule_id);
    appState.put({ key: "known_reg_rule_ids", value: regRuleIds });
  }

  await txDone(tx);
  return { preserved };
}

/**
 * Applies a validated Schema 4.1 partial patch (`validateAndBuildPatchDiff().merged`)
 * into `banks`, `cards`, `rules`, `sub_accounts`, and `app_state.seed_meta` atomically.
 *
 * @param {IDBDatabase} db
 * @param {{ banks?: object, cards?: object, rules?: object, sub_accounts?: object, meta?: object }} merged
 */
export async function applyValidatedPatch(db, merged) {
  const targetStores = ["banks", "cards", "rules", "sub_accounts", "app_state"];
  const tx = db.transaction(targetStores, "readwrite");

  for (const storeName of ["banks", "cards", "rules", "sub_accounts"]) {
    const store = tx.objectStore(storeName);
    for (const record of Object.values(merged?.[storeName] || {})) {
      store.put(record);
    }
  }

  if (merged?.meta) {
    tx.objectStore("app_state").put({
      key: "seed_meta",
      value: normalizeSeedMetaForSave(merged.meta),
    });
  }

  await txDone(tx);
}

/**
 * Exports all 10 object stores into a portable backup payload.
 * @param {IDBDatabase} db
 */
export async function exportFullBackup(db) {
  const tx = db.transaction(STORE_NAMES, "readonly");
  const pairs = await Promise.all(
    STORE_NAMES.map(async (name) => {
      const rows = await reqToPromise(tx.objectStore(name).getAll());
      return [name, rows];
    })
  );
  return {
    meta: {
      app: "Moneyblue",
      app_version: APP_VERSION,
      db_name: db.name,
      db_version: db.version,
      exported_at: new Date().toISOString(),
    },
    stores: Object.fromEntries(pairs),
  };
}

/**
 * Validates and restores a full backup payload into IndexedDB.
 * @param {IDBDatabase} db
 * @param {Record<string, any>} payload
 */
export async function restoreFullBackup(db, payload) {
  validateBackupPayload(payload);
  const upgraded = migrateLegacyBackupPayload(payload);
  const tx = db.transaction(STORE_NAMES, "readwrite");
  for (const storeName of STORE_NAMES) {
    const store = tx.objectStore(storeName);
    store.clear();
    const items = Array.isArray(upgraded.stores[storeName])
      ? upgraded.stores[storeName]
      : [];
    for (const item of items) {
      store.put(item);
    }
  }
  await txDone(tx);
}

/**
 * Deletes a single record by primary key.
 * @param {IDBDatabase} db
 * @param {string} storeName
 * @param {string} key
 */
export async function deleteById(db, storeName, key) {
  const tx = db.transaction(storeName, "readwrite");
  tx.objectStore(storeName).delete(key);
  await txDone(tx);
}

/**
 * Reads all 11 object stores inside a single readonly transaction for fast boot.
 * @param {IDBDatabase} db
 */
export async function loadAllStores(db) {
  const tx = db.transaction(STORE_NAMES, "readonly");
  const pairs = await Promise.all(
    STORE_NAMES.map(async (name) => {
      const rows = await reqToPromise(tx.objectStore(name).getAll());
      return [name, rows];
    })
  );
  return Object.fromEntries(pairs);
}

/**
 * Upserts a single key/value pair into app_state.
 * @param {IDBDatabase} db
 * @param {string} key
 * @param {any} value
 */
export async function setAppState(db, key, value) {
  return put(db, "app_state", { key, value });
}

/**
 * Atomically updates an installment plan and its events in one readwrite transaction.
 * @param {IDBDatabase} db
 * @param {Record<string, any> | null} plan
 * @param {Array<Record<string, any>>} events
 */
export async function updateInstallmentRecords(db, plan, events = []) {
  const tx = db.transaction(["installment_plans", "installment_events"], "readwrite");
  if (plan) {
    tx.objectStore("installment_plans").put(plan);
  }
  if (events.length > 0) {
    const evStore = tx.objectStore("installment_events");
    for (const ev of events) {
      evStore.put(ev);
    }
  }
  await txDone(tx);
}
