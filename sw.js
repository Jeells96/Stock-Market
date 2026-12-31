/* Jaren's Stock Market Adviser — service worker.
 *
 * Three jobs:
 *   1. Make the site installable as a home-screen app and open even with a
 *      flaky connection (network-first, last good copy as the fallback — never
 *      a stale price board when the network is up).
 *   2. Show push notifications sent by the Cloudflare push worker: the
 *      machine's buys and sells, and "suggested sell" alerts for positions the
 *      user tracks. iOS revokes push for a site that receives one without
 *      showing it, so every push ALWAYS shows a notification.
 *   3. When a notification is tapped, open the app ON that stock: the link
 *      carries the strategy, symbol and price, and the app asks "did you buy
 *      it?" (or "did you sell it?"). An already-open app gets the link by
 *      message — no reload; a closed one is launched with it.
 */
const CACHE = "adviser-shell-v7";
const SHELL = ["./", "./index.html", "./manifest.json", "./icon-192.png",
               "./icon-512.png", "./apple-touch-icon.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;   // quotes, fonts: straight to network
  if (url.pathname.includes("/data/")) return;       // the report is always fetched fresh
  event.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res.ok && (req.mode === "navigate" || SHELL.some((p) => url.pathname.endsWith(p.slice(1))))) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
      }
      return res;
    } catch (e) {
      const hit = await caches.match(req, {ignoreSearch: true});
      if (hit) return hit;
      if (req.mode === "navigate") {
        const shell = await caches.match("./index.html");
        if (shell) return shell;
      }
      throw e;
    }
  })());
});

self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) {
    data = {body: event.data ? event.data.text() : ""};
  }
  const title = data.title || "Stock Adviser";
  event.waitUntil(self.registration.showNotification(title, {
    body: data.body || "",
    tag: data.tag || undefined,          // same tag replaces, so a stock never stacks up
    renotify: !!data.tag,
    icon: "icon-192.png",
    badge: "icon-192.png",
    data: {url: data.url || "./"},
  }).then(updateBadge));
});

/* App-icon badge: the number of trade notifications you haven't dealt with.
 * Counted from the notifications still showing (so it can never drift), with
 * a stored counter as the fallback where a platform can't list them. Opening
 * the app clears it. iOS needs iOS 16.4+ and Badges on for the app. */
const BADGE_KEY = "./__badge";
async function storedCount(delta) {
  try {
    const c = await caches.open("adviser-badge");
    const hit = await c.match(BADGE_KEY);
    let n = hit ? (parseInt(await hit.text(), 10) || 0) : 0;
    n = delta === null ? 0 : Math.max(0, n + delta);
    await c.put(BADGE_KEY, new Response(String(n)));
    return n;
  } catch (e) { return 0; }
}
async function updateBadge(delta = 1) {
  if (!("setAppBadge" in navigator)) return;
  let n = await storedCount(delta);
  try {
    const showing = (await self.registration.getNotifications()).length;
    if (showing || delta < 0) n = showing;            // the live count wins when available
    await storedCount(null); if (n) await storedCount(n);
  } catch (e) { /* keep the stored count */ }
  try { n ? await navigator.setAppBadge(n) : await navigator.clearAppBadge(); } catch (e) {}
}
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "clear-badge") {
    event.waitUntil((async () => { await storedCount(null);
      try { await navigator.clearAppBadge(); } catch (e) {} })());
  }
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(updateBadge(-1));
  // every notification opens the evaluation page (focused on its stocks, if any)
  const u = new URL(event.notification.data?.url || "./", self.registration.scope);
  u.searchParams.set("view", "eval");
  const target = u.href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({type: "window", includeUncontrolled: true});
    for (const w of wins) {
      if (w.url.startsWith(self.registration.scope)) {
        w.postMessage({type: "open-link", url: target});   // the app opens the right prompt
        try { await w.focus(); } catch (e) { /* some platforms refuse focus */ }
        return;
      }
    }
    await self.clients.openWindow(target);
  })());
});
