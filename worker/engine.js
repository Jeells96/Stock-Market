// The live paper-trading engine. Runs inside the Cloudflare Worker cron, so
// unlike the old GitHub-Actions engine it actually wakes on time: stops and
// targets fill near their trigger instead of at a far-off close, the Day
// Trader is always flat by the bell, and every trade happens at a real quoted
// price with its exact time.
//
// Nightly research (GitHub, scripts/research.py) decides WHAT qualifies and
// publishes data/picks.json; this engine decides WHEN, at live prices.
//
// Rules shared with the site: every suggestion is a purchase (one share of
// every qualifying name; the Nest Egg holds a fixed allocation), sells are
// booked only when a rule fires, and each pot is unitized so new money added
// to fund more recommendations never flatters the published percentage.

import {nyParts, hm, OPEN, CLOSE, addDays, r2, r4} from "./clock.js";

export const START = 10000;
export const KEYS = ["daytrade", "aggressive", "growth", "longterm"];
export const NAMES = {daytrade: "Day Trader", aggressive: "Fast Mover", growth: "Steady Climber", longterm: "Nest Egg"};
const ICONS = {daytrade: "⚡", aggressive: "🚀", growth: "📈", longterm: "🏛️"};
// modeled slippage per fill — commissions are $0 at modern brokers, so the
// spread is the one real friction; momentum names pay double
const SLIP = {daytrade: 0.0010, aggressive: 0.0005, growth: 0.0005, longterm: 0.0005};
export const DEFAULT_RULES = {
  daytrade: {target_pct: 0.03, stop_pct: 0.02, be_trigger: 0.015, min_gap: 0.02, max_gap: 0.08,
             entry_after: "09:35", entry_cutoff: "11:30", flat_at: "15:50", tape_filter: -0.01},
  aggressive: {target_pct: 0.20, stop_pct: 0.08, be_trigger: 0.10, max_hold_days: 21},
  growth: {target_pct: 0.15, stop_pct: 0.10, be_trigger: null, max_hold_days: null},
  longterm: {allocation: {VOO: 0.40, QQQ: 0.20, SCHD: 0.20, VXUS: 0.10, BND: 0.10}, drift: 0.05},
};
const COOLDOWN_DAYS = 7;
const BUYS_PER_TICK = 8, WATCH_PER_TICK = 8, EXTRA_PER_TICK = 6, EXIT_RESERVE = 4;
const EPS = 1e-9;

export function freshState() {
  // One-share strategies start EMPTY and put in exactly what each pick costs,
  // so their % measures what the picks earned on the money actually invested —
  // not a $10,000 pot that is 97% idle cash. The Nest Egg is fully invested in
  // its fixed mix from day one, so it starts with the full $10,000.
  const strategies = {};
  for (const k of KEYS) {
    const pot = k === "longterm" ? START : 0;
    strategies[k] = {cash: pot, units: pot, contributed: pot, positions: [], cooldown: {},
                     tally: {n: 0, wins: 0, gross_win: 0, gross_loss: 0}};
  }
  return {version: 2, created: new Date().toISOString(), inception_date: null, strategies,
          benchmark: {symbol: "SPY", shares: null, start_px: null, last_px: null},
          equity_history: {}, last_snapshot: null, rebalance_due: false,
          round: {version: null, done: {aggressive: [], growth: []}},
          dt: {date: null, traded: []}, outbox: [], last_tick: null};
}

export function rulesFrom(picks) {
  const out = {};
  for (const k of KEYS) out[k] = {...DEFAULT_RULES[k], ...((picks && picks.rules && picks.rules[k]) || {})};
  return out;
}

// ------------------------------------------------------------- accounting

function rawEquity(st) {
  return st.cash + st.positions.reduce((s, p) => s + p.shares * (p.last_price ?? p.raw_entry_price), 0);
}

export function unitEquity(st) {
  const u = st.units || 0;
  return u > 0 ? rawEquity(st) / u * START : START;   // nothing invested yet = flat
}

/** Add exactly `need` dollars, issuing units at the current unit price — the
 *  contribution itself moves the published return by exactly zero. */
export function fund(st, need) {
  const eq = rawEquity(st), u = st.units || 0;
  const px = u > 0 && eq > 0 ? eq / u : 1;
  st.units = u + need / px;
  st.contributed = (st.contributed || 0) + need;
  st.cash += need;
}

// ------------------------------------------------------------- trades

function quoteDay(q) { return q && q.t ? nyParts(new Date(q.t * 1000)) : null; }

function markQuote(pos, q) {
  pos.last_price = q.c;
  const d = quoteDay(q);
  if (d) { pos.px_date = d.date; pos.px_mins = d.mins; }
}

function openPosition(state, key, sym, q, shares, rules, ny, thesis) {
  const st = state.strategies[key], r = rules[key];
  const fill = q.c * (1 + SLIP[key]);
  const cost = fill * shares;
  if (st.cash < cost - EPS) fund(st, cost - st.cash);
  st.cash -= cost;
  const pos = {
    id: `${key}:${sym}:${ny.date}:${ny.hhmm}`, symbol: sym, shares,
    entry_price: r4(fill), raw_entry_price: r4(q.c), entry_date: ny.date, entry_time: ny.hhmm,
    target_price: r.target_pct ? r4(q.c * (1 + r.target_pct)) : null,
    stop_price: r.stop_pct ? r4(q.c * (1 - r.stop_pct)) : null,
    be_locked: false,
    hold_until: r.max_hold_days ? addDays(ny.date, r.max_hold_days) : null,
    thesis: thesis || "", last_price: q.c,
  };
  markQuote(pos, q);
  st.positions.push(pos);
  return {kind: "buy", strategy: key, symbol: sym, price: r2(q.c), date: ny.date, time: ny.hhmm,
          target: r2(pos.target_price), stop: r2(pos.stop_price)};
}

function closePosition(state, trades, key, pos, px, reason, ny) {
  const st = state.strategies[key];
  const fill = px * (1 - SLIP[key]);
  st.cash += pos.shares * fill;
  st.positions = st.positions.filter((p) => p !== pos);
  const pnl = (fill / pos.entry_price - 1) * 100;
  const t = st.tally;
  t.n++;
  if (pnl > 0) { t.wins++; t.gross_win += pnl; } else t.gross_loss += -pnl;
  if (key === "aggressive" || key === "growth") st.cooldown[pos.symbol] = ny.date;
  const rec = {id: `${pos.id}>${ny.date}:${ny.hhmm}`, symbol: pos.symbol, shares: pos.shares,
               entry_date: pos.entry_date, entry_time: pos.entry_time, entry_price: pos.entry_price,
               exit_date: ny.date, exit_time: ny.hhmm, exit_price: r4(fill), raw_exit_price: r4(px),
               pnl_pct: r2(pnl), reason};
  (trades[key] ||= []).push(rec);
  if (trades[key].length > 120) trades[key] = trades[key].slice(-120);
  trades._changed = true;
  return {kind: "sell", strategy: key, symbol: pos.symbol, price: r2(px), date: ny.date, time: ny.hhmm,
          pnl_pct: r2(pnl), reason};
}

/** Does a rule say sell, given this quote? Also ratchets breakeven stops. */
export function exitReason(key, pos, q, rules, ny, picks) {
  const r = rules[key], px = q.c;
  if (r.be_trigger && !pos.be_locked && px >= pos.raw_entry_price * (1 + r.be_trigger)) {
    pos.stop_price = pos.raw_entry_price;            // a winner may never become a loser
    pos.be_locked = true;
  }
  if (pos.stop_price && px <= pos.stop_price + EPS) return pos.be_locked ? "breakeven stop" : "stop loss";
  if (pos.target_price && px >= pos.target_price - EPS) return `profit target +${Math.round(r.target_pct * 1000) / 10}%`;
  if (key === "daytrade") {
    if (pos.entry_date < ny.date) return "missed the close — flattened at the next check";
    if (ny.mins >= hm(r.flat_at)) return "flat before the closing bell";
  }
  if (pos.hold_until && ny.date >= pos.hold_until) return "holding time up";
  const flag = picks && picks.exits && picks.exits[key] && picks.exits[key][pos.symbol];
  if (flag) return flag;
  return null;
}

/** The Day Trader's entry test — the very same rule the website shows live,
 *  so a green card there is a stock this buys at its next check. */
export function daytradeEntry(q, r, eps = EPS) {
  if (!q || !(q.c > 0) || !(q.pc > 0)) return false;
  const gap = q.c / q.pc - 1;
  if (gap < r.min_gap - eps || gap > r.max_gap + eps) return false;
  return q.o > 0 ? q.c > q.o : true;
}

// ------------------------------------------------------------- the tick

/** A cyclic window: run N looks at items [N*size, N*size+size) of the list,
 *  wrapping around. Rotation comes from the clock instead of stored memory, so
 *  sweeping a long list costs no storage writes on the shared account. */
export function rotate(list, page, size) {
  if (list.length <= size) return list.slice();
  const start = ((page * size) % list.length + list.length) % list.length;
  return [...list.slice(start), ...list.slice(0, start)].slice(0, size);
}

/**
 * One engine pass. `quote(sym)` returns a Finnhub-style quote or null and is
 * only called within `budget.left`. `due` is false on the in-between wakeups
 * of a slower user-chosen interval: those still do the must-not-miss work
 * (flattening day trades before the bell, the after-close scorecard).
 * Returns {events, quotes}.
 */
export async function runTick({state, trades, picks, now, quote, budget, due = true, extraSymbols = [], page = 0}) {
  const ny = nyParts(now);
  const rules = rulesFrom(picks);
  const events = [], quotes = {};
  // `dirty` = something worth persisting happened. Plain price marks are NOT
  // saved between runs: KV writes are an account-wide budget (1,000/day on the
  // free plan) shared with the owner's other sites.
  let dirty = false;
  const touch = () => { dirty = true; };
  if (ny.weekend) return {events, quotes, dirty};
  if (state.dt.date !== ny.date) { state.dt = {date: ny.date, traded: []}; touch(); }
  const open = ny.mins >= OPEN && ny.mins < CLOSE;
  const all = () => KEYS.flatMap((k) => state.strategies[k].positions.map((p) => [k, p]));

  async function q(sym) {
    if (sym in quotes) return quotes[sym];
    if (budget.left <= 0) return null;
    budget.left--;
    let res = null;
    try { res = await quote(sym); } catch (e) { res = null; }
    quotes[sym] = res && res.c > 0 ? res : null;
    return quotes[sym];
  }

  // ---- must-run: never let a day trade see tomorrow -----------------------
  const dt = state.strategies.daytrade;
  const flatNow = ny.mins >= hm(rules.daytrade.flat_at);
  if (dt.positions.length && (flatNow || dt.positions.some((p) => p.entry_date < ny.date))) {
    for (const p of [...dt.positions]) {
      const qq = await q(p.symbol);
      if (qq) markQuote(p, qq);
      const px = qq ? qq.c : p.last_price;
      const why = p.entry_date < ny.date ? "missed the close — flattened at the next check" : "flat before the closing bell";
      if (px) events.push(closePosition(state, trades, "daytrade", p, px, why, ny));
    }
  }

  // ---- inception: the benchmark and the Nest Egg start on the first open --
  if (open && due && !state.inception_date && ny.mins >= hm("09:31")) {
    const spy = await q("SPY");
    const alloc = rules.longterm.allocation;
    const etf = {};
    for (const s of Object.keys(alloc)) etf[s] = await q(s);
    if (spy && Object.values(etf).every(Boolean)) {
      state.inception_date = ny.date;
      state.benchmark = {symbol: "SPY", shares: START / spy.c, start_px: spy.c, last_px: spy.c};
      const lt = state.strategies.longterm;
      for (const [s, w] of Object.entries(alloc)) {
        const fill = etf[s].c * (1 + SLIP.longterm);
        const shares = (START * w) / fill;
        events.push(openPosition(state, "longterm", s, etf[s], shares, rules, ny, `Fixed allocation: ${Math.round(w * 100)}% of the pot`));
      }
      lt.cash = Math.max(0, lt.cash);
      touch();
    }
  }

  if (open && due && state.inception_date) {
    const spy = await q("SPY");
    if (spy) state.benchmark.last_px = spy.c;
    const tapeOk = !spy || !(spy.pc > 0) || (spy.c / spy.pc - 1) > rules.daytrade.tape_filter;

    // ---- Nest Egg rebalance, flagged by last night's scorecard ------------
    if (state.rebalance_due) {
      const lt = state.strategies.longterm, alloc = rules.longterm.allocation;
      const qs = {};
      for (const s of Object.keys(alloc)) qs[s] = await q(s);
      if (Object.values(qs).every(Boolean)) {
        for (const p of lt.positions) if (qs[p.symbol]) markQuote(p, qs[p.symbol]);
        const total = rawEquity(lt);
        for (const [s, w] of Object.entries(alloc)) {
          const p = lt.positions.find((x) => x.symbol === s);
          const px = qs[s].c, want = total * w / px, have = p ? p.shares : 0, diff = want - have;
          if (Math.abs(diff * px) < 1) continue;
          const fill = diff > 0 ? px * (1 + SLIP.longterm) : px * (1 - SLIP.longterm);
          lt.cash -= diff * fill;
          if (p) p.shares = want;
        }
        state.rebalance_due = false;
        touch();
        events.push({kind: "rebalance", strategy: "longterm", symbol: "Nest Egg", date: ny.date, time: ny.hhmm});
      }
    }

    // ---- exits first: every held position the budget can reach -----------
    const flagged = all().filter(([k, p]) => picks?.exits?.[k]?.[p.symbol]);
    const dtHeld = state.strategies.daytrade.positions.map((p) => ["daytrade", p]);
    const pool = all().filter(([k]) => k !== "daytrade" && k !== "longterm")
      .sort((a, b) => a[1].id.localeCompare(b[1].id));
    const room = Math.max(0, budget.left - dtHeld.length - flagged.length - EXIT_RESERVE);
    const rest = rotate(pool, page, Math.max(room, 1));
    const seenPos = new Set();
    for (const [k, p] of [...dtHeld, ...flagged, ...rest]) {
      if (seenPos.has(p)) continue;
      seenPos.add(p);
      const qq = await q(p.symbol);
      if (!qq) continue;
      markQuote(p, qq);
      const why = exitReason(k, p, qq, rules, ny, picks);
      if (why) events.push(closePosition(state, trades, k, p, qq.c, why, ny));
      if (budget.left <= EXIT_RESERVE) break;            // keep room for buys
    }
    // the Nest Egg is marked when cheap, never traded on stops
    for (const p of state.strategies.longterm.positions) if (quotes[p.symbol]) markQuote(p, quotes[p.symbol]);

    // ---- last night's picks: one share of each, at the live price ---------
    const fresh = picks && picks.generated_at_utc &&
      (now.getTime() - Date.parse(picks.generated_at_utc)) < 4 * 86400000;
    if (fresh && ny.mins >= hm("09:35")) {
      if (state.round.version !== picks.generated_at_utc)
        { state.round = {version: picks.generated_at_utc, done: {aggressive: [], growth: []}}; touch(); }
      let bought = 0;
      for (const key of ["aggressive", "growth"]) {
        const st = state.strategies[key];
        const cutoff = addDays(ny.date, -COOLDOWN_DAYS);
        for (const s of Object.keys(st.cooldown)) if (st.cooldown[s] < cutoff) delete st.cooldown[s];
        for (const pick of (picks.buys && picks.buys[key]) || []) {
          if (bought >= BUYS_PER_TICK || budget.left <= 0) break;
          const sym = pick.symbol;
          if (st.positions.some((p) => p.symbol === sym) || st.cooldown[sym] || state.round.done[key].includes(sym)) continue;
          const qq = await q(sym);
          if (!qq) continue;
          events.push(openPosition(state, key, sym, qq, 1, rules, ny, pick.thesis));
          state.round.done[key].push(sym);
          bought++;
        }
      }
    }

    // ---- the Day Trader's morning sweep -----------------------------------
    const r = rules.daytrade;
    if (tapeOk && ny.mins >= hm(r.entry_after) && ny.mins < hm(r.entry_cutoff)) {
      const veto = (picks && picks.daytrade && picks.daytrade.veto) || {};
      const bench = new Set((picks && picks.daytrade && picks.daytrade.blacklist) || []);
      const held = new Set(state.strategies.daytrade.positions.map((p) => p.symbol));
      const eligible = ((picks && picks.daytrade && picks.daytrade.watchlist) || [])
        .filter((s) => !held.has(s) && !state.dt.traded.includes(s) && !veto[s] && !bench.has(s));
      const list = rotate(eligible, page, Math.min(WATCH_PER_TICK, Math.max(budget.left - 2, 0)));
      for (const sym of list) {
        const qq = await q(sym);
        if (!qq) continue;
        const qd = quoteDay(qq);
        if (!qd || qd.date !== ny.date) continue;           // stale print: never trade on it
        if (daytradeEntry(qq, r)) {
          events.push(openPosition(state, "daytrade", sym, qq, 1, rules, ny,
            `Up ${((qq.c / qq.pc - 1) * 100).toFixed(1)}% on the day at ${ny.hhmm} and holding above its open. ` +
            `Out at +${r.target_pct * 100}%, −${r.stop_pct * 100}%, or before the closing bell.`));
          state.dt.traded.push(sym);
        }
      }
    }

    // ---- quotes for the user's own tracked positions (alerts) -------------
    for (const sym of extraSymbols.slice(0, EXTRA_PER_TICK)) await q(sym);
  }

  // ---- after the close: true closing marks, then the day's scorecard ------
  if (!open && ny.mins >= CLOSE + 2 && state.inception_date && state.last_snapshot !== ny.date
      && ny.date >= state.inception_date) {
    const spy = await q("SPY");
    const spyDay = quoteDay(spy);
    if (spy && spyDay && spyDay.date !== ny.date) {
      state.last_snapshot = ny.date;                       // market holiday: nothing traded
      touch();
    } else {
      if (spy) state.benchmark.last_px = spy.c;
      const stale = all().filter(([, p]) => !(p.px_date === ny.date && (p.px_mins ?? 0) >= CLOSE - 1));
      for (const [, p] of stale) {
        const qq = await q(p.symbol);
        if (qq) { markQuote(p, qq); touch(); }             // closing marks DO persist
        if (budget.left <= 0) break;
      }
      const left = all().filter(([, p]) => !(p.px_date === ny.date && (p.px_mins ?? 0) >= CLOSE - 1)).length;
      if (left === 0 || ny.mins >= hm("17:30")) {
        const row = {};
        for (const k of KEYS) row[k] = r2(unitEquity(state.strategies[k]));
        const b = state.benchmark;
        row.benchmark = b.shares && b.last_px ? r2(b.shares * b.last_px) : null;
        state.equity_history[ny.date] = row;
        state.last_snapshot = ny.date;
        touch();
        // Nest Egg drift check → rebalance at the next open
        const lt = state.strategies.longterm, total = rawEquity(lt), alloc = rules.longterm.allocation;
        if (total > 0 && lt.positions.length) {
          state.rebalance_due = lt.positions.some((p) =>
            Math.abs((p.shares * p.last_price) / total - (alloc[p.symbol] || 0)) >= rules.longterm.drift);
        }
      }
    }
  }
  if (events.length) touch();
  if (dirty) state.last_tick = now.toISOString();
  return {events, quotes, dirty};
}

// ------------------------------------------------------------- site payload

function maxDrawdown(series) {
  let peak = -Infinity, dd = 0;
  for (const v of series) { if (v == null) continue; peak = Math.max(peak, v); if (peak > 0) dd = Math.min(dd, (v / peak - 1) * 100); }
  return r2(dd);
}

/** The website's data, in the same shape the site has always read. */
export function buildPayload(state, trades, picks, settings, now = new Date()) {
  const ny = nyParts(now);
  const rules = rulesFrom(picks);
  const dates = Object.keys(state.equity_history).sort();
  const curves = {dates};
  for (const k of [...KEYS, "benchmark"]) curves[k] = dates.map((d) => state.equity_history[d][k] ?? null);
  const b = state.benchmark;
  const benchEq = b.shares && b.last_px ? b.shares * b.last_px : START;
  const strategies = {};
  for (const k of KEYS) {
    const st = state.strategies[k];
    const eq = unitEquity(st);
    const closed = trades[k] || [];
    const t = st.tally;
    strategies[k] = {
      key: k, label: NAMES[k], icon: ICONS[k],
      equity: r2(eq), cash: r2(st.cash), invested: r2(st.contributed),
      unit_scale: st.units > 0 ? START / st.units : null,   // null = nothing invested yet
      total_return_pct: r2((eq / START - 1) * 100),
      vs_spy_pct: r2((eq / START - 1) * 100 - (benchEq / START - 1) * 100),
      max_drawdown_pct: maxDrawdown(curves[k]),
      closed_trades: t.n,
      win_rate_pct: t.n ? r2(t.wins / t.n * 100) : null,
      profit_factor: t.gross_loss > 0 ? r2(t.gross_win / t.gross_loss) : null,
      positions: st.positions.map((p) => ({
        symbol: p.symbol, name: p.symbol, shares: r4(p.shares),
        entry_date: p.entry_date, entry_time: p.entry_time, entry_price: r2(p.entry_price),
        current_price: r2(p.last_price), current_value: r2(p.shares * p.last_price),
        pnl_pct: r2((p.last_price / p.entry_price - 1) * 100),
        target_price: r2(p.target_price), stop_price: r2(p.stop_price), be_locked: !!p.be_locked,
        hold_until: p.hold_until, thesis: p.thesis, is_new: p.entry_date === ny.date,
      })),
      recent_trades: closed.slice(-60).reverse(),           // the app's "every call" list
      rules: rules[k],
    };
  }
  return {
    version: 2, engine: "cloudflare-worker",
    generated_at_utc: now.toISOString(), last_tick: state.last_tick,
    as_of_date: state.last_snapshot || state.inception_date || ny.date,
    inception_date: state.inception_date, starting_capital: START,
    benchmark: {symbol: "SPY", equity: r2(benchEq), total_return_pct: r2((benchEq / START - 1) * 100)},
    strategies, equity_curves: curves,
    tuning: (picks && picks.tuning) || {}, picks_generated_at: picks && picks.generated_at_utc,
    settings: {interval_min: settings.interval_min},
  };
}
