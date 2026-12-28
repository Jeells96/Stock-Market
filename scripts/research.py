#!/usr/bin/env python3
"""Nightly research + archive + weekly self-tuning for the live engine.

The live trading engine now runs in the Cloudflare Worker (worker/engine.js):
it buys, sells, flattens and keeps the scorecard at real quoted prices every
few minutes. This script does the slow, once-a-day thinking it can't fit in a
free-plan worker run, and keeps the public git record:

  python3 scripts/research.py           nightly: rank → data/picks.json (site
                                        boards) + data/picks-core.json (what
                                        the worker reads), then archive
  python3 scripts/research.py --archive only pull the worker's record into git
  python3 scripts/research.py --tune    weekly self-tuning from real trades

Deliberately lean so it can never time out again: Finnhub only (Yahoo and
Stooq are permanently blocked on GitHub's runner IPs), no position
accounting, every call paced under Finnhub's free 60/min.
"""
import json
import os
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import advisor as adv  # noqa: E402  (scoring, metrics, news and tuning helpers)

WORKER = os.environ.get("WORKER_URL", "https://stock-market.jarens-contests.workers.dev")
DATA = adv.DATA_DIR
PICKS_PATH = os.path.join(DATA, "picks.json")
CORE_PATH = os.path.join(DATA, "picks-core.json")
LIVE_PATH = os.path.join(DATA, "live-state.json")
TRADES_PATH = os.path.join(DATA, "trades.json")
REPORT_PATH = os.path.join(adv.REPO_ROOT, "REPORT.md")
README_PATH = os.path.join(adv.REPO_ROOT, "README.md")
COMMIT_MSG = adv.COMMIT_MSG_PATH
NAMES = adv.SITE_NAMES

# exit thresholds sit BELOW the entry thresholds (hysteresis), so a name
# hovering at the line isn't bought and sold on alternate nights
GROWTH_EXIT_POS, AGGR_EXIT_POS = 0.45, 0.35


def ny_today():
    try:
        from zoneinfo import ZoneInfo
        return datetime.now(ZoneInfo("America/New_York")).strftime("%Y-%m-%d")
    except Exception:  # noqa: BLE001
        return (datetime.now(timezone.utc) - timedelta(hours=5)).strftime("%Y-%m-%d")


def load_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:  # noqa: BLE001
        return default


def fetch_json(url, timeout=25):
    req = urllib.request.Request(url, headers={"User-Agent": "stock-market-research/2"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode())


# ------------------------------------------------------------------ rules

def live_rules(params):
    """The rules the worker trades by: defaults + any adopted self-tuning."""
    adv.apply_param_overrides(params)
    dt, ag, gr = adv.STRATEGY_META["daytrade"], adv.STRATEGY_META["aggressive"], adv.STRATEGY_META["growth"]
    return {
        "daytrade": {"target_pct": dt["target_pct"], "stop_pct": dt["stop_pct"], "be_trigger": dt["be_trigger"],
                     "min_gap": dt["min_gap"], "max_gap": dt["max_gap"], "entry_after": "09:35",
                     "entry_cutoff": "11:30", "flat_at": "15:50", "tape_filter": dt["tape_filter"]},
        "aggressive": {"target_pct": ag["target_pct"], "stop_pct": ag["stop_pct"], "be_trigger": ag.get("be_trigger"),
                       "max_hold_days": round((ag.get("max_hold_bars") or 15) * 1.4)},
        "growth": {"target_pct": gr["target_pct"], "stop_pct": gr["stop_pct"], "be_trigger": None, "max_hold_days": None},
        "longterm": {"allocation": {s: w for s, (w, _role) in adv.LONGTERM_ALLOCATION.items()}, "drift": 0.05},
    }


# ------------------------------------------------------------------ research

def quote_all(symbols):
    """Prices for the universe, plus the trading date they belong to — read from
    the quotes' own timestamps, so holidays and weekends label themselves."""
    out, last_t = {}, 0
    print(f"Quoting {len(symbols)} symbols on Finnhub (~{len(symbols) * 1.05 / 60:.0f} min)…")
    for i, sym in enumerate(symbols):
        q = adv.finnhub_quote(sym)
        if q:
            out[sym] = q["c"]
            last_t = max(last_t, q.get("t") or 0)
        if i < len(symbols) - 1:
            time.sleep(1.05)
    print(f"  quotes: {len(out)}/{len(symbols)}")
    session = adv.market_date(last_t, "America/New_York") if last_t else None
    return out, session


def board_rows(board, asof, metrics=None):
    rows = []
    qual = [r for r in board if r.get("qualified")]
    rank = {r["symbol"]: i + 1 for i, r in enumerate(qual)}
    for r in board[:250]:
        m = (metrics or {}).get(r["symbol"]) or {}
        r1w = r.get("r5", m.get("r5"))
        r12m = r.get("r52", m.get("r52w"))
        rows.append({
            "symbol": r["symbol"], "price": round(r["price"], 2) if r.get("price") else None,
            "price_asof": f"{asof} close",
            "qualified": bool(r.get("qualified")), "buy": bool(r.get("qualified")), "held": False,
            "reason": r.get("reason", ""), "needs": r.get("needs", ""), "news": r.get("news"),
            "r3m": round(r["r13"], 1) if r.get("r13") is not None else None,
            "r6m": round(r["r26"], 1) if r.get("r26") is not None else None,
            "range_pos": round(r["pos"] * 100) if r.get("pos") is not None else None,
            "vol": round(r["vol"], 0) if r.get("vol") is not None else None,
            # the evaluation page's technical view: every number a rule looks at
            "r1w": round(r1w, 1) if r1w is not None else None,
            "r12m": round(r12m, 1) if r12m is not None else None,
            "hi52": m.get("hi52"), "lo52": m.get("lo52"),
            "score": r.get("score"), "rank": rank.get(r["symbol"]), "of": len(qual),
        })
    return rows


def exit_flags(board_gro, board_agg):
    exits = {"growth": {}, "aggressive": {}}
    for r in board_gro:
        r26, r52, pos = r.get("r26"), r.get("r52"), r.get("pos")
        if r26 is not None and r26 <= 0:
            exits["growth"][r["symbol"]] = "trend broke — its 6-month climb turned negative"
        elif r52 is not None and r52 <= 0:
            exits["growth"][r["symbol"]] = "trend broke — down over the past year"
        elif pos is not None and pos < GROWTH_EXIT_POS:
            exits["growth"][r["symbol"]] = "trend broke — slid into the lower half of its 52-week range"
    for r in board_agg:
        r13, pos = r.get("r13"), r.get("pos")
        if r13 is not None and r13 <= 0:
            exits["aggressive"][r["symbol"]] = "momentum faded — its 3-month climb turned negative"
        elif pos is not None and pos < AGGR_EXIT_POS:
            exits["aggressive"][r["symbol"]] = "momentum faded — fell back into the bottom of its range"
    return exits


def run_research():
    today = ny_today()
    params = adv.load_params()
    rules = live_rules(params)
    uni = list(dict.fromkeys(adv.MOMENTUM + adv.SP_CORE + ["SPY"]))
    metrics = adv.fetch_universe_metrics(uni, today)
    quotes, session = quote_all(uni)
    session = session or today

    board_agg = adv.score_aggressive_metrics({s: m for s, m in metrics.items() if s in set(adv.MOMENTUM)}, quotes)
    board_gro = adv.score_growth_metrics({s: m for s, m in metrics.items() if s in set(adv.SP_CORE)}, quotes)

    # news: a qualified name drowning in bad headlines is not bought until it clears
    news_syms = list(dict.fromkeys(
        [r["symbol"] for r in board_agg if r["qualified"]][:150]
        + [r["symbol"] for r in board_gro if r["qualified"]][:150] + list(adv.DAYTRADE_WATCHLIST)))
    # every qualifier is checked (not just the top few): one share of EVERY
    # qualifier is the rule, and an unchecked name can never be bought
    news = {}
    try:
        news = adv.fetch_news_signals(news_syms, today)
    except Exception as e:  # noqa: BLE001
        print(f"  ! news check unavailable: {e}")
    if news:
        adv.apply_news_to_board(board_agg, news)
        adv.apply_news_to_board(board_gro, news)
        for b in (board_agg, board_gro):       # never buy a name the news check skipped
            for r in b:
                if r["qualified"] and r["symbol"] not in news:
                    r["qualified"] = False
                    r["needs"] = "waiting its turn for the news check — nothing is bought unchecked"

    # market regime: momentum bleeds when the market itself is weak
    spy = metrics.get("SPY") or {}
    spy_pos = adv._range_pos(quotes.get("SPY"), spy.get("lo52"), spy.get("hi52"))
    risk_on = spy_pos is None or spy_pos >= 0.40
    regime_note = "" if risk_on else "the market itself is in a downtrend, so it is deliberately holding off"
    if not risk_on:
        for r in board_agg:
            if r["qualified"]:
                r["qualified"] = False
                r["needs"] = "needs the overall market back in the upper part of its yearly range"

    buys = {k: [{"symbol": r["symbol"], "thesis": r.get("thesis", "")} for r in b if r["qualified"]]
            for k, b in (("aggressive", board_agg), ("growth", board_gro))}
    exits = exit_flags(board_gro, board_agg)
    today_bl = {s: d for s, d in (params.get("blacklist") or {}).items() if d >= today}
    veto = {s: "negative news this week" for s in adv.DAYTRADE_WATCHLIST
            if (news.get(s) or {}).get("verdict") == "negative"}
    tuning = {"reviews": len(params.get("history", [])),
              "last_change": (params.get("history") or [None])[-1],
              "benched": sorted(today_bl)}
    generated = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    def dt_metrics(s):
        m = metrics.get(s) or {}
        pos = adv._range_pos(quotes.get(s), m.get("lo52"), m.get("hi52"))
        rnd = lambda v, n=1: round(v, n) if isinstance(v, (int, float)) else None
        return {"r3m": rnd(m.get("r13w")), "r6m": rnd(m.get("r26w")), "r1w": rnd(m.get("r5")),
                "r12m": rnd(m.get("r52w")), "range_pos": round(pos * 100) if pos is not None else None,
                "vol": rnd(m.get("vol"), 0), "hi52": m.get("hi52"), "lo52": m.get("lo52")}
    dt_rows = [{"symbol": s, "price": quotes.get(s) and round(quotes[s], 2), "price_asof": f"{session} close",
                "qualified": False, "buy": False, "held": False,
                "reason": "benched after repeated losses" if s in today_bl else
                          ("bad news this week — it stays away until that clears" if s in veto else
                           "waiting for it to jump 2–8% in the morning"),
                "needs": "needs to be up 2–8% on the day and still above its opening price, before 11:30 in the "
                         "morning New York time", "news": news.get(s),
                **dt_metrics(s)} for s in adv.DAYTRADE_WATCHLIST]
    lt_rows = [{"symbol": s, "price": quotes.get(s) and round(quotes[s], 2), "price_asof": f"{session} close",
                "qualified": True, "buy": False, "held": True,
                "reason": f"{role} · target {w * 100:.0f}% of the pot, rebalanced automatically",
                "needs": "", "news": None, "r3m": None, "r6m": None, "range_pos": None, "vol": None}
               for s, (w, role) in adv.LONGTERM_ALLOCATION.items()]
    note_all = ("One share of every stock that passes every test is bought at the next market check — "
                "there is no slot limit, so every recommendation is scored in the public record.")
    boards = {
        "aggressive": {"rows": board_rows(board_agg, session, metrics), "basis": "metrics",
                       "note": f"Buying is paused — {regime_note}." if regime_note else note_all},
        "growth": {"rows": board_rows(board_gro, session, metrics), "basis": "metrics", "note": note_all},
        "daytrade": {"rows": dt_rows, "basis": "intraday gaps",
                     "note": ("Every stock here says buy or don't, live, from its own price. It is a buy when it is "
                              "up between 2% and 8% today and still above its opening price, before 11:30 in the "
                              "morning — big enough to mean something, not so far that it usually falls back. "
                              "Anything bought is sold again before the closing bell.")},
        "longterm": {"rows": lt_rows, "basis": "fixed allocation",
                     "note": ("These five are owned permanently — nothing is picked day to day. The machine "
                              "rebalances automatically whenever a weight drifts 5 points from its target.")},
    }
    core = {"version": 2, "generated_at_utc": generated, "as_of": today, "rules": rules, "buys": buys,
            "exits": exits, "daytrade": {"watchlist": list(adv.DAYTRADE_WATCHLIST), "veto": veto,
                                         "blacklist": sorted(today_bl)},
            "tuning": tuning}
    adv.save_json(CORE_PATH, core)
    market = {"spy_range_pos": round(spy_pos * 100) if spy_pos is not None else None, "risk_on": risk_on,
              "spy_r3m": spy.get("r13w"), "spy_r1w": spy.get("r5"), "session": session}
    adv.save_json(PICKS_PATH, {**core, "boards": boards, "market": market}, compact=True)
    n_ag, n_gr = len(buys["aggressive"]), len(buys["growth"])
    print(f"Picks: Fast Mover {n_ag} buys · Steady Climber {n_gr} buys · "
          f"{len(exits['growth']) + len(exits['aggressive'])} exit flags · {len(veto)} day-trade vetoes")
    return n_ag, n_gr


# ------------------------------------------------------------------ archive

def fmt(v):
    return "—" if v is None else f"{v:+.2f}%"


def run_archive():
    """Pull the worker's live record into git — the tamper-evident public copy."""
    try:
        state = fetch_json(f"{WORKER}/state")
        trades = fetch_json(f"{WORKER}/trades")
    except Exception as e:  # noqa: BLE001
        print(f"  ! worker unreachable, archive skipped: {e}")
        return None
    adv.save_json(LIVE_PATH, state)
    archive = load_json(TRADES_PATH, {})
    added = 0
    for key, lst in trades.items():
        if not isinstance(lst, list):
            continue
        have = {t["id"] for t in archive.get(key, [])}
        for t in lst:
            if t.get("id") not in have:
                archive.setdefault(key, []).append(t)
                added += 1
    adv.save_json(TRADES_PATH, archive)

    s = state.get("strategies", {})
    bench = (state.get("benchmark") or {}).get("total_return_pct")
    lines = ["| Strategy | Return | vs S&P 500 | Trades | Win rate |", "|---|---|---|---|---|"]
    for k in adv.STRATEGY_KEYS:
        st = s.get(k, {})
        wr = st.get("win_rate_pct")
        lines.append(f"| {adv.STRATEGY_META[k]['icon']} {NAMES[k]} | {fmt(st.get('total_return_pct'))} | "
                     f"{fmt(st.get('vs_spy_pct'))} | {st.get('closed_trades', 0)} | {'—' if wr is None else f'{wr:.0f}%'} |")
    lines.append(f"| 🧭 S&P 500 (SPY) | {fmt(bench)} | — | — | — |")
    asof, since = state.get("as_of_date"), state.get("inception_date") or "the next market open"
    table = "\n".join(lines)
    section = (f"<!-- ADVISOR:START -->\n### 📊 Live track record — as of {asof} (since {since})\n\n{table}\n\n"
               f"_Traded live by the Cloudflare worker at real quoted prices; archived here daily · "
               f"[full report](REPORT.md) · [verify in commit history](../../commits/main/data)_\n<!-- ADVISOR:END -->")
    try:
        readme = open(README_PATH, encoding="utf-8").read()
        a, b = readme.index("<!-- ADVISOR:START -->"), readme.index("<!-- ADVISOR:END -->") + len("<!-- ADVISOR:END -->")
        open(README_PATH, "w", encoding="utf-8").write(readme[:a] + section + readme[b:])
    except ValueError:
        pass
    rep = [f"# Track record — {asof}", "", f"Live since **{since}**. Every trade below was made by the Cloudflare "
           "worker at a real quoted price, net of modeled slippage.", "", table, ""]
    for k in adv.STRATEGY_KEYS:
        st = s.get(k, {})
        rep.append(f"## {adv.STRATEGY_META[k]['icon']} {NAMES[k]}")
        pos = st.get("positions", [])
        rep.append(f"Holding {len(pos)} position(s)." if pos else "No open positions.")
        for p in pos[:40]:
            rep.append(f"- **{p['symbol']}** {p['pnl_pct']:+.2f}% since {p['entry_date']}")
        recent = st.get("recent_trades", [])
        if recent:
            rep.append("")
            rep.append("Recent sells:")
            for t in recent[:10]:
                rep.append(f"- {t['exit_date']} **{t['symbol']}** {t['pnl_pct']:+.2f}% — {t['reason']}")
        rep.append("")
    open(REPORT_PATH, "w", encoding="utf-8").write("\n".join(rep) + "\n")
    print(f"Archived live record as of {asof}: {added} new closed trade(s).")
    return state, added


# ------------------------------------------------------------------ self-tuning

AGGR_STOP_LADDER, AGGR_TARGET_LADDER = [0.08, 0.10, 0.12], [0.20, 0.15]
GROWTH_STOP_LADDER, GROWTH_TARGET_LADDER = [0.10, 0.12], [0.15, 0.12]
DAILY_MIN_TRADES = 30


def daily_strategy_decision(key, trades, meta):
    """Adapt a daily strategy's exits from its own live trades. One notch per
    review, evidence-gated, moving only along predefined ladders."""
    n = len(trades)
    if n < DAILY_MIN_TRADES:
        return None, f"only {n} completed trades since last review (need {DAILY_MIN_TRADES})"
    wins = [t for t in trades if t["pnl_pct"] > 0]
    stops = [t for t in trades if (t.get("reason") or "").startswith("stop")]
    targets = [t for t in trades if (t.get("reason") or "").startswith("profit target")]
    win_rate = len(wins) / n
    stop_ladder = AGGR_STOP_LADDER if key == "aggressive" else GROWTH_STOP_LADDER
    target_ladder = AGGR_TARGET_LADDER if key == "aggressive" else GROWTH_TARGET_LADDER
    if len(stops) / n >= 0.55 and win_rate < 0.40:
        ns = adv.next_notch(stop_ladder, meta["stop_pct"])
        if ns:
            return {"stop_pct": ns}, (f"{len(stops)}/{n} trades ended at the stop with a {win_rate * 100:.0f}% win "
                                      f"rate — widening the stop so normal swings stop knocking it out")
    if len(targets) / n < 0.10 and win_rate >= 0.45:
        nt = adv.next_notch(target_ladder, meta["target_pct"])
        if nt:
            return {"target_pct": nt}, (f"only {len(targets)}/{n} trades ever reached the target while "
                                        f"{win_rate * 100:.0f}% made money — bringing the target closer")
    return None, f"win rate {win_rate * 100:.0f}% over {n} trades — within tolerances, no change"


def run_tune():
    today = ny_today()
    params = adv.load_params()
    params.setdefault("overrides", {})
    params.setdefault("history", [])
    params.setdefault("reviewed_trades", {})
    archive = load_json(TRADES_PATH, {})
    adv.apply_param_overrides(params)
    changed = []
    for key in ("daytrade", "aggressive", "growth"):
        trades = archive.get(key, [])
        seen = params["reviewed_trades"].get(key, 0)
        fresh = trades[seen:]
        meta = adv.STRATEGY_META[key]
        if key == "daytrade":
            change, reason = adv.daytrade_ladder_decision(fresh, meta)
            cutoff = (datetime.strptime(today, "%Y-%m-%d") - timedelta(days=60)).strftime("%Y-%m-%d")
            recent = [t for t in trades if t.get("exit_date", "") >= cutoff]
            bl = adv.daytrade_blacklist_update(recent, today, params.get("blacklist", {}))
            added = sorted(set(bl) - set(params.get("blacklist", {})))
            params["blacklist"] = bl
            if added:
                changed.append(f"⚡ benched {', '.join(added)}")
                params["history"].append({"date": today, "strategy": key, "changes": {"blacklist": added},
                                          "reason": f"benched {', '.join(added)} for 60 days after repeated losses"})
        else:
            change, reason = daily_strategy_decision(key, fresh, meta)
        print(f"  {NAMES[key]}: {reason}")
        if change:
            before = {k: meta.get(k) for k in change}
            params["overrides"].setdefault(key, {}).update(change)
            params["reviewed_trades"][key] = len(trades)
            params["history"].append({"date": today, "strategy": key, "changes": change, "before": before,
                                      "reason": reason})
            changed.append(f"{adv.STRATEGY_META[key]['icon']} " + ", ".join(f"{k} {before[k]}→{v}" for k, v in change.items()))
    params["history"] = params["history"][-50:]
    adv.save_json(adv.PARAMS_PATH, params)
    msg = "📐 Sunday tuning: " + ("; ".join(changed) if changed else "no changes — evidence within tolerances")
    with open(COMMIT_MSG, "w", encoding="utf-8") as f:
        f.write(msg)
    print(msg)


def main():
    if "--tune" in sys.argv:
        run_tune()
        return
    if "--archive" in sys.argv:
        res = run_archive()
        with open(COMMIT_MSG, "w", encoding="utf-8") as f:
            f.write("📦 archive live record" if res else "📦 archive skipped")
        return
    # GitHub's scheduler is unreliable, so several retries are scheduled each
    # evening; once one has produced fresh picks the rest only refresh the archive
    core = load_json(CORE_PATH, {})
    try:
        age_h = (datetime.now(timezone.utc) - datetime.strptime(
            core.get("generated_at_utc", ""), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)).total_seconds() / 3600
    except ValueError:
        age_h = 999
    if age_h < 10 and "--force" not in sys.argv:
        print(f"Picks are {age_h:.1f}h old — research already done; refreshing the archive only.")
        res = run_archive()
        with open(COMMIT_MSG, "w", encoding="utf-8") as f:
            f.write("📦 archive live record")
        return
    n_ag, n_gr = run_research()
    res = run_archive()
    msg = f"🔬 {ny_today()}: research — Fast Mover {n_ag} picks, Steady Climber {n_gr} picks"
    if res:
        s = res[0].get("strategies", {})
        msg += " | " + " ".join(f"{adv.STRATEGY_META[k]['icon']} {fmt(s.get(k, {}).get('total_return_pct'))}"
                                for k in adv.STRATEGY_KEYS)
    with open(COMMIT_MSG, "w", encoding="utf-8") as f:
        f.write(msg)
    print(msg)


if __name__ == "__main__":
    main()
