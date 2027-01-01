"""Replay every strategy's LIVE rules over past prices and compare with SPY.

Read-only: it changes no rule, no position and no data the site uses. It
answers one question — have these exact rules ever beaten simply holding the
S&P 500? — and writes BACKTEST.md (plus data/backtest.json).

What is replayed, matching worker/engine.js + scripts/research.py:
  Fast Mover     score_aggressive_metrics tests on metrics rebuilt from daily
                 bars, SPY in the top 60% of its range, bought next open,
                 +20% target, -8% stop -> breakeven at +10%, 21 calendar days,
                 3-month climb <= 0 or range position < 35% -> sell next open,
                 7-day cooldown after a sale.
  Steady Climber score_growth_metrics tests, +15% / -10%, 6- or 12-month
                 climb <= 0 or range position < 45% -> sell next open.
  Nest Egg       VOO 40 / QQQ 20 / SCHD 20 / VXUS 10 / BND 10, rebalanced
                 when any weight drifts 5 points.
  Day Trader     5-minute bars (Yahoo keeps 60 days): up 2-8% on the day and
                 above the open, 9:35-11:30 ET, SPY not down 1%+, +3% / -2%,
                 breakeven at +1.5%, flat at 15:50 — checked on each 5-minute
                 close, like the engine.
Not replayable: the news check (old headlines aren't available). Bias to
keep in mind: the stock lists are TODAY's lists, so companies that collapsed
and were dropped years ago are missing — that flatters every stock strategy.
"""
import json
import math
import os
import sys
import time
import urllib.parse
from datetime import datetime, timezone, timedelta
from zoneinfo import ZoneInfo

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import advisor as adv  # noqa: E402

NY = ZoneInfo("America/New_York")
SLIP = adv.SLIPPAGE_BPS_DAILY / 10_000
SLIP_DT = adv.SLIPPAGE_BPS_INTRADAY / 10_000
CACHE = os.environ.get("BT_CACHE", "/tmp/bt-cache")
OUT_MD = os.path.join(adv.REPO_ROOT, "BACKTEST.md")
OUT_JSON = os.path.join(adv.DATA_DIR, "backtest.json")
AGGR_EXIT_POS, GROWTH_EXIT_POS = 0.35, 0.45


# ------------------------------------------------------------------ data
YAHOO_BLOCKED = False


def _get(url):
    """Yahoo, unless it has already refused this machine (429) — then stop asking."""
    global YAHOO_BLOCKED
    if YAHOO_BLOCKED:
        return None
    last = None
    for attempt in range(2):
        try:
            r = adv.requests.get(url, headers={"User-Agent": "Mozilla/5.0"}, timeout=30)   # Yahoo 429s the long browser string
            r.raise_for_status()
            return r.json()
        except Exception as e:  # noqa: BLE001
            last = e
            if "429" in str(e):
                YAHOO_BLOCKED = True
                print("  ! Yahoo refuses this machine (429) — using Stooq for daily bars")
                return None
            time.sleep(3)
    print(f"  ! {url[:90]}… failed: {last}")
    return None


def fetch(sym, rng="10y", interval="1d"):
    os.makedirs(CACHE, exist_ok=True)
    path = os.path.join(CACHE, f"{sym}-{rng}-{interval}.json")
    if os.path.exists(path):
        return json.load(open(path))
    q = urllib.parse.urlencode({"range": rng, "interval": interval, "includePrePost": "false"})
    j = None
    for host in ["https://query2.finance.yahoo.com", "https://query1.finance.yahoo.com"]:
        j = _get(f"{host}/v8/finance/chart/{urllib.parse.quote(adv.yahoo_symbol(sym))}?{q}")
        if j:
            break
    res = ((j or {}).get("chart") or {}).get("result") or []
    if not res:
        rows = stooq_daily(sym) if interval == "1d" else None
        if rows:
            json.dump(rows, open(path, "w"))
        return rows
    r = res[0]
    ts = r.get("timestamp") or []
    qt = ((r.get("indicators") or {}).get("quote") or [{}])[0]
    adj = (((r.get("indicators") or {}).get("adjclose") or [{}])[0]).get("adjclose")
    rows = []
    for i, t in enumerate(ts):
        o, h, lo, c, v = (qt.get(k, [None] * len(ts))[i] for k in ("open", "high", "low", "close", "volume"))
        if not all(isinstance(x, (int, float)) and x > 0 for x in (o, h, lo, c)):
            continue
        f = (adj[i] / c) if adj and isinstance(adj[i], (int, float)) and adj[i] > 0 else 1.0
        dt = datetime.fromtimestamp(t, NY)
        rows.append([dt.strftime("%Y-%m-%d") if interval == "1d" else dt.strftime("%Y-%m-%d %H:%M"),
                     o * f, h * f, lo * f, c * f, float(v or 0)])
    json.dump(rows, open(path, "w"))
    time.sleep(0.35)
    return rows


def stooq_daily(sym):
    """Full daily OHLCV from Stooq's free CSV (split/dividend adjusted, no key)."""
    mapped = sym.lower().replace(".", "-") + ".us"
    for host in adv.STOOQ_HOSTS:
        try:
            r = adv.requests.get(f"{host}/q/d/l/?s={mapped}&i=d", headers=adv.UA, timeout=30)
            lines = r.text.strip().splitlines()
            if not lines or not lines[0].lower().startswith("date"):
                print(f"  ! Stooq {sym}: {lines[0][:80] if lines else 'empty'}")
                continue
            rows = []
            for ln in lines[1:]:
                p = ln.split(",")
                try:
                    o, h, lo, c = (float(x) for x in p[1:5])
                    v = float(p[5]) if len(p) > 5 and p[5] else 0.0
                except (ValueError, IndexError):
                    continue
                if min(o, h, lo, c) > 0 and p[0] >= "2014-01-01":
                    rows.append([p[0], o, h, lo, c, v])
            time.sleep(0.5)
            return rows or None
        except Exception as e:  # noqa: BLE001
            print(f"  ! Stooq {sym}: {e}")
    return None


# --------------------------------------------------------------- metrics
def series(rows, cal):
    m = {r[0]: r for r in rows}
    out = {k: [None] * len(cal) for k in "ohlcv"}
    for i, d in enumerate(cal):
        r = m.get(d)
        if r:
            for k, x in zip("ohlcv", r[1:]):
                out[k][i] = x
    return out


def precompute(s):
    """Every day's metric windows for one stock in a single pass (rolling sums,
    monotonic deques) — the same numbers the vendor hands the live scorers."""
    from collections import deque
    C, H, L, V = s["c"], s["h"], s["l"], s["v"]
    n = len(C)
    out = [None] * n
    miss = [0] * (n + 1)
    for k in range(n):
        miss[k + 1] = miss[k] + (C[k] is None)
    r = [None] * n
    for k in range(1, n):
        if C[k] and C[k - 1]:
            r[k] = C[k] / C[k - 1] - 1
    s1 = [0.0] * (n + 1)
    s2 = [0.0] * (n + 1)
    for k in range(n):
        x = r[k] or 0.0
        s1[k + 1], s2[k + 1] = s1[k] + x, s2[k] + x * x
    qmax, qmin = deque(), deque()
    for k in range(n):
        if H[k] is not None:
            while qmax and H[qmax[-1]] <= H[k]:
                qmax.pop()
            qmax.append(k)
        if L[k] is not None:
            while qmin and L[qmin[-1]] >= L[k]:
                qmin.pop()
            qmin.append(k)
        while qmax and qmax[0] <= k - 252:
            qmax.popleft()
        while qmin and qmin[0] <= k - 252:
            qmin.popleft()
        if k < 252 or miss[k + 1] - miss[k - 252] or not qmax or not qmin:
            continue
        m = 63
        a, b = s1[k + 1] - s1[k + 1 - m], s2[k + 1] - s2[k + 1 - m]
        var = max(0.0, (b - a * a / m) / (m - 1))
        v10 = [x for x in V[k - 9:k + 1] if x]
        out[k] = {"r5": (C[k] / C[k - 5] - 1) * 100, "r13w": (C[k] / C[k - 63] - 1) * 100,
                  "r26w": (C[k] / C[k - 126] - 1) * 100, "r52w": (C[k] / C[k - 252] - 1) * 100,
                  "vol": math.sqrt(var) * math.sqrt(252) * 100, "hi52": H[qmax[0]], "lo52": L[qmin[0]],
                  "advol": (sum(v10) / len(v10) / 1e6) if v10 else None}
    return out


def metrics_at(s, i):
    if "m" not in s:
        s["m"] = precompute(s)
    return s["m"][i]


# --------------------------------------------------------- daily replay
def replay(key, uni, S, cal, spy):
    R = adv.STRATEGY_META[key]
    tgt, stop, be = R["target_pct"], R["stop_pct"], R.get("be_trigger")
    hold_days = round((R.get("max_hold_bars") or 15) * 1.4) if key == "aggressive" else None
    score = adv.score_aggressive_metrics if key == "aggressive" else adv.score_growth_metrics
    pos, cool, trades, daily, invested = {}, {}, [], [], 0
    pend_buy, pend_sell = [], {}
    for i in range(253, len(cal)):
        d = cal[i]
        day_r = []
        # 1) last night's sells and buys fill at today's open
        for sym, why in list(pend_sell.items()):
            p = pos.get(sym)
            o = S[sym]["o"][i]
            if p and o:
                px = o * (1 - SLIP)
                day_r.append(px / p["mark"] - 1)
                trades.append({"sym": sym, "in": p["d"], "out": d, "r": px / p["entry"] - 1, "why": why})
                cool[sym] = i
                del pos[sym]
        pend_sell = {}
        fresh = set()
        for sym in pend_buy:
            o = S[sym]["o"][i]
            if sym in pos or not o:
                continue
            e = o * (1 + SLIP)
            pos[sym] = {"entry": e, "mark": e, "d": d, "stop": e * (1 - stop), "tgt": e * (1 + tgt),
                        "be": False, "until": (datetime.fromisoformat(d) + timedelta(days=hold_days)).date().isoformat()
                        if hold_days else None}
            fresh.add(sym)
        pend_buy = []
        # 2) through the day: stop first (conservative), then target, then time
        for sym, p in list(pos.items()):
            s = S[sym]
            o, h, lo, c = s["o"][i], s["h"][i], s["l"][i], s["c"][i]
            if c is None:
                continue
            out = None
            if sym not in fresh and p["until"] and d >= p["until"]:
                out = (o * (1 - SLIP), "time up")
            elif lo <= p["stop"]:
                out = (min(o, p["stop"]) * (1 - SLIP), "breakeven" if p["be"] else "stop")
            elif h >= p["tgt"]:
                out = (max(o, p["tgt"]) * (1 - SLIP) if sym not in fresh else p["tgt"] * (1 - SLIP), "target")
            if out:
                day_r.append(out[0] / p["mark"] - 1)
                trades.append({"sym": sym, "in": p["d"], "out": d, "r": out[0] / p["entry"] - 1, "why": out[1]})
                cool[sym] = i
                del pos[sym]
                continue
            if be and not p["be"] and h >= p["entry"] * (1 + be):
                p["stop"], p["be"] = p["entry"], True
            day_r.append(c / p["mark"] - 1)
            p["mark"] = c
        daily.append(sum(day_r) / len(day_r) if day_r else 0.0)
        invested += 1 if pos else 0
        # 3) tonight's research: exit flags for holdings, buys for tomorrow
        mets = {sym: m for sym in uni if (m := metrics_at(S[sym], i))}
        quotes = {sym: S[sym]["c"][i] for sym in mets}
        for sym in pos:
            m, px = mets.get(sym), quotes.get(sym)
            if not m:
                continue
            rp = adv._range_pos(px, m["lo52"], m["hi52"])
            if key == "aggressive" and (m["r13w"] <= 0 or (rp is not None and rp < AGGR_EXIT_POS)):
                pend_sell[sym] = "momentum faded"
            if key == "growth" and (m["r26w"] <= 0 or m["r52w"] <= 0 or (rp is not None and rp < GROWTH_EXIT_POS)):
                pend_sell[sym] = "trend broke"
        if key == "aggressive":
            sm = metrics_at(spy, i)
            if sm and (adv._range_pos(spy["c"][i], sm["lo52"], sm["hi52"]) or 0) < 0.40:
                continue                      # market in a downtrend: no new Fast Mover buys
        for r in score(mets, quotes):
            if r["qualified"] and r["symbol"] not in pos and not (r["symbol"] in cool and i - cool[r["symbol"]] < 5):
                pend_buy.append(r["symbol"])
    return trades, daily, invested


def nest_egg(S, cal, start):
    alloc = {s: w for s, (w, _r) in adv.LONGTERM_ALLOCATION.items()}
    w = dict(alloc)
    daily = []
    for i in range(start + 1, len(cal)):
        r = {s: S[s]["c"][i] / S[s]["c"][i - 1] - 1 for s in alloc}
        tot = sum(w[s] * (1 + r[s]) for s in alloc)
        daily.append(tot - 1)
        w = {s: w[s] * (1 + r[s]) / tot for s in alloc}
        if any(abs(w[s] - alloc[s]) > 0.05 for s in alloc):
            w = dict(alloc)
    return daily


# ------------------------------------------------------------ day trader
def day_trader(short=False):
    """short=True bets AGAINST the same morning jumpers: sell at the signal,
    win if it falls 3%, lose if it rises 2% (breakeven after -1.5%)."""
    R = adv.STRATEGY_META["daytrade"]
    sg = -1 if short else 1
    bars = {s: fetch(s, "60d", "5m") for s in adv.DAYTRADE_WATCHLIST + ["SPY"]}
    daily_close = {s: {r[0]: r[4] for r in (fetch(s, "6mo", "1d") or [])} for s in bars}
    spyb = {r[0]: r for r in (bars.get("SPY") or [])}
    trades = []
    for sym, rows in bars.items():
        if sym == "SPY" or not rows:
            continue
        days = {}
        for r in rows:
            days.setdefault(r[0][:10], []).append(r)
        dc = sorted(daily_close[sym].items())
        for day, rs in sorted(days.items()):
            prev = [c for d, c in dc if d < day]
            sprev = [c for d, c in sorted(daily_close["SPY"].items()) if d < day]
            if not prev or not sprev:
                continue
            pc, spc, op = prev[-1], sprev[-1], rs[0][1]
            p = None
            for r in rs:
                hhmm, c = r[0][11:], r[4]
                bar_end = (datetime.strptime(hhmm, "%H:%M") + timedelta(minutes=5)).strftime("%H:%M")
                if p is None:
                    if not ("09:35" <= bar_end <= "11:30"):
                        continue
                    sb = spyb.get(r[0])
                    if sb and sb[4] / spc - 1 <= R["tape_filter"]:
                        continue
                    gap = c / pc - 1
                    if R["min_gap"] <= gap <= R["max_gap"] and c > op:
                        e = c * (1 + sg * SLIP_DT)
                        p = {"e": e, "stop": e * (1 - sg * R["stop_pct"]), "tgt": e * (1 + sg * R["target_pct"]), "be": False, "t": bar_end}
                    continue
                why = None
                if sg * (c - p["stop"]) <= 0:
                    why = "breakeven" if p["be"] else "stop"
                elif sg * (c - p["tgt"]) >= 0:
                    why = "target"
                elif bar_end >= "15:50":
                    why = "flat at close"
                if why:
                    trades.append({"sym": sym, "in": day, "r": sg * (c * (1 - sg * SLIP_DT) / p["e"] - 1), "why": why})
                    break
                if not p["be"] and sg * (c / p["e"] - 1) >= R["be_trigger"]:
                    p["stop"], p["be"] = p["e"], True
            else:
                if p:
                    trades.append({"sym": sym, "in": day, "r": sg * (rs[-1][4] * (1 - sg * SLIP_DT) / p["e"] - 1), "why": "flat at close"})
    return trades


# --------------------------------------------------------------- report
def curve_stats(daily):
    eq, peak, dd = 1.0, 1.0, 0.0
    for r in daily:
        eq *= 1 + r
        peak = max(peak, eq)
        dd = min(dd, eq / peak - 1)
    yrs = len(daily) / 252
    return {"total": (eq - 1) * 100, "cagr": (eq ** (1 / yrs) - 1) * 100 if yrs > 0 else 0, "max_dd": dd * 100}


def trade_stats(trades):
    if not trades:
        return {"n": 0}
    rs = [t["r"] for t in trades]
    wins = [x for x in rs if x > 0]
    losses = [x for x in rs if x <= 0]
    why = {}
    for t in trades:
        why[t["why"]] = why.get(t["why"], 0) + 1
    return {"n": len(rs), "win_rate": len(wins) / len(rs) * 100, "avg": sum(rs) / len(rs) * 100,
            "avg_win": (sum(wins) / len(wins) * 100) if wins else 0,
            "avg_loss": (sum(losses) / len(losses) * 100) if losses else 0, "exits": why}


def yearly(daily, dates):
    out = {}
    for r, d in zip(daily, dates):
        y = d[:4]
        out[y] = out.get(y, 1.0) * (1 + r)
    return {y: (v - 1) * 100 for y, v in out.items()}


def main():
    t0 = time.time()
    if "--daytrade" in sys.argv:
        for short in (False, True):
            tr = day_trader(short)
            st = trade_stats(tr)
            days = sorted({t["in"] for t in tr})
            print(f"{'SHORT' if short else 'LONG '} day trader, {days[0] if days else '-'} → {days[-1] if days else '-'}: "
                  f"{st.get('n', 0)} trades · won {st.get('win_rate', 0):.0f}% · avg {st.get('avg', 0):+.2f}% · "
                  f"sum {sum(t['r'] for t in tr) * 100:+.1f}% · avg win {st.get('avg_win', 0):+.2f}% · "
                  f"avg loss {st.get('avg_loss', 0):+.2f}% · exits {st.get('exits')}")
        return
    uni_a, uni_g = list(adv.MOMENTUM), list(adv.SP_CORE)
    etfs = list(adv.LONGTERM_ALLOCATION)
    syms = list(dict.fromkeys(["SPY"] + uni_a + uni_g + etfs))
    print(f"fetching 10 years of daily bars for {len(syms)} symbols…")
    raw = {s: fetch(s) for s in syms}
    spy_rows = raw["SPY"]
    if not spy_rows:
        sys.exit("no price source answered for SPY (Yahoo and Stooq both refused) — nothing to replay")
    cal = [r[0] for r in spy_rows]
    S = {s: series(rows, cal) for s, rows in raw.items() if rows}
    print(f"  got {len(S)}/{len(syms)} · {cal[0]} → {cal[-1]} · {time.time() - t0:.0f}s")
    spy = S["SPY"]
    dates = cal[254:]
    spy_daily = [spy["c"][i] / spy["c"][i - 1] - 1 for i in range(254, len(cal))]
    res = {"generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
           "period": [dates[0], dates[-1]], "spy": curve_stats(spy_daily), "strategies": {}}
    res["spy"]["yearly"] = yearly(spy_daily, dates)
    for key, uni in (("aggressive", [s for s in uni_a if s in S]), ("growth", [s for s in uni_g if s in S])):
        print(f"replaying {adv.SITE_NAMES[key]} over {len(uni)} stocks…")
        trades, daily, inv = replay(key, uni, S, cal, spy)
        # every stock in the list, held equally — does the picking add anything?
        base = []
        for i in range(254, len(cal)):
            rr = [S[s]["c"][i] / S[s]["c"][i - 1] - 1 for s in uni if S[s]["c"][i] and S[s]["c"][i - 1]]
            base.append(sum(rr) / len(rr) if rr else 0)
        cut = int(len(daily) * 0.7)
        res["strategies"][key] = {
            "curve": curve_stats(daily), "trades": trade_stats(trades), "invested_pct": inv / len(daily) * 100,
            "yearly": yearly(daily, dates), "list_held_equally": curve_stats(base),
            "first_70": curve_stats(daily[:cut]), "last_30": curve_stats(daily[cut:]),
            "spy_first_70": curve_stats(spy_daily[:cut]), "spy_last_30": curve_stats(spy_daily[cut:])}
        print(f"  {res['strategies'][key]['curve']} {res['strategies'][key]['trades'].get('win_rate')}")
    starts = [next((i for i in range(len(cal)) if all(S[e]["c"][i] for e in etfs)), None)]
    st = max(starts[0] or 0, 253)
    ne = nest_egg(S, cal, st)
    res["strategies"]["longterm"] = {"curve": curve_stats(ne), "yearly": yearly(ne, cal[st + 1:]),
                                     "spy_same": curve_stats([spy["c"][i] / spy["c"][i - 1] - 1 for i in range(st + 1, len(cal))])}
    print("replaying Day Trader on 60 days of 5-minute bars…")
    dt = day_trader()
    res["strategies"]["daytrade"] = {"trades": trade_stats(dt)}
    json.dump(res, open(OUT_JSON, "w"), indent=1)
    write_md(res)
    print(open(OUT_MD).read())
    print(f"done in {time.time() - t0:.0f}s")


def f(x, d=1):
    return "—" if x is None else f"{x:+.{d}f}%"


def write_md(res):
    s, spy = res["strategies"], res["spy"]
    L = [f"# Backtest — the live rules replayed on past prices",
         f"_{res['generated']} · {res['period'][0]} → {res['period'][1]} · costs included · news check not replayable · "
         f"today's stock lists (survivorship flatters every stock strategy)_", "",
         "| Strategy | Per year | Worst drop | Trades | Won | Avg trade | Avg win / loss |", "|---|---|---|---|---|---|---|",
         f"| S&P 500 (SPY) | {f(spy['cagr'])} | {f(spy['max_dd'])} | — | — | — | — |"]
    for k in ("aggressive", "growth"):
        x = s[k]
        t = x["trades"]
        L.append(f"| {adv.SITE_NAMES[k]} | {f(x['curve']['cagr'])} | {f(x['curve']['max_dd'])} | {t.get('n', 0)} | "
                 f"{t.get('win_rate', 0):.0f}% | {f(t.get('avg'), 2)} | {f(t.get('avg_win'))} / {f(t.get('avg_loss'))} |")
        L.append(f"| ↳ its whole list, held equally | {f(x['list_held_equally']['cagr'])} | {f(x['list_held_equally']['max_dd'])} | | | | |")
    ne = s["longterm"]
    L.append(f"| Nest Egg | {f(ne['curve']['cagr'])} | {f(ne['curve']['max_dd'])} | — | — | — | (SPY same years {f(ne['spy_same']['cagr'])}) |")
    t = s["daytrade"]["trades"]
    L.append(f"| Day Trader (last 60 days) | — | — | {t.get('n', 0)} | {t.get('win_rate', 0):.0f}% | {f(t.get('avg'), 2)} | "
             f"{f(t.get('avg_win'))} / {f(t.get('avg_loss'))} |")
    L += ["", "## Earlier 70% vs latest 30% (per year)", "| | Earlier | Latest |", "|---|---|---|"]
    for k in ("aggressive", "growth"):
        x = s[k]
        L.append(f"| {adv.SITE_NAMES[k]} | {f(x['first_70']['cagr'])} (SPY {f(x['spy_first_70']['cagr'])}) | "
                 f"{f(x['last_30']['cagr'])} (SPY {f(x['spy_last_30']['cagr'])}) |")
    L += ["", "## Year by year", "| Year | SPY | Fast Mover | Steady Climber | Nest Egg |", "|---|---|---|---|---|"]
    for y in sorted(spy["yearly"]):
        L.append(f"| {y} | {f(spy['yearly'][y])} | {f(s['aggressive']['yearly'].get(y))} | "
                 f"{f(s['growth']['yearly'].get(y))} | {f(s['longterm']['yearly'].get(y))} |")
    L += ["", "## How trades ended"]
    for k in ("aggressive", "growth", "daytrade"):
        L.append(f"- {adv.SITE_NAMES[k]}: " + ", ".join(f"{w} {n}" for w, n in sorted(
            (s[k]['trades'].get('exits') or {}).items(), key=lambda kv: -kv[1])))
    open(OUT_MD, "w").write("\n".join(L) + "\n")


if __name__ == "__main__":
    main()
