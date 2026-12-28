// Tests for the live engine + worker: in-memory KV that COUNTS operations,
// a fake market (Finnhub quotes), fake push services, and the real crypto.
// Run: node worker/test/worker.test.mjs
import assert from "node:assert/strict";
import {handle, cronTick, composeSignalMessages, positionAlert, validSubscription, cleanPositions,
        marketOpen, isDue, SITE, profileId, personalize, ptTime, buyDigest} from "../worker.js";
import {runTick, freshState, buildPayload, rotate, daytradeEntry, unitEquity, fund, START} from "../engine.js";
import {bytesToB64url} from "../webpush.js";

const PICKS = "https://raw.githubusercontent.com/Jeells96/Stock-Market/main/data/picks-core.json";
let fails = 0;
async function check(name, fn) {
  try { await fn(); console.log("  PASS", name); }
  catch (e) { fails++; console.log("  FAIL", name, "\n   ", e.stack.split("\n").slice(0, 3).join("\n    ")); }
}

function mockKV() {
  const m = new Map();
  const ops = {reads: 0, writes: 0, lists: 0, deletes: 0};
  return {
    m, ops,
    async get(k, type) { ops.reads++; const v = m.get(k); if (v === undefined) return null; return type === "json" ? JSON.parse(v) : v; },
    async put(k, v) { ops.writes++; m.set(k, v); },
    async delete(k) { ops.deletes++; m.delete(k); },
    async list() { ops.lists++; return {keys: [], list_complete: true}; },
  };
}

async function makeEnv() {
  const kp = await crypto.subtle.generateKey({name: "ECDSA", namedCurve: "P-256"}, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("stock-market-pin:0417"));
  return {KV: mockKV(), VAPID_PRIVATE_JWK: JSON.stringify(jwk), VAPID_PUBLIC: bytesToB64url(pub), ADMIN_KEY: "k",
          PIN_HASH: [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("")};
}

async function browserSub() {
  const kp = await crypto.subtle.generateKey({name: "ECDH", namedCurve: "P-256"}, true, ["deriveBits"]);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  return {endpoint: "https://web.push.apple.com/Q" + Math.random().toString(36).slice(2),
          keys: {p256dh: bytesToB64url(pub), auth: bytesToB64url(crypto.getRandomValues(new Uint8Array(16)))}};
}

// ---------------------------------------------------------------- the market
const T = (iso) => new Date(iso);
const MON = (hhmm) => T(`2026-12-28T${String(Number(hhmm.slice(0, 2)) + 5).padStart(2, "0")}:${hhmm.slice(3)}:00Z`); // EST
const TUE = (hhmm) => T(`2026-12-29T${String(Number(hhmm.slice(0, 2)) + 5).padStart(2, "0")}:${hhmm.slice(3)}:00Z`);

function market(prices, at) {      // prices: sym -> {c, o?, pc?}
  return async (sym) => {
    const p = prices[sym];
    if (!p) return null;
    return {c: p.c, o: p.o ?? p.c, pc: p.pc ?? p.c, t: Math.floor((p.t ?? at).getTime() / 1000)};
  };
}
const ETFS = {SPY: {c: 600}, VOO: {c: 550}, QQQ: {c: 500}, SCHD: {c: 28}, VXUS: {c: 65}, BND: {c: 72}};
const basePicks = (o = {}) => ({generated_at_utc: "2026-12-28T02:00:00Z", rules: {},
  buys: {aggressive: [{symbol: "NVDA", thesis: "t"}, {symbol: "AMD", thesis: "t"}], growth: [{symbol: "JPM", thesis: "t"}]},
  exits: {}, daytrade: {watchlist: ["TSLA", "COIN", "PLTR"], veto: {}, blacklist: []}, ...o});

async function tick(state, trades, picks, now, prices, extra = {}) {
  const budget = {left: extra.budget ?? 24};
  return runTick({state, trades, picks, now, quote: market(prices, now), budget, due: extra.due ?? true,
                  page: extra.page ?? 0, extraSymbols: extra.extraSymbols ?? []});
}

function net(st) {
  st.pushes = [];
  st.finnhubCalls = 0;
  return async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith(PICKS)) return new Response(JSON.stringify(st.picks), {status: 200});
    if (u.startsWith("https://finnhub.io/")) {
      st.finnhubCalls++;
      const sym = new URL(u).searchParams.get("symbol");
      const p = st.prices[sym];
      if (!p) return new Response("{}", {status: 200});
      return new Response(JSON.stringify({c: p.c, o: p.o ?? p.c, pc: p.pc ?? p.c,
                                          t: Math.floor((p.t ?? st.now).getTime() / 1000)}), {status: 200});
    }
    st.pushes.push({url: u, headers: init.headers});
    const status = st.pushStatus?.[u] ?? 201;
    return new Response(status >= 400 ? "gone" : "", {status});
  };
}
const post = (path, body, origin = "https://jeells96.github.io", headers = {}) =>
  new Request("https://w.example" + path, {method: "POST", headers: {"Content-Type": "application/json", Origin: origin, ...headers},
                                           body: JSON.stringify(body)});
const get = (path) => new Request("https://w.example" + path);

console.log("live engine");

await check("inception: benchmark + the Nest Egg's fixed mix start at the first open", async () => {
  const s = freshState(), tr = {};
  const {events} = await tick(s, tr, basePicks(), MON("09:31"), ETFS);
  assert.equal(s.inception_date, "2026-12-28");
  assert.equal(s.strategies.longterm.positions.length, 5);
  assert.ok(Math.abs(s.benchmark.shares * 600 - START) < 1e-6);
  const lt = s.strategies.longterm;
  const voo = lt.positions.find((p) => p.symbol === "VOO");
  assert.ok(Math.abs(voo.shares * voo.entry_price - START * 0.4) < 0.01, "40% in VOO");
  assert.ok(unitEquity(lt) > START * 0.999 && unitEquity(lt) <= START, "only slippage is lost");
  assert.equal(events.filter((e) => e.kind === "buy").length, 5);
});

await check("picks: one share of each at 9:35, never twice, cooldown respected", async () => {
  const s = freshState(), tr = {};
  await tick(s, tr, basePicks(), MON("09:31"), ETFS);
  const px = {...ETFS, NVDA: {c: 200}, AMD: {c: 150}, JPM: {c: 300}};
  let r = await tick(s, tr, basePicks(), MON("09:33"), px);
  assert.equal(r.events.length, 0, "not before 9:35");
  r = await tick(s, tr, basePicks(), MON("09:35"), px);
  assert.deepEqual(r.events.map((e) => e.symbol).sort(), ["AMD", "JPM", "NVDA"]);
  assert.ok(s.strategies.aggressive.positions.every((p) => p.shares === 1));
  r = await tick(s, tr, basePicks(), MON("09:40"), px);
  assert.equal(r.events.length, 0, "already bought this round");
  s.strategies.growth.positions = []; s.strategies.growth.cooldown.JPM = "2026-12-27";
  s.round.done.growth = [];
  r = await tick(s, tr, basePicks(), MON("09:45"), px);
  assert.equal(r.events.length, 0, "JPM is cooling down");
});

await check("exits: stop, target, breakeven ratchet, holding time, research flag", async () => {
  const s = freshState(), tr = {};
  await tick(s, tr, basePicks(), MON("09:31"), ETFS);
  await tick(s, tr, basePicks(), MON("09:35"), {...ETFS, NVDA: {c: 200}, AMD: {c: 100}, JPM: {c: 300}});
  // NVDA +11% → breakeven ratchet; AMD −9% → stop; JPM flagged by research
  const picks = basePicks({exits: {growth: {JPM: "trend broke — its 6-month climb turned negative"}}});
  let r = await tick(s, tr, picks, MON("10:00"), {...ETFS, NVDA: {c: 222}, AMD: {c: 91}, JPM: {c: 301}});
  const reasons = Object.fromEntries(r.events.map((e) => [e.symbol, e.reason]));
  assert.equal(reasons.AMD, "stop loss");
  assert.match(reasons.JPM, /trend broke/);
  const nv = s.strategies.aggressive.positions.find((p) => p.symbol === "NVDA");
  assert.ok(nv.be_locked && nv.stop_price === nv.raw_entry_price, "stop moved to breakeven");
  r = await tick(s, tr, picks, MON("10:30"), {...ETFS, NVDA: {c: 199.9}});
  assert.equal(r.events[0].reason, "breakeven stop", "a winner never became a loser");
  assert.equal(tr.aggressive.length, 2);
  assert.equal(s.strategies.aggressive.tally.n, 2);
});

await check("day trader: up 2–8% and above the open, in the window, tape OK", async () => {
  const s = freshState(), tr = {};
  await tick(s, tr, basePicks(), MON("09:31"), ETFS);
  const px = {...ETFS, SPY: {c: 600, pc: 598}, TSLA: {c: 103, o: 101, pc: 100},
              COIN: {c: 103, o: 104, pc: 100}, PLTR: {c: 110, o: 100, pc: 100}};
  const r = await tick(s, tr, basePicks({buys: {}}), MON("10:00"), px);
  assert.deepEqual(r.events.map((e) => e.symbol), ["TSLA"], "COIN below open, PLTR +10% too far");
  const r2 = await tick(s, tr, basePicks({buys: {}}), MON("10:05"), px);
  assert.equal(r2.events.length, 0, "one shot per symbol per day");
  // tape filter: SPY down 1.5% → no entries
  const s2 = freshState();
  await tick(s2, {}, basePicks(), MON("09:31"), ETFS);
  const r3 = await tick(s2, {}, basePicks({buys: {}}), MON("10:00"), {...px, SPY: {c: 591, pc: 600}});
  assert.equal(r3.events.length, 0);
  // veto + blacklist + after 11:30
  const s3 = freshState();
  await tick(s3, {}, basePicks(), MON("09:31"), ETFS);
  const p3 = basePicks({buys: {}, daytrade: {watchlist: ["TSLA"], veto: {TSLA: "bad news"}, blacklist: []}});
  assert.equal((await tick(s3, {}, p3, MON("10:00"), px)).events.length, 0, "news veto");
  assert.equal((await tick(s3, {}, basePicks({buys: {}}), MON("11:35"), px)).events.length, 0, "after 11:30");
  assert.ok(daytradeEntry({c: 108, o: 101, pc: 100}, {min_gap: 0.02, max_gap: 0.08}), "+8.00% edge is inside");
});

await check("day trader is ALWAYS flat by the bell — even on a skipped interval", async () => {
  const s = freshState(), tr = {};
  await tick(s, tr, basePicks(), MON("09:31"), ETFS);
  const px = {...ETFS, TSLA: {c: 103, o: 101, pc: 100}};
  await tick(s, tr, basePicks({buys: {}}), MON("10:00"), px);
  assert.equal(s.strategies.daytrade.positions.length, 1);
  const r = await tick(s, tr, basePicks({buys: {}}), MON("15:50"), {...px, TSLA: {c: 104}}, {due: false});
  assert.equal(r.events[0].reason, "flat before the closing bell");
  assert.equal(s.strategies.daytrade.positions.length, 0);
  // a position somehow left overnight is flattened at the very next check
  s.strategies.daytrade.positions.push({id: "x", symbol: "COIN", shares: 1, entry_price: 100, raw_entry_price: 100,
    entry_date: "2026-12-28", target_price: 103, stop_price: 98, last_price: 100});
  const r2 = await tick(s, tr, basePicks({buys: {}}), TUE("09:40"), {...ETFS, COIN: {c: 101}});
  assert.match(r2.events[0].reason, /missed the close/);
});

await check("after the close: closing marks, scorecard row, Nest Egg drift check", async () => {
  const s = freshState(), tr = {};
  await tick(s, tr, basePicks(), MON("09:31"), ETFS);
  const closeAt = MON("16:00");
  const px = Object.fromEntries(Object.entries(ETFS).map(([k, v]) => [k, {...v, t: closeAt}]));
  px.VOO = {c: 700, t: closeAt};                      // VOO soars → drift
  await tick(s, tr, basePicks({buys: {}}), MON("16:05"), px, {due: false});
  const row = s.equity_history["2026-12-28"];
  assert.ok(row && row.benchmark === 10000 && row.longterm > 10000);
  assert.equal(s.last_snapshot, "2026-12-28");
  assert.equal(s.rebalance_due, true);
  const r = await tick(s, tr, basePicks({buys: {}}), TUE("09:40"), {...px, VOO: {c: 700}});
  assert.ok(r.events.some((e) => e.kind === "rebalance"));
  const lt = s.strategies.longterm, total = lt.cash + lt.positions.reduce((a, p) => a + p.shares * p.last_price, 0);
  const vooW = lt.positions.find((p) => p.symbol === "VOO").shares * 700 / total;
  assert.ok(Math.abs(vooW - 0.4) < 0.01, `VOO back to 40% (was ${vooW})`);
});

await check("holiday: a stale SPY print after the close records no fake session", async () => {
  const s = freshState();
  await tick(s, {}, basePicks(), MON("09:31"), ETFS);
  s.equity_history = {};
  const r = await tick(s, {}, basePicks(), TUE("16:05"), {...ETFS, SPY: {c: 600, t: MON("16:00")}}, {due: false});
  assert.equal(s.last_snapshot, "2026-12-29"); assert.equal(Object.keys(s.equity_history).length, 0);
  assert.equal(r.events.length, 0);
});

await check("unitized accounting: topping up the pot moves the record by exactly zero", async () => {
  const st = {cash: 0, units: START, contributed: START, positions: [{symbol: "A", shares: 1, entry_price: 100, raw_entry_price: 100, last_price: 110}]};
  const before = unitEquity(st);
  fund(st, 5000);
  assert.ok(Math.abs(unitEquity(st) - before) < 1e-9);
});

await check("rotation sweeps every item without storing anything", async () => {
  const list = Array.from({length: 45}, (_, i) => "S" + i);
  const seen = new Set();
  for (let page = 0; page < 6; page++) rotate(list, page, 8).forEach((x) => seen.add(x));
  assert.equal(seen.size, 45);
});

console.log("worker");

await check("budget: a quiet mid-day run writes NOTHING to the shared KV and lists nothing", async () => {
  const env = await makeEnv();
  const st = {picks: basePicks({buys: {}}), prices: {...ETFS}, now: MON("09:31")};
  await cronTick(env, MON("09:31"), net(st));            // inception (writes)
  st.now = MON("09:40"); await cronTick(env, MON("09:40"), net(st));   // the day's buy round opens (1 write)
  env.KV.ops.writes = 0; env.KV.ops.lists = 0; env.KV.ops.reads = 0;
  st.now = MON("13:00");
  const r = await cronTick(env, MON("13:00"), net(st));
  assert.equal(env.KV.ops.writes, 0, `writes: ${env.KV.ops.writes}`);
  assert.equal(env.KV.ops.lists, 0);
  assert.ok(env.KV.ops.reads <= 6, `reads: ${env.KV.ops.reads}`);
  assert.ok(st.finnhubCalls <= 24, `quotes: ${st.finnhubCalls}`);
  assert.ok(!r.wrote_state);
});

await check("budget: weekends and overnight cost zero storage operations", async () => {
  const env = await makeEnv(); const st = {picks: basePicks(), prices: ETFS, now: T("2026-12-27T15:00:00Z")};
  await cronTick(env, T("2026-12-27T15:00:00Z"), net(st));      // Sunday
  await cronTick(env, T("2026-12-29T03:00:00Z"), net(st));      // Monday 10pm
  const o = env.KV.ops;
  assert.equal(o.reads + o.writes + o.lists + o.deletes, 0);
  assert.equal(st.finnhubCalls, 0);
});

await check("a full simulated day stays far under the account's daily write budget", async () => {
  const env = await makeEnv();
  const st = {picks: basePicks(), prices: {...ETFS, NVDA: {c: 200}, AMD: {c: 150}, JPM: {c: 300},
             TSLA: {c: 103, o: 101, pc: 100}}, now: null};
  for (let m = 9 * 60; m <= 17 * 60 + 45; m += 5) {
    const hh = String(Math.floor(m / 60)).padStart(2, "0"), mm = String(m % 60).padStart(2, "0");
    st.now = MON(`${hh}:${mm}`);
    if (m >= 16 * 60) for (const p of Object.values(st.prices)) p.t = MON("16:00");
    await cronTick(env, st.now, net(st));
  }
  const w = env.KV.ops.writes;
  assert.ok(w <= 15, `KV writes over a whole trading day: ${w}`);
  assert.equal(env.KV.ops.lists, 0);
  const state = JSON.parse(env.KV.m.get("state"));
  assert.ok(state.equity_history["2026-12-28"], "scorecard recorded");
  assert.equal(state.strategies.daytrade.positions.length, 0, "flat overnight");
  console.log(`      (whole day: ${w} KV writes, ${env.KV.ops.reads} reads, 0 lists)`);
});

await check("interval setting: 15 min → only every third wakeup works", async () => {
  assert.ok(isDue(MON("10:00"), 15) && !isDue(MON("10:05"), 15) && !isDue(MON("10:10"), 15) && isDue(MON("10:15"), 15));
  assert.ok(isDue(MON("10:05"), 5) && isDue(MON("11:00"), 60) && !isDue(MON("11:30"), 60));
  const env = await makeEnv(); await env.KV.put("settings", JSON.stringify({interval_min: 15}));
  const st = {picks: basePicks(), prices: ETFS, now: MON("10:05")};
  env.KV.ops.reads = 0;
  const r = await cronTick(env, MON("10:05"), net(st));
  assert.ok(r.skipped); assert.equal(st.finnhubCalls, 0);
});

await check("settings: PIN required (hashed, never stored plain; tests use a dummy PIN), lockout after 5 misses", async () => {
  const env = await makeEnv(); const f = net({});
  assert.equal((await handle(post("/settings", {pin: "1111", interval_min: 30}), env, f)).status, 403);
  assert.equal((await handle(post("/settings", {pin: "0417", interval_min: 7}), env, f)).status, 400);
  let r = await handle(post("/settings", {pin: "0417", interval_min: 30}), env, f);
  assert.equal(r.status, 200);
  assert.equal((await (await handle(get("/settings"), env, f)).json()).interval_min, 30);
  for (let i = 0; i < 5; i++) await handle(post("/settings", {pin: "0000", interval_min: 10}), env, f);
  r = await handle(post("/settings", {pin: "0417", interval_min: 10}), env, f);
  assert.equal(r.status, 429, "locked out even with the right PIN for a while");
  assert.ok(![...env.KV.m.values()].some((v) => v.includes("0417")), "PIN never stored");
});

await check("notifications: every trade, prefs respected, busy mornings summarised", async () => {
  const env = await makeEnv();
  const st = {picks: basePicks({buys: {}}), prices: {...ETFS, TSLA: {c: 103, o: 101, pc: 100}}, now: MON("09:31")};
  await handle(post("/subscribe", {subscription: await browserSub(), prefs: {daily: false}}), env, net(st));
  await cronTick(env, MON("09:31"), net(st));
  assert.equal(st.pushes.length, 0, "Nest Egg inception muted: daily prefs off");
  st.now = MON("10:00");
  await cronTick(env, MON("10:00"), net(st));
  assert.equal(st.pushes.length, 1, "the Day Trader buy");
  assert.match(st.pushes[0].headers.Authorization, /^vapid t=/);
  const many = composeSignalMessages(Array.from({length: 40}, (_, i) =>
    ({kind: "buy", strategy: "growth", symbol: "S" + i, price: 10, date: "2026-12-28"})));
  assert.equal(many.length, 1); assert.match(many[0].title, /Steady Climber bought 40 stocks/);
});

await check("your own positions: suggested-sell alert once per reason", async () => {
  const env = await makeEnv(); const s = await browserSub();
  const st = {picks: basePicks({buys: {}}), prices: {...ETFS, DDOG: {c: 185}}, now: MON("09:31")};
  await handle(post("/subscribe", {subscription: s, prefs: {daily: false, daytrade: false}, positions: [
    {id: "p1", strategy: "aggressive", symbol: "DDOG", entry_price: 150, target_price: 180, stop_price: 138}]}), env, net(st));
  await cronTick(env, MON("09:31"), net(st));
  assert.equal(st.pushes.filter((p) => p.url === s.endpoint).length, 1, "alert at the first open check");
  st.now = MON("10:00"); await cronTick(env, MON("10:00"), net(st));
  assert.equal(st.pushes.length, 0, "not repeated");
  st.prices.DDOG = {c: 130};                               // now it breaks the stop: new reason
  st.now = MON("10:05"); await cronTick(env, MON("10:05"), net(st));
  assert.equal(st.pushes.length, 1, "a new reason alerts again");
  assert.equal(positionAlert({strategy: "daytrade", symbol: "X", entry_price: 1, deadline: "2026-12-28"}, 1, MON("15:35")).reason, "close");
});

await check("/state is the site's familiar shape; subscriptions validated", async () => {
  const env = await makeEnv(); const st = {picks: basePicks(), prices: ETFS, now: MON("09:31")};
  await cronTick(env, MON("09:31"), net(st));
  const d = await (await handle(get("/state"), env, net(st))).json();
  for (const k of ["daytrade", "aggressive", "growth", "longterm"]) {
    assert.ok(d.strategies[k] && Array.isArray(d.strategies[k].positions) && d.strategies[k].rules);
  }
  assert.equal(d.inception_date, "2026-12-28");
  assert.ok(d.equity_curves && d.benchmark && d.settings.interval_min === 5);
  const sub = await browserSub();
  assert.ok(validSubscription(sub));
  assert.ok(!validSubscription({...sub, endpoint: "https://evil.example.com/x"}));
  assert.equal((await handle(post("/subscribe", {subscription: sub}, "https://evil.example"), env, net(st))).status, 403);
  assert.equal(cleanPositions([{symbol: "BRK.B", entry_price: 400}])[0].symbol, "BRK.B");
  assert.ok(marketOpen(MON("10:00")) && !marketOpen(MON("16:05")));
});

await check("a subscription the browser dropped (410) is deleted", async () => {
  const env = await makeEnv(); const s = await browserSub();
  const st = {picks: basePicks({buys: {}}), prices: {...ETFS, TSLA: {c: 103, o: 101, pc: 100}}, now: MON("09:31"),
              pushStatus: {[s.endpoint]: 410}};
  await handle(post("/subscribe", {subscription: s}), env, net(st));
  await cronTick(env, MON("09:31"), net(st));
  const h = await (await handle(get("/health"), env, net(st))).json();
  assert.equal(h.subscribers, 0);
});

await check("tapping a notification opens that stock: links carry act, strategy, symbol, price", async () => {
  const [buy] = composeSignalMessages([{kind: "buy", strategy: "aggressive", symbol: "NVDA", price: 200.1, target: 240, stop: 184, date: "2026-12-28"}]);
  const u = new URL(buy.url);
  assert.equal(u.searchParams.get("act"), "bought"); assert.equal(u.searchParams.get("sym"), "NVDA");
  assert.equal(u.searchParams.get("s"), "aggressive"); assert.equal(u.searchParams.get("px"), "200.1"); assert.equal(u.hash, "#aggressive");
  const [batch] = composeSignalMessages(Array.from({length: 5}, (_, i) => ({kind: "buy", strategy: "growth", symbol: "S" + i, price: 10, date: "2026-12-28"})));
  assert.equal(new URL(batch.url).searchParams.get("act"), "batch");
  assert.equal(new URL(batch.url).searchParams.get("syms"), "S0,S1,S2,S3,S4");
  const [sold] = composeSignalMessages([{kind: "sell", strategy: "daytrade", symbol: "TSLA", price: 106, pnl_pct: 2.9, date: "2026-12-28"}]);
  assert.equal(new URL(sold.url).searchParams.get("act"), "sold");
});

await check("the machine sells a stock you track → YOU get 'sell yours', others get the generic note", async () => {
  const env = await makeEnv();
  const st = {picks: basePicks({buys: {aggressive: [{symbol: "NVDA", thesis: "t"}], growth: []}}), prices: {...ETFS, NVDA: {c: 200}}, now: MON("09:31")};
  const a = await browserSub(), b = await browserSub();
  await handle(post("/subscribe", {subscription: a, prefs: {mine: true, daily: false, daytrade: false},
    positions: [{id: "mine-nvda", strategy: "aggressive", symbol: "NVDA", entry_price: 199, target_price: 240, stop_price: 150}]}), env, net(st));
  await handle(post("/subscribe", {subscription: b, prefs: {mine: true, daily: true, daytrade: false}}), env, net(st));
  await cronTick(env, MON("09:31"), net(st));
  st.now = MON("09:35"); await cronTick(env, MON("09:35"), net(st));
  st.prices.NVDA = {c: 180}; st.now = MON("10:00");           // machine's stop (−8% from 200) trips; yours (150) has not
  await cronTick(env, MON("10:00"), net(st));
  const toA = st.pushes.filter((p) => p.url === a.endpoint).length, toB = st.pushes.filter((p) => p.url === b.endpoint).length;
  assert.equal(toA, 1, "you: one personal 'sell yours'"); assert.equal(toB, 1, "others: the generic sell");
  const al = JSON.parse(env.KV.m.get("alerted"));
  assert.ok(Object.values(al).some((m) => m["mine-nvda"] === "model-sell"), "remembered, so you are not told twice");
  st.now = MON("10:05"); await cronTick(env, MON("10:05"), net(st));
  assert.equal(st.pushes.filter((p) => p.url === a.endpoint).length, 0, "no repeat");
});

await check("profiles: first + last name sign-in, same profile whatever the spelling/case", async () => {
  assert.equal(profileId("Jaren", "Ells"), "jaren.ells");
  assert.equal(profileId("  jaren ", "ELLS"), "jaren.ells");
  assert.equal(profileId("José", "O'Brien"), "jose.obrien");
  assert.equal(profileId("Jaren", ""), null);
  const env = await makeEnv(), st = {picks: basePicks(), prices: {...ETFS}, now: MON("08:00")};
  let r = await handle(post("/profile", {first: "Jaren", last: "Ells"}), env, net(st));
  let j = await r.json();
  assert.equal(j.created, true); assert.equal(j.profile.first, "Jaren"); assert.deepEqual(j.profile.positions, []);
  const writes = env.KV.writes;
  r = await handle(post("/profile", {first: "jaren", last: "ells"}), env, net(st)); j = await r.json();
  assert.equal(j.created, false); assert.equal(j.profile.first, "Jaren", "keeps the original spelling");
  assert.equal(env.KV.writes, writes, "signing in again writes nothing");
  await handle(post("/profile/save", {first: "Jaren", last: "Ells", positions: [{id: "p1", strategy: "aggressive", symbol: "NVDA", entry_price: 200}],
                                      closed: [{id: "c1", strategy: "growth", symbol: "KO", entry_price: 60, exit_price: 63, pnl_pct: 5}]}), env, net(st));
  j = await (await handle(post("/profile", {first: "Jaren", last: "Ells"}), env, net(st))).json();   // another device
  assert.equal(j.profile.positions[0].symbol, "NVDA"); assert.equal(j.profile.closed[0].symbol, "KO");
  const w2 = env.KV.writes;
  await handle(post("/profile/save", {first: "Jaren", last: "Ells", positions: j.profile.positions}), env, net(st));
  assert.equal(env.KV.writes, w2, "saving unchanged data writes nothing");
  assert.equal((await handle(post("/profile", {first: "", last: "x"}), env, net(st))).status, 400);
  assert.ok(!(await (await handle(new Request("https://w/state"), env, net(st))).text()).includes("Ells"), "names never in public state");
});

await check("personalize() helper still formats (unused: notifications carry no name)", async () => {
  assert.equal(personalize({title: "🔴 Sell your NVDA"}, "Jaren").title, "🔴 Jaren, sell your NVDA");
  assert.equal(personalize({title: "🟢 Suggested buy: NVDA"}, "Jaren").title, "🟢 Jaren, suggested buy: NVDA");
  assert.equal(personalize({title: "🔔 Alerts are on"}, null).title, "🔔 Alerts are on");
});

await check("your stock's sell goes to YOUR devices only (both of them), never to another profile", async () => {
  const env = await makeEnv();
  const st = {picks: basePicks({buys: {aggressive: [{symbol: "NVDA", thesis: "t"}], growth: []}}), prices: {...ETFS, NVDA: {c: 200}}, now: MON("09:31")};
  await handle(post("/profile", {first: "Jaren", last: "Ells"}), env, net(st));
  await handle(post("/profile/save", {first: "Jaren", last: "Ells", prefs: {mine: true, daily: false, daytrade: false},
    positions: [{id: "mine-nvda", strategy: "aggressive", symbol: "NVDA", entry_price: 199, target_price: 300, stop_price: 100}]}), env, net(st));
  await handle(post("/profile", {first: "Sam", last: "Lee"}), env, net(st));
  const phone = await browserSub(), ipad = await browserSub(), sam = await browserSub();
  const prof = (f, l) => ({first: f, last: l});
  await handle(post("/subscribe", {subscription: phone, profile: prof("Jaren", "Ells"), prefs: {mine: true, daily: false, daytrade: false}}), env, net(st));
  await handle(post("/subscribe", {subscription: ipad, profile: prof("jaren", "ells")}), env, net(st));
  await handle(post("/subscribe", {subscription: sam, profile: prof("Sam", "Lee"), prefs: {mine: true, daily: false, daytrade: false}}), env, net(st));
  assert.equal((await handle(post("/subscribe", {subscription: await browserSub(), profile: prof("No", "Body")}), env, net(st))).status, 400);
  await cronTick(env, MON("09:31"), net(st));
  st.now = MON("09:35"); await cronTick(env, MON("09:35"), net(st));
  st.pushes = []; st.prices.NVDA = {c: 180}; st.now = MON("10:00");      // the machine's −8% stop trips
  await cronTick(env, MON("10:00"), net(st));
  const to = (s) => st.pushes.filter((p) => p.url === s.endpoint).length;
  assert.equal(to(phone), 1); assert.equal(to(ipad), 1, "both of your devices"); assert.equal(to(sam), 0, "not Sam");
  const al = JSON.parse(env.KV.m.get("alerted"));
  assert.equal(al["jaren.ells"]["mine-nvda"], "model-sell", "remembered once, for the person");
  st.pushes = []; st.now = MON("10:05"); await cronTick(env, MON("10:05"), net(st));
  assert.equal(st.pushes.length, 0, "no repeat");
});

await check("a personal message that has to wait in the queue still only reaches its owner", async () => {
  const env = await makeEnv(), st = {picks: basePicks(), prices: {...ETFS}, now: MON("10:00")};
  await handle(post("/profile", {first: "Jaren", last: "Ells"}), env, net(st));
  await handle(post("/profile", {first: "Sam", last: "Lee"}), env, net(st));
  const me = await browserSub(), sam = await browserSub();
  await handle(post("/subscribe", {subscription: me, profile: {first: "Jaren", last: "Ells"}, prefs: {mine: true, daily: true, daytrade: true}}), env, net(st));
  await handle(post("/subscribe", {subscription: sam, profile: {first: "Sam", last: "Lee"}, prefs: {mine: true, daily: true, daytrade: true}}), env, net(st));
  const state = freshState(); state.inception_date = "2026-12-28"; state.last_snapshot = "2026-12-28";
  state.outbox = [{owner: "jaren.ells", pos: "p9", strategy: "growth", title: "🔴 Sell your KO", body: "b", tag: "mine-p9", url: SITE}];
  env.KV.m.set("state", JSON.stringify(state));
  await cronTick(env, MON("10:00"), net(st));
  assert.equal(st.pushes.filter((p) => p.url === me.endpoint).length, 1);
  assert.equal(st.pushes.filter((p) => p.url === sam.endpoint).length, 0, "the old bug: it used to go to everyone");
});

await check("notification times are Pacific", async () => {
  assert.equal(ptTime("09:35"), "6:35 AM"); assert.equal(ptTime("15:50"), "12:50 PM"); assert.equal(ptTime("13:05"), "10:05 AM");
  const [m] = composeSignalMessages([{kind: "buy", strategy: "aggressive", symbol: "NVDA", price: 200, time: "09:35", target: 240, stop: 184, date: "2026-12-28"}]);
  assert.ok(m.body.includes("6:35 AM Pacific"), m.body); assert.ok(!m.body.includes("New York"));
});

await check("buys bundled every hour; sells still immediate; summary once, then cleared", async () => {
  const env = await makeEnv();
  const st = {picks: basePicks({buys: {aggressive: [{symbol: "NVDA", thesis: "t"}, {symbol: "AMD", thesis: "t"}], growth: [{symbol: "KO", thesis: "t"}]}}),
              prices: {...ETFS, NVDA: {c: 200}, AMD: {c: 100}, KO: {c: 60}}, now: MON("09:31")};
  await handle(post("/profile", {first: "Jaren", last: "Ells"}), env, net(st));
  await handle(post("/profile/save", {first: "Jaren", last: "Ells", prefs: {mine: true, daily: true, daytrade: true, buy_every: 60}}), env, net(st));
  const me = await browserSub();
  await handle(post("/subscribe", {subscription: me, profile: {first: "Jaren", last: "Ells"}}), env, net(st));
  await cronTick(env, MON("09:31"), net(st));                         // Nest Egg's first buys → bundled
  st.pushes = []; st.now = MON("09:35"); await cronTick(env, MON("09:35"), net(st));
  assert.equal(st.pushes.length, 0, "no buy notifications yet");
  let q = JSON.parse(env.KV.m.get("state")).buyq["jaren.ells"];
  assert.deepEqual(q.items.aggressive.sort(), ["AMD", "NVDA"]); assert.deepEqual(q.items.growth, ["KO"]);
  st.prices.AMD = {c: 90}; st.now = MON("10:00"); await cronTick(env, MON("10:00"), net(st));   // −10%: the machine sells AMD
  assert.equal(st.pushes.length, 1, "the sell came through right away");
  st.pushes = []; st.now = MON("10:30"); await cronTick(env, MON("10:30"), net(st));
  assert.equal(st.pushes.length, 1, "one summary after the hour");
  assert.ok(!JSON.parse(env.KV.m.get("state")).buyq, "queue cleared");
  st.pushes = []; st.now = MON("10:35"); await cronTick(env, MON("10:35"), net(st));
  assert.equal(st.pushes.length, 0, "not sent twice");
});

await check("Day Trader buys can stay immediate while other buys are bundled", async () => {
  const env = await makeEnv();
  const st = {picks: basePicks(), prices: {...ETFS, TSLA: {c: 104, o: 101, pc: 100}}, now: MON("09:31")};
  await handle(post("/profile", {first: "Jaren", last: "Ells"}), env, net(st));
  await handle(post("/profile/save", {first: "Jaren", last: "Ells", prefs: {mine: true, daily: false, daytrade: true, buy_every: 390, dt_buys_now: true}}), env, net(st));
  const me = await browserSub();
  await handle(post("/subscribe", {subscription: me, profile: {first: "Jaren", last: "Ells"}}), env, net(st));
  await cronTick(env, MON("09:31"), net(st));
  st.pushes = []; st.now = MON("09:40"); const r = await cronTick(env, MON("09:40"), net(st));
  const dtBuys = r.events;
  assert.ok(dtBuys >= 1, "the day trader bought");
  assert.equal(st.pushes.length, 1, "and you heard right away");
  const s2 = JSON.parse(env.KV.m.get("state"));
  assert.ok(!s2.buyq || !s2.buyq["jaren.ells"] || !s2.buyq["jaren.ells"].items.daytrade, "not bundled");
});

await check("once-a-day buys arrive after the close; buy_every values are validated", async () => {
  const env = await makeEnv();
  const st = {picks: basePicks({buys: {aggressive: [{symbol: "NVDA", thesis: "t"}], growth: []}}), prices: {...ETFS, NVDA: {c: 200}}, now: MON("09:31")};
  await handle(post("/profile", {first: "Jaren", last: "Ells"}), env, net(st));
  let j = await (await handle(post("/profile/save", {first: "Jaren", last: "Ells", prefs: {buy_every: 45}}), env, net(st))).json();
  assert.equal(j.profile.prefs.buy_every, 0, "45 is not an option → right away");
  await handle(post("/profile/save", {first: "Jaren", last: "Ells", prefs: {mine: true, daily: true, daytrade: false, buy_every: 390}}), env, net(st));
  const me = await browserSub();
  await handle(post("/subscribe", {subscription: me, profile: {first: "Jaren", last: "Ells"}}), env, net(st));
  for (const t of ["09:31", "09:35", "11:00", "15:00"]) { st.now = MON(t); await cronTick(env, MON(t), net(st)); }
  assert.equal(st.pushes.length, 0, "nothing during the day");
  st.now = MON("16:05"); await cronTick(env, MON("16:05"), net(st));
  assert.equal(st.pushes.length, 1, "one summary after the close");
});

await check("summary text and link: every strategy's buys, opens Evaluation highlighted", async () => {
  const m = buyDigest({since: "2026-12-28T14:35:00Z", items: {aggressive: ["A", "B", "C", "D", "E", "F", "G"], growth: ["KO"]}});
  assert.equal(m.title, "🟢 8 new buys since 6:35 AM");
  assert.ok(m.body.startsWith("Fast Mover: A, B, C, D, E +2 · Steady Climber: KO"), m.body);
  const u = new URL(m.url);
  assert.equal(u.searchParams.get("view"), "eval"); assert.equal(u.searchParams.get("buys"), "aggressive:A,B,C,D,E,F,G;growth:KO");
  assert.equal(buyDigest({since: "2026-12-28T14:35:00Z", items: {}}), null);
});

console.log(fails ? `\n${fails} FAILURES` : "\nALL ENGINE + WORKER TESTS PASSED");
process.exit(fails ? 1 : 0);
