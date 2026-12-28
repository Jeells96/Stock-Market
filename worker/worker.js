// stock-market — the live engine + notifications for Jaren's Stock Market Adviser.
//
//   CLOCK every 5 minutes, weekdays 13:00-22:59 UTC only. The account's five
//         free cron slots all belong to the owner's other sites, so the beat
//         comes from a Durable Object ALARM that reschedules itself (Ticker,
//         below) — no cron slot used. A cron, if one is ever added, also works.
//         Your chosen interval (Settings, PIN-protected) decides which wakeups
//         do full work; the in-between ones only do what must never be missed
//         (flattening day trades before the bell, the after-close scorecard)
//         and otherwise exit at once — idle wakeups cost essentially nothing.
//   HTTP  GET  /state      live portfolios, trades and scorecard (the website)
//         GET  /trades     recent closed trades (the nightly git archive)
//         GET  /settings   POST /settings {pin, interval_min}
//         POST /subscribe /unsubscribe /positions /test   (push notifications)
//         POST /profile {first,last}  /profile/save        (name-only sign-in)
//         GET  /health     POST /admin/tick /admin/reset   (X-Admin-Key)
//
// KV: state · trades · picks_core · settings · pin_lock · subs · alerted · profiles
//
// Account-wide budgets are shared with the owner's other sites, so this worker
// is deliberately frugal: no KV list operations at all, a write only when a
// trade, scorecard or user action changes something (typically 5-30 a day of
// the account's 1,000), and at most ~30 outbound requests per run.

import {sendPush, b64urlToBytes} from "./webpush.js";
import {nyParts, marketOpen, hm, OPEN, CLOSE, pct} from "./clock.js";
// notifications speak in percentages only — never dollar amounts
const sgn = (v) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(1).replace(/\.0$/, "")}%`;
import {runTick, freshState, buildPayload, NAMES} from "./engine.js";

export {nyParts, marketOpen};
export const SITE = "https://jeells96.github.io/Stock-Market/";
const ALLOWED_ORIGINS = ["https://jeells96.github.io"];
const PICKS_URL = "https://raw.githubusercontent.com/Jeells96/Stock-Market/main/data/picks-core.json";
// Finnhub's free key is already public in the site itself; quotes only.
const FINNHUB_KEY = "d874rh1r01ql0hsk9qogd874rh1r01ql0hsk9qp0";
const PUSH_HOSTS = [/(^|\.)push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/,
                    /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/];
const STRATEGIES = ["daytrade", "aggressive", "growth", "longterm"];
export const INTERVALS = [5, 10, 15, 30, 60];
const MAX_SUBS = 50, MAX_POSITIONS = 200, MAX_PROFILES = 50, MAX_CLOSED = 150;
// Per run: ≤ 24 quotes + ≤ 3 pushes + 1 picks check — well under the free plan's 50
// requests; 3 pushes (~1.5 ms CPU each) keep even a busy run near half the 10 ms CPU cap.
// 24 quotes also leaves the shared Finnhub key (60/min) room for the site's ticker.
const QUOTE_BUDGET = 24, PUSH_BUDGET = 3;
const DEFAULT_PREFS = {mine: true, daytrade: true, daily: true, buy_every: 0, dt_buys_now: true};
// buy notifications: 0 = right away, or bundled every N minutes; 390 = once a
// day, after the close. Sells are never bundled.
export const BUY_EVERY = [0, 30, 60, 120, 390];

// ------------------------------------------------------------- utilities

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function json(body, status, cors) {
  return new Response(JSON.stringify(body), {status, headers: {
    "Content-Type": "application/json", "Cache-Control": "no-store", ...cors}});
}

async function sha256hex(s) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const subId = async (endpoint) => (await sha256hex(endpoint)).slice(0, 32);

// ------------------------------------------------------------- validation

export function validSubscription(s) {
  if (!s || typeof s.endpoint !== "string" || !s.keys) return false;
  let u;
  try { u = new URL(s.endpoint); } catch (e) { return false; }
  if (u.protocol !== "https:" || !PUSH_HOSTS.some((re) => re.test(u.hostname))) return false;
  try {
    return b64urlToBytes(s.keys.p256dh).length === 65 && b64urlToBytes(s.keys.auth).length === 16;
  } catch (e) { return false; }
}

function cleanPrefs(p) {
  const out = {...DEFAULT_PREFS};
  for (const k of Object.keys(DEFAULT_PREFS)) if (p && typeof p[k] === "boolean" && typeof DEFAULT_PREFS[k] === "boolean") out[k] = p[k];
  if (p && BUY_EVERY.includes(Number(p.buy_every))) out.buy_every = Number(p.buy_every);
  return out;
}

const num = (v) => (typeof v === "number" && isFinite(v) && v > 0 ? v : null);
const day = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);

export function cleanPositions(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const p of list.slice(0, MAX_POSITIONS)) {
    if (!p || typeof p.symbol !== "string" || !/^[A-Z][A-Z0-9.\-]{0,9}$/.test(p.symbol)) continue;
    if (!num(p.entry_price)) continue;
    out.push({id: String(p.id || p.symbol).slice(0, 80),
              strategy: STRATEGIES.includes(p.strategy) ? p.strategy : "growth",
              symbol: p.symbol, entry_price: num(p.entry_price), target_price: num(p.target_price),
              stop_price: num(p.stop_price), deadline: day(p.deadline), entry_date: day(p.entry_date)});
  }
  return out;
}

// ------------------------------------------------------------- profiles
// Name-only sign-in (no security, by design): first + last name pick the
// profile. It holds the stocks you track, your finished trades and your alert
// choices, so every device signed in with your name shares them, and the
// notifications that concern your stocks go only to your devices.

function cleanName(v) {
  if (typeof v !== "string") return "";
  return v.normalize("NFKC").replace(/[^\p{L}\p{M}' .\-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 40);
}
export function profileId(first, last) {
  const key = (v) => cleanName(v).normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}]/gu, "");
  const f = key(first), l = key(last);
  return f && l ? `${f}.${l}` : null;
}
function cleanClosed(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const c of list.slice(-MAX_CLOSED)) {
    if (!c || typeof c.symbol !== "string" || !/^[A-Z][A-Z0-9.\-]{0,9}$/.test(c.symbol)) continue;
    if (!num(c.entry_price) || !num(c.exit_price)) continue;
    out.push({id: String(c.id || c.symbol).slice(0, 80), strategy: STRATEGIES.includes(c.strategy) ? c.strategy : "growth",
              symbol: c.symbol, entry_price: num(c.entry_price), exit_price: num(c.exit_price),
              entry_date: day(c.entry_date), exit_date: day(c.exit_date),
              pnl_pct: typeof c.pnl_pct === "number" && isFinite(c.pnl_pct) ? c.pnl_pct : null});
  }
  return out;
}
async function profilesMap(env) { return (await env.KV.get("profiles", "json")) || {}; }
function publicProfile(id, p) {
  return {id, first: p.first, last: p.last, positions: p.positions || [], closed: p.closed || [], prefs: cleanPrefs(p.prefs)};
}
/** One personalised line: "🔴 Jaren, sell your NVDA" from "🔴 Sell your NVDA". */
export function personalize(msg, first) {
  if (!first || !msg || !msg.title) return msg;
  const m = msg.title.match(/^(\p{Extended_Pictographic}\uFE0F?\s*)?(.*)$/u);
  const lead = m[1] || "", rest = m[2] || "";
  return {...msg, title: `${lead}${first}, ${rest.charAt(0).toLowerCase()}${rest.slice(1)}`};
}

// ------------------------------------------------------------- settings + PIN

export async function getSettings(env) {
  const s = (await env.KV.get("settings", "json")) || {};
  return {interval_min: INTERVALS.includes(s.interval_min) ? s.interval_min : 5};
}

/** Wakeups land on 5-minute marks; with a longer interval only every Nth does full work. */
export function isDue(now, interval) {
  const minute = Math.floor(now.getTime() / 60000);
  return Math.round(minute / 5) * 5 % interval === 0;
}

async function checkPin(env, pin) {
  const lock = (await env.KV.get("pin_lock", "json")) || {fails: 0, until: 0};
  if (lock.until > Date.now()) return {ok: false, status: 429, error: "Too many wrong PINs — try again in a few minutes."};
  const good = env.PIN_HASH && (await sha256hex("stock-market-pin:" + String(pin || ""))) === env.PIN_HASH;
  if (good) { if (lock.fails) await env.KV.delete("pin_lock"); return {ok: true}; }
  lock.fails = (lock.fails || 0) + 1;
  if (lock.fails >= 5) { lock.fails = 0; lock.until = Date.now() + 15 * 60000; }
  await env.KV.put("pin_lock", JSON.stringify(lock));
  return {ok: false, status: 403, error: "Wrong PIN."};
}

// ------------------------------------------------------------- storage

// All subscriptions live in ONE key: one read per run, no list operations.
async function subsMap(env) { return (await env.KV.get("subs", "json")) || {}; }
/** Every device, with its owner's profile merged in (positions, prefs, name).
 *  `owner` is the profile id, or the device id for a device with no profile. */
async function loadSubs(env) {
  const subs = Object.entries(await subsMap(env));
  const profiles = subs.some(([, r]) => r.pid) ? await profilesMap(env) : {};
  return subs.map(([id, rec]) => {
    const prof = rec.pid && profiles[rec.pid];
    const merged = prof ? {...rec, positions: prof.positions || [], prefs: prof.prefs || rec.prefs, first: prof.first} : rec;
    return {id, rec: merged, owner: prof ? rec.pid : id};
  });
}
/** Devices grouped by owner, so a person on two devices is told once (on both). */
function byOwner(subs) {
  const m = new Map();
  for (const s of subs) {
    if (!m.has(s.owner)) m.set(s.owner, {owner: s.owner, rec: s.rec, subs: []});
    m.get(s.owner).subs.push(s);
  }
  return [...m.values()];
}

async function dropSub(env, id) {
  const m = await subsMap(env);
  if (m[id]) { delete m[id]; await env.KV.put("subs", JSON.stringify(m)); }
  const al = (await env.KV.get("alerted", "json")) || {};
  if (al[id]) { delete al[id]; await env.KV.put("alerted", JSON.stringify(al)); }
}

function vapidFrom(env) {
  if (!env.VAPID_PRIVATE_JWK || !env.VAPID_PUBLIC) return null;
  return {privateJwk: env.VAPID_PRIVATE_JWK, publicKey: env.VAPID_PUBLIC, subject: SITE};
}

async function deliver(env, sub, message, vapid, report, fetchImpl) {
  if (report.pushes >= PUSH_BUDGET) return null;
  report.pushes++;
  // targeted to you, but never addressed by name
  const r = await sendPush(sub.rec, message, vapid, {fetchImpl});
  if (r.gone) { await dropSub(env, sub.id); report.removed++; }
  else if (!r.ok) report.failed = (report.failed || 0) + 1;
  return r;
}

// ------------------------------------------------------------- notification text

/** "09:35" New York → "6:35 AM" Pacific (always 3 hours behind; both switch
 *  daylight saving together at 2am, never during trading). */
export function ptTime(hhmm) {
  const [h, m] = String(hhmm).split(":").map(Number);
  if (!isFinite(h) || !isFinite(m)) return String(hhmm);
  let t = (h * 60 + m - 180 + 1440) % 1440, hh = Math.floor(t / 60);
  const ap = hh >= 12 ? "PM" : "AM"; hh = hh % 12 || 12;
  return `${hh}:${String(t % 60).padStart(2, "0")} ${ap}`;
}

function wants(prefs, strategy) {
  const p = cleanPrefs(prefs);
  return strategy === "daytrade" ? p.daytrade : p.daily;
}

/** One summary of the buys collected since `q.since`. */
export function buyDigest(q) {
  const parts = [], pairs = [];
  let n = 0;
  for (const k of ["daytrade", "aggressive", "growth", "longterm"]) {
    const syms = (q.items || {})[k] || [];
    if (!syms.length) continue;
    n += syms.length;
    parts.push(`${NAMES[k]}: ${syms.slice(0, 5).join(", ")}${syms.length > 5 ? ` +${syms.length - 5}` : ""}`);
    pairs.push(`${k}:${syms.join(",")}`);
  }
  if (!n) return null;
  const t = nyParts(new Date(q.since));
  return {kind: "digest", title: `🟢 ${n} new buy${n === 1 ? "" : "s"} since ${ptTime(t.hhmm)}`,
          body: parts.join(" · ") + ". Tap to see them and mark what you bought.",
          tag: `digest-${t.date}`, url: `${SITE}?${new URLSearchParams({view: "eval", act: "batch", buys: pairs.join(";")})}`};
}

/** One notification per trade — or one summary when a strategy makes more
 *  than three moves at once (a one-share-of-everything morning can be 40). */
export function composeSignalMessages(events) {
  const groups = new Map();
  for (const e of events) {
    const k = `${e.strategy}|${e.kind}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }
  const out = [];
  for (const evs of groups.values()) {
    const {strategy, kind} = evs[0];
    const name = evs[0].strategy_name || NAMES[strategy] || strategy;
    // tapping a notification opens the app ON that stock and asks whether you
    // bought (or sold) it — the link carries everything the app needs
    const link = (params) => `${SITE}?${new URLSearchParams({s: strategy, ...params})}#${strategy}`;
    const url = `${SITE}#${strategy}`;
    if (kind === "rebalance") {
      out.push({strategy, title: "🏛️ Nest Egg rebalanced", body: "Its five funds drifted, so it reset them to the target mix.",
                tag: "rebalance", url});
      continue;
    }
    if (evs.length > 3) {
      const syms = evs.map((e) => e.symbol);
      const list = syms.slice(0, 6).join(", ") + (syms.length > 6 ? ` +${syms.length - 6} more` : "");
      out.push({strategy, kind, symbols: syms,
                title: `${kind === "buy" ? "🟢" : "🔴"} ${name} ${kind === "buy" ? "bought" : "sold"} ${evs.length} stocks`,
                body: `${list}. Tap to mark the ones you ${kind === "buy" ? "bought" : "sold"}.`,
                tag: `${kind}-${strategy}-${evs[0].date}`,
                url: link({act: kind === "buy" ? "batch" : "soldbatch", syms: syms.join(",")})});
      continue;
    }
    for (const e of evs) {
      if (kind === "buy") {
        let plan = "";
        if (strategy === "daytrade") plan = " It sells again by the closing bell.";
        else if (e.target && e.stop && e.price)
          plan = ` Sell plan: ${sgn((e.target / e.price - 1) * 100)} profit target or ${sgn((e.stop / e.price - 1) * 100)} stop.`;
        else if (strategy === "longterm") plan = " Kept for the long run and rebalanced automatically.";
        out.push({strategy, kind, symbols: [e.symbol], title: `🟢 Suggested buy: ${e.symbol}`,
                  body: `${name} bought ${e.symbol}${e.time ? ` at ${ptTime(e.time)} Pacific` : ""}.${plan}`,
                  tag: `buy-${strategy}-${e.symbol}`, url: link({act: "bought", sym: e.symbol, px: e.price})});
      } else {
        const res = typeof e.pnl_pct === "number" ? ` — ${pct(e.pnl_pct)}` : "";
        out.push({strategy, kind, symbols: [e.symbol], title: `🔴 Suggested sell: ${e.symbol}`,
                  body: `${name} sold ${e.symbol}${res}${e.reason ? ` (${e.reason})` : ""}.`,
                  tag: `sell-${strategy}-${e.symbol}`, url: link({act: "sold", sym: e.symbol, px: e.price})});
      }
    }
  }
  return out;
}

/** Should this tracked (user's own) position be sold now? Mirrors the site. */
export function positionAlert(p, px, now) {
  const {date, mins} = nyParts(now);
  if (px != null) {
    if (p.stop_price && px <= p.stop_price)
      return {reason: "stop", why: `It fell to your protection point (${sgn((p.stop_price / p.entry_price - 1) * 100)})`};
    if (p.target_price && px >= p.target_price)
      return {reason: "target", why: `It reached your profit point (${sgn((p.target_price / p.entry_price - 1) * 100)})`};
  }
  if (p.deadline) {
    if (p.strategy === "daytrade") {
      if (date > p.deadline || (date === p.deadline && mins >= 15 * 60 + 30))
        return {reason: "close", why: "Day trades never stay overnight — sell before the closing bell"};
    } else if (date >= p.deadline) {
      return {reason: "deadline", why: "Its holding time is up"};
    }
  }
  return null;
}

// ------------------------------------------------------------- the cron tick

async function refreshPicks(env, fetchImpl, now, force) {
  const minute = Math.floor(now.getTime() / 60000) % 60;
  const have = await env.KV.get("picks_core", "json");
  if (have && !force && minute % 30 >= 5) return have;     // look for new picks twice an hour
  try {
    const res = await fetchImpl(`${PICKS_URL}?t=${Math.floor(now.getTime() / 300000)}`, {cf: {cacheTtl: 0}});
    if (res.ok) {
      const picks = await res.json();
      if (picks && picks.generated_at_utc && (!have || have.generated_at_utc !== picks.generated_at_utc)) {
        await env.KV.put("picks_core", JSON.stringify(picks));
        return picks;
      }
    }
  } catch (e) { /* keep what we have */ }
  return have;
}

function finnhubQuote(fetchImpl) {
  return async (sym) => {
    const r = await fetchImpl(`https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(sym)}&token=${FINNHUB_KEY}`);
    if (!r.ok) return null;
    const j = await r.json();
    return j && j.c > 0 ? j : null;
  };
}

export async function cronTick(env, now = new Date(), fetchImpl = fetch, {force = false} = {}) {
  const ny = nyParts(now);
  const report = {pushes: 0, removed: 0, alerts: 0, events: 0};
  // overnight and weekends there is nothing to do: exit before touching storage
  if (!force && (ny.weekend || ny.mins < hm("09:00") || ny.mins > hm("17:45"))) {
    report.idle = true;
    return report;
  }
  const settings = await getSettings(env);
  const due = force || isDue(now, settings.interval_min);
  const state = (await env.KV.get("state", "json")) || freshState();
  const dtOpen = state.strategies.daytrade.positions.length > 0;
  const mustRun = (ny.mins >= hm("15:45") && dtOpen) ||
                  (ny.mins >= CLOSE && state.inception_date && state.last_snapshot !== ny.date);
  if (!due && !mustRun) { report.skipped = `interval ${settings.interval_min} min`; return report; }

  const picks = await refreshPicks(env, fetchImpl, now, false);
  const trades = (await env.KV.get("trades", "json")) || {};
  const subs = await loadSubs(env);
  const watching = subs.filter((s) => cleanPrefs(s.rec.prefs).mine && (s.rec.positions || []).length);
  const extra = [...new Set(watching.flatMap((s) => s.rec.positions.map((p) => p.symbol)))];   // your stocks get quoted too

  const budget = {left: QUOTE_BUDGET};
  const page = Math.floor(Math.floor(now.getTime() / 60000) / settings.interval_min);
  const {events, quotes, dirty} = await runTick({state, trades, picks, now, quote: finnhubQuote(fetchImpl),
                                          budget, due, page, extraSymbols: marketOpen(now) && due ? extra : []});
  report.events = events.length;
  report.quotes = QUOTE_BUDGET - budget.left;

  // notifications: queued leftovers first, then this tick's trades
  const vapid = vapidFrom(env);
  let buyqChanged = false;
  const queued = state.outbox || [];
  const messages = [...queued, ...composeSignalMessages(events)];
  state.outbox = [];
  if (vapid && subs.length) {
    const owners = byOwner(subs);
    /** Send to every device of one person; true if any device got it. */
    const toOwner = async (o, msg) => {
      let ok = false;
      for (const sub of o.subs) { const r = await deliver(env, sub, msg, vapid, report, fetchImpl); if (r && r.ok) ok = true; }
      return ok;
    };
    const fits = (o) => report.pushes + o.subs.length <= PUSH_BUDGET;
    let allAlerted = null, alertedChanged = false;
    const alertedFor = async (owner) => { allAlerted ||= (await env.KV.get("alerted", "json")) || {}; return (allAlerted[owner] ||= {}); };

    // 1. the machine sold a stock YOU track → "sell yours", to your devices only,
    //    whatever the reason (trend broke, time up, target...). Queued personal
    //    messages carry their owner, so they can never reach anyone else.
    const personal = queued.filter((m) => m.owner);
    const covered = new Set();                               // "owner|strategy|SYM"
    for (const e of events.filter((e) => e.kind === "sell")) {
      for (const o of owners) {
        if (!cleanPrefs(o.rec.prefs).mine) continue;
        for (const p of o.rec.positions || []) {
          if (p.symbol !== e.symbol || p.strategy !== e.strategy) continue;
          covered.add(`${o.owner}|${e.strategy}|${e.symbol}`);
          if ((await alertedFor(o.owner))[p.id]) continue;  // already told to sell this one
          const mine = typeof e.price === "number" ? ` You're ${pct((e.price / p.entry_price - 1) * 100)} on yours.` : "";
          personal.push({owner: o.owner, pos: p.id, strategy: e.strategy, title: `🔴 Sell your ${e.symbol}`,
            body: `${NAMES[e.strategy]} just sold it${e.reason ? ` — ${e.reason}` : ""}.${mine}`,
            tag: `mine-${p.id}`,
            url: `${SITE}?${new URLSearchParams({act: "sold", s: e.strategy, sym: e.symbol, px: e.price})}#${e.strategy}`});
        }
      }
    }
    for (const m of personal) {
      const o = owners.find((x) => x.owner === m.owner);
      if (!o) continue;                                      // that person turned alerts off
      if (!fits(o)) { state.outbox.push(m); continue; }
      if (await toOwner(o, m) && m.pos) { (await alertedFor(o.owner))[m.pos] = "model-sell"; alertedChanged = true; report.alerts++; }
    }
    // 2. the machine's sells (and rebalances), for everyone who wants that strategy.
    //    Everything that says SELL goes out before any buy news.
    for (const m of messages.filter((m) => !m.owner && m.kind !== "buy")) {
      const targets = owners.filter((o) => wants(o.rec.prefs, m.strategy) &&
        !(m.kind === "sell" && (m.symbols || []).length === 1 && covered.has(`${o.owner}|${m.strategy}|${m.symbols[0]}`)));
      if (!targets.length) continue;
      if (report.pushes + targets.reduce((n, o) => n + o.subs.length, 0) > PUSH_BUDGET) { state.outbox.push(m); continue; }
      for (const o of targets) await toOwner(o, m);
    }
    // 3. your own positions: a "suggested sell" once per reason
    if (marketOpen(now) && due) {
      for (const o of owners) {
        if (!cleanPrefs(o.rec.prefs).mine || !(o.rec.positions || []).length) continue;
        const alerted = await alertedFor(o.owner);
        const live = new Set(o.rec.positions.map((p) => p.id));
        for (const id of Object.keys(alerted)) if (!live.has(id)) { delete alerted[id]; alertedChanged = true; }
        for (const p of o.rec.positions) {
          const px = quotes[p.symbol] ? quotes[p.symbol].c : null;
          const a = positionAlert(p, px, now);
          if (!a || alerted[p.id] === a.reason || !fits(o)) continue;
          const now$ = px != null ? ` You're ${pct((px / p.entry_price - 1) * 100)} on it.` : "";
          const ok = await toOwner(o, {strategy: p.strategy, title: `🔴 Suggested sell: ${p.symbol}`, body: `${a.why}.${now$}`,
            tag: `mine-${p.id}`,
            url: `${SITE}?${new URLSearchParams({act: "sold", s: p.strategy, sym: p.symbol, ...(px != null ? {px} : {})})}#${p.strategy}`});
          if (ok) { alerted[p.id] = a.reason; alertedChanged = true; report.alerts++; }
        }
      }
    }
    if (alertedChanged && allAlerted) {
      for (const k of Object.keys(allAlerted)) if (!Object.keys(allAlerted[k]).length) delete allAlerted[k];
      await env.KV.put("alerted", JSON.stringify(allAlerted));
    }
    // 4. the machine's buys: right away for those who want that, otherwise
    //    collected into one summary per person (kept in state, which a buy
    //    already rewrites — so bundling costs no extra storage writes)
    state.buyq ||= {};
    const qBefore = JSON.stringify(state.buyq);
    for (const m of messages.filter((m) => !m.owner && m.kind === "buy")) {
      const now_ = [], later = [];
      for (const o of owners) {
        if (!wants(o.rec.prefs, m.strategy)) continue;
        if (m.only) { if (m.only.includes(o.owner)) now_.push(o); continue; }
        const pr = cleanPrefs(o.rec.prefs);
        (pr.buy_every === 0 || (m.strategy === "daytrade" && pr.dt_buys_now) ? now_ : later).push(o);
      }
      for (const o of later) {
        const q = (state.buyq[o.owner] ||= {since: now.toISOString(), items: {}});
        const list = (q.items[m.strategy] ||= []);
        for (const sym of m.symbols || []) if (!list.includes(sym)) list.push(sym);
      }
      if (!now_.length) continue;
      if (report.pushes + now_.reduce((n, o) => n + o.subs.length, 0) > PUSH_BUDGET) {
        state.outbox.push({...m, only: now_.map((o) => o.owner)}); continue;   // retry only for them
      }
      for (const o of now_) await toOwner(o, m);
    }
    // 5. send the summaries that are due
    for (const [owner, q] of Object.entries(state.buyq)) {
      const o = owners.find((x) => x.owner === owner);
      if (!o) { delete state.buyq[owner]; continue; }                   // alerts turned off
      const every = cleanPrefs(o.rec.prefs).buy_every;
      const sinceNy = nyParts(new Date(q.since));
      const due_ = every === 0 ||
        (every === 390 ? (ny.mins >= CLOSE || sinceNy.date !== ny.date)
                       : now - new Date(q.since) >= every * 60000 - 150000 || ny.mins >= CLOSE || sinceNy.date !== ny.date);
      if (!due_ || !fits(o)) continue;
      const msg = buyDigest(q);
      if (!msg) { delete state.buyq[owner]; continue; }
      if (await toOwner(o, msg)) delete state.buyq[owner];
    }
    if (!Object.keys(state.buyq).length) delete state.buyq;
    buyqChanged = JSON.stringify(state.buyq || {}) !== qBefore;
  } else {
    state.outbox = [];
  }
  state.outbox = state.outbox.slice(-20);
  const outboxChanged = queued.length || state.outbox.length || buyqChanged;

  if (trades._changed) { delete trades._changed; await env.KV.put("trades", JSON.stringify(trades)); report.wrote_trades = true; }
  if (dirty || outboxChanged) { await env.KV.put("state", JSON.stringify(state)); report.wrote_state = true; }
  return report;
}

// ------------------------------------------------------------- HTTP

async function readJson(req) { try { return await req.json(); } catch (e) { return null; } }

export async function handle(req, env, fetchImpl = fetch) {
  const url = new URL(req.url);
  const origin = req.headers.get("Origin") || "";
  const cors = corsHeaders(origin);
  if (req.method === "OPTIONS") return new Response(null, {status: 204, headers: cors});

  if (req.method === "GET") {
    if (url.pathname === "/state") {
      const state = (await env.KV.get("state", "json")) || freshState();
      const trades = (await env.KV.get("trades", "json")) || {};
      const picks = await env.KV.get("picks_core", "json");
      return json(buildPayload(state, trades, picks, await getSettings(env)), 200, cors);
    }
    if (url.pathname === "/trades") return json((await env.KV.get("trades", "json")) || {}, 200, cors);
    if (url.pathname === "/settings") return json({...(await getSettings(env)), options: INTERVALS}, 200, cors);
    if (url.pathname === "/health") {
      const subs = await subsMap(env);
      const state = await env.KV.get("state", "json");
      return json({ok: true, subscribers: Object.keys(subs).length, profiles: Object.keys(await profilesMap(env)).length, vapid: !!vapidFrom(env), pin: !!env.PIN_HASH,
                   last_tick: state && state.last_tick, inception: state && state.inception_date}, 200, cors);
    }
    return json({error: "not found"}, 404, cors);
  }
  if (req.method !== "POST") return json({error: "not found"}, 404, cors);
  if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({error: "origin not allowed"}, 403, cors);
  const body = await readJson(req);
  if (!body) return json({error: "bad json"}, 400, cors);

  if (url.pathname.startsWith("/admin/")) {
    if (!env.ADMIN_KEY || req.headers.get("X-Admin-Key") !== env.ADMIN_KEY) return json({error: "forbidden"}, 403, cors);
    if (url.pathname === "/admin/tick") {
      const at = body.at ? new Date(body.at) : new Date();
      return json(await cronTick(env, at, fetchImpl, {force: !!body.force}), 200, cors);
    }
    if (url.pathname === "/admin/reset" && body.confirm === "clear everything") {
      await env.KV.delete("state"); await env.KV.delete("trades");
      return json({ok: true, cleared: ["state", "trades"]}, 200, cors);
    }
    return json({error: "not found"}, 404, cors);
  }

  if (url.pathname === "/settings") {
    const interval = Number(body.interval_min);
    if (!INTERVALS.includes(interval)) return json({error: "interval must be one of " + INTERVALS.join(", ")}, 400, cors);
    const pin = await checkPin(env, body.pin);
    if (!pin.ok) return json({error: pin.error}, pin.status, cors);
    await env.KV.put("settings", JSON.stringify({interval_min: interval}));
    return json({ok: true, interval_min: interval}, 200, cors);
  }

  if (url.pathname === "/profile" || url.pathname === "/profile/save") {
    const first = cleanName(body.first), last = cleanName(body.last);
    const pid = profileId(first, last);
    if (!pid) return json({error: "Enter your first and last name."}, 400, cors);
    const all = await profilesMap(env);
    const had = all[pid];
    if (!had && Object.keys(all).length >= MAX_PROFILES) return json({error: "too many profiles"}, 429, cors);
    const prof = had || {first, last, positions: [], closed: [], prefs: {...DEFAULT_PREFS}, created: new Date().toISOString()};
    const before = JSON.stringify(prof);
    if (url.pathname === "/profile/save") {
      if (body.positions !== undefined) prof.positions = cleanPositions(body.positions);
      if (body.closed !== undefined) prof.closed = cleanClosed(body.closed);
      if (body.prefs !== undefined) prof.prefs = cleanPrefs(body.prefs);
    }
    if (!had || JSON.stringify(prof) !== before) {           // write only on a real change
      prof.updated = new Date().toISOString();
      all[pid] = prof;
      await env.KV.put("profiles", JSON.stringify(all));
    }
    return json({ok: true, created: !had, profile: publicProfile(pid, prof)}, 200, cors);
  }

  const sub = body.subscription || (body.endpoint ? {endpoint: body.endpoint} : null);
  if (!sub || typeof sub.endpoint !== "string") return json({error: "missing subscription"}, 400, cors);
  const id = await subId(sub.endpoint);
  const all = await subsMap(env);

  if (url.pathname === "/subscribe") {
    if (!validSubscription(sub)) return json({error: "invalid subscription"}, 400, cors);
    const existing = all[id];
    if (!existing && Object.keys(all).length >= MAX_SUBS) return json({error: "too many subscribers"}, 429, cors);
    // a signed-in device belongs to its profile: positions + prefs live there
    const pid = body.profile ? profileId(body.profile.first, body.profile.last) : null;
    if (pid) {
      const profiles = await profilesMap(env);
      if (!profiles[pid]) return json({error: "sign in first"}, 400, cors);
      if (body.prefs !== undefined && JSON.stringify(cleanPrefs(body.prefs)) !== JSON.stringify(cleanPrefs(profiles[pid].prefs))) {
        profiles[pid].prefs = cleanPrefs(body.prefs);
        await env.KV.put("profiles", JSON.stringify(profiles));
      }
    }
    all[id] = {endpoint: sub.endpoint, keys: {p256dh: sub.keys.p256dh, auth: sub.keys.auth},
               ...(pid ? {pid} : {prefs: cleanPrefs(body.prefs), positions: cleanPositions(body.positions)}),
               created: existing?.created || new Date().toISOString(), updated: new Date().toISOString()};
    await env.KV.put("subs", JSON.stringify(all));
    return json({ok: true, id, profile: pid}, 200, cors);
  }

  const rec = all[id];
  if (!rec) return json({error: "not subscribed"}, 404, cors);
  if (url.pathname === "/unsubscribe") { await dropSub(env, id); return json({ok: true}, 200, cors); }
  if (url.pathname === "/positions") {
    const before = JSON.stringify([rec.positions, rec.prefs]);
    if (body.positions !== undefined) rec.positions = cleanPositions(body.positions);
    if (body.prefs !== undefined) rec.prefs = cleanPrefs(body.prefs);
    if (JSON.stringify([rec.positions, rec.prefs]) !== before) {   // write only on a real change
      rec.updated = new Date().toISOString();
      await env.KV.put("subs", JSON.stringify(all));
    }
    return json({ok: true, positions: rec.positions.length}, 200, cors);
  }
  if (url.pathname === "/test") {
    const vapid = vapidFrom(env);
    if (!vapid) return json({error: "VAPID keys not configured"}, 500, cors);
    const report = {pushes: 0, removed: 0};
    let first = null;
    if (rec.pid) { const pr = (await profilesMap(env))[rec.pid]; first = pr && pr.first; }
    const r = await deliver(env, {id, rec: {...rec, first}}, {title: "🔔 Alerts are on",
      body: "You'll hear about every buy and sell here — and when a stock you track is time to sell.",
      tag: "test", url: SITE}, vapid, report, fetchImpl);
    return json({ok: !!(r && r.ok), push_status: r && r.status, detail: r && r.detail, removed: report.removed}, 200, cors);
  }
  return json({error: "not found"}, 404, cors);
}

// ------------------------------------------------------------- the clock

/** Next 5-minute mark inside the weekday window (13:00-22:59 UTC, which covers
 *  9:00-5:45pm New York in both EST and EDT). Nights/weekends jump ahead. */
export function nextWake(ms) {
  let t = Math.floor(ms / 300000) * 300000 + 300000;
  for (let i = 0; i < 2000; i++) {
    const d = new Date(t), day = d.getUTCDay(), h = d.getUTCHours();
    if (day >= 1 && day <= 5 && h >= 13 && h <= 22) return t;
    t += h < 13 || day === 0 || day === 6 ? 3600000 - (t % 3600000) : 300000;
  }
  return t;
}

/** The engine's heartbeat: a Durable Object whose alarm runs one engine pass
 *  and books the next. One instance, single-threaded, so passes never overlap. */
export class Ticker {
  constructor(state, env) { this.state = state; this.env = env; }
  async alarm() {
    try { await cronTick(this.env, new Date()); }
    catch (e) { console.log("tick failed:", String(e)); }      // never break the chain
    await this.state.storage.setAlarm(nextWake(Date.now()));
  }
  async fetch() {                                              // arm (idempotent)
    let next = await this.state.storage.getAlarm();
    if (!next) { next = nextWake(Date.now()); await this.state.storage.setAlarm(next); }
    return new Response(JSON.stringify({armed: true, next: new Date(next).toISOString()}),
                        {headers: {"Content-Type": "application/json"}});
  }
}

/** Make sure the heartbeat is running; cheap and idempotent. */
async function arm(env) {
  if (!env.TICKER) return null;
  try {
    const stub = env.TICKER.get(env.TICKER.idFromName("engine"));
    return await (await stub.fetch("https://ticker/arm")).json();
  } catch (e) { return {armed: false, error: String(e).slice(0, 120)}; }
}

export default {
  fetch: async (req, env) => {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/health") {
      const res = await handle(req, env);
      const body = await res.json();
      return new Response(JSON.stringify({...body, clock: await arm(env)}), {status: res.status, headers: res.headers});
    }
    return handle(req, env);
  },
  scheduled: (controller, env, ctx) => ctx.waitUntil(cronTick(env, new Date(controller.scheduledTime))),
};
