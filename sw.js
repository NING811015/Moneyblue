const CACHE_VERSION = "moneyblue-2b320-v12";

// Strict 20-entry static App Shell whitelist (19 physical files + root "./")
const APP_SHELL = [
  "./",
  "./index.html",
  "./manifest.json",
  "./css/app.css",
  "./js/app.js",
  "./js/constants.js",
  "./js/schema.js",
  "./js/db.js",
  "./js/ledger.js",
  "./js/billing.js",
  "./js/reward-engine.js",
  "./js/ui-entry.js",
  "./js/ui-decide.js",
  "./js/ui-billing.js",
  "./js/ui-settings.js",
  "./js/firebase-config.js",
  "./icons/icon-v4.svg",
  "./icons/icon-192-v4.png",
  "./icons/icon-512-v4.png",
  "./icons/apple-touch-icon-v4.png",
];

const BYPASS_HOST_SUFFIXES = [
  "firebaseio.com",
  "googleapis.com",
  "gstatic.com",
  "firebaseapp.com",
];

function shouldBypassCache(url) {
  return BYPASS_HOST_SUFFIXES.some((suffix) => url.hostname.endsWith(suffix));
}

function getScopeSets() {
  const scopeBase =
    (self.registration && self.registration.scope) ||
    new URL("./", self.location.href).href;
  const toPath = (entry) => new URL(entry, scopeBase).pathname;
  return {
    allowedAll: new Set(APP_SHELL.map(toPath)),
    allowedHtml: new Set(["./", "./index.html"].map(toPath)),
    manifestPath: toPath("./manifest.json"),
    indexPath: toPath("./index.html"),
  };
}

function isExcludedPath(decodedLowerPath, rawPathname, manifestPath) {
  if (decodedLowerPath.includes("/private/") || decodedLowerPath.endsWith("/private")) {
    return true;
  }
  if (decodedLowerPath.includes("notion")) {
    return true;
  }
  if (decodedLowerPath.endsWith(".csv")) {
    return true;
  }
  if (decodedLowerPath.endsWith(".json") && rawPathname !== manifestPath) {
    return true;
  }
  return false;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_VERSION)
      .then((cache) =>
        Promise.all(
          APP_SHELL.map((url) =>
            cache.add(new Request(url, { cache: "reload" }))
          )
        )
      )
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith("moneyblue-") && k !== CACHE_VERSION)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (shouldBypassCache(url)) return;
  if (url.origin !== self.location.origin) return;

  // Strip query/hash by matching strictly against url.pathname
  const rawPathname = url.pathname;
  let decodedLowerPath;
  try {
    decodedLowerPath = decodeURIComponent(rawPathname).toLowerCase();
  } catch {
    return;
  }

  const { allowedAll, allowedHtml, manifestPath, indexPath } = getScopeSets();

  // Exclusion rules take precedence over whitelist
  if (isExcludedPath(decodedLowerPath, rawPathname, manifestPath)) {
    return;
  }

  // Strict whitelist check: never cache non-whitelisted resources
  if (!allowedAll.has(rawPathname)) {
    return;
  }

  const canonicalUrl = url.origin + rawPathname;

  if (allowedHtml.has(rawPathname)) {
    // Whitelisted HTML entry: Network-First, fallback to cached HTML when offline
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            const copyIndex = rawPathname !== indexPath ? res.clone() : null;
            caches.open(CACHE_VERSION).then((cache) => {
              cache.put(canonicalUrl, copy);
              if (copyIndex) {
                cache.put(url.origin + indexPath, copyIndex);
              }
            });
          }
          return res;
        })
        .catch(async () => {
          const cached =
            (await caches.match(canonicalUrl)) ||
            (await caches.match(url.origin + indexPath)) ||
            (await caches.match("./index.html")) ||
            (await caches.match("./"));
          return cached || Response.error();
        })
    );
    return;
  }

  // Whitelisted static assets (CSS/JS/manifest/icons): Cache-First
  event.respondWith(
    caches.match(canonicalUrl).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then((cache) => cache.put(canonicalUrl, copy));
        }
        return res;
      });
    })
  );
});
